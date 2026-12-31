import { cutText } from "@dohc/workspace-contracts/names";
import { useLayoutEffect } from "react";
import { isMain } from "../../canvasLayout";
import { allocateWorkspaceHeadingAnchors } from "../../workspaces/workspaceHeadings";
import {
  WYSIWYG_MARKDOWN_THRESHOLD_BYTES,
  utf8ByteLength,
} from "../../workspaces/workspaceTextLimits";
import { bridge } from "../bridge";
import { leafText } from "../editor/clipboardText";
import { extractOutline } from "../editor/outline";
import { pageFileStem } from "../workbench/new-file-name";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { createMarkdown } from "./CanvasFooter";
import { canLinkInRoom } from "./CanvasRoom";
import type { Passage } from "./canvasPassage";
import { passageMarkdown } from "./paperText";
import type { CanvasContext, Point } from "./types";

export type PassageCopy = Passage & { at: Point; epoch: number | undefined };

export function passageNote({ note, selection }: Passage) {
  const { from, to, $from } = selection;
  const text = $from.doc.textBetween(from, to, "\n", leafText);
  const headings = extractOutline($from.doc);
  const index = headings.findLastIndex((heading) => heading.pos <= from);
  const section =
    index < 0
      ? undefined
      : {
          text: headings[index]!.text,
          anchor: allocateWorkspaceHeadingAnchors(headings)[index]!.anchor,
        };
  return { text, initialText: passageMarkdown(text, note.source.path, section) };
}

// Mounted for one drop. A Room can become shared without a layout change,
// and a warm widget can keep its old name through a failed lookup.
export function CopyPassage({
  ctx,
  copy,
  done,
}: {
  ctx: CanvasContext;
  copy: PassageCopy;
  done: () => void;
}) {
  const { workspaceId } = ctx;
  const { note, at } = copy;
  const checked = useWorkspaceQuery(useWorkspaceSession(), {
    key: ctx.channel.id,
    load: async () => {
      if (!note.reference || !ctx.directOpen || ctx.openVersion) return false;
      const [rooms, sources] = await Promise.all([
        bridge().listChatChannels({ workspaceId, localOnly: true, omitFileThreads: true }),
        bridge().describeWorkReferences({ workspaceId, references: [note.reference] }),
      ]);
      const room = rooms.channels.find((channel) => channel.id === ctx.channel.id);
      const link = sources.links.find((source) => source.reference === note.reference);
      return (
        !!room &&
        canLinkInRoom(room) &&
        link?.open?.to === "file" &&
        isMain(link.versionId) &&
        link.open.path === note.source.path
      );
    },
  });
  useLayoutEffect(() => {
    if (checked.pending || (checked.value === undefined && !checked.error)) return;
    if (!checked.value) {
      ctx.notice("Couldn’t confirm the original note and a private canvas. No copy made.");
      done();
      return;
    }
    const { text, initialText } = passageNote(copy);
    const bytes = utf8ByteLength(initialText);
    if (bytes > WYSIWYG_MARKDOWN_THRESHOLD_BYTES) {
      ctx.notice(
        `Select less text. This note would be ${bytes.toLocaleString()} bytes. The editor limit is ${WYSIWYG_MARKDOWN_THRESHOLD_BYTES.toLocaleString()} bytes.`,
      );
      done();
      return;
    }
    const controller = new AbortController();
    const title = pageFileStem(cutText(text.trim().replace(/\s+/g, " "), 54), bridge().platform);
    void createMarkdown(ctx, { title, initialText, at, passage: controller.signal }).then(() => {
      if (!controller.signal.aborted) done();
    });
    return () => controller.abort();
  }, [checked.value, checked.pending, checked.error]);
  return null;
}
