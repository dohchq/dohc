import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  registerPendingEditorDraft,
  notifyPendingEditorDraftSettled,
} from "../pendingEditorDrafts";
import { Layout, LayoutConflict, mergeLayout, saveChanges, type CanvasRecord } from "./canvasStore";
import type { Report } from "./types";

export const readLocal = <T>(key: string, schema: z.ZodType<T>): T | undefined => {
  try {
    const value = localStorage.getItem(key);
    if (value) return schema.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
};

export function useCanvasLayouts(
  workspaceId: string,
  localKey: string,
  initial: CanvasRecord[],
  report: Report,
) {
  const [records, setRecords] = useState(initial);
  const [saving, setSaving] = useState(0);
  const latest = useRef(new Map(initial.map((r) => [r.layout.id, r])));
  const written = useRef(new Map(initial.map((r) => [r.layout.id, r])));
  const recoveryKey = (canvas: string) => localKey + ":recovery:" + canvas;
  const ownRecovery = useRef(new Set<string>());
  const [recoveries, setRecoveries] = useState(() =>
    initial.flatMap(({ layout }) => {
      const draft = readLocal(recoveryKey(layout.id), Layout);
      return draft?.id === layout.id && draft.roomId === layout.roomId ? [draft] : [];
    }),
  );
  const writers = useRef(new Map<string, Promise<void>>());
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(
    () =>
      registerPendingEditorDraft(
        () => writers.current.size > 0,
        async () => {
          await Promise.all(writers.current.values());
        },
        () => {},
      ),
    [],
  );

  function insert(record: CanvasRecord) {
    const { id } = record.layout;
    latest.current.set(id, record);
    written.current.set(id, record);
    setRecords((all) => [record, ...all.filter((r) => r.layout.id !== id)]);
  }
  function resolveDraft(draft: Layout, choice: "restore" | "discard" | "later") {
    setRecoveries((items) => items.filter((item) => item !== draft));
    if (choice === "discard") localStorage.removeItem(recoveryKey(draft.id));
    if (choice === "restore") {
      ownRecovery.current.add(draft.id);
      edit(draft.id, () => draft);
    }
  }
  function edit(canvas: string, change: (layout: Layout) => Layout) {
    const record = latest.current.get(canvas);
    if (!record || !live.current) return;
    const layout = change(record.layout);
    if (layout === record.layout) return;
    latest.current.set(canvas, { ...record, layout });
    setRecords((all) => all.map((r) => (r.layout.id === canvas ? { ...r, layout } : r)));
    if (writers.current.has(canvas)) return;
    setSaving((n) => n + 1);
    const flush = async () => {
      while (written.current.get(canvas)?.layout !== latest.current.get(canvas)?.layout) {
        const next = latest.current.get(canvas)!;
        const saved = await saveChanges(workspaceId, written.current.get(canvas)!, next.layout);
        written.current.set(canvas, saved);
        if (saved.layout !== next.layout) {
          const queued = latest.current.get(canvas)!.layout;
          const merged =
            next.layout === queued ? saved.layout : mergeLayout(next.layout, queued, saved.layout);
          const updated = { ...saved, layout: merged };
          latest.current.set(canvas, updated);
          if (live.current)
            setRecords((all) => all.map((r) => (r.layout.id === canvas ? updated : r)));
        }
      }
      if (ownRecovery.current.delete(canvas)) localStorage.removeItem(recoveryKey(canvas));
    };
    const job = flush()
      .catch((cause) => {
        try {
          localStorage.setItem(
            recoveryKey(canvas),
            JSON.stringify(latest.current.get(canvas)!.layout),
          );
          ownRecovery.current.add(canvas);
        } catch {
          if (live.current)
            report("Couldn't save a recovery copy. Keep this window open.", cause, retry);
          return;
        }
        function retry() {
          edit(canvas, (value) => ({ ...value }));
        }
        if (live.current)
          report(
            "Couldn’t save " + layout.title + ". A draft is available when you restart.",
            cause,
            cause instanceof LayoutConflict ? undefined : retry,
          );
      })
      .finally(() => {
        writers.current.delete(canvas);
        notifyPendingEditorDraftSettled();
        if (live.current) setSaving((n) => n - 1);
      });
    writers.current.set(canvas, job);
  }

  return { records, edit, insert, saving, recoveries, resolveDraft, live };
}
