import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sameBounds } from "./canvasPlacement";
import type { Bounds, Move } from "./types";
import { markUnsentSharedMoves } from "./unsentSharedMoves";

// How long nudges must pause before they are sent as one move. The first goes at once.
const QUIET_MS = 500;

const unmoved = (a: Bounds | undefined, b: Bounds | undefined) =>
  a && b ? sameBounds(a, b) : a === b;

interface Input {
  // Off, nothing is sent and every widget shows where the owner's canvas has it.
  enabled: boolean;
  // Where the screen shows a widget, which a newer read may not have reached yet.
  shownBounds(id: string): Bounds | undefined;
  // Where the last read of the owner's canvas has a widget.
  savedBounds(id: string): Bounds | undefined;
  // Makes every move or none. False when a widget changed since its `from`.
  send(moves: Move[]): Promise<boolean>;
  // Brings the owner's canvas in and reads it again. Fails when either does.
  refresh(): Promise<unknown>;
  // Both name the widgets that went back.
  onChanged(ids: readonly string[]): void;
  onFailed(error: unknown, ids: readonly string[]): void;
  // Names the widgets that went back because access ended before their move was made. `error` is
  // the server's answer, for a move already sent.
  onDropped(ids: readonly string[], error?: unknown): void;
}

/**
 * Moves on a canvas someone shared. A widget shows where this person put it at once, while the
 * server is asked, and stays there until a copy of the canvas read after the server's answer
 * takes over. Each move is asked for from the place this person moved the widget from, so one the
 * owner moved meanwhile is refused. Widgets moved together go in one request, and one request
 * goes at a time. Moves made just before leaving the canvas are still sent, and closing the
 * window or opening another workspace waits for them.
 */
