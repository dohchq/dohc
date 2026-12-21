import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types as nodeTypes } from "node:util";
import type { OrderedLiveUpdateCutPolicy } from "@dohc/ydoc-projection/live-journal-validation";
import type {
  OwnerOutboxAdmission,
  CapacityLiveAdmissionValidator,
} from "./ownerOutboxDelivery.js";
import type {
  OrdinaryActivationValidation,
  OrdinaryActivationValidator,
  OrdinaryActivationWork,
} from "./storage/ordinaryActivationValidation.js";
import type { SeedClients } from "@dohc/workspace-engine-client";
import type { LiveJournalValidation } from "./storage/types.js";
import { WORKER_LIVE_VALIDATION_POLICY } from "@dohc/ydoc-projection/live-journal-validation";
import { childStderrLog, serverLogClass } from "./serverLogWords.js";

export type SettlementNormalizationInput = {
  document: import("@dohc/live-session-contract").LiveDocumentKey;
  currentPath: string;
  checkpoint: Uint8Array;
};
export type SettlementNormalizationResult =
  | {
      kind: "accepted";
      evidence: {
        stateUpdateSha256: string;
        projectedMarkdownSha256: string;
        projectedMarkdownByteLength: number;
      };
    }
  | {
      kind: "refused";
      reason:
        | "invalid-input"
        | "invalid-update"
        | "invalid-schema"
        | "projection-mutated"
        | "capacity-refused";
      source: "call" | "registration-input";
    };
export type LiveValidationWork = { policy: OrderedLiveUpdateCutPolicy } & (
  | {
      kind: "journal";
      input: Parameters<OwnerOutboxAdmission["validate"]>[0];
      /** Checked with no replay of an earlier check, after any the child keeps is let go. */
      fresh?: boolean;
    }
  | { kind: "settlement"; input: SettlementNormalizationInput }
  | { kind: "activation"; input: OrdinaryActivationWork }
  | { kind: "seed"; input: { markdown: string; clients: SeedClients } }
);
type SeedBuild = { kind: "seed"; update: Uint8Array } | { kind: "seed-does-not-fit" };
/**
 * What the worker adds to a journal verdict: its own time, whether a kept replay answered the
 * check, and whether it keeps one now.
 */
type WorkerTiming = {
  replayMs?: number;
  projectionMs?: number;
  workerMs: number;
  resumed?: boolean;
  holds?: boolean;
};
type CapacityRetry = {
  kind: "retry";
  reason: "admission-unavailable";
  waitForCapacity(signal?: AbortSignal): Promise<void>;
};
type Slot = {
  child: ChildProcess;
  busy: boolean;
  auxiliary: boolean;
  /** The note whose replay the child said it keeps, if it keeps one. */
  journal?: string;
  heapExhausted: boolean;
  exited: Promise<void>;
  /** Settles once the child has started and can read work. */
  ready: Promise<void>;
};
/** The validator threw instead of judging the edit, so the edit is tried again. */
export class LiveValidatorFailure extends Error {
  constructor(readonly errorClass: string) {
    super(`Live validation failed with ${errorClass}.`);
    this.name = "LiveValidatorFailure";
  }
}
const MAX_LOGGED_VALIDATOR_FAILURES = 1024;
/**
 * How long one edit or settlement check may run once its child can read it, several times the
 * slowest ordinary note. A busy host can slow an ordinary check, so an edit's or settlement's
 * first overrun is tried again, and only a second one started within the retry window refuses
 * it as too large. Activation checks a whole note, so it has no limit.
 */
export const LIVE_CHECK_TIME_LIMIT_MS = 10_000;
const LIVE_CHECK_RETRY_WINDOW_MS = 5 * 60_000;
/**
 * One edit or settlement: its note, and the edit's own bytes or the settled state. Other edits
 * accepted between two tries change the journal before an edit, not the edit.
 */
