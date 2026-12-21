import { isDeepStrictEqual } from "node:util";
import { posix } from "node:path";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { LinksWorkResult } from "@dohc/workspace-contracts/links";
import type { MomentAuthor } from "@dohc/workspace-contracts/engine";
import { Layout, marker, workReferences } from "../canvasLayout";
import type { PrivateAskSource } from "../ipc/bridgeContract";
import type { ChatScope } from "../ipc/chatScope";
import type { createLinkedRoomReader } from "../workspaces/linkedRoom";
import { roomChannel, roomOf } from "../workspaces/room";
import type { WorkspaceEngineCapture } from "../workspaces/workspaceEngineCapture";
import {
  historyMomentPathsAdmitted,
  historyPathAdmission,
  readWorkspaceEnginePolicy,
} from "../workspaces/workspaceEnginePolicyFile";
import type { AskSelection, AskTarget } from "./privateAsk";

function unavailable(): never {
  throw Error(
    "This selection changed or is no longer available. Open the canvas and select it again.",
  );
}

function authorship(author: MomentAuthor) {
  if (author.kind === "named") return "Account " + author.userId;
  if (author.kind === "human" && author.relayConfirmed) return "Account " + author.humanId;
  if (author.kind === "link" || author.kind === "public") return "Link visitor";
  if (author.kind === "agent" || author.kind === "automation") return author.kind;
  return "Unverified author";
}

const quote = (text: string) =>
  text
    .replace(/\r\n?|\u2028|\u2029/gu, "\n")
    .split("\n")
    .map((line) => "> " + line)
    .join("\n");

