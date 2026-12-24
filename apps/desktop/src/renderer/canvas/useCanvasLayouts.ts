import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { keepChosenDates } from "../collections/calendarDateChoice";
import { useCanvasFieldRemoval } from "../fieldRemoval";
import { draftFiles } from "../orphanedDraftStorage";
import { bridge } from "../bridge";
import {
  registerPendingEditorDraft,
  notifyPendingEditorDraftSettled,
  VersionChangeRefused,
} from "../pendingEditorDrafts";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { createActivityCoalescer } from "../workspaceActivityCoalescer";
import {
  Layout,
  LayoutConflict,
  LayoutVersionChanged,
  canvasFolder,
  marker,
  markerId,
  mergeLayout,
  readCanvases,
  sameCanvas,
  saveCanvas,
  saveChanges,
  type CanvasRecord,
} from "./canvasStore";
import { appKey } from "./canvasPlacement";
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
  base: Layout.optional(),
  draft: Layout,
  // The version the layout was made in. Main when left out.
  versionId: z.string().optional(),
});
type Recovery = {
  base?: Layout;
  draft: Layout;
  disk: CanvasRecord;
  active?: boolean;
  file?: { key: string; ifCurrent: string };
  legacy?: string;
};
type Checkpoint = { key: string; raw: string | null; writing: Promise<void>; replaced?: Recovery };
const equal = (a: Layout, b: Layout) =>
  JSON.stringify(Layout.parse(a)) === JSON.stringify(Layout.parse(b));

