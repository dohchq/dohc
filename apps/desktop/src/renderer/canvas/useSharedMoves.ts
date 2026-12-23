import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Bounds } from "./types";
import { markUnsentSharedMoves } from "./unsentSharedMoves";

// How long nudges must pause before they are sent as one move. The first goes at once.
const QUIET_MS = 500;

const same = (a: Bounds, b: Bounds) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const unmoved = (a: Bounds | undefined, b: Bounds | undefined) => (a && b ? same(a, b) : a === b);

interface Input {
  // Off, nothing is sent and every widget shows where the owner's canvas has it.
  enabled: boolean;
  // Where the screen shows a widget, which a newer read may not have reached yet.
  shownBounds(id: string): Bounds | undefined;
  // Where the last read of the owner's canvas has a widget.
  savedBounds(id: string): Bounds | undefined;
  // False when the widget changed since `from`.
  send(id: string, from: Bounds, to: Bounds): Promise<boolean>;
  // Brings the owner's canvas in and reads it again. Fails when either does.
  refresh(): Promise<unknown>;
  onChanged(): void;
  onFailed(error: unknown): void;
}

/**
 * Moves on a canvas someone shared. A widget shows where this person put it at once, while the
 * server is asked, and stays there until a copy of the canvas read after the server's answer
 * takes over. Each move is asked for from the place this person moved the widget from, so one the
 * owner moved meanwhile is refused. One request goes at a time. Moves made just before leaving
 * the canvas are still sent, and closing the window or opening another workspace waits for them.
 */
export function useSharedMoves(input: Input) {
  const latest = useRef(input);
  latest.current = input;
  const [held, setHeld] = useState<ReadonlyMap<string, Bounds>>(new Map());
  const state = useRef({
    // Where each widget shows until a read of the canvas takes over.
    shown: new Map<string, Bounds>(),
    // Where this person wants each widget and where they moved it from, not yet sent.
    wanted: new Map<string, { from: Bounds; to: Bounds }>(),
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
          const { from, to } = s.wanted.get(id)!;
          s.wanted.delete(id);
          if (same(from, to)) {
            if (!s.accepted.has(id) && !s.late.has(id)) release([id]);
            continue;
          }
          const copy = latest.current.savedBounds(id);
          // The server has it at `from`, which the copy here has yet to show.
          const ahead = s.accepted.has(id) || (s.late.has(id) && unmoved(s.late.get(id), copy));
          s.late.delete(id);
          let moved = false;
          let failure: { error: unknown } | undefined;
          try {
            moved = await latest.current.send(id, from, to);
          } catch (error) {
            failure = { error };
          }
          if (!current()) return;
          if (moved) {
            s.accepted.add(id);
            continue;
          }
          // An answer can be lost after the server made the move, so look before saying it failed.
          s.accepted.delete(id);
          const read = await latest.current.refresh().then(
            () => true,
            () => false,
          );
          if (!current()) return;
          const now = latest.current.savedBounds(id);
          if (failure && read && now && same(now, to)) {
            if (!s.wanted.has(id)) release([id]);
            continue;
          }
          s.wanted.delete(id);
          if (failure && !read && ahead && unmoved(now, copy)) {
            s.shown.set(id, from);
            s.late.set(id, now);
            setHeld(new Map(s.shown));
          } else release([id]);
          if (failure) latest.current.onFailed(failure.error);
          else latest.current.onChanged();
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
    (id: string, to: Bounds) => {
      if (!latest.current.enabled) return;
      const s = state.current;
      const from = s.wanted.get(id)?.from ?? s.shown.get(id) ?? latest.current.shownBounds(id);
      if (!from) return;
      const now = performance.now();
      if (now - s.movedAt < QUIET_MS) s.sendAt = now + QUIET_MS;
      s.movedAt = now;
      s.wanted.set(id, { from, to });
      s.shown.set(id, to);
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
