import { workspaceWords } from "@dohc/interface-words/workspace";
import { defaultInboxCaptureTitle, MAX_INBOX_IMAGE_BYTES } from "@dohc/workspace-contracts/inbox";
import { CaptureCanvas, placeCapture } from "../canvas/connected/capture";
import type { AccountState, SignIn } from "./account";
import { isFields, okAnswer, segment, text } from "./api";
import { ServerError } from "./client";
import { sha256Hex } from "./sha256Hex";
import { sleep } from "./deviceFlow";
import { FILE_WRITE_TIMEOUT_MS, newFileRequestId } from "./fileWrites";
import { StoreError, type KeptStore, type Row, type SqlValue } from "./keptStore";

export const CAPTURE_MAX_BODY_BYTES = 256 * 1024;
/** Whether Incoming takes a photo this large, given as base64. */
export const photoFits = (base64: string) =>
  (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0) <=
  MAX_INBOX_IMAGE_BYTES;
/** The server gives a photo 120 s to arrive. The phone waits longer, so it hears the answer, with about 30 s for the save. */
const PHOTO_TIMEOUT_MS = 150_000;
/** Every photo's lane: one sends at a time, and text goes past it. */
const PHOTOS = "\0photos";

/** What the queue knows of a photo without reading it. Its base64 is in kept.db, and is checked against this. */
export interface QueuedPhoto {
  readonly chars: number;
  readonly sha256: string;
}

export interface CaptureDraft {
  readonly workspaceId: string;
  readonly canvas?: CaptureCanvas;
  readonly title?: string;
  readonly body?: string;
  readonly url?: string;
  readonly kind: "note" | "link";
}

export interface QueuedCapture extends CaptureDraft {
  readonly sequence: number;
  readonly origin: string;
  readonly accountId: string;
  readonly requestId: string;
  readonly stage: "withheld" | "queued" | "sending" | "refused";
  readonly reason: string | null;
  readonly photo?: QueuedPhoto;
  /** In memory only: drafts it replaces that an uncertain commit may have left on disk. */
  readonly replaces?: readonly string[];
  /** In memory only: the share it was made from, whose row a commit that failed may have left on disk. */
  readonly share?: string;
}

/** What became of a capture. `path` and `objectId` are where the server saved it. */
type CaptureOutcome =
  /** `forPhotos`: its home's server hasn't said it takes photos, so being online isn't enough. */
  | { readonly kind: "queued"; readonly forPhotos?: boolean; readonly canvasTitle?: string }
  | {
      readonly kind: "saved";
      readonly title: string;
      readonly path: string;
      readonly objectId: string;
      readonly canvas?: { readonly title: string; readonly placed: boolean };
    }
  | { readonly kind: "refused"; readonly title: string; readonly reason: string };
export type CaptureEvent = CaptureOutcome & { readonly workspaceId: string; readonly seq: number };

export interface CaptureQueueState {
  readonly status: "loading" | "ready" | "failed";
  readonly items: readonly QueuedCapture[];
  readonly lastEvent: CaptureEvent | null;
  /** The homes whose server has said, since this sign-in began here, that it takes photos. Others' photos wait. */
  readonly photoHomes: ReadonlySet<string>;
}

export interface CaptureQueue {
  state(): CaptureQueueState;
  subscribe(listener: () => void): () => void;
  /**
   * Resolves once the capture is kept and may send. The drafts it `replaces`, withheld or refused here, go in the
   * commit that first keeps it, so nothing ever holds both. When that commit's outcome is unknown, the new one stays
   * here to try again and still replaces them.
   */
  enqueue(
    input: CaptureDraft & {
      readonly requestId?: string;
      readonly replaces?: readonly string[];
      /** A JPEG as base64, kept in that same commit. */
      readonly photo?: string;
      /** The kept share it is made from (keptShares.ts), which goes in that same commit. */
      readonly share?: string;
    },
  ): Promise<QueuedCapture>;
  /** The signed-in account's capture's photo as base64, or null when it is gone. Rejects when it can't be read now. */
  readPhoto(requestId: string): Promise<string | null>;
  /** In the same commit it can put back the share it was made from, as the payload keptShares.ts keeps. */
  discard(
    requestId: string,
    back?: { readonly id: string; readonly payload: string },
  ): Promise<void>;
  signOutCount(): number | null;
  holdForSignOut(): Promise<void>;
  releaseSignOut(): void;
  /** `photoIds`: those whose server just said it takes photos. A saved list can't say, as the server may have changed. */
  workspaces(openableIds: readonly string[], photoIds: readonly string[]): void;
  wake(workspaceId?: string): void;
  follow(account: {
    state(): AccountState;
    subscribe(listener: () => void): () => void;
  }): () => void;
}

