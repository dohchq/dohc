import { APP_BACKEND_UPLOAD_BYTES } from "@dohc/security-contract/app-backend";
import { hostActionGate, type HostActionHandlers, type HostActionName } from "./hostActions";

export type AppBrokerOp =
  | "collection.list"
  | "collection.create"
  | "backend.invoke"
  | "backend.attempt"
  | "backend.upload"
  | "backend.file"
  | "backend.external"
  | "host.copy"
  | "host.print"
  | `host.${HostActionName}`
  | "unknown";

export type AppBrokerLocalRejectionReason =
  | "invalid_id"
  | "duplicate_id"
  | "unserializable"
  | "payload_too_large"
  | "invalid_keys"
  | "rate_limited";

export type AppBrokerObservation =
  | { kind: "handshake-delivered" }
  | {
      kind: "rejected";
      reason: AppBrokerLocalRejectionReason;
      status: number | null;
      op: AppBrokerOp;
      operation?: string;
    }
  | { kind: "started"; id: string; op: AppBrokerOp; operation?: string }
  | {
      kind: "completed";
      id: string;
      op: AppBrokerOp;
      operation?: string;
      status: number;
      ok: boolean;
      refusalCode?: string;
    }
  | { kind: "aborted"; id: string; op: AppBrokerOp; operation?: string };

export interface AppBrokerLimits {
  readonly maxPending?: number;
  readonly backendBurst?: number;
  readonly backendRefillMs?: number;
  readonly fileBurst?: number;
  readonly fileRefillMs?: number;
  readonly invokeRequestBytes?: number;
  readonly invokeResultBytes?: number;
  readonly trustRateLimitDetails?: boolean;
}

/** The host actions a host grants (see `hostActions.ts`), and overrides for copy and print. */
export type AppBrokerHostActions = HostActionHandlers & {
  copyText?(text: string): Promise<void>;
  print?(options: { height?: number }): Promise<void>;
};

export interface AppBrokerHandle {
  notifyDatasetChanged(dataset: string, revision: number): void;
}

/**
 * Runs only in the trusted bootstrap. The app receives this one frame-bound port.
 * `activated` is this window's transient user activation when the request arrived: a real click or key
 * press in the app frame grants it to this window for about 5 seconds. The app's message never sets it.
 * A browser can open this page already activated, so activation counts only after this window has been without it.
 */
export function attachAppCollectionBroker(
  frame: HTMLIFrameElement,
  send: Parameters<typeof attachBroker>[3],
  lifetime: AbortSignal,
  observe?: (event: AppBrokerObservation) => void,
  limits?: AppBrokerLimits,
  hostActions?: AppBrokerHostActions,
): AppBrokerHandle {
  return attachBroker(
    hostActionGate,
    APP_BACKEND_UPLOAD_BYTES,
    frame,
    send,
    lifetime,
    observe,
    limits,
    hostActions,
  );
}

/**
 * `attachAppCollectionBroker` as source text for a bootstrap page, called the same way: `(${appBrokerSource})(frame, …)`.
 * It is built from the two functions themselves, so the gate's rules travel with the broker, and binds the file limit.
 */
export const appBrokerSource = `(${attachBroker}).bind(null,${hostActionGate},${APP_BACKEND_UPLOAD_BYTES})`;