// Only the open version's drafts. Another version's stay in storage until it opens.
function savedDrafts(
  workspaceId: string,
  prefix: string,
  records: Map<string, CanvasRecord>,
  versionId: string,
) {
  const drafts: Recovery[] = [];
  for (const { key, raw, value } of draftFiles()) {
    const copy = Copy.safeParse(value).data;
    if (!copy || copy.workspaceId !== workspaceId || copy.path !== marker(copy.draft.id)) continue;
    if ((copy.versionId ?? "main") !== versionId) continue;
    const { base, draft } = copy;
    const disk = records.get(draft.id);
    if (
      disk &&
      sameCanvas(disk.layout, draft) &&
      (!base || sameCanvas(base, draft)) &&
      !equal(disk.layout, draft)
    )
      drafts.push({ base, draft, disk, file: { key, ifCurrent: raw } });
  }
  if (versionId !== "main") return drafts;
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

// Who reads a Room, as its channel listing tells it.
const sharing = (channel: CanvasRecord["channel"]) =>
  `${channel.roomShared === true}:${channel.fileLinks?.kind ?? ""}`;
const REFRESH_FAILED = "canvas-refresh";
const unreadableIdentity = (id: string) => "canvas-unreadable:" + id;

export function useCanvasLayouts(
  workspaceId: string,
  localKey: string,
  initial: CanvasRecord[],
  report: Report,
  initialUnavailable: string[] = [],
  running: readonly { key: string }[] = [],
  // Takes back a reported row once what it named works again.
  clear: (identity: string) => void,
  // The version these layouts were read in.
  versionId: string,
) {
  const [records, setRecords] = useState(initial);
  const [unavailable, setUnavailable] = useState(initialUnavailable);
  const [saving, setSaving] = useState(0);
  const latest = useRef(new Map(initial.map((r) => [r.layout.id, r])));
  const written = useRef(new Map(latest.current));
  const prefix = localKey + ":recovery:";
  const [recoveries, setRecoveries] = useState(() =>
    savedDrafts(workspaceId, prefix, written.current, versionId),
  );
  const writers = useRef(new Map<string, Promise<void>>());
  const changing = useRef(new Set<string>());
  const live = useRef(true);
  const paused = useRef(new Map<string, "merge" | "replace">());
  const copies = useRef(new Map<string, Checkpoint>());
  const stalled = useRef(new Set<string>());
  const unsafe = useRef(new Set<string>());
  const session = useWorkspaceSession();
  useCanvasFieldRemoval(
    session,
    () =>
      !recoveries.length &&
      !unavailable.length &&
      !writers.current.size &&
      !paused.current.size &&
      !copies.current.size &&
      !changing.current.size,
    () => Promise.all(writers.current.values()),
  );
  const apps = useRef(running);
  useLayoutEffect(() => {
    apps.current = running;
  }, [running]);

  function publish(record: CanvasRecord) {
    const id = record.layout.id;
    keepChosenDates(session, record.layout);
    latest.current.set(id, record);
    if (live.current) setRecords((all) => all.map((r) => (r.layout.id === id ? record : r)));
  }
  function insert(record: CanvasRecord) {
    const { id } = record.layout;
    known.current.add(id);
    keepChosenDates(session, record.layout);
    latest.current.set(id, record);
    written.current.set(id, record);
    setUnavailable((all) => all.filter((value) => value !== id));
    setRecords((all) => [record, ...all.filter((r) => r.layout.id !== id)]);
  }

  // An interrupted window owns only its own copy. A recovered or deferred
  // draft stays intact while another window edits the same canvas.
  function checkpoint(id: string, replaced?: Recovery) {
    unsafe.current.add(id);
    stalled.current.delete(id);
    const file: Checkpoint = copies.current.get(id) ?? {
      key: crypto.randomUUID(),
      raw: null,
      writing: Promise.resolve(),
    };
    if (replaced && !replaced.active) file.replaced = replaced;
    copies.current.set(id, file);
    const draft = latest.current.get(id)!.layout;
    const raw = JSON.stringify({
      version: "canvas-layout-1",
      workspaceId,
      path: marker(id),
      base: paused.current.get(id) === "replace" ? undefined : written.current.get(id)!.layout,
      draft,
      versionId,
    });
    const writing = file.writing
      .then(async () => {
        // A newer checkpoint, or the copy's removal, makes this one moot.
        if (file.writing !== writing || copies.current.get(id) !== file) return;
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
    if (file?.replaced) forget(file.replaced);
    if (file)
      void file.writing.then(() => {
        if (file.raw) remove({ key: file.key, ifCurrent: file.raw });
      });
  }
  function protectApps(before: Layout, after: Layout) {
    return before.cards.some(
      (c) =>
        apps.current.some((v) => v.key === appKey(before.id, c.id)) &&
        (after.deleted ||
          !after.cards.some((next) => next.id === c.id && next.reference === c.reference)),
    );
  }

  // Keep the union of invalidations until a current read commits. A writer
  // that overlaps a read schedules a fresh read after its last queued edit.
  type Request = { review?: Recovery; choice?: "restore" | "discard" };
  const pending = useRef(new Map<string, Request>());
  const known = useRef(new Set([...written.current.keys(), ...initialUnavailable]));
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: "canvas-markers",
    manual: true,
    load: async (signal) => {
      const requests = [...pending.current]
        .filter(([id]) => !writers.current.has(id))
        .map(([id, token]) => ({ id, token, before: written.current.get(id) }));
      const { channels } = await bridge().listChatChannels({
        workspaceId,
        localOnly: true,
        omitFileThreads: true,
      });
      const ids = requests.map((r) => r.id);
      return { requests, ...(await readCanvases(workspaceId, ids, channels, signal)) };
    },
  });
  const reads = useMemo(() => createActivityCoalescer(() => void query.retry()), [query.retry]);
  const refreshLayouts = useCallback(
    (paths?: readonly string[]) => {
      const ids = paths?.flatMap((path) => markerId(path) ?? []) ?? known.current;
      for (const id of ids)
        if (known.current.has(id)) pending.current.set(id, { ...pending.current.get(id) });
      if (pending.current.size) reads.schedule();
    },
    [reads],
  );

  // Each problem is reported once until it is fixed or someone tries again,
  // and its row goes away once a read works.
  const unreadable = useRef(new Set<string>());
  // A restore reloads the home and mounts a new desk; what it read takes back
  // the rows the earlier desk filed.
  useEffect(() => {
    for (const record of initial) clear(unreadableIdentity(record.layout.id));
  }, []);
  useEffect(() => {
    if (!query.error) return;
    for (const id of pending.current.keys()) pending.current.set(id, {});
    report("Couldn't refresh the canvases.", query.error, query.retry, REFRESH_FAILED);
  }, [query.error]);
  useEffect(() => {
    const result = query.value;
    if (!result) return;
    clear(REFRESH_FAILED);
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
        if (!unreadable.current.has(id)) {
          unreadable.current.add(id);
          report(
            `Couldn’t read ${before ? before.layout.title : `the canvas in ${canvasFolder(id)}`}. It may need a newer dohc. If dohc is up to date, check the layout file and its Room, then try again.`,
            undefined,
            () => {
              unreadable.current.delete(id);
              refreshLayouts([marker(id)]);
            },
            unreadableIdentity(id),
          );
        }
        continue;
      }
      unreadable.current.delete(id);
      clear(unreadableIdentity(id));
      if (!before) {
        insert(disk);
        setRecoveries((all) => [
          ...all,
          ...savedDrafts(workspaceId, prefix, new Map([[id, disk]]), versionId),
        ]);
        continue;
      }
      setUnavailable((all) => (all.includes(id) ? all.filter((v) => v !== id) : all));
      // A share can reach the Room while its layout stays the same, has
      // unsaved edits, or waits for review.
      let local = latest.current.get(id)!;
      if (sharing(local.channel) !== sharing(disk.channel)) {
        const { roomShared: _roomShared, fileLinks: _fileLinks, ...channel } = local.channel;
        const { roomShared, fileLinks } = disk.channel;
        local = {
          ...local,
          channel: {
            ...channel,
            ...(roomShared === undefined ? {} : { roomShared }),
            ...(fileLinks === undefined ? {} : { fileLinks }),
          },
        };
        publish(local);
      }
      const review = token.review;
      const dirty = local.layout !== before.layout || paused.current.has(id);
      if (review && review.disk.hash !== disk.hash)
        report("This canvas changed. Review the latest saved layout.");
      if (
        review &&
        recoveries.includes(review) &&
        review.disk.hash === disk.hash &&
        (review.active ? review.draft === local.layout : !dirty)
      ) {
        paused.current.delete(id);
        written.current.set(id, disk);
        publish(disk);
        if (token.choice === "restore")
          edit(id, () => recoveryLayout(review) ?? review.draft, review);
        else {
          if (review.active) clearCopy(id);
          forget(review);
        }
        setRecoveries((all) => all.filter((r) => r !== review));
        continue;
      }
      if (before.hash === disk.hash && !dirty && !review) continue;
      const draft = local.layout;
      // A newly opened local app can be absent on disk but survive the merge.
      const proposed = { draft, disk, base: before.layout };
      const protect =
        protectApps(draft, disk.layout) &&
        protectApps(draft, recoveryLayout(proposed) ?? disk.layout);
      if ((dirty || protect) && !equal(draft, disk.layout)) {
        // A deferred removal must remain a choice after restart. Merging from
        // the old layout would silently accept the removal.
        const base = protect ? undefined : before.layout;
        const previous = paused.current.get(id);
        paused.current.set(id, protect ? "replace" : "merge");
        if (protect !== (previous === "replace")) void checkpoint(id);
        setRecoveries((all) => [
          { draft, base, disk, active: true },
          ...all.filter((r) => !r.active || r.draft.id !== id),
        ]);
      } else {
        paused.current.delete(id);
        clearCopy(id);
        adopt(disk);
      }
    }
  }, [query.value]);

  useEffect(() => {
    live.current = true;
    // Healthy initial canvases were just loaded by loadHome; recheck initially
    // unavailable canvases immediately so their notices surface, and defer full
    // reconciliation past startup so the loadHome->subscription gap still heals
    // without triggering a duplicate startup IPC waterfall.
    if (initialUnavailable.length) refreshLayouts(initialUnavailable.map(marker));
    let idleId: number | null = null;
    const reconcileTimer = setTimeout(() => {
      if (!live.current) return;
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(
          () => {
            idleId = null;
            if (live.current) refreshLayouts();
          },
          { timeout: 2000 },
        );
      } else {
        refreshLayouts();
      }
    }, 1000);
    return () => {
      live.current = false;
      clearTimeout(reconcileTimer);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      reads.cancel();
    };
  }, [refreshLayouts, reads]);
  useEffect(
    () =>
      registerPendingEditorDraft(
        () =>
          unsafe.current.size > 0 ||
          [...writers.current.keys()].some((id) => !stalled.current.has(id)),
        async (options) => {
          await Promise.all(writers.current.values());
          if (!options?.captureOnFailure) await saveForVersionChange.current();
          await Promise.all([...unsafe.current].map((id) => checkpoint(id)));
          if (unsafe.current.size) throw Error("Couldn’t save the latest canvas layout.");
        },
        () => {
          for (const id of writers.current.keys())
            if (!unsafe.current.has(id)) stalled.current.add(id);
        },
        undefined,
        undefined,
        () => unwritten().length > 0,
      ),
    [],
  );

  const unwritten = () =>
    [...latest.current.values()].filter(
      ({ layout }) => layout !== written.current.get(layout.id)?.layout,
    );
  // A recovery copy is enough to close on, but not to change versions on: the
  // layout belongs to the version being left. Save it once more, then ask.
  const saveForVersionChange = useRef(async () => {});
  saveForVersionChange.current = async () => {
    for (const { layout } of unwritten())
      if (!paused.current.has(layout.id)) edit(layout.id, (value) => ({ ...value }));
    await Promise.all(writers.current.values());
    const left = unwritten();
    if (!left.length) return;
    for (const { layout: draft } of left) {
      const { id } = draft;
      if (paused.current.has(id)) continue;
      const disk = written.current.get(id)!;
      paused.current.set(id, "merge");
      setRecoveries((all) => [
        { draft, base: disk.layout, disk, active: true },
        ...all.filter((r) => !r.active || r.draft.id !== id),
      ]);
    }
    throw new VersionChangeRefused(
      `The layout of “${left[0]!.layout.title}” could not be saved. Open that canvas and choose Review changes, then try again.`,
    );
  };

  function resolveDraft(review: Recovery, choice: "restore" | "discard") {
    const { id } = review.draft;
    if (!live.current || writers.current.has(id) || unavailable.includes(id)) return;
    pending.current.set(id, { review, choice });
    void query.retry();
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

  function adopt(disk: CanvasRecord) {
    const { id } = disk.layout;
    written.current.set(id, disk);
    publish(disk);
    if (!live.current) return;
    const matches = recoveries.filter((r) => r.draft.id === id && equal(r.draft, disk.layout));
    matches.forEach(forget);
    setRecoveries((all) =>
      all.filter((r) => !matches.includes(r)).map((r) => (r.draft.id === id ? { ...r, disk } : r)),
    );
  }

  function finishWrite(canvas: string) {
    writers.current.delete(canvas);
    changing.current.delete(canvas);
    notifyPendingEditorDraftSettled();
    if (live.current) {
      if (pending.current.has(canvas)) reads.schedule();
      setSaving((n) => n - 1);
    }
  }

  // Unlike a drag, closing a canvas must wait for the exact layout the person confirmed.
  async function setDeleted(record: CanvasRecord, deleted: boolean) {
    const { id } = record.layout;
    if (!live.current || changing.current.has(id)) return;
    if (
      writers.current.has(id) ||
      paused.current.has(id) ||
      copies.current.has(id) ||
      unavailable.includes(id)
    )
      throw Error("Finish saving or reviewing this canvas first.");
    if (written.current.get(id)?.hash !== record.hash || !!record.layout.deleted === deleted)
      throw new LayoutConflict();
    const layout = { ...record.layout };
    if (deleted) layout.deleted = true;
    else delete layout.deleted;
    changing.current.add(id);
    setSaving((n) => n + 1);
    const job = saveCanvas(workspaceId, layout, record.hash, versionId).then((hash) => {
      const saved = { ...record, layout, hash };
      adopt(saved);
      return saved;
    });
    writers.current.set(
      id,
      job.then(
        () => {},
        () => {},
      ),
    );
    try {
      return await job;
    } catch (cause) {
      if (live.current) refreshLayouts([marker(id)]);
      throw cause;
    } finally {
      finishWrite(id);
    }
  }

  function edit(canvas: string, change: (layout: Layout) => Layout, restore?: Recovery): boolean {
    const record = latest.current.get(canvas);
    if (
      !record ||
      !live.current ||
      changing.current.has(canvas) ||
      (record.layout.deleted && !restore)
    )
      return false;
    const layout = change(record.layout);
    if (layout === record.layout) return false;
    if (!Layout.safeParse(layout).success || !sameCanvas(record.layout, layout)) {
      report("This change doesn’t fit the canvas. Your previous layout is unchanged.");
      return false;
    }
    publish({ ...record, layout });
    void checkpoint(canvas, restore);
    if (paused.current.has(canvas)) {
      setRecoveries((all) =>
        all.map((r) => (r.active && r.draft.id === canvas ? { ...r, draft: layout } : r)),
      );
      return true;
    }
    if (writers.current.has(canvas)) return true;
    setSaving((n) => n + 1);
    const flush = async () => {
      while (written.current.get(canvas)!.layout !== latest.current.get(canvas)!.layout) {
        const next = latest.current.get(canvas)!;
        const base = written.current.get(canvas)!;
        const saved = restore
          ? {
              ...base,
              layout: next.layout,
              hash: await saveCanvas(workspaceId, next.layout, base.hash, versionId),
            }
          : await saveChanges(workspaceId, base, next.layout, versionId);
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
          paused.current.set(canvas, "merge");
          refreshLayouts();
        }
        const file = copies.current.get(canvas)!;
        const writing = file.writing;
        void writing.then(() => {
          if (!live.current || copies.current.get(canvas) !== file || file.writing !== writing)
            return;
          if (cause instanceof LayoutVersionChanged)
            report(
              `Your last change to “${layout.title}” belongs to the version you left. dohc offers it when you open that version again.`,
            );
          else if (unsafe.current.has(canvas))
            report("Couldn't save a recovery copy. Keep this window open.", cause, retry);
          else if (!(cause instanceof LayoutConflict))
            report(
              "Couldn’t save " + layout.title + ". A draft is available when you restart.",
              cause,
              retry,
            );
        });
      })
      .finally(() => finishWrite(canvas));
    writers.current.set(canvas, job);
    return true;
  }

  return {
    records,
    setDeleted,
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
