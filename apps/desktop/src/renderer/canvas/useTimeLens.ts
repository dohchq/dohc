import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  EngineMomentRecord,
  HistoryCursor,
  ListWorkspaceFilesResult,
} from "../../ipc/bridgeContract";
import { isPathTaken } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dirnameOf } from "../path";
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { canSaveSibling } from "./canvasTakeLinks";
import { canLinkInRoom } from "./CanvasRoom";
import { holdTypeAhead } from "./typeAhead";
import { pageSaves, savedText, saveKey, type Save } from "./timeLens";
import type { CanvasContext, Point } from "./types";

const hidden = "History is hidden until dohc can read this home’s access rules.";
const unavailable = "This save is no longer available. Refresh to check again.";
const catchingUp = "History is still catching up. Try again in a moment.";

function visibilityFor(listing: ListWorkspaceFilesResult, path: string) {
  const { visibility, files } = listing;
  if (visibility.status !== "ready" || !files.some((f) => f.path === path && f.kind === "file"))
    return null;
  const policy = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
  return policy(path).visibility === "visible" ? policy : null;
}

type Slice = {
  cursor: HistoryCursor;
  prior: EngineMomentRecord[];
  objectId: string;
  revision: number;
  depth: number;
};

// Only the endpoints and the save under the playhead need bodies. Across
// ordinary saves retain the playhead's identity, never the old text.
export function useTimeLensHistory(workspaceId: string, path: string, revision: number) {
  const session = useWorkspaceSession();
  const [loaded, setSlice] = useState<Slice>();
  const slice = loaded?.revision === revision ? loaded : undefined;
  const [chosen, pin] = useState<string>();
  const timeline = useWorkspaceQuery(session, {
    key: JSON.stringify([path, revision, slice?.cursor]),
    load: async (signal) => {
      const listing = await bridge().listWorkspaceFiles({ workspaceId, filePath: path });
      const visible = visibilityFor(listing, path);
      if (!visible) return { message: "This page is unavailable or hidden." };
      // File Inspector resolves an owned file's stable id through the same read.
      retry: for (const delay of [0, 100, 250, 500, 1000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        signal.throwIfAborted();
        const file = await bridge().listFileChats({ workspaceId, path });
        signal.throwIfAborted();
        if ("status" in file) continue;
        const objectId = file.fileObjectId;
        if (!objectId) return { message: "History hasn’t recorded this page yet." };
        if (slice && slice.objectId !== objectId) return { message: unavailable };
        let cursor = slice?.cursor;
        let depth = slice?.depth ?? 0;
        const saves = [...(slice?.prior ?? [])].filter(
          (m) => visible(m.path).visibility === "visible",
        );
        // A new save invalidates the cursor fence. Seek only as far as the
        // reader has already gone, plus one page for a shifted boundary.
        do {
          const result = await bridge().listEngineMoments({
            workspaceId,
            objectId,
            limit: 50,
            ...(cursor && { cursor }),
          });
          signal.throwIfAborted();
          if ("status" in result) {
            if (result.status === "updating") continue retry;
            return { message: hidden };
          }
          if (result.activeVersionId !== "main") return { message: unavailable };
          saves.push(
            ...pageSaves(result.moments, objectId).filter(
              (m) => visible(m.path).visibility === "visible",
            ),
          );
          cursor = result.nextCursor ?? undefined;
          depth++;
        } while (
          !slice &&
          cursor &&
          depth <= (loaded?.depth ?? 0) + 1 &&
          chosen &&
          !saves.some((moment) => saveKey({ moment }) === chosen)
        );
        const more = cursor ? { cursor, prior: saves, objectId, revision, depth } : undefined;
        const head = saves[0];
        if (!head) return { message: "No saved page text here yet.", more };
        const read = await bridge().readEngineMoment({ workspaceId, momentId: head.id });
        if ("status" in read && read.status === "policy-unreadable") return { message: hidden };
        const latest = savedText({ moment: head }, read.moment);
        if (latest === null) return { message: unavailable };
        const points: Save[] = saves.map((moment) => ({ moment }));
        if (more) return { points, latest, more };
        // A home can start recording with an edit. Its preimage has no
        // timestamp of its own, so explicitly label it "Before".
        const oldest = saves[saves.length - 1]!;
        signal.throwIfAborted();
        const first =
          oldest === head
            ? read
            : await bridge().readEngineMoment({ workspaceId, momentId: oldest.id });
        if ("status" in first && first.status === "policy-unreadable") return { message: hidden };
        const after = savedText({ moment: oldest }, first.moment);
        const before = savedText({ moment: oldest, before: true }, first.moment);
        if (before !== null && before !== after) points.push({ moment: oldest, before: true });
        return { points, latest, before, after, oldest };
      }
      return { message: catchingUp };
    },
  });
  const data = timeline.value;
  const points = data?.points ?? [];
  const pinned = points.findIndex((p) => saveKey(p) === chosen);
  const index = pinned >= 0 ? pinned : points.length > 1 ? 1 : 0;
  const save = points[index];
  useLayoutEffect(() => {
    if (save) pin(saveKey(save));
  }, [save]);
  const cached = save?.before
    ? data?.before
    : index === 0
      ? data?.latest
      : save?.moment === data?.oldest
        ? data?.after
        : undefined;
  const body = useWorkspaceQuery(session, {
    key: JSON.stringify([path, revision, save && saveKey(save), cached !== undefined]),
    manual: !save || cached !== undefined,
    load: async (signal) => {
      // Scrubbing quickly should not send an IPC for every tick crossed.
      await new Promise((resolve) => setTimeout(resolve, 55));
      signal.throwIfAborted();
      const read = await bridge().readEngineMoment({ workspaceId, momentId: save.moment.id });
      return {
        blocked: "status" in read && read.status === "policy-unreadable",
        text: savedText(save, read.moment),
      };
    },
  });
  const blocked = body.value?.blocked;
  const past = cached !== undefined ? cached : body.value?.text;
  const message =
    timeline.error || body.error
      ? "Could not load the saved text."
      : blocked
        ? hidden
        : (data?.message ?? (past === null ? unavailable : undefined));
  const more = !blocked && data?.more;
  return {
    points: blocked ? [] : points,
    save: blocked ? undefined : save,
    index,
    choose: (next: number) => pin(saveKey(points[next]!)),
    message,
    latest: blocked ? undefined : data?.latest,
    past,
    older: more ? () => setSlice(more) : undefined,
  };
}

type Recovery = {
  save: Save;
  path: string;
  title: string;
  text: string;
  at: Point;
  beside: boolean;
};

async function createNote(ctx: CanvasContext, request: Recovery, signal: AbortSignal) {
  const used = new Set(
    [...ctx.files.map((f) => f.path), ...ctx.folders].map((p) => p.toLowerCase()),
  );
  const stem = pageFileStem("Recovered " + request.title, bridge().platform, "Recovered note");
  const folder = request.beside ? dirnameOf(request.path) : ctx.folder;
  for (;;) {
    signal.throwIfAborted();
    const relativePath = nextPagePath(folder, stem, used, bridge().platform);
    try {
      return await bridge().createWorkspaceFile({
        workspaceId: ctx.workspaceId,
        relativePath,
        initialText: request.text,
        expectedVersionId: "main",
        exclusive: true,
      });
    } catch (cause) {
      if (!isPathTaken(cause)) throw cause;
      used.add(relativePath.toLowerCase());
    }
  }
}

// History is private to the owner. Copying a passage to this canvas is a
// separate action. Check the current audience again, as CanvasPaste does.
export function useLensRecovery(ctx: CanvasContext, close: () => void, scope: string) {
  const [request, start] = useState<Recovery & { scope: string }>();
  const [failure, fail] = useState<string>();
  const [blocked, block] = useState(false);
  const writing = useRef<AbortController | null>(null);
  const { workspaceId } = ctx;
  const retired = request?.scope !== scope;
  const checked = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, ctx.channel.id, scope, request?.save.moment.id]),
    manual: !request || retired,
    load: async (signal) => {
      if (!request) return null;
      const { path, save, text } = request;
      const [listing, file, read, rooms] = await Promise.all([
        bridge().listWorkspaceFiles({ workspaceId, filePath: path }),
        bridge().listFileChats({ workspaceId, path }),
        bridge().readEngineMoment({ workspaceId, momentId: save.moment.id }),
        bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
      ]);
      signal.throwIfAborted();
      const room = rooms.channels.find((c) => c.id === ctx.channel.id);
      const source = savedText(save, read.moment);
      if (
        visibilityFor(listing, path)?.(save.moment.path).visibility !== "visible" ||
        !("fileObjectId" in file) ||
        file.fileObjectId !== save.moment.objectId ||
        !source?.replace(/\r\n?/g, "\n").includes(text.replace(/\r\n?/g, "\n"))
      )
        return {
          blocked: true,
          message:
            "No note created. This page or its access rules changed. Refresh to check again.",
        };
      const privateRoom = !!room && canLinkInRoom(room);
      if (!privateRoom)
        return {
          blocked: false,
          message: "No note created. Recovery needs a canvas that dohc can confirm is private.",
        };
      if (
        request.beside &&
        (dirnameOf(path) !== dirnameOf(save.moment.path) || !canSaveSibling(ctx, path, privateRoom))
      )
        return {
          blocked: false,
          message: "No note created. The original folder is no longer available for recovery.",
        };
      return null;
    },
  });
  useLayoutEffect(
    () => () => {
      writing.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!request || checked.pending || writing.current) return;
    if (retired || checked.error || checked.value) {
      fail(checked.value?.message ?? "Could not verify access. No note was created.");
      block(checked.value?.blocked ?? true);
      start(undefined);
      return;
    }
    if (checked.value !== null) return;
    const controller = new AbortController();
    writing.current = controller;
    void createNote(ctx, request, controller.signal).then(
      (file) => {
        if (controller.signal.aborted) return;
        ctx.refresh();
        close();
        const hold = holdTypeAhead({ workspaceId, versionId: "main", path: file.path }, false);
        ctx.open({ kind: "file", path: file.path }, request.at, "edit", hold);
        ctx.notice("Recovered text in a new note. The original is unchanged.");
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        writing.current = null;
        fail(ipcErrorMessage(error, "Could not create a note. The original is unchanged."));
        start(undefined);
      },
    );
  }, [retired, checked.pending, checked.error, checked.value, request, ctx, close]);
  return {
    busy: !!request,
    failure,
    blocked,
    reset() {
      fail(undefined);
      block(false);
    },
    recover: (next: Recovery) => {
      fail(undefined);
      start({ ...next, scope });
    },
  };
}
