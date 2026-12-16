import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { bridge } from "../bridge";
import {
  registerPendingEditorDraft,
  notifyPendingEditorDraftSettled,
} from "../pendingEditorDrafts";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import {
  Layout,
  LayoutConflict,
  markerId,
  mergeLayout,
  readCanvases,
  sameCanvas,
  saveCanvas,
  saveChanges,
  type CanvasRecord,
} from "./canvasStore";
import type { Report } from "./types";

export const readLocal = <T>(key: string, schema: z.ZodType<T>): T | undefined => {
  try {
    const value = localStorage.getItem(key);
    if (value) return schema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
};

const Copy = z.union([
  z.object({ base: Layout, draft: Layout }),
  Layout.transform((draft) => ({ draft, base: undefined })),
]);
type Recovery = z.infer<typeof Copy> & { disk: CanvasRecord; key?: string; active?: boolean };
const equal = (a: Layout, b: Layout) => JSON.stringify(a) === JSON.stringify(b);

function savedDrafts(prefix: string, records: Map<string, CanvasRecord>) {
  const drafts: Recovery[] = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue;
      const copy = readLocal(key, Copy);
      const disk = copy && records.get(copy.draft.id);
      if (
        !copy ||
        !disk ||
        !sameCanvas(disk.layout, copy.draft) ||
        key.slice(prefix.length).split(":")[0] !== copy.draft.id
      )
        continue;
      if (copy.base && !sameCanvas(copy.base, copy.draft)) continue;
      if (!equal(disk.layout, copy.draft)) drafts.push({ ...copy, key, disk });
    }
  } catch {
    // A storage refusal also prevents saving a recovery copy. The exit guard
    // retains subsequent edits until a write or a capture succeeds.
  }
  return drafts;
}

export function recoveryLayout({ base, draft, disk }: Recovery) {
  if (!base) return null;
  try {
    return mergeLayout(base, draft, disk.layout);
  } catch {
    return null;
  }
}