function checkedInput(work: Extract<LiveValidationWork, { kind: "journal" | "settlement" }>) {
  const { document } = work.input;
  return JSON.stringify([
    work.kind,
    document.workspaceId,
    document.mainVersionId,
    document.objectId,
    document.lineageClaimId,
    createHash("sha256")
      .update(work.kind === "journal" ? work.input.candidate : work.input.checkpoint)
      .digest("hex"),
  ]);
}
/** Names each validator failure once per document, candidate edit and error class. */
export function createValidatorFailureLog(
  log: (message: string) => void = (message) => console.error(message),
) {
  const logged = new Set<string>();
  return (
    document: import("@dohc/live-session-contract").LiveDocumentKey,
    candidate: Uint8Array,
    errorClass: string,
  ) => {
    const key = JSON.stringify([
      document.workspaceId,
      document.mainVersionId,
      document.objectId,
      document.lineageClaimId,
      createHash("sha256").update(candidate).digest("hex"),
      errorClass,
    ]);
    if (logged.has(key)) return;
    if (logged.size >= MAX_LOGGED_VALIDATOR_FAILURES) logged.delete(logged.values().next().value!);
    logged.add(key);
    log(
      `[sync-relay] live validation failed with ${errorClass} for document ${document.objectId}; the edit waits and is tried again.`,
    );
  };
}
/**
 * Two process-wide validation slots, with no retained waiting inputs. Each job
 * runs in a child process: a V8 heap-limit abort or a check past its time limit ends that child, not the relay.
 * Activation holds at most one slot, so live edits always keep the other.
 */
