import { StarterKit } from "@tiptap/starter-kit";
import { TableKit } from "@tiptap/extension-table";
import {
  DohcMarkdownTable,
  DohcTaskItem,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import * as Y from "yjs";
import { declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import { bindEngineYDoc, type EngineYDocTransport } from "../collab/engineYDocProvider";
import { desktopMarkdownExtensions } from "./extensions";
import { ListConversions } from "./listEditing";

export function liveEditorExtensions({ listConversions = false, resizable = false } = {}) {
  return [
    ...desktopMarkdownExtensions,
    StarterKit.configure({
      trailingNode: false,
      undoRedo: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
    }),
    ...(listConversions ? [ListConversions] : []),
    MarkdownBulletList,
    MarkdownListItem,
    MarkdownOrderedList,
    MarkdownTaskList,
    DohcTaskItem,
    TableKit.configure({ table: false }),
    resizable ? DohcMarkdownTable.configure({ resizable: true }) : DohcMarkdownTable,
  ];
}

/** Each editor sends its own changes to main. Tests choose when a peer receives them. */
export async function bindTestNote(baseline: Uint8Array) {
  let sequence = 0;
  const shipped: Uint8Array[] = [];
  let remote: ((update: Uint8Array, generation: number) => void) | null = null;
  const transport: EngineYDocTransport = {
    initializeDoc: declareBodySequence,
    open: async () => ({ available: true, initialUpdate: baseline, lineageGeneration: 1 }),
    stageLocalUpdate: () => ++sequence,
    applyLocalUpdate(update) {
      shipped.push(update);
    },
    onRemoteUpdate(listener) {
      remote = listener;
      return () => (remote = null);
    },
    onLineageReplacement: () => () => {},
    acknowledgeLineageReplacement: async () => [],
    close: async () => {},
  };
  const binding = await bindEngineYDoc(transport);
  const doc = binding.doc!;
  return {
    doc,
    async take() {
      await binding.flushPendingLocalUpdates();
      return Y.mergeUpdates(shipped.splice(0));
    },
    receive: (update: Uint8Array) => remote!(update, 1),
    destroy: () => binding.destroy(),
  };
}
