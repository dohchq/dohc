import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type { RelayLogChange } from "./relayLogWait";

// The engine's wait on the relay for a change past the cursor its last pull
// reached. One read runs at a time. A new cursor aborts the current read at
// once, and the next read starts only after that one has ended, so a read that
// ignores its signal never overlaps its successor or outlives stop().
export function startRelayWatch(input: {
  wait: (since: number, signal: AbortSignal, known?: number) => Promise<RelayLogChange>;
  // The rows this device appended past the cursor, so its own uploads do not
  // count as a change. `recheck` asks the relay at once, with the count as it
  // stands, at a moment no upload of this device runs.
  ownAppends?: {
    known(): number;
    recheck(since: number, signal: AbortSignal): Promise<RelayLogChange>;
  };
  initialDelayMs: number;
  maxDelayMs: number;
  // The longest wait after a read that failed with this error.
  longestAfter: (error: unknown) => number;
  // The log moved past `since`. The watch waits for the next cursor.
  changed: (since: number) => void;
  // A read failed. The watch backs off and reads again, unless this stops it.
  failed: (error: unknown) => void;
  watched: (value: boolean) => void;
}) {
  const lifetime = new AbortController();
  // `probe` reads the cursor the watch already waits past once more, now.
  let next: { since: number; why: "moved" | "stuck" | "probe" } | undefined;
  let watching: number | undefined;
  // The last read failed, and no read has succeeded since.
  let failing = false;
  let read: AbortController | undefined;
  let wake: (() => void) | undefined;
  let watched = false;
  const reportWatch = (value: boolean) => {
    if (watched === value) return;
    watched = value;
    input.watched(value);
  };

  // Resumes when a new cursor arrives, or after `delayMs`.
  const untilNext = (delayMs?: number) =>
    Effect.callback<void>((resume) => {
      if (next !== undefined) return resume(Effect.void);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        clearTimeout(timer);
        wake = undefined;
      };
      wake = () => {
        settle();
        resume(Effect.void);
      };
      if (delayMs !== undefined) timer = setTimeout(wake, delayMs);
      return Effect.sync(settle);
    });

  // One read the watch waits for. Undefined when a new cursor or stop() replaced it.
  const readOnce = (run: (signal: AbortSignal) => Promise<RelayLogChange>) =>
    Effect.gen(function* () {
      const controller = new AbortController();
      read = controller;
      // Abort only asks the read to end; the worker still waits for it.
      const result = yield* Effect.uninterruptible(
        Effect.exit(
          Effect.tryPromise({
            try: () => run(controller.signal),
            catch: (error) => error,
          }),
        ),
      );
      read = undefined;
      return controller.signal.aborted ? undefined : result;
    });

  const finished = Effect.runPromiseExit(
    Effect.gen(function* () {
      let since: number | undefined;
      let backoff = false;
      let delayMs = input.initialDelayMs;
      let failure: unknown;
      // When the current backoff ends. A probe that fails before then says
      // nothing new about the outage, so the read it displaced stays where it
      // was and the delay does not grow. A probe that ends later took that
      // read's place. An outage then costs at most one read for each probe.
      let dueAtMs: number | undefined;
      const answered = () => {
        failing = false;
        delayMs = input.initialDelayMs;
        dueAtMs = undefined;
      };
      while (!lifetime.signal.aborted) {
        if (next !== undefined) {
          since = next.since;
          backoff = next.why === "stuck";
          if (next.why === "moved") answered();
          if (next.why === "stuck") dueAtMs = undefined;
          next = undefined;
        }
        if (since === undefined) {
          yield* untilNext();
          continue;
        }
        if (backoff) {
          backoff = false;
          const nowMs = performance.now();
          if (dueAtMs === undefined || dueAtMs <= nowMs) {
            dueAtMs = nowMs + delayMs;
            delayMs = Math.min(input.maxDelayMs, delayMs * 2);
          }
          if (failing) dueAtMs = Math.min(dueAtMs, nowMs + input.longestAfter(failure));
          yield* untilNext(dueAtMs - nowMs);
          if (next !== undefined) continue;
          dueAtMs = undefined;
        }
        const from = since;
        const known = input.ownAppends?.known();
        const result = yield* readOnce((signal) => input.wait(from, signal, known));
        // Replacing our own read does not invalidate its last watch report.
        if (result === undefined) continue;
        if (result._tag === "Failure") {
          reportWatch(false);
          backoff = true;
          failing = true;
          failure = Cause.squash(result.cause);
          input.failed(failure);
        } else {
          reportWatch(result.value.watched);
          failing = false;
          // The relay counted `known` rows as ours, but an upload may have
          // added rows since. The recheck answers exactly. A failed one fails
          // like a read, and counts as a change.
          if (
            result.value.hasMore &&
            known !== undefined &&
            result.value.known === known &&
            input.ownAppends
          ) {
            const ownAppends = input.ownAppends;
            const recheck = yield* readOnce((signal) => ownAppends.recheck(from, signal));
            if (recheck === undefined) continue;
            if (recheck._tag === "Failure") {
              reportWatch(false);
              input.failed(Cause.squash(recheck.cause));
            } else {
              reportWatch(recheck.value.watched);
              if (!recheck.value.hasMore) {
                answered();
                continue;
              }
            }
          }
          // A stuck cursor also answers with a change, so only a read that
          // found none ends the backoff.
          if (!result.value.hasMore) answered();
          else {
            since = undefined;
            watching = undefined;
            input.changed(from);
          }
        }
      }
    }),
    { signal: lifetime.signal },
  ).then((exit) => {
    if (exit._tag === "Failure" && !Cause.hasInterruptsOnly(exit.cause)) {
      console.error("[desktop] relay change wait stopped:", Cause.squash(exit.cause));
    }
  });

  // Reads again now. After a sleep or a network change the current read may
  // sit on a dead connection, and a backoff may have minutes left.
  function probe(): void {
    if (lifetime.signal.aborted || watching === undefined) return;
    next ??= { since: watching, why: "probe" };
    read?.abort();
    wake?.();
  }

  return {
    // A cursor the watch already waits past changes nothing unless it is
    // stuck. A sync that recovered shows that the outage is over, so it ends a
    // wait that a failed read left. Any other pull leaves that wait alone: a
    // relay too full to hold reads still answers pulls.
    watchPast(since: number, stuck: boolean, recovered: boolean): void {
      if (lifetime.signal.aborted) return;
      if (!stuck && watching === since) {
        if (recovered && failing && wake !== undefined) probe();
        return;
      }
      watching = since;
      next = { since, why: stuck ? "stuck" : "moved" };
      read?.abort();
      wake?.();
    },
    probe,
    // The read that runs now, to tell whether a later one replaced it.
    reading: (): unknown => read,
    // Aborts at once, and settles when the current read has ended.
    stop(): Promise<void> {
      reportWatch(false);
      lifetime.abort();
      read?.abort();
      return finished;
    },
  };
}