export function createLiveValidationExecutor(
  heapLimitMb = 512,
  logValidatorFailure = createValidatorFailureLog(),
  checkTimeLimitMs = LIVE_CHECK_TIME_LIMIT_MS,
) {
  const slots = new Set<Slot>();
  const waiters = new Set<() => void>();
  /** How many journal checks a kept replay answered, and how many ran out of memory beside one. */
  const stats = { resumed: 0, ranOut: 0 };
  // When each edit last ran out of memory beside a kept replay.
  const ranOut = new Map<string, number>();
  // When each checked input last ran out of time.
  const overran = new Map<string, number>();
  let closed = false;
  const hasCapacity = (auxiliary = false) =>
    !closed &&
    (!auxiliary || ![...slots].some((slot) => slot.auxiliary)) &&
    (slots.size < 2 || [...slots].some((slot) => !slot.busy));
  const notify = () => {
    for (const wake of [...waiters]) wake();
  };
  function waitForCapacity(signal?: AbortSignal, auxiliary = false): Promise<void> {
    signal?.throwIfAborted();
    if (closed) return Promise.reject(new Error("Live validation closed."));
    if (hasCapacity(auxiliary)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const dispose = () => {
        waiters.delete(wake);
        signal?.removeEventListener("abort", abort);
      };
      // A slot another kind of work may not take leaves this waiter waiting.
      const wake = () => {
        if (!closed && !hasCapacity(auxiliary)) return;
        dispose();
        if (closed) reject(new Error("Live validation closed."));
        else resolve();
      };
      const abort = () => {
        dispose();
        reject(signal!.reason);
      };
      waiters.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  // An idle child must not keep the relay's event loop alive.
  const hold = (slot: Slot, held: boolean) => {
    for (const handle of [slot.child, slot.child.channel, slot.child.stderr as Socket | null])
      if (held) handle?.ref();
      else handle?.unref();
  };
  // A fork refused before it started has no process to signal.
  const kill = (slot: Slot) => {
    if (slot.child.pid !== undefined) slot.child.kill("SIGKILL");
  };
  function spawn() {
    const source = import.meta.url.endsWith(".ts");
    const child = fork(
      fileURLToPath(
        new URL(
          source ? "./liveValidationWorker.ts" : "./liveValidationWorker.js",
          import.meta.url,
        ),
      ),
      [],
      {
        execArgv: [
          ...(source
            ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href]
            : []),
          `--max-old-space-size=${heapLimitMb}`,
          // A worker thread's default 4 MiB stack, less Node's 192 KiB guard.
          "--stack-size=3904",
        ],
        serialization: "advanced",
        stdio: ["ignore", "inherit", "pipe", "ipc"],
      },
    );
    let exit: () => void = () => {};
    const exited = new Promise<void>((resolve) => (exit = resolve));
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => (started = resolve));
    const slot: Slot = {
      child,
      busy: false,
      auxiliary: false,
      heapExhausted: false,
      exited,
      ready,
    };
    // The child's first message says it is ready.
    child.once("message", () => started());
    slots.add(slot);
    const release = () => {
      slots.delete(slot);
      exit();
      notify();
    };
    // Listen before touching stdio: a fork refused with EMFILE has none, then errors and closes.
    // A failed child must not crash the relay. A fork refused with EAGAIN has unopened pipes and may never close.
    child.on("error", () => {
      if (child.pid !== undefined) return;
      if (child.connected) child.disconnect();
      release();
    });
    // `close` follows the exit and the end of stderr, so its verdict is complete.
    child.once("close", release);
    let carry = "";
    const forward = childStderrLog("[live-validation]");
    // Reading a refused fork's unopened stderr fails; that must not crash the relay.
    child.stderr?.on("error", () => {});
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text: string) => {
      forward(text);
      const seen = carry + text;
      if (/Reached heap limit|JavaScript heap out of memory/.test(seen)) slot.heapExhausted = true;
      carry = seen.slice(-32);
    });
    hold(slot, false);
    return slot;
  }
  /** The note a journal check is of, or undefined for other work and for a malformed check. */
  function journalOf(work: LiveValidationWork): string | undefined {
    if (work.kind !== "journal") return undefined;
    const document = work.input?.document;
    return document
      ? JSON.stringify([
          document.workspaceId,
          document.mainVersionId,
          document.objectId,
          document.lineageClaimId,
        ])
      : undefined;
  }
  /**
   * An idle child for the work, or a new one, or none. A journal check goes to the child that
   * keeps its note's replay. Any work goes to a child that keeps no replay, or to a new child,
   * before it costs another note its replay. Work that needs a child with no replay, `clean`,
   * takes no other.
   */
  function idleSlot(journal: string | undefined, clean: boolean): Slot | undefined {
    const idle = [...slots].filter((slot) => !slot.busy);
    return (
      (journal === undefined ? undefined : idle.find((slot) => slot.journal === journal)) ??
      idle.find((slot) => slot.journal === undefined) ??
      (slots.size < 2 ? spawn() : clean ? undefined : idle[0])
    );
  }
  async function submit<Result>(
    work: LiveValidationWork,
    tooLarge: Result,
    signal?: AbortSignal,
  ): Promise<Result | CapacityRetry> {
    signal?.throwIfAborted();
    if (closed) throw new Error("Live validation closed.");
    const auxiliary = work.kind === "activation" || work.kind === "seed";
    const journal = journalOf(work);
    // The edit a journal check is of, read before the check is sent: its caller may change the
    // bytes while it waits for the answer. Bytes made in another realm are bytes all the same.
    const edit =
      work.kind === "journal" &&
      journal !== undefined &&
      nodeTypes.isUint8Array(work.input.candidate)
        ? checkedInput(work)
        : undefined;
    // An edit not tried again within the retry window is forgotten.
    const now = performance.now();
    for (const [input, at] of ranOut)
      if (now - at >= LIVE_CHECK_RETRY_WINDOW_MS) ranOut.delete(input);
    // A check of an edit that ran out of memory beside a kept replay is made with none, by a
    // child that keeps none.
    const fresh = edit !== undefined && ranOut.has(edit);
    const slot =
      auxiliary && [...slots].some((slot) => slot.auxiliary)
        ? undefined
        : idleSlot(fresh ? undefined : journal, fresh);
    const kept = fresh && !slot ? [...slots].find((slot) => !slot.busy) : undefined;
    if (kept) {
      // Every idle child keeps a replay and there is room for no other. One is ended, and the
      // check is asked again once it is gone, of the bytes its caller holds then.
      kept.busy = true;
      hold(kept, true);
      kill(kept);
      await kept.exited;
      return submit(work, tooLarge, signal);
    }
    if (!slot)
      return {
        kind: "retry",
        reason: "admission-unavailable",
        waitForCapacity: (signal?: AbortSignal) => waitForCapacity(signal, auxiliary),
      };
    slot.busy = true;
    slot.auxiliary = auxiliary;
    // Whether the child kept a replay, of any note, when it was handed this work.
    const besideReplay = slot.journal !== undefined;
    // It lets go of a replay it does not begin from, and its answer says what it keeps then.
    slot.journal = undefined;
    hold(slot, true);
    const startedAt = performance.now();
    const timed = work.kind === "journal" || work.kind === "settlement" ? work : undefined;
    return new Promise<Result>((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        if (done) return false;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        slot.child.off("message", complete);
        slot.child.off("error", fail);
        slot.child.off("close", ended);
        return true;
      };
      const fail = (error: unknown) => {
        if (!settle()) return;
        // The slot stays busy until the child has exited.
        kill(slot);
        reject(error);
      };
      const abort = () => fail(signal!.reason);
      // A retried input that overruns again is refused as too large, as a heap-limit abort is.
      const overrun = (input: string) => {
        if (!settle()) return;
        kill(slot);
        const last = overran.get(input);
        // A check that started before the last overrun ran beside it, so it leaves that mark in place.
        if (last !== undefined && startedAt < last)
          return reject(new LiveValidatorFailure("LiveCheckOverrun"));
        overran.delete(input);
        if (last !== undefined && startedAt - last < LIVE_CHECK_RETRY_WINDOW_MS)
          return resolve(tooLarge);
        if (overran.size >= MAX_LOGGED_VALIDATOR_FAILURES)
          overran.delete(overran.keys().next().value!);
        overran.set(input, performance.now());
        reject(new LiveValidatorFailure("LiveCheckOverrun"));
      };
      const ended = (code: number | null, exitSignal: NodeJS.Signals | null) => {
        if (!settle()) return;
        // Node exits 134 on Windows where POSIX reports SIGABRT.
        if (!((code === 134 || exitSignal === "SIGABRT") && slot.heapExhausted))
          return reject(new Error("Live validation worker exited."));
        // A journal check that ran out beside a kept replay is no verdict on the edit. It
        // fails as the validator failing does, so the edit is tried again, and that check is
        // made with no replay by a child that keeps none, as every check was before one was
        // kept. Only that one running out too refuses the edit as too large.
        if (edit !== undefined && besideReplay) {
          if (ranOut.size >= MAX_LOGGED_VALIDATOR_FAILURES)
            ranOut.delete(ranOut.keys().next().value!);
          ranOut.set(edit, performance.now());
          stats.ranOut += 1;
          return reject(new LiveValidatorFailure("LiveCheckRanOutBesideReplay"));
        }
        if (fresh) ranOut.delete(edit!);
        resolve(tooLarge);
      };
      const complete = (value: unknown) => {
        if ((value as { kind?: unknown }).kind === "ready") return;
        if (!settle()) return;
        slot.busy = false;
        slot.auxiliary = false;
        if ((value as { timing?: WorkerTiming }).timing?.holds === true) slot.journal = journal;
        if (fresh) ranOut.delete(edit!);
        // A result that arrives after `close` began must not release its hold.
        if (!closed) hold(slot, false);
        const failed = value as { kind?: unknown; errorClass?: unknown };
        if (failed.kind === "failed")
          reject(new LiveValidatorFailure(serverLogClass(failed.errorClass)));
        else resolve(value as Result);
        notify();
      };
      slot.child.on("message", complete);
      slot.child.once("error", fail);
      slot.child.once("close", ended);
      signal?.addEventListener("abort", abort, { once: true });
      // A refused fork has no channel; its `error` event fails the job.
      if (slot.child.pid === undefined) return;
      // Advanced serialization copies typed arrays; never detach storage or caller buffers.
      try {
        slot.child.send(fresh ? { ...work, fresh: true } : work, (error) => {
          if (error) fail(error);
        });
      } catch (error) {
        fail(error);
      }
      // A malformed input still reaches the child, which fails it.
      if (timed?.input?.document || work.kind === "seed")
        void slot.ready.then(() => {
          if (done) return;
          timer = setTimeout(() => {
            if (timed) overrun(checkedInput(timed));
            else fail(new LiveValidatorFailure("SeedBuildOverrun"));
          }, checkTimeLimitMs);
          // The busy child keeps the relay alive; the timer need not.
          timer.unref();
        });
    });
  }
  function validator(policy: OrderedLiveUpdateCutPolicy): CapacityLiveAdmissionValidator {
    const ownedPolicy = Object.freeze({ ...policy });
    const validate: OwnerOutboxAdmission["validate"] = (input, signal, timing) => {
      const sentAt = performance.now();
      return submit<LiveJournalValidation & { timing?: WorkerTiming }>(
        { kind: "journal", policy: ownedPolicy, input },
        { kind: "refused", reason: "capacity-refused", source: "final" },
        signal,
      ).then(
        (answer) => {
          if (answer.kind === "retry" || !("timing" in answer)) return answer;
          const { timing: steps, ...verdict } = answer;
          if (steps?.resumed) stats.resumed += 1;
          if (timing && steps) {
            const replayMs = steps.replayMs ?? 0,
              projectionMs = steps.projectionMs ?? 0;
            timing.hopMs += performance.now() - sentAt - steps.workerMs;
            timing.replayMs += replayMs;
            timing.projectionMs += projectionMs;
            timing.workerOtherMs += steps.workerMs - replayMs - projectionMs;
          }
          return verdict as LiveJournalValidation;
        },
        (error: unknown) => {
          if (error instanceof LiveValidatorFailure)
            logValidatorFailure(input.document, input.candidate, error.errorClass);
          throw error;
        },
      );
    };
    return Object.assign(validate, { waitForCapacity, hasCapacity });
  }
  /**
   * Activation does not wait for a slot. A pass checks `hasCapacity` before it captures; a slot taken since answers `retry`.
   * `waitForCapacity` settles once a slot may be free, so the host can run the pass that captures again.
   */
  function ordinaryActivation(policy: OrderedLiveUpdateCutPolicy): OrdinaryActivationValidator {
    const ownedPolicy = Object.freeze({ ...policy });
    return Object.assign(
      (input: OrdinaryActivationWork, signal?: AbortSignal) =>
        submit<OrdinaryActivationValidation>(
          { kind: "activation", policy: ownedPolicy, input },
          { kind: "capacity-refused" },
          signal,
        ),
      {
        hasCapacity: () => hasCapacity(true),
        waitForCapacity: (signal?: AbortSignal) => waitForCapacity(signal, true),
      },
    );
  }
  async function close() {
    closed = true;
    notify();
    await Promise.all(
      [...slots].map((slot) => {
        // Keep the relay alive until each child has closed.
        hold(slot, true);
        kill(slot);
        return slot.exited;
      }),
    );
  }
  return {
    validator,
    /** For a test. */
    stats,
    ordinaryActivation,
    buildSeed(markdown: string, clients: SeedClients, signal: AbortSignal) {
      return submit<SeedBuild>(
        { kind: "seed", policy: WORKER_LIVE_VALIDATION_POLICY, input: { markdown, clients } },
        { kind: "seed-does-not-fit" },
        signal,
      );
    },
    async normalizeSettlement(input: SettlementNormalizationInput, signal?: AbortSignal) {
      return submit<SettlementNormalizationResult>(
        { kind: "settlement", policy: WORKER_LIVE_VALIDATION_POLICY, input },
        { kind: "refused", reason: "capacity-refused", source: "registration-input" },
        signal,
      );
    },
    close,
  };
}
export const liveValidation = createLiveValidationExecutor();
