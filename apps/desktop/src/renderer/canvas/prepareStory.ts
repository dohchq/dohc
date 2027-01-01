import { verifyCanvasFiles } from "./verifyCanvasFiles";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { CURRENT_READING, markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { bridge } from "../bridge";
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
  if (!files.every(canPack))
    throw Error("Choose notes or pictures on a private local canvas in Main.");
  return verifyCanvasFiles(ctx, files, signal, purpose);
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
