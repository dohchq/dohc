import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { formatChatWorkReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import type { CliResultByVerb } from "@dohc/cli/protocol";
import { Layout, marker, print, widgetSource } from "../canvasLayout";
import { isCanvasFolder } from "../canvasFolder";
import { placeCards, widgetSize } from "../canvasPlacement";
import { readWorkspaceText } from "../workspaces/workspaceAssets";
import type { CliServerOptions, CliWorkspaceContext } from "./cliServer";
import { CliCommandError } from "./socketAdmission";
import { editOrigin } from "./socketWriter";

const roomRequired = "Ask a local agent in a private canvas Room to do this.";

export function keepCanvasLayout(path: string) {
  const name = path.toLowerCase();
  const folder = name.split("/")[0]!;
  if (
    isCanvasFolder(folder) &&
    (name === folder || name === marker(folder.slice("canvas-".length)))
  )
    throw new Error(
      "Use canvas place to add an app or list. Leave the canvas folder and layout file in place.",
    );
}

export async function roomCanvas(
  context: CliWorkspaceContext,
  options: CliServerOptions,
  reference?: string,
): Promise<CliResultByVerb["canvasRead" | "canvasPlace"]> {
  const { workspaceId, rootPath, run, store } = context;
  const current = () => options.agentRunSlot(workspaceId);
  const active = current()?.run;
  const room = active?.room;
  if (
    !run?.runId ||
    !active?.threadId ||
    !room ||
    !isCanvasFolder(room.folder) ||
    active.agentRunId !== run.runId ||
    active.agentId !== run.agentId ||
    active.depth !== 0 ||
    active.dispatch !== "run" ||
    context.joined ||
    context.readOnly ||
    !context.checkRoom
  )
    throw new CliCommandError(roomRequired);
  const { thread, channel } = await store.getThread({ workspaceId, threadId: active.threadId });
  if (
    thread.lane !== "chat" ||
    channel?.kind !== "channel" ||
    channel.type !== "chat" ||
    channel.folderPath !== room.folder ||
    (await store.getChannelWireId({ workspaceId, channelId: channel.id })) !== room.wireId
  )
    throw new CliCommandError("This Room changed. Open the canvas and ask again.");
  const id = room.folder.slice("canvas-".length);
  const path = marker(id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const verify = await context.checkRoom(room.wireId);
    const check = () => {
      const slot = current();
      if (
        !slot?.secret ||
        slot.run.agentRunId !== active.agentRunId ||
        slot.run.room?.wireId !== room.wireId
      )
        throw new CliCommandError("This Room run ended. Ask again in the Room.");
      verify();
    };
    check();
    let hash: string;
    let layout: Layout;
    try {
      if (
        !(await lstat(join(rootPath, room.folder))).isDirectory() ||
        !(await lstat(join(rootPath, path))).isFile()
      )
        throw Error("Expected a canvas folder and layout file.");
      const file = await readWorkspaceText(rootPath, path);
      if (file.truncated) throw Error("Incomplete layout");
      layout = Layout.parse(JSON.parse(file.text));
      hash = file.contentHash;
    } catch {
      throw new CliCommandError("Could not read this canvas. Check its layout file and reopen it.");
    }
    if (layout.id !== id || layout.roomId !== room.wireId)
      throw new CliCommandError("The canvas and Room no longer match. Reopen the intended canvas.");
    if (layout.deleted)
      throw new CliCommandError("This canvas was deleted. Restore it in Canvases before using it.");
    check();
    const { title, cards } = layout;
    if (!reference)
      return {
        title,
        folder: room.folder,
        references: cards.flatMap((c) => (c.reference === "room" ? [] : [c.reference])),
      };

    const result = await options.reads?.linksWork?.(context, { references: [reference] });
    const link = result?.links[0];
    const source = link?.reference === reference && link.open ? widgetSource(link.open) : undefined;
    if (!source || (source.kind !== "app" && source.kind !== "table"))
      throw new CliCommandError(
        "Choose an available app or list. Make a work link to its folder first.",
      );
    if (source.kind === "table") {
      const described = await context.dataset?.(
        {
          action: "describe",
          workspaceId,
          datasetPath: source.path,
          expectedDatasetId: source.datasetId,
        },
        null,
      );
      if (
        described?.kind !== "description" ||
        described.dataset.archived ||
        !described.dataset.operations.some(
          (op) => op.tableId === source.tableId && op.kind === "read" && op.readOnly,
        )
      )
        throw new CliCommandError(
          "This list is unavailable. Choose a current table with a read operation.",
        );
    } else if (
      !(await lstat(join(rootPath, source.path, "app.publish.json")).catch(() => null))?.isFile()
    ) {
      throw new CliCommandError("Finish the app's app.publish.json before placing it.");
    }
    check();
    const anchor = cards.find((card) => card.reference === "room")?.bounds;
    const at = { x: anchor ? anchor.x + anchor.width + 24 : 0, y: anchor?.y ?? 0 };
    const size = widgetSize(source);
    for (const { bounds: b } of cards.toSorted((a, b) => a.bounds.y - b.bounds.y)) {
      if (
        at.x < b.x + b.width + 16 &&
        at.x + size.width + 16 > b.x &&
        at.y < b.y + b.height + 16 &&
        at.y + size.height + 16 > b.y
      )
        at.y = b.y + b.height + 24;
    }
    const placed = placeCards(layout, [{ source, reference }], at, size, at, "reference");
    const receipt = {
      title,
      widgetId: placed.focus!.id,
      link: formatChatWorkReferenceToken(reference),
    };
    if (placed.layout === layout) return { ...receipt, status: "already-present" };
    if (!context.writeFiles)
      throw new CliCommandError("Open the owning home and try placing the widget again.");
    const saved = await context.writeFiles(
      [
        {
          path,
          expectedSha256: hash,
          contentBase64: Buffer.from(print(placed.layout)).toString("base64"),
        },
      ],
      editOrigin(context.writer),
      randomUUID(),
      {
        expectedVersionId: "main",
        check(target) {
          check();
          if (target !== path) throw new Error("The layout path changed. Reopen the canvas.");
        },
      },
    );
    if (saved.ok) {
      try {
        await options.onWrite?.(context, { path });
      } catch (error) {
        options.onError?.(error);
      }
      return { ...receipt, status: "placed" };
    }
    if (saved.currentSha256 === undefined) throw new CliCommandError(saved.reason);
  }
  throw new CliCommandError(
    "The canvas is still changing. Retry placement when the other edit finishes.",
  );
}