type CaptureReply =
  | { readonly ok: true; readonly path: string; readonly objectId: string }
  | { readonly ok: false; readonly reason: string };

const isTerminal = (error: unknown) =>
  error instanceof ServerError &&
  (error.status === 400 || error.status === 409 || error.status === 413);
const isNotFound = (error: unknown) => error instanceof ServerError && error.status === 404;
const isUncertain = (error: unknown) => error instanceof StoreError && error.kind === "uncertain";

function captureFields(draft: Pick<CaptureDraft, "title" | "body" | "url" | "kind">) {
  return {
    ...(draft.title?.trim() ? { title: draft.title.trim() } : {}),
    ...(draft.body?.trim() ? { body: draft.body } : {}),
    ...(draft.url?.trim() ? { url: draft.url.trim() } : {}),
    kind: draft.kind,
  };
}

export function captureRequestBody(
  draft: Pick<CaptureDraft, "title" | "body" | "url" | "kind">,
  requestId: string,
) {
  return { ...captureFields(draft), requestId };
}

export const captureTitle = (capture: Pick<QueuedCapture, "title" | "body" | "url" | "photo">) =>
  defaultInboxCaptureTitle({
    ...capture,
    ...(capture.photo && { fallback: workspaceWords.capturePhoto }),
  });

function readPhotoFields(value: unknown): QueuedPhoto | undefined {
  if (!isFields(value) || typeof value.chars !== "number" || typeof value.sha256 !== "string")
    return undefined;
  return { chars: value.chars, sha256: value.sha256 };
}

export const capturePayloadBytes = (
  draft: Pick<CaptureDraft, "title" | "body" | "url" | "kind">,
): number =>
  new TextEncoder().encode(JSON.stringify(captureRequestBody(draft, "0".repeat(36)))).byteLength;

function readReply(body: unknown): CaptureReply | null {
  const answer = okAnswer(body);
  const res = answer && isFields(answer.result) ? answer.result : null;
  if (!res || typeof res.ok !== "boolean") return null;
  if (res.ok)
    return text(res.path, 1024) && text(res.objectId, 256) && text(res.recordId, 64)
      ? { ok: true, path: res.path, objectId: res.objectId }
      : null;
  return text(res.refusal, 64) && text(res.reason, 512) ? { ok: false, reason: res.reason } : null;
}

function decodeRow(row: Row): QueuedCapture | null {
  if (
    typeof row.sequence !== "number" ||
    typeof row.origin !== "string" ||
    typeof row.account_id !== "string" ||
    typeof row.workspace_id !== "string" ||
    typeof row.request_id !== "string" ||
    typeof row.payload !== "string" ||
    (row.stage !== "withheld" && row.stage !== "queued" && row.stage !== "refused")
  )
    return null;
  try {
    const d = JSON.parse(row.payload) as Record<string, unknown>;
    const canvas = d.canvas === undefined ? undefined : CaptureCanvas.safeParse(d.canvas);
    // Details that can't be read match no photo, so the capture is refused rather than sent without it.
    const photo =
      d.photo === undefined && !row.has_photo
        ? undefined
        : (readPhotoFields(d.photo) ?? { chars: 0, sha256: "" });
    return {
      sequence: row.sequence,
      origin: row.origin,
      accountId: row.account_id,
      workspaceId: row.workspace_id,
      requestId: row.request_id,
      ...(typeof d.title === "string" && d.title ? { title: d.title } : {}),
      ...(typeof d.body === "string" ? { body: d.body } : {}),
      ...(typeof d.url === "string" && d.url ? { url: d.url } : {}),
      kind: d.kind === "link" ? "link" : "note",
      stage: canvas?.success === false ? "refused" : row.stage,
      reason:
        canvas?.success === false
          ? workspaceWords.captureCanvasLost
          : typeof row.reason === "string"
            ? row.reason
            : null,
      ...(canvas?.success && { canvas: canvas.data }),
      ...(photo && { photo }),
    };
  } catch {
    return null;
  }
}

