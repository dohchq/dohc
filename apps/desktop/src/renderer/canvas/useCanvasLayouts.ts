import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { draftFiles } from "../orphanedDraftStorage";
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
  marker,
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

const Copy = z.object({
  version: z.literal("canvas-layout-1"),
  workspaceId: z.string(),
  path: z.string(),
  base: Layout,
  draft: Layout,
});
type Recovery = {
  base?: Layout;
  draft: Layout;
  disk: CanvasRecord;
  active?: boolean;
  file?: { key: string; ifCurrent: string };
  legacy?: string;
};
type Checkpoint = { key: string; raw: string | null; writing: Promise<void> };
const equal = (a: Layout, b: Layout) => JSON.stringify(a) === JSON.stringify(b);

function savedDrafts(workspaceId: string, prefix: string, records: Map<string, CanvasRecord>) {
  const drafts: Recovery[] = [];
  for (const [key, raw] of draftFiles()) {
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      continue;
    }
    const copy = Copy.safeParse(row).data;
    if (!copy || copy.workspaceId !== workspaceId || copy.path !== marker(copy.draft.id)) continue;
    const { base, draft } = copy;
    const disk = records.get(draft.id);
    if (
      disk &&
      sameCanvas(disk.layout, draft) &&
      sameCanvas(base, draft) &&
      !equal(disk.layout, draft)
    )
      drafts.push({ base, draft, disk, file: { key, ifCurrent: raw } });
  }
  for (const [id, disk] of records) {
    const legacy = prefix + id;
    const draft = readLocal(legacy, Layout);
    if (draft && sameCanvas(draft, disk.layout) && !equal(draft, disk.layout))
      drafts.push({ draft, disk, legacy });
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
  const [recoveries, setRecoveries] = useState(() =>
    savedDrafts(workspaceId, prefix, written.current),
  );
  const writers = useRef(new Map<string, Promise<void>>());
  const live = useRef(true);
  const paused = useRef(new Set<string>());
  const copies = useRef(new Map<string, Checkpoint>());
  const stalled = useRef(new Set<string>());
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
  function checkpoint(id: string) {
    unsafe.current.add(id);
    stalled.current.delete(id);
    const file: Checkpoint = copies.current.get(id) ?? {
      key: crypto.randomUUID(),
      raw: null,
      writing: Promise.resolve(),
    };
    copies.current.set(id, file);
    const draft = latest.current.get(id)!.layout;
    const raw = JSON.stringify({
      version: "canvas-layout-1",
      workspaceId,
      path: marker(id),
      base: written.current.get(id)!.layout,
      draft,
    });
    const writing = file.writing
      .then(async () => {
        if (
          file.raw !== raw &&
          !(await bridge().writeSetAsideDraft({ key: file.key, raw, ifCurrent: file.raw }))
        )
          return;
        file.raw = raw;
        if (file.writing === writing && copies.current.get(id) === file) {
          unsafe.current.delete(id);
          notifyPendingEditorDraftSettled();
        }
      })
      .catch(() => {
        /* Retain the exit obligation. */
      });
    file.writing = writing;
    return writing;
  }
  function remove(file: NonNullable<Recovery["file"]>) {
    void bridge()
      .removeSetAsideDraft(file)
      .catch((cause) => {
        if (live.current) report("Couldn’t clear the recovery copy.", cause);
      });
  }
  function clearCopy(id: string) {
    const file = copies.current.get(id);
    copies.current.delete(id);
    unsafe.current.delete(id);
    if (file)
      void file.writing.then(() => {
        if (file.raw) remove({ key: file.key, ifCurrent: file.raw });
      });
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
        setRecoveries((all) => [
          ...all,
          ...savedDrafts(workspaceId, prefix, new Map([[id, disk]])),
        ]);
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
        setRecoveries((all) =>
          all.some((r) => r.active && r.draft.id === id && r.disk.hash === disk.hash)
            ? all
            : [
                { draft: local.layout, disk, active: true },
                ...all.filter((r) => !r.active || r.draft.id !== id),
              ],
        );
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
        () =>
          unsafe.current.size > 0 ||
          [...writers.current.keys()].some((id) => !stalled.current.has(id)),
        async () => {
          await Promise.all(writers.current.values());
          await Promise.all([...unsafe.current].map(checkpoint));
          if (unsafe.current.size) throw Error("Couldn’t save the latest canvas layout.");
        },
        () => {
          for (const id of writers.current.keys())
            if (!unsafe.current.has(id)) stalled.current.add(id);
        },
      ),
    [],
  );

  function resolveDraft(recovery: Recovery, choice: "restore" | "discard") {
    const { disk, draft, active } = recovery;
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
      edit(id, () => next, recovery);
    } else forget(recovery);
    setRecoveries((all) => all.filter((r) => r !== recovery));
    refreshLayouts();
  }

  function forget({ legacy, file, draft }: Recovery) {
    if (file) remove(file);
    if (legacy) {
      const stored = readLocal(legacy, Layout);
      if (stored && equal(draft, stored)) {
        try {
          localStorage.removeItem(legacy);
        } catch (cause) {
          if (live.current) report("Couldn’t clear the recovery copy.", cause);
        }
      }
    }
  }

  function edit(canvas: string, change: (layout: Layout) => Layout, restore?: Recovery) {
    const record = latest.current.get(canvas);
    if (!record || !live.current) return;
    const layout = change(record.layout);
    if (layout === record.layout) return;
    if (!Layout.safeParse(layout).success || !sameCanvas(record.layout, layout)) {
      report("This change doesn’t fit the canvas. Your previous layout is unchanged.");
      return;
    }
    publish({ ...record, layout });
    void checkpoint(canvas);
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
        if (restore) forget(restore);
        restore = undefined;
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
        if (merged !== saved.layout) void checkpoint(canvas);
      }
      clearCopy(canvas);
    };
    const job = flush()
      .catch((cause) => {
        if (!live.current) return;
        function retry() {
          edit(canvas, (value) => ({ ...value }));
        }
        if (cause instanceof LayoutConflict) {
          paused.current.add(canvas);
          refreshLayouts();
        }
        const file = copies.current.get(canvas)!;
        const writing = file.writing;
        void writing.then(() => {
          if (!live.current || copies.current.get(canvas) !== file || file.writing !== writing)
            return;
          if (unsafe.current.has(canvas))
            report("Couldn't save a recovery copy. Keep this window open.", cause, retry);
          else if (!(cause instanceof LayoutConflict))
            report(
              "Couldn’t save " + layout.title + ". A draft is available when you restart.",
              cause,
              retry,
            );
        });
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