export function useCanvasLayouts(
  workspaceId: string,
  localKey: string,
  initial: CanvasRecord[],
  report: Report,
  initialUnavailable: string[] = [],
  running: readonly { key: string }[] = [],
) {
  const [records, setRecords] = useState(initial);
  const [unavailable, setUnavailable] = useState(initialUnavailable);
  const [saving, setSaving] = useState(0);
  const latest = useRef(new Map(initial.map((r) => [r.layout.id, r])));
  const written = useRef(new Map(latest.current));
  const prefix = localKey + ":recovery:";
  const [recoveries, setRecoveries] = useState(() => savedDrafts(prefix, written.current));
  const writers = useRef(new Map<string, Promise<void>>());
  const live = useRef(true);
  const paused = useRef(new Set<string>());
  const copies = useRef(new Map<string, string>());
  const unsafe = useRef(new Set<string>());
  const apps = useRef(running);
  useLayoutEffect(() => {
    apps.current = running;
  }, [running]);

  function publish(record: CanvasRecord) {
    const id = record.layout.id;
    latest.current.set(id, record);
    if (live.current) setRecords((all) => all.map((r) => (r.layout.id === id ? record : r)));
  }
  function insert(record: CanvasRecord) {
    const { id } = record.layout;
    known.current.add(id);
    latest.current.set(id, record);
    written.current.set(id, record);
    setUnavailable((all) => all.filter((value) => value !== id));
    setRecords((all) => [record, ...all.filter((r) => r.layout.id !== id)]);
  }

  // An interrupted window owns only its own copy. A recovered or deferred
  // draft stays intact while another window edits the same canvas.
  function capture(id: string) {
    const key = copies.current.get(id) ?? prefix + id + ":" + crypto.randomUUID();
    const raw = JSON.stringify({
      base: written.current.get(id)!.layout,
      draft: latest.current.get(id)!.layout,
    });
    localStorage.setItem(key, raw);
    copies.current.set(id, key);
    unsafe.current.delete(id);
  }
  function checkpoint(id: string) {
    unsafe.current.add(id);
    try {
      capture(id);
    } catch {
      /* The writer and exit guard both retry. */
    }
  }
  function clearCopy(id: string) {
    const key = copies.current.get(id);
    if (key) {
      try {
        localStorage.removeItem(key);
      } catch (cause) {
        if (live.current) report("Couldn't clear the recovery copy.", cause);
      }
      copies.current.delete(id);
    }
    unsafe.current.delete(id);
  }
  function protectApps(before: Layout, after: Layout) {
    return before.cards.some(
      (c) =>
        apps.current.some((v) => v.key === before.id + "/" + c.id) &&
        !after.cards.some((next) => next.id === c.id && next.reference === c.reference),
    );
  }

  // Keep the union of invalidations until a current read commits. A writer
  // that overlaps a read schedules a fresh read after its last queued edit.
  const pending = useRef(new Map<string, symbol>());
  const known = useRef(new Set([...written.current.keys(), ...initialUnavailable]));
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: "canvas-markers",
    manual: true,
    load: async (signal) => {
      const requests = [...pending.current]
        .filter(([id]) => !writers.current.has(id))
        .map(([id, token]) => ({ id, token, before: written.current.get(id) }));
      const { channels } = await bridge().listChatChannels({ workspaceId, localOnly: true });
      return {
        requests,
        ...(await readCanvases(
          workspaceId,
          requests.map((r) => r.id),
          channels,
          signal,
        )),
      };
    },
  });
  const reads = useMemo(() => createActivityCoalescer(() => void query.retry()), [query.retry]);
  const refreshLayouts = useCallback(
    (paths?: readonly string[]) => {
      const ids = paths?.flatMap((path) => markerId(path) ?? []) ?? known.current;
      for (const id of ids) if (known.current.has(id)) pending.current.set(id, Symbol());
      if (pending.current.size) reads.schedule();
    },
    [reads],
  );

  useEffect(() => {
    if (query.error) report("Couldn't refresh the canvases.", query.error, query.retry);
  }, [query.error]);
  useEffect(() => {
    const result = query.value;
    if (!result) return;
    for (const { id, token, before } of result.requests) {
      if (pending.current.get(id) !== token || writers.current.has(id)) continue;
      if (written.current.get(id) !== before) {
        reads.schedule();
        continue;
      }
      pending.current.delete(id);
      const disk = result.records.find((r) => r.layout.id === id);
      if (!disk || (before && !sameCanvas(before.layout, disk.layout))) {
        setUnavailable((all) => (all.includes(id) ? all : [...all, id]));
        if (before)
          report(
            "Couldn’t read " +
              before.layout.title +
              ". Check the layout file and its Room, then try again.",
            undefined,
            () => refreshLayouts(),
          );
        continue;
      }
      if (!before) {
        insert(disk);
        setRecoveries((all) => [...all, ...savedDrafts(prefix, new Map([[id, disk]]))]);
        continue;
      }
      setUnavailable((all) => (all.includes(id) ? all.filter((v) => v !== id) : all));
      const local = latest.current.get(id)!;
      if (before.hash === disk.hash && !paused.current.has(id)) continue;
      if (
        local.layout !== before.layout ||
        paused.current.has(id) ||
        protectApps(local.layout, disk.layout)
      ) {
        paused.current.add(id);
        setRecoveries((all) => [
          { base: undefined, draft: local.layout, disk, active: true },
          ...all.filter((r) => !r.active || r.draft.id !== id),
        ]);
      } else {
        written.current.set(id, disk);
        publish(disk);
        setRecoveries((all) => all.map((r) => (r.draft.id === id ? { ...r, disk } : r)));
      }
    }
  }, [query.value]);

  useEffect(() => {
    live.current = true;
    refreshLayouts();
    return () => {
      live.current = false;
      reads.cancel();
    };
  }, [refreshLayouts, reads]);
  useEffect(
    () =>
      registerPendingEditorDraft(
        () => writers.current.size > 0 || unsafe.current.size > 0,
        async () => {
          await Promise.all(writers.current.values());
          for (const id of unsafe.current) capture(id);
        },
        () => {
          for (const id of unsafe.current) capture(id);
        },
      ),
    [],
  );

  function resolveDraft(recovery: Recovery, choice: "restore" | "discard") {
    const { disk, draft, key, active } = recovery;
    const { id } = draft;
    if (!live.current || writers.current.has(id)) return;
    if (!active && choice === "restore") {
      const saved = written.current.get(id)!;
      if (paused.current.has(id) || latest.current.get(id)!.layout !== saved.layout) {
        report("Save your current changes before restoring this draft.");
        return;
      }
      if (saved.hash !== disk.hash) {
        setRecoveries((all) => all.map((r) => (r === recovery ? { ...r, disk: saved } : r)));
        report("This canvas changed. Review the latest version before restoring.");
        return;
      }
    }
    if (active) {
      paused.current.delete(id);
      written.current.set(id, disk);
      publish(disk);
      if (choice === "discard") clearCopy(id);
    }
    if (choice === "restore") {
      const next = recoveryLayout(recovery) ?? draft;
      edit(id, () => next, true);
      if (key && unsafe.current.has(id)) return;
    }
    if (key) {
      try {
        const stored = readLocal(key, Copy);
        if (stored && equal(draft, stored.draft)) localStorage.removeItem(key);
      } catch (cause) {
        report("Couldn't clear the recovery copy.", cause);
        return;
      }
    }
    setRecoveries((all) => all.filter((r) => r !== recovery));
    refreshLayouts();
  }

  function edit(canvas: string, change: (layout: Layout) => Layout, restore = false) {
    const record = latest.current.get(canvas);
    if (!record || !live.current) return;
    const layout = change(record.layout);
    if (layout === record.layout) return;
    if (!Layout.safeParse(layout).success || !sameCanvas(record.layout, layout)) {
      report("This change doesn’t fit the canvas. Your previous layout is unchanged.");
      return;
    }
    publish({ ...record, layout });
    checkpoint(canvas);
    if (paused.current.has(canvas)) {
      setRecoveries((all) =>
        all.map((r) => (r.active && r.draft.id === canvas ? { ...r, draft: layout } : r)),
      );
      return;
    }
    if (writers.current.has(canvas)) return;
    setSaving((n) => n + 1);
    const flush = async () => {
      while (written.current.get(canvas)!.layout !== latest.current.get(canvas)!.layout) {
        const next = latest.current.get(canvas)!;
        const base = written.current.get(canvas)!;
        const saved = restore
          ? {
              ...base,
              layout: next.layout,
              hash: await saveCanvas(workspaceId, next.layout, base.hash),
            }
          : await saveChanges(workspaceId, base, next.layout);
        restore = false;
        const queued = latest.current.get(canvas)!.layout;
        const merged =
          next.layout === queued
            ? saved.layout
            : saved.layout === next.layout
              ? queued
              : mergeLayout(next.layout, queued, saved.layout);
        if (protectApps(queued, merged)) throw new LayoutConflict();
        written.current.set(canvas, saved);
        publish({ ...saved, layout: merged });
        if (merged !== saved.layout) checkpoint(canvas);
      }
      clearCopy(canvas);
    };
    const job = flush()
      .catch((cause) => {
        checkpoint(canvas);
        if (!live.current) return;
        function retry() {
          edit(canvas, (value) => ({ ...value }));
        }
        if (cause instanceof LayoutConflict) {
          paused.current.add(canvas);
          refreshLayouts();
        }
        if (unsafe.current.has(canvas))
          report("Couldn't save a recovery copy. Keep this window open.", cause, retry);
        else if (!(cause instanceof LayoutConflict))
          report(
            "Couldn’t save " + layout.title + ". A draft is available when you restart.",
            cause,
            retry,
          );
      })
      .finally(() => {
        writers.current.delete(canvas);
        notifyPendingEditorDraftSettled();
        if (live.current) {
          if (pending.current.has(canvas)) reads.schedule();
          setSaving((n) => n - 1);
        }
      });
    writers.current.set(canvas, job);
  }

  return {
    records,
    edit,
    insert,
    saving,
    recoveries,
    resolveDraft,
    live,
    refreshLayouts,
    unavailable,
  };
}