// Self-contained: `appBrokerSource` injects this function's text, so it reaches the gate only through `gateFor`.
function attachBroker(
  gateFor: typeof hostActionGate,
  maxFileBytes: number,
  frame: HTMLIFrameElement,
  send: (
    body: unknown,
    signal: AbortSignal,
    // `bodyJson`, when present, is `JSON.stringify(body)`, already made for the size check.
    // `pageRows` says the app is reading this whole list, so the answer may hold that many rows.
    // `changes` asks for the list's state, or for only what changed since the state it names.
    request: { activated: boolean; bodyJson?: string; pageRows?: number; changes?: string },
  ) => Promise<Response>,
  lifetime: AbortSignal,
  observe?: (event: AppBrokerObservation) => void,
  limits?: AppBrokerLimits,
  hostActions?: AppBrokerHostActions,
): AppBrokerHandle {
  const bounded = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
  const maxPending = bounded(limits?.maxPending, 1, 16, 4),
    backendBurst = bounded(limits?.backendBurst, 1, 240, 30),
    backendRefillMs = bounded(limits?.backendRefillMs, 10, 10_000, 2000),
    fileBurst = bounded(limits?.fileBurst, 1, 240, 120),
    fileRefillMs = bounded(limits?.fileRefillMs, 10, 10_000, 250),
    invokeRequestBytes = bounded(limits?.invokeRequestBytes, 131_072, 2_097_152, 131_072),
    invokeResultBytes = bounded(limits?.invokeResultBytes, 1_048_576, 4_198_400, 1_048_576),
    trustRateLimitDetails = limits?.trustRateLimitDetails === true,
    collectionBurst = 12,
    collectionRefillMs = 5000,
    maxCopyBytes = 65_536,
    maxPageEnds = 16,
    maxWaitingReads = 2,
    readWaitMs = 10_000,
    quickMs = 250,
    maxPageRows = 900,
    pageBytes = 230_000,
    maxListBytes = 8 * 1024 * 1024,
    // Together these leave room for any cursor beside the input it goes back with, which may take 64 KiB.
    maxKeyLength = 1000,
    maxListInput = 8000,
    listServeMs = 5000,
    copyCooldownMs = 1000,
    printCooldownMs = 5500,
    maxPrintHeight = 50_000;
  let closed = false,
    loaded = false,
    pending = 0,
    backendTokens = backendBurst,
    fileTokens = fileBurst,
    collectionTokens = collectionBurst,
    updated = Date.now(),
    waitingReads = 0,
    copying = false,
    nextCopyAt = 0,
    printing = false,
    nextPrintAt = 0;
  const gate = gateFor(hostActions, 1000);
  const channel = new MessageChannel(),
    controller = new AbortController(),
    encoder = new TextEncoder(),
    ids = new Set<string>();
  // Where the list pages the app got lately ended, by operation, input and cursor.
  const pageEnds = new Map<
    string,
    {
      at: number;
      /** How many pages in a row the app had asked for straight after the one before. */
      quick: number;
      /** How many rows of this size one answer has room for. */
      fit: number;
    }
  >();
  type ListKey = { id: unknown; value: unknown };
  type ListRow = { id: unknown; values: Record<string, unknown> };
  /**
   * The start of a list, or all of it, as one revision holds it. Never changed in place: a longer or newer list is a new
   * one, so a late answer can only add to the list it was asked for.
   */
  interface ListCopy {
    rows: ListRow[];
    /** Where the next page starts, or null once the copy holds the whole list. */
    end: ListKey | null;
    revision: number;
    /** The host's name for this state, sent back to ask what changed since. */
    token: string;
    /** The rest of a page's result, such as its range. */
    rest: Record<string, unknown>;
    /** How many answers it was read from. */
    pages: number;
    bytes: number;
    /** When the host last said what changed. Pages come from the copy only straight after that. */
    checkedAt: number;
  }
  const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  const lists = new Map<string, ListCopy>();
  // The newest revision heard of for each Collection. An older copy is brought up to date before it answers again.
  const newest = new Map<string, number>();
  const heard = (dataset: string, revision: number) => {
    if (revision > (newest.get(dataset) ?? -1)) newest.set(dataset, revision);
  };
  const keepList = (list: string, copy: ListCopy) => {
    lists.delete(list);
    lists.set(list, copy);
    let total = 0;
    for (const [key, { bytes }] of lists) total += jsonBytes(key) + bytes;
    for (const [key, { bytes }] of lists) {
      if (total <= maxListBytes) break;
      lists.delete(key);
      total -= jsonBytes(key) + bytes;
    }
  };
  // The order SQLite keeps: text by its UTF-8 bytes, which is by code point. NaN for values it does not order alike.
  const compareValues = (a: unknown, b: unknown): number => {
    if (a === undefined || typeof a !== typeof b) return NaN;
    if (a === b) return 0;
    if (typeof a === "string" && typeof b === "string") {
      const length = Math.min(a.length, b.length);
      for (let index = 0; index < length; index++) {
        const x = a.charCodeAt(index),
          y = b.charCodeAt(index);
        if (x === y) continue;
        // A surrogate stands for a code point above every other unit.
        const high = (unit: number) => unit >= 0xd800 && unit <= 0xdfff;
        return high(x) === high(y) ? x - y : high(x) ? 1 : -1;
      }
      return a.length - b.length;
    }
    return typeof a === "number" || typeof a === "boolean"
      ? Number(a) - Number(b as number | boolean)
      : NaN;
  };
  const listOrder = (input: Record<string, unknown>) => {
    const sort = record(input.sort) ? input.sort : undefined,
      sign = sort?.direction === "desc" ? -1 : 1;
    const keyOf = (row: ListRow): ListKey => ({
      id: row.id,
      // An app that names fields sorts by `field`, and its rows are keyed the same way.
      value: sort ? row.values[String(sort.fieldId ?? sort.field)] : row.id,
    });
    const compare = (a: ListKey, b: ListKey): number => {
      // Empty values come first in both directions.
      if (a.value === null && b.value !== null) return b.value === undefined ? NaN : -1;
      if (b.value === null && a.value !== null) return a.value === undefined ? NaN : 1;
      const order = compareValues(a.value, b.value);
      return sign * (order === 0 ? compareValues(a.id, b.id) : order);
    };
    return {
      keyOf,
      compare,
      /**
       * Whether `rows` are rows, each after the one before and the first after `from`. Any row of a copy can end a page,
       * so each must also make a cursor short enough to send.
       */
      ordered: (rows: unknown, from: ListKey | null): rows is ListRow[] => {
        if (!Array.isArray(rows)) return false;
        let last = from;
        for (const row of rows) {
          if (!record(row) || !record(row.values)) return false;
          const key = keyOf(row as ListRow);
          if (
            [key.id, key.value].some(
              (part) => typeof part === "string" && part.length > maxKeyLength,
            )
          )
            return false;
          if (last ? !(compare(last, key) < 0) : compare(key, key) !== 0) return false;
          last = key;
        }
        return true;
      },
      /** How many of `rows` come before `key` or are it. */
      upTo: (rows: ListRow[], key: ListKey) => {
        let low = 0,
          high = rows.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (compare(keyOf(rows[middle]!), key) <= 0) low = middle + 1;
          else high = middle;
        }
        return low;
      },
    };
  };
  /** A page's rows, next cursor and the rest of its result, when the page can be part of a copy. */
  const listPage = (input: Record<string, unknown>, result: unknown, from: ListKey | null) => {
    if (!record(result)) return null;
    const { rows, nextCursor, ...rest } = result,
      order = listOrder(input);
    if (!order.ordered(rows, from)) return null;
    if (nextCursor === null) return { rows, end: null, rest };
    const last = rows.at(-1);
    if (!record(nextCursor) || !last) return null;
    const end = { id: nextCursor.id, value: nextCursor.value };
    return order.compare(order.keyOf(last), end) === 0 ? { rows, end, rest } : null;
  };
  /** The copy with every changed row taken out and those that belong in it now put back in order. */
  const applyChanges = (
    copy: ListCopy,
    input: Record<string, unknown>,
    reply: Record<string, unknown>,
    changes: Record<string, unknown>,
  ): ListCopy | null => {
    const page = listPage(input, reply.result, null);
    if (
      !page ||
      page.end ||
      !Array.isArray(changes.ids) ||
      typeof changes.token !== "string" ||
      typeof reply.revision !== "number"
    )
      return null;
    const order = listOrder(input),
      gone = new Set<unknown>(changes.ids),
      // The rest of the list is still to be read, and rows past the end come with it.
      added = copy.end ? page.rows.slice(0, order.upTo(page.rows, copy.end)) : page.rows;
    let bytes = copy.bytes + jsonBytes(page.rest) - jsonBytes(copy.rest);
    const kept = copy.rows.filter((row) => {
      if (!gone.has(row.id)) return true;
      bytes -= jsonBytes(row) + 1;
      return false;
    });
    for (const row of added) bytes += jsonBytes(row) + 1;
    const rows: ListRow[] = [];
    let from = 0;
    for (const row of added) {
      const to = order.upTo(kept, order.keyOf(row));
      while (from < to) rows.push(kept[from++]!);
      rows.push(row);
    }
    while (from < kept.length) rows.push(kept[from++]!);
    if (!rows.length && copy.end) return null;
    return {
      ...copy,
      rows,
      revision: reply.revision,
      token: changes.token,
      rest: page.rest,
      bytes,
      checkedAt: Date.now(),
    };
  };
  /** Up to `count` rows of the copy, as many as one answer has room for, and their size. */
  const pageFrom = (
    copy: ListCopy,
    input: Record<string, unknown>,
    from: number,
    count: number,
  ) => {
    let to = from,
      size = jsonBytes(copy.rest);
    for (; to < copy.rows.length && to < from + count; to++) {
      const row = jsonBytes(copy.rows[to]) + 1;
      if (to > from && size + row > pageBytes) break;
      size += row;
    }
    const rows = copy.rows.slice(from, to);
    const page = {
      result: {
        rows,
        nextCursor: to < copy.rows.length ? listOrder(input).keyOf(rows.at(-1)!) : copy.end,
        ...copy.rest,
      },
      revision: copy.revision,
      replayed: false,
    };
    return { page, size };
  };
  // Remember where a page ended, to see the app follow it, and how many rows like its own one answer has room for.
  const notePage = (
    list: string,
    page: { rows?: unknown; nextCursor?: unknown },
    size: number,
    quick: number,
    pageRows: number,
  ) => {
    const { rows, nextCursor = null } = page;
    if (nextCursor === null || !Array.isArray(rows)) return;
    // An answer shorter than asked for met a limit the bytes may not show. A full one lets the next grow again.
    const most = !pageRows
      ? maxPageRows
      : rows.length < pageRows
        ? rows.length
        : Math.min(maxPageRows, rows.length * 2);
    pageEnds.set(list + JSON.stringify(nextCursor), {
      at: Date.now(),
      quick,
      fit: Math.min(most, Math.floor((pageBytes * rows.length) / (size || 1))),
    });
    if (pageEnds.size > maxPageEnds) pageEnds.delete(pageEnds.keys().next().value!);
  };
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      if (controller.signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      controller.signal.addEventListener("abort", done, { once: true });
    });
  const refill = () => {
    const now = Date.now();
    backendTokens = Math.min(backendBurst, backendTokens + (now - updated) / backendRefillMs);
    fileTokens = Math.min(fileBurst, fileTokens + (now - updated) / fileRefillMs);
    collectionTokens = Math.min(
      collectionBurst,
      collectionTokens + (now - updated) / collectionRefillMs,
    );
    updated = now;
  };
  // Refilling adds fractions, so a call waited out in full can sit a rounding error below one.
  const spendable = (tokens: number, needed = 1) => tokens >= needed - 1e-9;
  // A read leaves one call, so a save never waits behind an app that keeps reading.
  const readTokens = Math.min(2, backendBurst);
  const emit = (event: AppBrokerObservation) => {
    try {
      observe?.(event);
    } catch {}
  };
  const formatDuration = (ms: number) => {
    const rounded = Math.max(1, Math.ceil(ms));
    if (rounded < 1000) return `${rounded} ms`;
    const seconds = rounded / 1000;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1).replace(/\.0$/, "")} s`;
  };
  const validDatasetKey = (v: unknown): v is string =>
    typeof v === "string" &&
    (v === "" || (/^[a-z][a-z0-9_-]{0,63}$/.test(v) && v !== "prototype" && v !== "constructor"));
  const knownOp = (v: unknown): AppBrokerOp =>
    v === "collection.list" ||
    v === "collection.create" ||
    v === "backend.invoke" ||
    v === "backend.attempt" ||
    v === "backend.upload" ||
    v === "backend.file" ||
    v === "backend.external" ||
    v === "host.copy" ||
    v === "host.print" ||
    gate.accept({ op: v }) !== null
      ? (v as AppBrokerOp)
      : "unknown";
  const knownOperation = (v: unknown): string | undefined =>
    typeof v === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(v) ? v : undefined;
  const defaultCopyText = async (text: string) => {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {}
    }
    if (typeof document === "undefined" || typeof document.execCommand !== "function")
      throw Error("Clipboard unavailable");
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none";
    document.body.append(area);
    try {
      area.focus({ preventScroll: true });
      area.select();
      if (!document.execCommand("copy")) throw Error("Clipboard copy failed");
    } finally {
      area.remove();
      try {
        frame.focus({ preventScroll: true });
      } catch {}
    }
  };
  const defaultPrint = (options: { height?: number }) => {
    let cleaned = false,
      afterFired = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      printing = false;
      window.removeEventListener("afterprint", onAfter);
      lifetime.removeEventListener("abort", cleanup);
      document.body?.classList.remove("dohc-printing");
      document.documentElement?.style.removeProperty("--dohc-print-h");
    };
    const onAfter = () => {
      afterFired = true;
      cleanup();
    };
    window.addEventListener("afterprint", onAfter, { once: true });
    lifetime.addEventListener("abort", cleanup, { once: true });
    if (options.height !== undefined) {
      document.documentElement?.style.setProperty("--dohc-print-h", `${options.height}px`);
    }
    document.body?.classList.add("dohc-printing");
    try {
      window.print();
    } catch {
      cleanup();
      return;
    }
    if (afterFired) cleanup();
    else timer = setTimeout(cleanup, 1000);
  };
  const close = () => {
    closed = true;
    controller.abort();
    pageEnds.clear();
    lists.clear();
    channel.port1.close();
    channel.port2.close();
    ids.clear();
  };
  const active = () => navigator.userActivation?.isActive === true;
  let armed = !active();
  const arm = armed
    ? undefined
    : setInterval(() => {
        if (!active()) {
          armed = true;
          clearInterval(arm);
        }
      }, 250);
  lifetime.addEventListener(
    "abort",
    () => {
      clearInterval(arm);
      close();
    },
    { once: true },
  );
  if (lifetime.aborted) {
    clearInterval(arm);
    close();
  }
  frame.addEventListener("load", () => {
    if (closed) return;
    if (loaded) {
      close();
      return;
    }
    loaded = true;
    const budget = {
      maxInFlight: maxPending,
      calls: { burst: backendBurst, refillMs: backendRefillMs },
      files: { burst: fileBurst, refillMs: fileRefillMs },
    };
    const handshake =
      maxPending > 4
        ? { kind: "dohc-app-channel", version: 1, maxInFlight: Math.min(maxPending, 8), budget }
        : { kind: "dohc-app-channel", version: 1, budget };
    frame.contentWindow?.postMessage(handshake, "*", [channel.port2]);
    emit({ kind: "handshake-delivered" });
  });
  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  const receive = async (event: MessageEvent): Promise<void> => {
    if (closed || !loaded) return;
    const inputActive = active();
    if (!inputActive) armed = true;
    const activated = inputActive && armed;
    const body: unknown = event.data;
    const op = record(body) ? knownOp(body.op) : "unknown";
    const operation = record(body) ? knownOperation(body.operation) : undefined;
    const opMeta = operation ? { operation } : {};
    if (!record(body) || typeof body.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.id)) {
      emit({ kind: "rejected", reason: "invalid_id", status: null, op, ...opMeta });
      return;
    }
    const id = body.id,
      reject = (
        status: number,
        error?: { code: string; message: string; retryAfterMs?: number },
      ) => {
        if (!closed)
          channel.port1.postMessage(
            error ? { id, ok: false, status, error } : { id, ok: false, status },
          );
      },
      rejectLocal = (
        reason: AppBrokerLocalRejectionReason,
        status: number,
        error?: { code: string; message: string; retryAfterMs?: number },
      ) => {
        reject(status, error);
        emit({ kind: "rejected", reason, status, op, ...opMeta });
      };
    if (ids.has(id))
      return rejectLocal("duplicate_id", 429, {
        code: "duplicate_id",
        message:
          "Duplicate request id: at most 1 in-flight request per id (1 already active). Wait for it to finish or use a new id.",
      });
    const upload = body.op === "backend.upload",
      hostCopy = body.op === "host.copy",
      hostPrint = body.op === "host.print",
      backend = typeof body.op === "string" && body.op.startsWith("backend.");
    const keys = Object.keys(body).sort().join();
    const refuseHost = (code: string, message: string, started = false) => {
      if (!started) emit({ kind: "started", id, op });
      reject(409, { code, message });
      emit({ kind: "completed", id, op, status: 409, ok: false, refusalCode: code });
    };
    if (hostCopy) {
      if (keys !== "id,op,text" || typeof body.text !== "string")
        return rejectLocal("invalid_keys", 400);
      if (body.text.length > maxCopyBytes * 4)
        return rejectLocal("payload_too_large", 413, {
          code: "payload_too_large",
          message: `Clipboard text exceeded its limit of ${maxCopyBytes} bytes (over ${body.text.length} bytes).`,
        });
      const textBytes = encoder.encode(body.text).byteLength;
      if (textBytes > maxCopyBytes)
        return rejectLocal("payload_too_large", 413, {
          code: "payload_too_large",
          message: `Clipboard text exceeded its limit of ${maxCopyBytes} bytes (used ${textBytes} bytes).`,
        });
      const now = Date.now();
      if (!activated)
        return refuseHost(
          "user_activation_required",
          "Clipboard copy requires a recent click or key press.",
        );
      if (copying || now < nextCopyAt) {
        const retryAfterMs = copying ? copyCooldownMs : Math.max(1, nextCopyAt - now);
        return rejectLocal("rate_limited", 429, {
          code: "rate_limited",
          message: `Rate limit reached: at most 1 clipboard copy per ${formatDuration(copyCooldownMs)} (1 already used). Try again in ${formatDuration(retryAfterMs)}.`,
          retryAfterMs,
        });
      }
      copying = true;
      nextCopyAt = now + copyCooldownMs;
      ids.add(id);
      emit({ kind: "started", id, op });
      let finished = false;
      try {
        await (hostActions?.copyText
          ? hostActions.copyText(body.text)
          : defaultCopyText(body.text));
        if (closed) return;
        channel.port1.postMessage({ id, ok: true, value: { copied: true } });
        finished = true;
        emit({ kind: "completed", id, op, status: 200, ok: true });
      } catch {
        if (closed) return;
        finished = true;
        refuseHost("clipboard_unavailable", "Clipboard copy is unavailable in this browser.", true);
      } finally {
        if (!finished) emit({ kind: "aborted", id, op });
        copying = false;
        ids.delete(id);
      }
      return;
    }
    if (hostPrint) {
      const validPrintHeight =
        !Object.hasOwn(body, "height") ||
        (typeof body.height === "number" &&
          Number.isSafeInteger(body.height) &&
          body.height >= 1 &&
          body.height <= maxPrintHeight);
      if (!["id,op", "height,id,op"].includes(keys) || !validPrintHeight)
        return rejectLocal("invalid_keys", 400);
      const now = Date.now();
      if (!activated)
        return refuseHost(
          "user_activation_required",
          "Printing requires a recent click or key press.",
        );
      if (printing || now < nextPrintAt) {
        const retryAfterMs = printing ? printCooldownMs : Math.max(1, nextPrintAt - now);
        return rejectLocal("rate_limited", 429, {
          code: "rate_limited",
          message: printing
            ? "Rate limit reached: at most 1 print dialog at a time (1 already open). Close the current print dialog, then try again."
            : `Rate limit reached: at most 1 print request per ${formatDuration(printCooldownMs)} (1 already used). Try again in ${formatDuration(retryAfterMs)}.`,
          retryAfterMs,
        });
      }
      const printHeight = typeof body.height === "number" ? body.height : undefined;
      if (
        !hostActions?.print &&
        (typeof window === "undefined" || typeof window.print !== "function")
      )
        return refuseHost("print_unavailable", "Printing is unavailable in this browser.");
      printing = true;
      nextPrintAt = now + printCooldownMs;
      emit({ kind: "started", id, op });
      if (!closed) channel.port1.postMessage({ id, ok: true, value: { printed: true } });
      emit({ kind: "completed", id, op, status: 200, ok: true });
      if (hostActions?.print) {
        try {
          await hostActions.print(printHeight === undefined ? {} : { height: printHeight });
        } finally {
          printing = false;
        }
      } else {
        defaultPrint(printHeight === undefined ? {} : { height: printHeight });
      }
      return;
    }
    const host = gate.accept(body);
    if (host && "reject" in host)
      return rejectLocal(
        host.reject.status === 413 ? "payload_too_large" : "invalid_keys",
        host.reject.status,
        host.reject.error,
      );
    if (host) {
      ids.add(id);
      emit({ kind: "started", id, op });
      try {
        const value = await host.run({ activated, signal: controller.signal });
        if (closed) return emit({ kind: "aborted", id, op });
        channel.port1.postMessage({ id, ok: true, value });
        emit({ kind: "completed", id, op, status: 200, ok: true });
      } finally {
        ids.delete(id);
      }
      return;
    }
    if (upload) {
      if (!(body.bytes instanceof ArrayBuffer)) return rejectLocal("invalid_keys", 400);
      if (body.bytes.byteLength > maxFileBytes) return rejectLocal("payload_too_large", 413);
      if (body.bytes.byteLength < 1) return rejectLocal("invalid_keys", 400);
    }
    let encoded: string;
    try {
      const checkTarget = upload
        ? Object.fromEntries(Object.entries(body).filter(([key]) => key !== "bytes"))
        : body;
      encoded = JSON.stringify(checkTarget);
    } catch {
      return rejectLocal("unserializable", 400);
    }
    const requestBytes = upload
      ? 4096
      : body.op === "backend.invoke"
        ? invokeRequestBytes
        : backend
          ? 128 * 1024
          : 16_384;
    // A UTF-16 code unit is at most 3 UTF-8 bytes, so most requests skip the encoding.
    if (encoded.length * 3 > requestBytes && encoder.encode(encoded).byteLength > requestBytes)
      return rejectLocal("payload_too_large", 413);
    const validAlias =
      !Object.hasOwn(body, "dataset") || (validDatasetKey(body.dataset) && body.dataset !== "");
    const validReadOnly = !Object.hasOwn(body, "readOnly") || body.readOnly === true;
    const valid =
      validAlias &&
      validReadOnly &&
      (body.op === "collection.list"
        ? ["id,limit,op", "afterPath,id,limit,op"].includes(keys)
        : body.op === "collection.create"
          ? keys === "fields,id,idempotencyKey,op"
          : body.op === "backend.invoke"
            ? [
                "id,idempotencyKey,input,op,operation",
                "dataset,id,idempotencyKey,input,op,operation",
                "id,idempotencyKey,input,op,operation,readOnly",
                "dataset,id,idempotencyKey,input,op,operation,readOnly",
              ].includes(keys)
            : body.op === "backend.attempt"
              ? ["id,op,operation,request", "dataset,id,op,operation,request"].includes(keys)
              : body.op === "backend.upload"
                ? [
                    "bytes,contentType,id,idempotencyKey,name,op",
                    "bytes,contentType,dataset,id,idempotencyKey,name,op",
                  ].includes(keys)
                : body.op === "backend.file"
                  ? [
                      "fileId,id,input,op,operation",
                      "dataset,fileId,id,input,op,operation",
                    ].includes(keys)
                  : body.op === "backend.external"
                    ? keys === "id,input,op,operation"
                    : false);
    if (!valid) return rejectLocal("invalid_keys", 400);
    const read = body.op === "backend.invoke" && body.readOnly === true;
    let list: string | undefined,
      quick = 0,
      pageRows = 0,
      // The copy this list had when the app asked.
      copy: ListCopy | undefined,
      changes: string | undefined,
      again = false;
    const input = read && record(body.input) ? body.input : {},
      { after = null, ...rest } = input,
      shortRows = typeof rest.limit === "number" ? rest.limit : 50;
    if (read && record(body.input)) {
      list = JSON.stringify([body.dataset ?? "", body.operation, rest]);
      const end = after === null ? undefined : pageEnds.get(list + JSON.stringify(after));
      if (end && Date.now() - end.at < quickMs) quick = end.quick + 1;
      // An app that follows two pages in a row this fast reads the whole list.
      // One that asks for fewer rows than it may wants pages of that size.
      if (end && quick > 1 && (rest.limit === undefined || rest.limit === 100)) pageRows = end.fit;
      copy = lists.get(list);
      if (after === null && list.length <= maxListInput)
        // The first page alone is no longer to read than what changed.
        changes = copy && copy.pages > 1 ? `${copy.revision}.${copy.token}` : "0";
      else if (
        copy &&
        record(after) &&
        Date.now() - copy.checkedAt < listServeMs &&
        copy.revision >= (newest.get(String(body.dataset ?? "")) ?? 0)
      ) {
        // The host has just said this list is current, so the pages after the first cost no call.
        const order = listOrder(rest),
          from = order.upTo(copy.rows, { id: after.id, value: after.value }),
          before = copy.rows[from - 1];
        if (
          before &&
          (from < copy.rows.length || !copy.end) &&
          JSON.stringify(order.keyOf(before)) === JSON.stringify(after)
        ) {
          const { page, size } = pageFrom(copy, rest, from, pageRows || shortRows);
          emit({ kind: "started", id, op, ...opMeta });
          notePage(list, page.result, size, quick, pageRows);
          channel.port1.postMessage({ id, ok: true, value: page });
          return emit({ kind: "completed", id, op, ...opMeta, status: 200, ok: true });
        }
      }
    }
    refill();
    if (pending >= maxPending)
      return rejectLocal("rate_limited", 429, {
        code: "rate_limited",
        message: `Rate limit reached: at most ${maxPending} concurrent requests allowed (${pending} currently in flight). Wait for an active request to finish, then try again.`,
      });
    const fileRead = body.op === "backend.file";
    const activeTokens = fileRead ? fileTokens : backend ? backendTokens : collectionTokens;
    const needed = read ? readTokens : 1;
    // A read costs nothing to wait for, so it waits for its call. Two at most, so saves keep the other slots.
    if (!spendable(activeTokens, needed) && !(read && waitingReads < maxWaitingReads)) {
      const burst = fileRead ? fileBurst : backend ? backendBurst : collectionBurst;
      const refillMs = fileRead ? fileRefillMs : backend ? backendRefillMs : collectionRefillMs;
      const retryAfterMs = Math.max(1, Math.ceil((needed - activeTokens) * refillMs));
      const kind = fileRead ? "file" : backend ? "backend" : "collection";
      return rejectLocal("rate_limited", 429, {
        code: "rate_limited",
        message: `Rate limit reached: ${burst} of ${burst} ${kind} requests used in the ${formatDuration(burst * refillMs)} burst window (refills 1 request every ${formatDuration(refillMs)}). Try again in ${formatDuration(retryAfterMs)}.`,
        retryAfterMs,
      });
    }
    if (fileRead) fileTokens--;
    else if (!backend) collectionTokens--;
    else if (!read) backendTokens--;
    pending++;
    ids.add(id);
    emit({ kind: "started", id, op, ...opMeta });
    let finished = false;
    const finish = (status: number, ok: boolean, refusalCode?: string) => {
      finished = true;
      emit({
        kind: "completed",
        id,
        op,
        ...opMeta,
        status,
        ok,
        ...(refusalCode ? { refusalCode } : {}),
      });
    };
    const sendRead = async (): Promise<Response> => {
      const until = Date.now() + readWaitMs;
      for (;;) {
        refill();
        let waitMs = Math.ceil((readTokens - backendTokens) * backendRefillMs),
          response: Response | undefined;
        if (spendable(backendTokens, readTokens)) {
          backendTokens--;
          response = await send(body, controller.signal, {
            activated,
            bodyJson: encoded,
            ...(pageRows ? { pageRows } : {}),
            ...(changes ? { changes } : {}),
          });
          if (response.status !== 429 || closed || waitingReads >= maxWaitingReads) return response;
          // The host's own limits count other tabs and people too, so spread the retries out.
          waitMs = Math.max(250, backendRefillMs) * (1 + Math.random() / 4);
        }
        if (Date.now() + waitMs > until)
          return (
            response ??
            new Response(null, {
              status: 429,
              headers: { "retry-after": String(Math.ceil(waitMs / 1000)) },
            })
          );
        waitingReads++;
        await response?.body?.cancel().catch(() => {});
        await pause(waitMs);
        waitingReads--;
        if (closed) return new Response(null, { status: 503 });
      }
    };
    try {
      // An upload names its length ahead of its bytes.
      const response = read
        ? await sendRead()
        : await send(
            upload ? { ...body, byteLength: (body.bytes as ArrayBuffer).byteLength } : body,
            controller.signal,
            upload ? { activated } : { activated, bodyJson: encoded },
          );
      if (closed || controller.signal.aborted) {
        await response.body?.cancel().catch(() => {});
        return;
      }
      const refusal =
        backend &&
        response.status === 200 &&
        response.headers.get("x-dohc-app-refusal") === "1" &&
        response.headers.get("content-type")?.split(";", 1)[0] === "application/json";
      // Too fast says nothing about the list. After anything else it is read whole, so a copy cannot keep failing.
      if (list && (refusal || (!response.ok && response.status !== 429))) lists.delete(list);
      if (!response.ok) {
        const status = [400, 404, 409, 413, 429].includes(response.status) ? response.status : 503;
        if (status === 429) {
          let trustedError: { code: string; message: string; retryAfterMs?: number } | undefined;
          if (
            trustRateLimitDetails &&
            response.headers.get("content-type")?.split(";", 1)[0] === "application/json" &&
            response.body
          ) {
            const reader429 = response.body.getReader();
            const chunks429: Uint8Array[] = [];
            let size429 = 0;
            try {
              while (true) {
                const item = await reader429.read();
                if (closed) return;
                if (item.done) break;
                size429 += item.value.byteLength;
                if (size429 > 2048) throw Error();
                chunks429.push(item.value);
              }
              const raw = new Uint8Array(size429);
              let pos = 0;
              for (const chunk of chunks429) {
                raw.set(chunk, pos);
                pos += chunk.byteLength;
              }
              const parsed: unknown = JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(raw),
              );
              if (record(parsed)) {
                const errKeys = Object.keys(parsed).sort().join();
                const validMsg =
                  parsed.code === "rate_limited" &&
                  typeof parsed.message === "string" &&
                  parsed.message.length > 0 &&
                  encoder.encode(parsed.message).byteLength <= 512 &&
                  !/[\u0000-\u001f\u007f]/.test(parsed.message);
                if (validMsg && errKeys === "code,message") {
                  trustedError = { code: "rate_limited", message: parsed.message as string };
                } else if (
                  validMsg &&
                  errKeys === "code,message,retryAfterMs" &&
                  typeof parsed.retryAfterMs === "number" &&
                  Number.isSafeInteger(parsed.retryAfterMs) &&
                  parsed.retryAfterMs >= 0 &&
                  parsed.retryAfterMs <= 3_600_000
                ) {
                  trustedError = {
                    code: "rate_limited",
                    message: parsed.message as string,
                    retryAfterMs: parsed.retryAfterMs,
                  };
                }
              }
            } catch {
              if (closed) return;
            } finally {
              await reader429.cancel().catch(() => {});
            }
          } else {
            await response.body?.cancel().catch(() => {});
          }
          if (trustedError) {
            reject(429, trustedError);
          } else {
            const retryHeader = response.headers.get("retry-after")?.trim() ?? "";
            const retrySec = /^\d{1,4}$/.test(retryHeader) ? Number(retryHeader) : null;
            const retryAfterMs =
              retrySec !== null && retrySec >= 1 && retrySec <= 3600 ? retrySec * 1000 : undefined;
            reject(429, {
              code: "rate_limited",
              message:
                retryAfterMs !== undefined
                  ? `Rate limit reached by app host (HTTP 429). Try again in ${formatDuration(retryAfterMs)}.`
                  : "Rate limit reached by app host (HTTP 429). Wait a moment and try again.",
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            });
          }
        } else {
          await response.body?.cancel().catch(() => {});
          reject(status);
        }
        return finish(status, false);
      }
      const binaryFile = !refusal && body.op === "backend.file";
      const responseBytes = refusal
        ? 8192
        : binaryFile
          ? maxFileBytes
          : body.op === "backend.invoke"
            ? invokeResultBytes
            : 1024 * 1024;
      let fileMeta: Record<string, unknown> | undefined;
      if (binaryFile) {
        const mime = response.headers.get("content-type")?.split(";", 1)[0];
        const rawMeta = response.headers.get("x-dohc-app-file");
        let parsedMeta: unknown = null;
        if (mime === "application/octet-stream" && rawMeta && rawMeta.length <= 4096) {
          try {
            parsedMeta = JSON.parse(decodeURIComponent(rawMeta));
          } catch {
            parsedMeta = null;
          }
        }
        if (
          !record(parsedMeta) ||
          Object.keys(parsedMeta).sort().join() !== "byteLength,contentType,fileId,name,sha256" ||
          typeof parsedMeta.fileId !== "string" ||
          typeof parsedMeta.name !== "string" ||
          typeof parsedMeta.contentType !== "string" ||
          typeof parsedMeta.sha256 !== "string" ||
          typeof parsedMeta.byteLength !== "number" ||
          !Number.isSafeInteger(parsedMeta.byteLength) ||
          parsedMeta.byteLength < 1 ||
          parsedMeta.byteLength > maxFileBytes
        ) {
          await response.body?.cancel().catch(() => {});
          reject(503);
          return finish(503, false);
        }
        fileMeta = parsedMeta;
      }
      // Always enforce the response cap while streaming; reuse single-chunk buffers without copying.
      const reader = response.body?.getReader();
      if (!reader) {
        reject(503);
        return finish(503, false);
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const item = await reader.read();
          if (closed) return;
          if (item.done) break;
          total += item.value.byteLength;
          if (total > responseBytes) throw Error();
          chunks.push(item.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const single = chunks.length === 1 ? chunks[0]! : null;
      let bytes: Uint8Array;
      if (
        single &&
        (!binaryFile ||
          (single.buffer instanceof ArrayBuffer &&
            single.byteOffset === 0 &&
            single.byteLength === single.buffer.byteLength))
      ) {
        bytes = single;
      } else {
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      const size = bytes.byteLength;
      if (binaryFile) {
        if (!fileMeta || size !== fileMeta.byteLength) {
          reject(503);
          return finish(503, false);
        }
        if (!closed)
          channel.port1.postMessage(
            { id, ok: true, value: { file: fileMeta, bytes: bytes.buffer } },
            [bytes.buffer],
          );
        return finish(200, true);
      }
      let value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (body.op === "backend.invoke" && record(value) && typeof value.revision === "number")
        heard(String(body.dataset ?? ""), value.revision);
      if (!refusal && list && record(value)) {
        // The app never sees what the host says about its list.
        const { changes: told, ...reply } = value;
        const state = record(told) ? told : {},
          current = lists.get(list);
        let shownBytes = size;
        value = reply;
        if (state.ids !== undefined) {
          const next = copy && changes !== "0" && applyChanges(copy, rest, reply, state);
          if (!next) {
            // Read it whole, as if there had been no copy.
            if (current === copy) lists.delete(list);
            again = copy !== undefined && changes !== "0";
            if (again) return;
            reject(503);
            return finish(503, false);
          }
          if (!current || current === copy || next.revision >= current.revision)
            keepList(list, next);
          const shown = pageFrom(next, rest, 0, shortRows);
          shownBytes = shown.size;
          value = shown.page;
        } else if (after === null) {
          const page = typeof state.token === "string" && listPage(rest, reply.result, null),
            revision = Number(reply.revision);
          if (!current || current === copy || revision >= current.revision) {
            // One page is as quick to read again as what changed in it.
            if (page && page.end)
              keepList(list, {
                ...page,
                revision,
                token: state.token as string,
                pages: 1,
                bytes: size,
                checkedAt: 0,
              });
            else lists.delete(list);
          }
        } else if (
          copy?.end &&
          copy === current &&
          reply.revision === copy.revision &&
          JSON.stringify(after) === JSON.stringify(copy.end)
        ) {
          const page = listPage(rest, reply.result, copy.end);
          if (page)
            keepList(list, {
              ...copy,
              rows: copy.rows.concat(page.rows),
              end: page.end,
              pages: copy.pages + 1,
              bytes: copy.bytes + size,
            });
          else lists.delete(list);
        }
        const shown = (value as Record<string, unknown>).result;
        if (record(shown)) notePage(list, shown, shownBytes, quick, pageRows);
      }
      if (refusal) {
        if (
          !record(value) ||
          Object.keys(value).sort().join() !== "code,message" ||
          typeof value.code !== "string" ||
          !/^[a-z][a-z0-9_]{0,63}$/.test(value.code) ||
          value.code.includes("\n") ||
          typeof value.message !== "string" ||
          encoder.encode(value.message).byteLength > 1024
        ) {
          reject(503);
          return finish(503, false);
        }
        if (!closed)
          channel.port1.postMessage({
            id,
            ok: false,
            status: 409,
            error: { code: value.code, message: value.message },
          });
        return finish(409, false, value.code);
      }
      if (!closed) channel.port1.postMessage({ id, ok: true, value });
      finish(200, true);
    } catch {
      reject(503);
      finish(503, false);
    } finally {
      if (!finished) emit({ kind: "aborted", id, op, ...opMeta });
      pending--;
      ids.delete(id);
      if (again) void receive(event);
    }
  };
  channel.port1.onmessage = receive;
  channel.port1.start();
  return {
    notifyDatasetChanged(dataset: string, revision: number) {
      if (
        closed ||
        !loaded ||
        !validDatasetKey(dataset) ||
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 0
      )
        return;
      heard(dataset, revision);
      channel.port1.postMessage({ kind: "dataset.changed", dataset, revision });
    },
  };
}