export function useSharedMoves(input: Input) {
  const latest = useRef(input);
  latest.current = input;
  const [held, setHeld] = useState<ReadonlyMap<string, Bounds>>(new Map());
  const state = useRef({
    // Where each widget shows until a read of the canvas takes over.
    shown: new Map<string, Bounds>(),
    // Where this person wants each widget and where they moved it from, not yet sent.
    // Widgets last moved together share a batch.
    wanted: new Map<string, Move & { batch: symbol }>(),
    // Widgets the server moved, until the canvas is read again.
    accepted: new Set<string>(),
    // The same after that read failed, with where the last copy has each one.
    late: new Map<string, Bounds | undefined>(),
    movedAt: -Infinity,
    // While someone nudges, when to send.
    sendAt: -Infinity,
    running: false,
    // Moves on when access ends, so an older run stops.
    epoch: 0,
    // Widgets whose unsent moves went when it last ended.
    dropped: new Set<string>(),
  });

  const release = useCallback((ids: Iterable<string>) => {
    const { shown, late } = state.current;
    for (const id of ids) {
      shown.delete(id);
      late.delete(id);
    }
    setHeld(new Map(shown));
  }, []);

  const run = useCallback(async () => {
    const s = state.current;
    if (s.running) return;
    s.running = true;
    const { epoch } = s;
    const current = () => s.epoch === epoch;
    // Whether the canvas was read again. A widget moved meanwhile keeps its place.
    const reread = async () => {
      await latest.current.refresh();
      if (!current()) return;
      release([...s.accepted, ...s.late.keys()].filter((id) => !s.wanted.has(id)));
      s.accepted.clear();
    };
    try {
      while (current() && s.wanted.size) {
        for (const [id] of s.wanted) {
          for (let wait; (wait = s.sendAt - performance.now()) > 0;) {
            await new Promise((done) => setTimeout(done, wait));
            if (!current()) return;
          }
          const { batch } = s.wanted.get(id)!;
          const moves: Move[] = [];
          for (const { id, from, to, batch: other } of s.wanted.values()) {
            if (other !== batch) continue;
            s.wanted.delete(id);
            if (!sameBounds(from, to)) moves.push({ id, from, to });
            else if (!s.accepted.has(id) && !s.late.has(id)) release([id]);
          }
          if (!moves.length) continue;
          const copies = new Map(moves.map(({ id }) => [id, latest.current.savedBounds(id)]));
          // The server has these at `from`, which the copy here has yet to show.
          const ahead = new Set(
            moves.flatMap(({ id }) =>
              s.accepted.has(id) || (s.late.has(id) && unmoved(s.late.get(id), copies.get(id)))
                ? [id]
                : [],
            ),
          );
          for (const { id } of moves) s.late.delete(id);
          let moved = false;
          let failure: { error: unknown } | undefined;
          try {
            moved = await latest.current.send(moves);
          } catch (error) {
            failure = { error };
          }
          // Access ended while the server was asked or the canvas read, so these are back already.
          const wentBack = () => {
            const ids = moves.flatMap(({ id }) => (s.dropped.has(id) ? [] : [id]));
            if (!moved && ids.length) latest.current.onDropped(ids, failure?.error);
          };
          if (!current()) return wentBack();
          if (moved) {
            for (const { id } of moves) s.accepted.add(id);
            continue;
          }
          // An answer can be lost after the server made the moves, so look before saying it failed.
          for (const { id } of moves) s.accepted.delete(id);
          const read = await latest.current.refresh().then(
            () => true,
            () => false,
          );
          if (!current()) return wentBack();
          const made = moves.every(({ id, to }) => unmoved(latest.current.savedBounds(id), to));
          if (failure && read && made) {
            release(moves.flatMap(({ id }) => (s.wanted.has(id) ? [] : [id])));
            continue;
          }
          // A newer move of one of these started from a place it never got to, so all of that move goes back.
          const newer = new Set(moves.map(({ id }) => s.wanted.get(id)?.batch));
          const along = [...s.wanted.values()].filter(({ batch }) => newer.has(batch));
          const back = new Map([...along, ...moves].map((m) => [m.id, m]));
          for (const { id, from } of back.values()) {
            s.wanted.delete(id);
            const now = latest.current.savedBounds(id);
            if (s.accepted.has(id) || (s.late.has(id) && unmoved(s.late.get(id), now))) {
              // The server has this one at `from`, until a read takes over.
              s.shown.set(id, from);
              setHeld(new Map(s.shown));
              continue;
            }
            if (failure && !read && ahead.has(id) && unmoved(now, copies.get(id))) {
              s.shown.set(id, from);
              s.late.set(id, now);
              setHeld(new Map(s.shown));
            } else release([id]);
          }
          if (failure) latest.current.onFailed(failure.error, [...back.keys()]);
          else latest.current.onChanged([...back.keys()]);
        }
        if (!s.wanted.size) markUnsentSharedMoves(s, false);
        // The server has these moves, so a failed read here is only a late picture.
        if (!s.wanted.size && s.accepted.size) await reread();
      }
    } catch {
      // They stay where the server put them until the copy here changes.
      if (current()) {
        for (const id of s.accepted) s.late.set(id, latest.current.savedBounds(id));
        s.accepted.clear();
      }
    } finally {
      if (current()) {
        s.running = false;
        if (s.wanted.size) void run();
        else markUnsentSharedMoves(s, false);
      }
    }
  }, [release]);

  const move = useCallback(
    (moves: readonly Pick<Move, "id" | "to">[]) => {
      if (!latest.current.enabled) return;
      const s = state.current;
      const batch = Symbol();
      const wanted = moves.flatMap(({ id, to }) => {
        const from = s.wanted.get(id)?.from ?? s.shown.get(id) ?? latest.current.shownBounds(id);
        return from ? [{ id, from, to, batch }] : [];
      });
      if (!wanted.length) return;
      const now = performance.now();
      if (now - s.movedAt < QUIET_MS) s.sendAt = now + QUIET_MS;
      s.movedAt = now;
      for (const move of wanted) {
        s.wanted.set(move.id, move);
        s.shown.set(move.id, move.to);
      }
      markUnsentSharedMoves(s, true);
      setHeld(new Map(s.shown));
      void run();
    },
    [run],
  );

  // A later read brought the canvas in after the one that failed.
  useEffect(() => {
    const { late, wanted } = state.current;
    const read = [...late].filter(
      ([id, before]) => !wanted.has(id) && !unmoved(latest.current.savedBounds(id), before),
    );
    if (read.length) release(read.map(([id]) => id));
  });

  const { enabled } = input;
  useEffect(() => {
    if (!enabled) return;
    return () => {
      // Leaving the canvas keeps this person's moves. Losing access drops them.
      if (latest.current.enabled) return;
      const s = state.current;
      s.epoch += 1;
      s.dropped = new Set(s.wanted.keys());
      if (s.dropped.size) latest.current.onDropped([...s.dropped]);
      s.running = false;
      s.shown.clear();
      s.wanted.clear();
      s.accepted.clear();
      s.late.clear();
      s.sendAt = -Infinity;
      markUnsentSharedMoves(s, false);
      setHeld(new Map());
    };
  }, [enabled]);

  return useMemo(() => ({ held, move }), [held, move]);
}