type Statement = readonly [sql: string, params: readonly SqlValue[]];
/** Deletes one capture and its photo, only if they are the account's. */
const rowDeletes = (requestId: string, origin: string, accountId: string): Statement[] =>
  ["captures", "capture_photos"].map((table) => [
    `DELETE FROM ${table} WHERE request_id = ? AND origin = ? AND account_id = ?`,
    [requestId, origin, accountId],
  ]);

export function createCaptureQueue(options: {
  readonly store: KeptStore;
  readonly held?: () => boolean;
  readonly retryMs?: (failures: number, photo: boolean) => number;
  readonly onSaved?: (workspaceId: string, canvas?: CaptureCanvas) => void;
  /** SHA-256 of a string's UTF-8, in hex. The phone's native one is quicker over a whole photo. */
  readonly digest?: (text: string) => Promise<string>;
}): CaptureQueue {
  const { store, onSaved } = options;
  const held = options.held ?? (() => false);
  const digest = options.digest ?? sha256Hex;
  // A photo takes a person's data each time it is tried, so it is tried less often.
  const retryMs =
    options.retryMs ?? ((n, photo) => Math.min(1000 * 2 ** (n - 1), photo ? 15 * 60_000 : 60_000));

  let status: CaptureQueueState["status"] = "loading";
  let loading = false;
  let signingOut = false;
  let epoch = 0;
  let eventSeq = 0;
  let lastEvent: CaptureEvent | null = null;
  let session: SignIn | null = null;
  let lastAccount: { readonly origin: string; readonly userId: string } | null = null;
  let nudge = new AbortController();
  let snapshot: CaptureQueueState | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const items = new Map<string, QueuedCapture>();
  /** By lane: each home's text, and every photo. */
  const active = new Map<string, { readonly requestId: string; readonly abort: AbortController }>();
  const parked = new Set<string>();
  let photoHomes: ReadonlySet<string> = new Set();
  /** Failed tries of each capture this run, and the photos resting before another. */
  const failures = new Map<string, number>();
  const resting = new Set<string>();
  /** Captures the server has, whose rows are still to go. They are never sent or read again. */
  const saved = new Map<string, Extract<CaptureReply, { ok: true }>>();
  /** Being discarded, so they are never sent while their rows' delete waits its turn. */
  const discarding = new Map<string, Promise<void>>();
  const notified = new Set<string>();
  const listeners = new Set<() => void>();

  const scope = (origin: string, accountId: string, workspaceId: string) =>
    `${origin}\0${accountId}\0${workspaceId}`;
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const out = queue.then(run);
    queue = out.catch(() => undefined);
    return out;
  };
  const isHeld = () => signingOut || held();
  const sorted = () => [...items.values()].sort((a, b) => a.sequence - b.sequence);
  const changed = () => {
    snapshot = null;
    for (const fn of listeners) fn();
  };
  const emit = (event: CaptureOutcome & { readonly workspaceId: string }) => {
    lastEvent = { ...event, seq: ++eventSeq };
    changed();
  };
  /** Forgets a capture that has gone. */
  const settle = (requestId: string) => {
    items.delete(requestId);
    notified.delete(requestId);
    failures.delete(requestId);
    saved.delete(requestId);
  };
  const bumpNudge = () => {
    const prev = nudge;
    nudge = new AbortController();
    prev.abort();
  };
  const abortAll = () => {
    for (const entry of active.values()) entry.abort.abort();
    active.clear();
  };
  /** Runs them in one commit, from within a turn of `serial`. */
  const commit = async (at: number, statements: readonly Statement[]) => {
    if (epoch !== at || isHeld()) return false;
    await store.transaction(async (sql) => {
      if (epoch !== at || isHeld()) return;
      for (const [sqlText, params] of statements) await sql.run(sqlText, params);
    });
    return epoch === at && !isHeld();
  };
  const mutateDb = (at: number, ...statements: readonly Statement[]) =>
    serial(() => commit(at, statements));

  const readPersisted = async (at: number) => {
    if (epoch !== at || isHeld()) return false;
    const rows = await store.read(
      "SELECT sequence, origin, account_id, workspace_id, request_id, payload, stage, reason, EXISTS (SELECT 1 FROM capture_photos p WHERE p.request_id = captures.request_id AND p.origin = captures.origin AND p.account_id = captures.account_id) AS has_photo FROM captures ORDER BY sequence",
      [],
    );
    if (epoch !== at || isHeld()) return false;
    items.clear();
    for (const row of rows) {
      const decoded = decodeRow(row);
      if (decoded) items.set(decoded.requestId, decoded);
    }
    status = "ready";
    return true;
  };

  const load = () => {
    if (loading || status === "ready") return Promise.resolve();
    loading = true;
    const at = epoch;
    return serial(async () => {
      try {
        if (await readPersisted(at)) {
          changed();
          pump();
        }
      } catch {
        if (epoch === at) {
          status = "failed";
          changed();
        }
      } finally {
        loading = false;
      }
    });
  };

  function pump() {
    if (status !== "ready" || isHeld() || !session?.isCurrent()) return;
    const seen = new Set<string>(active.keys());
    for (const item of sorted()) {
      if (
        item.stage === "refused" ||
        item.stage === "withheld" ||
        item.origin !== session.origin ||
        item.accountId !== session.userId
      )
        continue;
      // A photo its home can't take yet leaves the lane to another home's.
      if (discarding.has(item.requestId)) continue;
      if (
        item.photo &&
        !saved.has(item.requestId) &&
        (resting.has(item.requestId) || !photoHomes.has(item.workspaceId))
      )
        continue;
      const lane = item.photo ? PHOTOS : item.workspaceId;
      if (seen.has(lane) || parked.has(scope(item.origin, item.accountId, item.workspaceId)))
        continue;
      seen.add(lane);
      void sendItem(item.requestId, lane, item.workspaceId, session);
    }
  }

  async function pause(ms: number, stop: AbortSignal) {
    if (stop.aborted) return;
    const wait = new AbortController();
    const end = () => wait.abort();
    const woken = nudge.signal;
    stop.addEventListener("abort", end);
    woken.addEventListener("abort", end);
    await sleep(ms, wait.signal).catch(() => undefined);
    stop.removeEventListener("abort", end);
    woken.removeEventListener("abort", end);
  }

  /** The photo's base64, or null when what kept.db holds isn't what was kept. Rejects when it can't be read now. */
  async function photoOf(item: QueuedCapture): Promise<string | null> {
    if (!item.photo) return null;
    // A replacement whose commit failed left the photo with the draft it was to replace.
    for (const requestId of [item.requestId, ...(item.replaces ?? [])]) {
      const [row] = await store.read(
        "SELECT bytes FROM capture_photos WHERE request_id = ? AND origin = ? AND account_id = ? AND workspace_id = ?",
        [requestId, item.origin, item.accountId, item.workspaceId],
      );
      const bytes = row?.bytes;
      if (
        typeof bytes === "string" &&
        bytes.length === item.photo.chars &&
        (await digest(bytes)) === item.photo.sha256
      )
        return bytes;
    }
    return null;
  }

  async function sendItem(requestId: string, lane: string, workspaceId: string, signIn: SignIn) {
    const abort = new AbortController();
    active.set(lane, { requestId, abort });
    const at = epoch;
    const live = () =>
      !abort.signal.aborted &&
      epoch === at &&
      !isHeld() &&
      session === signIn &&
      signIn.isCurrent();
    const failRefused = async (reason: string): Promise<boolean> => {
      const ok = await mutateDb(at, [
        "UPDATE captures SET stage = 'refused', reason = ? WHERE request_id = ?",
        [reason, requestId],
      ]).catch(() => false);
      if (!ok) return false;
      const cur = items.get(requestId);
      if (cur) {
        items.set(requestId, { ...cur, stage: "refused", reason });
        emit({ workspaceId, kind: "refused", title: captureTitle(cur), reason });
      }
      return true;
    };
    // Incoming already has the page. Never resend it or replay an uncertain Add just because placement failed.
    const finish = async (cur: QueuedCapture, page: { path: string; objectId: string }) => {
      const placed = cur.canvas
        ? await placeCapture(signIn, workspaceId, cur.canvas, requestId, page, abort.signal).catch(
            () => null,
          )
        : null;
      if (!live()) return;
      const deletes = rowDeletes(requestId, cur.origin, cur.accountId);
      for (let tries = 1; !(await mutateDb(at, ...deletes).catch(() => false)); tries += 1) {
        // The next sign-in to this account carries on from here.
        if (!live()) return;
        await pause(retryMs(tries, false), abort.signal);
      }
      settle(requestId);
      if (!live()) return changed();
      onSaved?.(cur.workspaceId, cur.canvas);
      emit({
        workspaceId,
        kind: "saved",
        title: captureTitle(cur),
        path: page.path,
        objectId: page.objectId,
        ...(cur.canvas && {
          canvas: { title: placed ?? cur.canvas.title, placed: placed !== null },
        }),
      });
    };
    /** Waits before another try. False for a photo, which rests without the lane, so another can go meanwhile. */
    const again = async (): Promise<boolean> => {
      const failed = (failures.get(requestId) ?? 0) + 1;
      failures.set(requestId, failed);
      const photo = lane === PHOTOS;
      const wait = pause(retryMs(failed, photo), abort.signal);
      if (!photo) return wait.then(() => true);
      resting.add(requestId);
      void wait.then(() => {
        resting.delete(requestId);
        pump();
      });
      return false;
    };
    try {
      while (live()) {
        const cur = items.get(requestId);
        if (!cur || cur.stage === "refused" || cur.stage === "withheld") return;
        const kept = saved.get(requestId);
        if (kept) return await finish(cur, kept);
        if (cur.photo && !photoHomes.has(workspaceId)) return;
        items.set(requestId, { ...cur, stage: "sending" });
        changed();
        let reply: CaptureReply;
        try {
          const photo = await photoOf(cur);
          // Its home's server can say meanwhile that it no longer takes photos.
          if (!live() || discarding.has(requestId)) return;
          if (cur.photo && !photoHomes.has(workspaceId)) return;
          // It is never sent as its text alone.
          if (cur.photo && photo === null) {
            if ((await failRefused(workspaceWords.capturePhotoLost)) || !(await again())) return;
            continue;
          }
          reply = await signIn.client.send(
            "POST",
            `/sync/${segment(cur.workspaceId)}/ops/${photo ? "captureInboxPhoto" : "captureInboxItem"}`,
            readReply,
            {
              ...captureRequestBody(cur, cur.requestId),
              ...(photo && { photo: { bytesBase64: photo } }),
            },
            { signal: abort.signal, timeoutMs: photo ? PHOTO_TIMEOUT_MS : FILE_WRITE_TIMEOUT_MS },
          );
        } catch (error) {
          if (!live()) return;
          if (isTerminal(error)) {
            const reason =
              cur.photo && error instanceof ServerError && error.status === 413
                ? workspaceWords.capturePhotoOverServerLimit
                : error instanceof Error
                  ? error.message
                  : "Could not send.";
            if ((await failRefused(reason)) || !(await again())) return;
            continue;
          }
          const reset = items.get(requestId);
          if (reset?.stage === "sending") {
            items.set(requestId, { ...reset, stage: "queued" });
            if (notified.has(requestId)) changed();
            else {
              notified.add(requestId);
              emit({ workspaceId, kind: "queued", canvasTitle: cur.canvas?.title });
            }
          }
          if (isNotFound(error)) {
            parked.add(scope(cur.origin, cur.accountId, cur.workspaceId));
            return;
          }
          if (!(await again())) return;
          continue;
        }
        if (!live()) return;
        if (!reply.ok) {
          if ((await failRefused(reply.reason)) || !(await again())) return;
          continue;
        }
        saved.set(requestId, reply);
        return await finish(cur, reply);
      }
    } finally {
      const cur = items.get(requestId);
      if (cur?.stage === "sending") {
        items.set(requestId, { ...cur, stage: "queued" });
        changed();
      }
      if (active.get(lane)?.abort === abort) active.delete(lane);
      pump();
    }
  }

  const wake = (workspaceId?: string) => {
    if (workspaceId && session) parked.delete(scope(session.origin, session.userId, workspaceId));
    bumpNudge();
    if (status === "failed") void load();
    else pump();
  };

  return {
    state: () => (snapshot ??= { status, items: sorted(), lastEvent, photoHomes }),
    subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    enqueue(input) {
      const signIn = session;
      const at = epoch;
      if (!signIn?.isCurrent() || isHeld())
        return Promise.reject(new Error("Capture queue is unavailable."));
      const requestId = input.requestId ?? newFileRequestId();
      const fields = { ...captureFields(input), ...(input.canvas && { canvas: input.canvas }) };
      const { photo } = input;
      // The JPEG signature, in base64.
      if (photo !== undefined && (!photo.startsWith("/9j/") || !photoFits(photo)))
        return Promise.reject(new Error("The photo isn't a JPEG within Incoming's limit."));
      return serial(async () => {
        const kept = photo && { chars: photo.length, sha256: await digest(photo) };
        const payload = JSON.stringify({ ...fields, ...(kept && { photo: kept }) });
        if (epoch !== at || isHeld() || !signIn.isCurrent())
          throw new Error("Capture queue is unavailable.");
        if (status !== "ready") {
          const loaded = await readPersisted(at);
          if (!loaded) throw new Error("Capture queue is unavailable.");
        }
        const earlier = items.get(requestId);
        let seq = earlier?.sequence ?? -1;
        // Only a draft withheld for this same account and workspace is replaced. An uncertain commit can leave one
        // queued on disk that this run withholds, and so never sent.
        const unsent = earlier?.stage === "withheld" ? 1 : 0;
        const replaced = [
          ...new Set([...(input.replaces ?? []), ...(earlier?.replaces ?? [])]),
        ].filter((id) => {
          const item = items.get(id);
          if (id === requestId) return false;
          return (
            !item ||
            ((item.stage === "withheld" || item.stage === "refused") &&
              item.origin === signIn.origin &&
              item.accountId === signIn.userId)
          );
        });
        const share = input.share ?? earlier?.share;
        const forget = () => {
          for (const id of replaced) settle(id);
        };
        const placeholder = (sequence: number): QueuedCapture => ({
          sequence,
          origin: signIn.origin,
          accountId: signIn.userId,
          workspaceId: input.workspaceId,
          requestId,
          ...fields,
          ...(kept && { photo: kept }),
          stage: "withheld",
          reason: null,
        });
        try {
          seq = await store.transaction(async (sql) => {
            if (epoch !== at || isHeld()) throw new Error("Capture queue is unavailable.");
            const known =
              (await sql.all("SELECT 1 FROM captures WHERE request_id = ?", [requestId])).length >
              0;
            await sql.run(
              "INSERT INTO captures (origin, account_id, workspace_id, request_id, payload, stage, reason) VALUES (?, ?, ?, ?, ?, 'withheld', NULL) ON CONFLICT(request_id) DO UPDATE SET payload = excluded.payload, stage = 'withheld', reason = NULL WHERE (captures.stage = 'withheld' OR ?) AND captures.origin = excluded.origin AND captures.account_id = excluded.account_id AND captures.workspace_id = excluded.workspace_id",
              [signIn.origin, signIn.userId, input.workspaceId, requestId, payload, unsent],
            );
            // Any other row keeps what it holds.
            const [row] = await sql.all(
              "SELECT sequence FROM captures WHERE request_id = ? AND stage = 'withheld' AND origin = ? AND account_id = ? AND workspace_id = ? AND payload = ?",
              [requestId, signIn.origin, signIn.userId, input.workspaceId, payload],
            );
            if (typeof row?.sequence !== "number")
              throw new Error("Another capture has this request ID.");
            if (share !== undefined) {
              const owned = [share, signIn.origin, signIn.userId];
              const found = await sql.all(
                "SELECT id FROM shares WHERE id = ? AND origin = ? AND account_id = ?",
                owned,
              );
              // A second capture can't be made from a share the first one took. A try again finds its own row.
              if (found.length === 0 && !known) throw new Error("This share was already added.");
              await sql.run(
                "DELETE FROM shares WHERE id = ? AND origin = ? AND account_id = ?",
                owned,
              );
            }
            // One this run withholds can still be queued on disk, where a relaunch would send it beside this one.
            for (const id of replaced)
              for (const [sqlText, params] of rowDeletes(id, signIn.origin, signIn.userId))
                await sql.run(sqlText, params);
            await sql.run(
              "DELETE FROM capture_photos WHERE request_id = ? AND origin = ? AND account_id = ?",
              [requestId, signIn.origin, signIn.userId],
            );
            if (photo)
              await sql.run(
                "INSERT INTO capture_photos (request_id, origin, account_id, workspace_id, bytes) VALUES (?, ?, ?, ?, ?)",
                [requestId, signIn.origin, signIn.userId, input.workspaceId, photo],
              );
            return row.sequence;
          });
        } catch (error) {
          if (isUncertain(error) && epoch === at && !isHeld()) {
            items.set(requestId, {
              ...placeholder(seq),
              replaces: replaced,
              ...(share === undefined ? {} : { share }),
            });
            forget();
            changed();
          }
          throw error;
        }
        forget();
        try {
          await store.transaction(async (sql) => {
            if (epoch !== at || isHeld()) throw new Error("Capture queue is unavailable.");
            await sql.run("UPDATE captures SET stage = 'queued' WHERE request_id = ?", [requestId]);
          });
        } catch (error) {
          const persisted = isUncertain(error)
            ? await store
                .read("SELECT stage FROM captures WHERE request_id = ?", [requestId])
                .then((rows) => rows[0]?.stage)
                .catch(() => null)
            : null;
          if (persisted !== "queued") {
            if (epoch === at && !isHeld()) {
              // Its row has gone, but a Discard that puts it back and reports a failure can leave one.
              items.set(requestId, {
                ...placeholder(seq),
                ...(share === undefined ? {} : { share }),
              });
              changed();
            }
            throw error;
          }
        }
        const item: QueuedCapture = { ...placeholder(seq), stage: "queued" };
        if (epoch === at && !isHeld()) {
          parked.delete(scope(signIn.origin, signIn.userId, input.workspaceId));
          items.set(requestId, item);
          // Nothing tries to send it yet, so nothing else says it waits.
          if (photo && !photoHomes.has(input.workspaceId)) {
            notified.add(requestId);
            emit({
              workspaceId: input.workspaceId,
              kind: "queued",
              forPhotos: true,
              canvasTitle: item.canvas?.title,
            });
          } else changed();
          pump();
        }
        return item;
      });
    },
    async readPhoto(requestId) {
      const item = items.get(requestId);
      const signIn = session;
      if (!item || item.origin !== signIn?.origin || item.accountId !== signIn.userId) return null;
      const photo = await photoOf(item);
      if (session !== signIn || !signIn.isCurrent() || isHeld())
        throw new Error("The sign-in ended.");
      return photo;
    },
    discard(requestId, back) {
      const at = epoch;
      const item = items.get(requestId);
      // Only the signed-in account's: another's row stays, whoever asks.
      if (!item || item.origin !== session?.origin || item.accountId !== session.userId)
        return Promise.resolve();
      const under = discarding.get(requestId);
      // One made from a share can be asked for again with another end for the share, so each runs and the last one holds.
      if (under && item.share === undefined && !back) return under;
      for (const entry of active.values()) if (entry.requestId === requestId) entry.abort.abort();
      const ids = [requestId, ...(item.replaces ?? [])];
      // Withheld on disk first, so when the delete fails a relaunch doesn't send what the person meant gone. One this
      // run withholds can still be queued there. Both in one turn, so an edit added meanwhile is kept after them.
      const run = serial(async () => {
        const safe = await commit(
          at,
          ids.map((id) => [
            "UPDATE captures SET stage = 'withheld', reason = ? WHERE request_id = ? AND origin = ? AND account_id = ?",
            [workspaceWords.captureCouldntDiscard, id, item.origin, item.accountId],
          ]),
        ).catch(() => false);
        try {
          const deletes = ids.flatMap((id) => rowDeletes(id, item.origin, item.accountId));
          if (item.share !== undefined)
            deletes.push([
              "DELETE FROM shares WHERE origin = ? AND account_id = ? AND id = ?",
              [item.origin, item.accountId, item.share],
            ]);
          if (back)
            deletes.push([
              "INSERT INTO shares (id, origin, account_id, payload) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
              [back.id, item.origin, item.accountId, back.payload],
            ]);
          if (!(await commit(at, deletes))) return;
        } catch (error) {
          const left = items.get(requestId);
          if (epoch === at && left) {
            const reason = safe
              ? workspaceWords.captureCouldntDiscard
              : workspaceWords.captureMayStillSend;
            items.set(requestId, { ...left, stage: "withheld", reason });
            changed();
          }
          throw error;
        }
        settle(requestId);
        changed();
      }).finally(() => {
        if (discarding.get(requestId) === run) discarding.delete(requestId);
        pump();
      });
      discarding.set(requestId, run);
      return run;
    },
    signOutCount() {
      if (status !== "ready") return null;
      const acct = session ?? lastAccount;
      if (!acct) return 0;
      let count = 0;
      for (const item of items.values())
        if (item.origin === acct.origin && item.accountId === acct.userId) count += 1;
      return count;
    },
    async holdForSignOut() {
      signingOut = true;
      epoch += 1;
      status = "loading";
      abortAll();
      parked.clear();
      bumpNudge();
      items.clear();
      for (const each of [notified, failures, resting, saved, discarding]) each.clear();
      changed();
      await queue;
    },
    releaseSignOut() {
      signingOut = false;
      if (!isHeld() && session?.isCurrent()) void load();
    },
    workspaces(openableIds, photoIds) {
      if (!session) return;
      let unparked = false;
      if (photoIds.length !== photoHomes.size || photoIds.some((id) => !photoHomes.has(id))) {
        photoHomes = new Set(photoIds);
        unparked = true;
        changed();
      }
      for (const id of openableIds)
        if (parked.delete(scope(session.origin, session.userId, id))) unparked = true;
      if (unparked) pump();
    },
    wake,
    follow(account) {
      const sync = () => {
        const cur = account.state();
        const next = cur.status === "signed-in" ? cur.signIn : null;
        if (next === session) return;
        // A change of account can replace a session directly, even while a canvas read is in flight.
        abortAll();
        session = next;
        photoHomes = new Set();
        changed();
        if (!next) return;
        lastAccount = { origin: next.origin, userId: next.userId };
        if (status === "loading" || status === "failed") void load();
        else wake();
      };
      void load();
      sync();
      const unsub = account.subscribe(sync);
      return () => {
        session = null;
        unsub();
        abortAll();
      };
    },
  };
}
