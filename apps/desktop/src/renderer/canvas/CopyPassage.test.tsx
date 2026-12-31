// @vitest-environment jsdom
import { getDohcProseMirrorSchema, parseRichdocMarkdown } from "@dohc/ydoc-projection";
import { markdownVerdict } from "@dohc/ydoc-projection/lossy-markdown";
import { TextSelection } from "@tiptap/pm/state";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { canvasContext } from "./canvasContext.testSupport";
import { CopyPassage, passageNote, type PassageCopy } from "./CopyPassage";
import { passageMarkdown } from "./paperText";
import { endTypeAhead } from "./typeAhead";

afterEach(() => {
  cleanup();
  endTypeAhead();
  vi.unstubAllGlobals();
});

const path = "Archive/Costs (A) #4%.md";
const text = "![image](poster.png) [[Private]]";
const schema = getDohcProseMirrorSchema();
const heading = schema.node("heading", { level: 2 }, schema.text("A ](trap)"));
const doc = schema.node("doc", null, [
  heading,
  heading,
  schema.node("paragraph", null, schema.text("Before " + text + " after")),
]);
const from = 2 * heading.nodeSize + 1 + "Before ".length;
const copy: PassageCopy = {
  selection: TextSelection.create(doc, from, from + text.length),
  note: {
    source: { kind: "file", path },
    id: "card",
    reference: "original",
    bounds: { x: 0, y: 0, width: 336, height: 244 },
    z: 1,
  },
  at: { x: 410, y: 30 },
  epoch: 1,
};

function setup() {
  const room = { id: "room", fileLinks: { kind: "any" }, roomShared: false };
  const link = { reference: "original", open: { to: "file", path }, versionId: "main" };
  const createWorkspaceFile = vi.fn(async () => ({ path: "canvas-1/Clipping.md" }));
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    createWorkspaceFile,
    listChatChannels: async () => ({ channels: [room] }),
    describeWorkReferences: async () => ({ links: [link] }),
  });
  const ctx = canvasContext({ folder: "canvas-1", directOpen: true, versionEpoch: 1 });
  ctx.channel = { ...ctx.channel, id: room.id };
  const done = vi.fn();
  const show = () =>
    render(
      <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
        <CopyPassage ctx={ctx} copy={copy} done={done} />
      </WorkspaceSessionProvider>,
    );
  return { room, link, ctx, show, done, createWorkspaceFile };
}

it("opens an editable copy with the whole source title linked to the repeated heading", () => {
  const markdown = passageMarkdown("Blue lantern", "Field notes/Harbor #2.md", {
    text: "Dusk",
    anchor: "dusk-1",
  });
  expect(markdownVerdict(markdown)).toBe("clear");
  expect(markdown).toContain("From [Harbor #2 · Dusk](/Field%20notes/Harbor%20%232.md#dusk-1)");
});

it("keeps Markdown examples inert and makes exactly one link, even with delimiters in the source", () => {
  const { initialText } = passageNote(copy);
  expect(markdownVerdict(initialText)).toBe("clear");
  const doc = parseRichdocMarkdown(initialText);
  expect(doc.content?.map((node) => node.type)).toEqual(["paragraph", "paragraph"]);
  const [body, source] = doc.content!;
  expect(body!.content?.map((node) => node.text ?? node.attrs?.value).join("")).toBe(text);
  expect(body!.content?.flatMap((node) => node.marks ?? [])).toEqual([]);
  expect(source!.content?.map((node) => node.text ?? node.attrs?.value).join("")).toContain(
    "Costs (A) #4% · A ](trap)",
  );
  const links = source!.content?.flatMap((node) => node.marks ?? []);
  expect(links).toMatchObject([
    { type: "link", attrs: { href: "/Archive/Costs%20%28A%29%20%234%25.md#a-trap-1" } },
  ]);
});

it("refuses a newly shared Room and a reference that changed while dragging", async () => {
  const { room, link, show, done, createWorkspaceFile } = setup();
  room.roomShared = true;
  const first = show();
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  first.unmount();
  room.roomShared = false;
  link.open.path = "Elsewhere.md";
  show();
  await waitFor(() => expect(done).toHaveBeenCalledTimes(2));
  expect(createWorkspaceFile).not.toHaveBeenCalled();
});

it("pins creation to Main and never places a late write on a replacement canvas", async () => {
  const { ctx, show, createWorkspaceFile } = setup();
  const saved = deferred<{ path: string }>();
  createWorkspaceFile.mockReturnValueOnce(saved.promise);
  const screen = show();
  await waitFor(() => expect(createWorkspaceFile).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({
      exclusive: true,
      expectedVersionId: "main",
      initialText: passageNote(copy).initialText,
    }),
  );
  screen.unmount();
  await act(async () => saved.resolve({ path: "canvas-1/Clipping.md" }));
  expect(ctx.open).not.toHaveBeenCalled();
  expect(ctx.refresh).not.toHaveBeenCalled();
});