export async function privateAskEvidence(
  source: PrivateAskSource,
  signal: AbortSignal,
  host: {
    identity: string;
    scope: ChatScope;
    access: "view" | "comment" | "edit";
    history: Pick<WorkspaceEngineCapture, "readMoment">;
    assertCurrent(): void;
    layout(path: string): Promise<string | null>;
    links(
      references: string[],
      signal: AbortSignal,
    ): Promise<LinksWorkResult & { lists?: Map<string, DatasetDescription> }>;
    readRoomMessage: ReturnType<typeof createLinkedRoomReader>;
    describe(datasetId: string): Promise<DatasetDescription>;
  },
): Promise<AskSelection> {
  const { workspaceId, origin, canvasFolder } = source;
  const received = host.scope.kind === "share";
  const check = () => {
    signal.throwIfAborted();
    host.assertCurrent();
  };
  const inCanvas = (path: string) => path.startsWith(canvasFolder + "/");
  const readMessage = async (roomId: string | null, signal: AbortSignal) => {
    if (origin.kind !== "message") return;
    if (!roomId) unavailable();
    const { store } = host.scope;
    const { threadId, messageId } = origin;
    if (received) {
      const result = await host.readRoomMessage(workspaceId, threadId, messageId, signal);
      signal.throwIfAborted();
      check();
      if (!result) throw Error("This shared Room message could not be verified.");
      const { room, message } = result;
      const view = host.scope.workspace.shareView;
      if (
        message.threadId !== threadId ||
        message.messageId !== messageId ||
        !message.body.trim() ||
        room.channelWireId !== roomId ||
        room.fileShareId !== view?.shareId ||
        room.ownerWorkspaceId !== view.receivedIdentity?.receivedSource ||
        room.granterUserId !== view.granterUserId ||
        room.recipientUserId !== view.recipientUserId ||
        room.access !== (host.access === "view" ? "read-only" : "read-write")
      )
        unavailable();
      return { ...message, kind: message.authorKind, room };
    }
    const channel = roomChannel(await store.getThread({ workspaceId, threadId }));
    if (!channel || channel.folder !== canvasFolder) unavailable();
    const wireId = await store.getChannelWireId({ workspaceId, channelId: channel.channelId });
    if (roomOf(channel, wireId)?.wireId !== roomId) unavailable();
    const message = await store.getMessage({ workspaceId, messageId });
    if (message.threadId !== threadId || message.deletedAtMs !== undefined || !message.body.trim())
      unavailable();
    const { authorUserId, author, createdAtMs, body } = message;
    return { authorUserId, kind: author.kind, createdAtMs, body, room: undefined };
  };
  const current = async (signal: AbortSignal) => {
    check();
    const layout = Layout.parse(
      JSON.parse((await host.layout(marker(canvasFolder.slice(7)))) ?? "null"),
    );
    if (layout.deleted || "canvas-" + layout.id !== canvasFolder) unavailable();
    const refs = [...new Set(workReferences(layout.cards))];
    // An empty canvas still has a grant to verify before quoting a message.
    const work = refs.length || received ? await host.links(refs, signal) : null;
    check();
    const targets: AskTarget[] = [];
    for (const { open } of work?.links ?? []) {
      if (
        open?.to === "file" &&
        fileKindForPath(open.path).displayKind === "markdown" &&
        (!received || inCanvas(open.path))
      )
        targets.push({ path: open.path });
      if (open?.to === "data" && open.recordId === undefined && (received || open.datasetPath)) {
        const { datasetId, tableId } = open;
        const list = received
          ? work?.lists?.get(datasetId)
          : await host.describe(datasetId).catch(() => null);
        check();
        if (!list || list.archived || list.datasetId !== datasetId) continue;
        const ops = list.operations.filter(
          (op) => op.tableId === tableId && (op.access === "link" || op.access === "helper"),
        );
        const reads = ops.filter((op) => op.readOnly).map((op) => op.operationId);
        if (!reads.length) continue;
        targets.push({
          ...(received ? {} : { path: open.datasetPath }),
          name: list.name,
          datasetId,
          tableId,
          revision: list.revision,
          revisionSha256: list.revisionSha256,
          reads,
          edits: ops
            .filter((op) => !op.readOnly && op.kind !== "action")
            .map((op) => op.operationId),
        });
      }
    }
    const message = await readMessage(layout.roomId, signal);
    check();
    return { roomId: layout.roomId, targets, message };
  };
  const initial = await current(signal);
  let bytes = 0;
  const quoted = (text: string) => {
    const part = quote(text);
    bytes += Buffer.byteLength(part) + (bytes ? 2 : 0);
    const limit = 4 * 1024 * 1024;
    if (bytes > limit)
      throw Error(
        "Selected evidence is " +
          bytes +
          " bytes. Select fewer changes to stay within " +
          limit +
          " bytes.",
      );
    return part;
  };
  let evidence: string;
  const preview: string[] = [];
  if (origin.kind === "message") {
    if (!initial.message) unavailable();
    const { authorUserId, kind, createdAtMs, body } = initial.message;
    preview.push(body);
    const by = authorUserId ? "Account " + authorUserId : "Unverified author";
    evidence = quoted(`${by} (${kind}), ${new Date(createdAtMs).toISOString()}\n${body}`);
  } else {
    if (host.access !== "edit") throw Error("You need Edit access to ask about earlier versions.");
    const policy = received
      ? null
      : historyPathAdmission(await readWorkspaceEnginePolicy(host.scope.workspace.rootPath));
    const parts: string[] = [];
    for (const id of new Set(origin.momentIds)) {
      check();
      const detail = await host.history.readMoment(id);
      if (!detail || detail.protected) unavailable();
      const m = detail.moment;
      if (
        m.versionId !== "main" ||
        !historyMomentPathsAdmitted((path) => inCanvas(path) && (!policy || policy(path)), m)
      )
        unavailable();
      const authors = m.authors?.map(authorship).join(", ") || "Unverified author";
      const name =
        m.path === canvasFolder + "/canvas.dohc.json" ? "Layout" : posix.basename(m.path);
      const action =
        m.metadata.origin === "restore"
          ? "restored"
          : { delete: "deleted", write: "saved", rename: "renamed" }[m.operation];
      preview.push(name + " " + action);
      const { before, after } = m.payload;
      const summary = [
        authors + " · " + new Date(m.recordedAtMs).toISOString(),
        m.operation + " " + m.path,
      ];
      if (before)
        summary.push(
          "Before (" + before.path + ")",
          before.contentKind === "binary" ? "Binary file" : before.text,
        );
      if (m.operation !== "delete")
        summary.push("After", after.contentKind === "binary" ? "Binary file" : after.text);
      parts.push(quoted(summary.join("\n")));
    }
    evidence = parts.join("\n\n");
  }
  check();
  const room = initial.message?.room;
  return {
    identity: room ? JSON.stringify([host.identity, room]) : host.identity,
    writableRoomShareId: room?.access === "read-write" ? room.roomShareId : undefined,
    preview: preview.join("\n"),
    access: received ? host.access : "owner",
    evidence,
    targets: initial.targets,
    assertCurrent: check,
    async refresh(signal) {
      if (!isDeepStrictEqual(initial, await current(signal))) unavailable();
    },
  };
}
