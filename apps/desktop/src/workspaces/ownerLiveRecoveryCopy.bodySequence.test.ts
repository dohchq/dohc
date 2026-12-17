// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import type { Attrs, Node as ProseMirrorNode } from "@tiptap/pm/model";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { person, stopEveryone, type Person } from "@dohc/ydoc-projection/body-sequence-testing";
import type { OwnerYDocOutboxRecovery } from "@dohc/workspace-engine-client";
import {
  existsInWorkspace,
  keepOnThisComputer,
  liveRecoveryPackage,
  saveLiveRecoveryCopy,
} from "./ownerLiveRecoveryCopy";
import { directDocumentProjection } from "./documentProjection";
import { createDurableFile } from "./workspaceFiles";
import { createTestScratch } from "./testTemp";
import { openedLocalState } from "../testing/preparedLocalState";

afterEach(stopEveryone);

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const NOTE =
  "# Plan\n\nStart here.\n\n- [ ] tick me\n\n1. Pack\n2. Eat\n\n> one\n>\n> two\n\nSum $x^2$ here.\n\nBottom\n";
const LISTED =
  "***\n\n## Kept edits that aren't in this copy\n\nThese edits were kept on the computer that made them. A change saved at the same moment removed or replaced the place they were made, so the note above doesn't have them.\n\n";

type Step = (editor: Person) => void;

function conflict(
  mine: Step,
  theirs: Step,
  seen = false,
  { note = NOTE, before, owner = 1 }: { note?: string; before?: Step; owner?: number } = {},
): OwnerYDocOutboxRecovery {
  const start = markdownToYDoc(note);
  let baseUpdate = Y.encodeStateAsUpdate(start);
  start.destroy();
  if (before) {
    const author = person(baseUpdate, 3);
    before(author);
    baseUpdate = Y.encodeStateAsUpdate(author.doc);
  }
  const me = person(baseUpdate, owner);
  const other = person(baseUpdate, 2);
  mine(me);
  const update = Y.mergeUpdates(me.sent);
  if (seen) other.receive(update);
  theirs(other);
  const checkpoint = Y.encodeStateAsUpdate(other.doc);
  return {
    outboxId: "outbox",
    binding: {
      workspaceId: "workspace",
      mainVersionId: "main",
      objectId: "object",
      lineageClaimId: "a".repeat(64),
      currentPath: "notes/plan.md",
      selectorPaths: ["notes/plan.md"],
      restoreFenceGeneration: 0,
    },
    baseUpdateDigest: sha256(baseUpdate),
    baseUpdate,
    checkpoint,
    checkpointDigest: sha256(checkpoint),
    state: "quarantined",
    pendingBytes: update.byteLength,
    oldestEntryAtMs: 1_001,
    entries: [
      {
        sequence: 1,
        appendKey: "append-1",
        deliveryId: "delivery-1",
        updateDigest: sha256(update),
        update,
        byteLength: update.byteLength,
        createdAtMs: 1_001,
      },
    ],
    quarantineReason: "invalid-update",
    observedBinding: null,
    retryDeliveryId: null,
  };
}

function find(editor: Person, test: (node: ProseMirrorNode) => boolean) {
  let found: { node: ProseMirrorNode; pos: number } | null = null;
  editor.view.state.doc.descendants((node, pos) => {
    if (found === null && test(node)) found = { node, pos };
    return found === null;
  });
  if (found === null) throw new Error("no such node in the note");
  return found as { node: ProseMirrorNode; pos: number };
}

const named = (type: string, text?: string) => (node: ProseMirrorNode) =>
  node.type.name === type && (text === undefined || node.textContent === text);

function markup(
  editor: Person,
  test: (node: ProseMirrorNode) => boolean,
  type: string | null,
  attrs: Attrs,
) {
  const { node, pos } = find(editor, test);
  const { view } = editor;
  view.dispatch(
    view.state.tr.setNodeMarkup(pos, type === null ? undefined : view.state.schema.nodes[type], {
      ...node.attrs,
      ...attrs,
    }),
  );
}

function remove(editor: Person, test: (node: ProseMirrorNode) => boolean) {
  const { node, pos } = find(editor, test);
  editor.view.dispatch(editor.view.state.tr.delete(pos, pos + node.nodeSize));
}

const tick = (checked: boolean) => (editor: Person) =>
  markup(editor, named("taskItem", "tick me"), null, { checked });
const level = (to: number) => (editor: Person) =>
  markup(editor, named("heading", "Plan"), null, { level: to });
const list =
  (type: string, attrs: Attrs = {}) =>
  (editor: Person) =>
    markup(
      editor,
      (node) => node.type.name.endsWith("List") && node.textContent === "PackEat",
      type,
      attrs,
    );
const both =
  (...steps: Step[]) =>
  (editor: Person) => {
    for (const step of steps) step(editor);
  };

async function saved(recovery: OwnerYDocOutboxRecovery) {
  const root = await createTestScratch("dohc-live-recovery-");
  const local = { workspaceId: "live-recovery", rootPath: root };
  await openedLocalState(local);
  const copy = await saveLiveRecoveryCopy(
    liveRecoveryPackage(recovery, {
      path: "notes/plan.md",
      reason: "invalid-update",
      storedOn: "this-computer",
    }),
    {
      create: (relative: string, text: string) => createDurableFile(root, relative, text),
      keep: keepOnThisComputer(local),
      exists: existsInWorkspace(local),
    },
    directDocumentProjection,
  );
  return {
    notInNote: copy.notInNote,
    markdown: await readFile(join(root, copy.copyPath!), "utf8"),
  };
}

it.each<[string, Step, Step, boolean, string, string, number]>([
  [
    "a tick on a to-do someone else deleted",
    tick(true),
    (editor) => remove(editor, named("taskList")),
    false,
    NOTE.replace("- [ ] tick me\n\n", ""),
    "Ticked a to-do that was deleted.\n",
    1,
  ],
  [
    "a heading level someone else set at the same moment",
    level(2),
    level(3),
    false,
    NOTE.replace("# Plan", "### Plan"),
    'Set level to 2 on "Plan". The note has 3.\n',
    1,
  ],
])(
  "lists %s at the end of a format-2 note's readable copy",
  async (_case, mine, theirs, seen, note, listed, count) => {
    const copy = await saved(conflict(mine, theirs, seen));
    expect(copy.markdown).toBe(listed === "" ? note : `${note}\n${LISTED}${listed}`);
    expect(copy.notInNote).toBe(count);
  },
);

it("lists a tick on a to-do someone else's bulleted list shows as a list item", async () => {
  const copy = await saved(
    conflict(
      both(
        (editor) => {
          const { node, pos } = find(editor, named("orderedList"));
          const { schema } = editor.view.state;
          const items: ProseMirrorNode[] = [];
          node.forEach((item) =>
            items.push(schema.nodes.taskItem!.create({ checked: false }, item.content)),
          );
          editor.view.dispatch(
            editor.view.state.tr.replaceWith(
              pos,
              pos + node.nodeSize,
              schema.nodes.taskList!.create(null, items),
            ),
          );
        },
        (editor) => markup(editor, named("taskItem", "Pack"), null, { checked: true }),
      ),
      list("bulletList"),
    ),
  );
  expect(copy.markdown).toContain('Set checked to true on "Pack". The note has it as a listItem.');
  expect(copy.notInNote).toBe(2);
});
