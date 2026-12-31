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
import { nextPagePath, pageFileStem } from "../workbench/new-file-name";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { canLinkInRoom } from "./CanvasRoom";
import { holdTypeAhead } from "./typeAhead";
import { pageSaves, savedText, type Save } from "./timeLens";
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

type Slice = { cursor: HistoryCursor; prior: EngineMomentRecord[]; objectId: string };

// Mounted for one resolved page. Only read bodies for the newest save and
// the one under the playhead, regardless of how many pages are on screen.
export function useTimeLensHistory(workspaceId: string, path: string) {
  const session = useWorkspaceSession();
  const [slice, setSlice] = useState<Slice>();
  const [chosen, choose] = useState<number>();
  const timeline = useWorkspaceQuery(session, {
    key: JSON.stringify([path, slice?.cursor]),
    load: async (signal) => {
      const listing = await bridge().listWorkspaceFiles({ workspaceId, filePath: path });
      const visible = visibilityFor(listing, path);
      if (!visible) return { message: "This page is unavailable or hidden." };
      // File Inspector resolves an owned file's stable id through the same read.
      for (const delay of [0, 100, 250, 500, 1000]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        signal.throwIfAborted();
        const file = await bridge().listFileChats({ workspaceId, path });
        signal.throwIfAborted();
        if ("status" in file) continue;
        const objectId = file.fileObjectId;
        if (!objectId) return { message: "History hasn’t recorded this page yet." };
        if (slice && slice.objectId !== objectId) return { message: unavailable };
        const result = await bridge().listEngineMoments({
          workspaceId,
          objectId,
          limit: 50,
          ...(slice && { cursor: slice.cursor }),
        });
        signal.throwIfAborted();
        if ("status" in result) {
          if (result.status === "updating") continue;
          return { message: hidden };
        }
        if (result.activeVersionId !== "main") return { message: unavailable };
        const saves = [...(slice?.prior ?? []), ...pageSaves(result.moments, objectId)].filter(
          (m) => visible(m.path).visibility === "visible",
        );
        const more = result.nextCursor
          ? { cursor: result.nextCursor, prior: saves, objectId }
          : undefined;
        const head = saves[0];
        if (!head) return { message: "No saved page text here yet.", more };
        const read = await bridge().readEngineMoment({ workspaceId, momentId: head.id });
        if ("status" in read && read.status === "policy-unreadable") return { message: hidden };
        const latest = savedText({ moment: head }, read.moment);
        if (latest === null) return { message: unavailable };
        const points: Save[] = saves.map((moment) => ({ moment }));
        // A home can start recording with an edit. Its preimage has no
        // timestamp of its own, so explicitly label it "Before".
        const before = savedText({ moment: head, before: true }, read.moment);
        if (!more && points.length === 1 && before !== null && before !== latest)
          points.push({ moment: head, before: true });
        return { points, latest, before, more };
      }
      return { message: catchingUp };
    },
  });
  const data = timeline.value;
  const points = data?.points ?? [];
  const index = Math.min(chosen ?? 1, Math.max(0, points.length - 1));
  const save = points[index];
  const body = useWorkspaceQuery(session, {
    key: JSON.stringify([path, save?.moment.id, save?.before, index === 0]),
    manual: !save || index === 0 || save.before,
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
  const past = save?.before ? data?.before : index === 0 ? data?.latest : body.value?.text;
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
    choose,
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
};

async function createNote(ctx: CanvasContext, request: Recovery, signal: AbortSignal) {
  const used = new Set(
    [...ctx.files.map((f) => f.path), ...ctx.folders].map((p) => p.toLowerCase()),
  );
  const stem = pageFileStem("Recovered " + request.title, bridge().platform, "Recovered note");
  for (;;) {
    signal.throwIfAborted();
    const relativePath = nextPagePath(ctx.folder, stem, used, bridge().platform);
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
      if (!room || !canLinkInRoom(room))
        return {
          blocked: false,
          message: "No note created. Recovery needs a canvas that dohc can confirm is private.",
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
