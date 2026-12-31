import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { CURRENT_READING, markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { isMain } from "../../canvasLayout";
import { bridge } from "../bridge";
import { canLinkInRoom } from "./CanvasRoom";
import { playRoute, type PlayEdge } from "./canvasPlayModel";
import { readTakeNotes, sections } from "./canvasTakeNotes";
import type { PortableStory, StoryStop } from "./portableStory";
import { storyPicture } from "./storyPicture";
import { ownedPage, pageSaves, savedText } from "./timeLens";
import type { CanvasContext } from "./types";
import { canPack, type StoryFile } from "./storyFiles";

export function storyRoute(files: readonly StoryFile[], edges: readonly PlayEdge[]) {
  // Recompute the route on the chosen subset. Never include an exit label
  // whose source or destination was left out of the copy.
  const route = playRoute(files, files, edges);
  return {
    start: route.start ? route.index.get(route.start.id)! : 0,
    exits: files.map(({ id }) =>
      route.spatial
        ? []
        : (route.paths.get(id) ?? []).map(({ to, label }) => ({
            to: route.index.get(to)!,
            ...(label && { label }),
          })),
    ),
  };
}

export async function verifyStoryFiles(
  ctx: CanvasContext,
  files: readonly StoryFile[],
  signal: AbortSignal,
  purpose: "play" | "export" = "export",
) {
  if (
    !ctx.directOpen ||
    ctx.openVersion ||
    !canLinkInRoom(ctx.channel) ||
    !files.length ||
    !files.every(canPack)
  )
    throw Error("Choose notes or pictures on a private local canvas in Main.");
  const { workspaceId } = ctx;
  const [listing, { channels }, { activeVersionId }] = await Promise.all([
    bridge().listWorkspaceFiles({ workspaceId }),
    bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
    bridge().listWorkspaceVersions({ workspaceId }),
  ]);
  signal.throwIfAborted();
  const room = channels.find((entry) => entry.id === ctx.channel.id);
  const { visibility } = listing;
  if (activeVersionId !== "main" || !room || !canLinkInRoom(room) || visibility.status !== "ready")
    throw Error("Couldn’t confirm this canvas is private and available. Open it again to check.");
  const visible = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
  const present = new Set(
    listing.files
      .filter((f) => f.kind === "file" && visible(f.path).visibility === "visible")
      .map((f) => f.path),
  );
  for (let i = 0; i < files.length; i += 16) {
    signal.throwIfAborted();
    const batch = files.slice(i, i + 16);
    const { links } = await bridge().describeWorkReferences({
      workspaceId,
      references: batch.map((p) => p.reference),
    });
    signal.throwIfAborted();
    for (const {
      reference,
      source: { path },
    } of batch) {
      const link = links.find((l) => l.reference === reference);
      const policy = visible(path);
      if (policy.visibility !== "visible")
        throw Error("A file is no longer visible. Check the canvas and choose again.");
      if (purpose === "export" && policy.export !== "included")
        throw Error(
          "This home leaves “" +
            fileDisplayName(path) +
            "” out of exports. Deselect it and try again.",
        );
      if (
        !present.has(path) ||
        link?.open?.to !== "file" ||
        link.open.path !== path ||
        !isMain(link.versionId)
      )
        throw Error("A file moved or became unavailable. Check the canvas and choose again.");
    }
  }
  // Keep uses this same listing to check the new page's name and privacy.
  return { present, policy: visible, folders: listing.folders ?? ctx.folders };
}

// A local note can be seeded again from its Markdown on the next launch.
// Use the saved revision that survives that transition. Don't bind a print
// to the previous save while the words on screen are still settling.
export async function paperRevision(
  ctx: CanvasContext,
  file: StoryFile,
  signal: AbortSignal,
  objectId: string,
  markdown: string,
) {
  await verifyStoryFiles(ctx, [file], signal);
  const { workspaceId } = ctx;
  const unavailable = Error("Wait for this note to finish saving, then try again.");
  const result = await bridge().listEngineMoments({ workspaceId, objectId, limit: 50 });
  signal.throwIfAborted();
  if ("status" in result || result.activeVersionId !== "main") throw unavailable;
  const moment = pageSaves(result.moments, objectId)[0];
  if (!moment || moment.path !== file.source.path) throw unavailable;
  const detail = await bridge().readEngineMoment({ workspaceId, momentId: moment.id });
  signal.throwIfAborted();
  if ("status" in detail && detail.status === "policy-unreadable") throw unavailable;
  const saved = savedText({ moment }, detail.moment);
  if (saved == null) throw unavailable;
  // The original file may still have its own spelling or no final newline.
  // Compare it as the editor reads it, without rewriting the original bytes.
  if (saved !== markdown) {
    const reopened = markdownToYDoc(saved, CURRENT_READING);
    try {
      if (yDocToMarkdown(reopened) !== markdown) throw unavailable;
    } finally {
      reopened.destroy();
    }
  }
  return moment.id;
}

export async function prepareStory(
  ctx: CanvasContext,
  files: readonly StoryFile[],
  edges: readonly PlayEdge[],
  signal: AbortSignal,
): Promise<PortableStory> {
  await verifyStoryFiles(ctx, files, signal);
  const route = storyRoute(files, edges);
  const stops: StoryStop[] = [];
  // Decode one picture at a time and stop before accumulating more than the
  // existing HTML exporter can accept. The final HTML includes the reader too.
  let characters = 0;
  for (const file of files) {
    signal.throwIfAborted();
    const { path } = file.source;
    let body: StoryStop["body"];
    if (ownedPage(path)) {
      const { snapshots, direct } = await readTakeNotes(ctx, [file], signal);
      if (!direct) throw Error("The canvas is no longer private. No copy was saved.");
      const markdown = sections(snapshots[0]!).body;
      body = { kind: "note", markdown };
      characters += markdown.length;
    } else {
      const url = await storyPicture(ctx.workspaceId, file.source, signal);
      body = { kind: "image", url };
      characters += url.length;
    }
    checkStoryLength(characters);
    stops.push({ title: fileDisplayName(path), body, exits: route.exits[stops.length]! });
  }
  signal.throwIfAborted();
  return { title: ctx.title, stops, start: route.start };
}

export function checkStoryLength(characters: number) {
  const limit = 20 * 1024 * 1024;
  if (characters > limit)
    throw Error(
      `The copy uses ${characters.toLocaleString()} characters. The HTML limit is ${limit.toLocaleString()}. Choose fewer files.`,
    );
}
