// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { stubDesktopBridge } from "../desktopBridge.fixture";
import { sha256 } from "../sha256";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRehearsal } from "./CanvasRehearsal";
import { RehearsalReview } from "./RehearsalReview";
import { canvasContext } from "./canvasContext.testSupport";
import { newCanvas } from "./canvasStore";
import * as storage from "./rehearsalStorage";
import type { RoundSource } from "./nextRound";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ref = (letter: string) => letter.repeat(43);

function setup() {
  vi.stubGlobal("crypto", webcrypto);
  const notes = new Map<string, string>();
  const absent = new Set<string>();
  const visibility = { status: "ready" as const, rules: [], ignoresCase: false };
  const channels = ["Original", "Draft"].map((id) => ({ id, fileLinks: { kind: "any" } }));
  const readWorkspaceText = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    text: notes.get(relativePath) ?? "",
    notUtf8: !notes.has(relativePath),
  }));
  stubDesktopBridge({
    platform: "win32",
    readWorkspaceText,
    retryEngineYDocSave: async () => "settled",
    listWorkspaceFiles: async () => ({ visibility }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    listChatChannels: async () => ({ channels }),
    describeWorkReferences: async ({ references }: { references: string[] }) => ({
      links: references.map((reference) => ({
        reference,
        open: absent.has(reference) ? null : { to: "file", path: reference[0] + ".md" },
      })),
    }),
  });
  function source(title: string, letters: string): RoundSource {
    const ctx = canvasContext({ folder: title, directOpen: true });
    ctx.channel = { ...ctx.channel, id: title, fileLinks: { kind: "any" } };
    const layout = newCanvas(title);
    layout.cards = [...letters].map((letter, z) => ({
      id: crypto.randomUUID(),
      reference: ref(letter),
      bounds: { x: z * 400, y: 0, width: 360, height: 300 },
      z,
    }));
    return { ctx, layout, visibility, deletedFolders: new Set() };
  }
  return { notes, readWorkspaceText, source, absent };
}

it("reports a comparison storage refusal before any draft folder is created", async () => {
  const { notes, source } = setup();
  notes.set("A.md", "Keep");
  const create = vi.fn(async () => {});
  vi.spyOn(storage, "checkRehearsalRows").mockRejectedValueOnce(new Error("Storage unavailable"));
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasRehearsal {...source("Original", "A")} create={create} close={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  await screen.findByRole("checkbox", { name: "A", checked: true });
  fireEvent.click(screen.getByRole("button", { name: "Create draft" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Storage unavailable");
  expect(create).not.toHaveBeenCalled();
});

it("rechecks only the choices kept through a stale preview and Refresh", async () => {
  const { notes, readWorkspaceText, source } = setup();
  notes.set("A.md", "Keep").set("B.md", "Leave behind");
  const create = vi.fn(async () => {});
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasRehearsal {...source("Original", "ABC")} create={create} close={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  fireEvent.click(await screen.findByRole("checkbox", { name: "B" }));
  notes.set("A.md", "Changed").set("C.md", "Newly readable");
  const submit = () => fireEvent.click(screen.getByRole("button", { name: "Create draft" }));
  submit();
  await screen.findByText(/The source changed/);
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("checkbox", { name: "C", checked: false });
  expect(screen.getByRole("checkbox", { name: "B", checked: false })).toBeTruthy();
  readWorkspaceText.mockClear();
  submit();
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(readWorkspaceText.mock.calls.map(([file]) => file.relativePath)).toEqual(["A.md"]);
});

it("retains an unreadable choice across Refresh without quietly creating a smaller draft", async () => {
  const { notes, source } = setup();
  notes.set("A.md", "Keep").set("B.md", "Me too");
  const create = vi.fn(async () => {});
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasRehearsal {...source("Original", "AB")} create={create} close={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  await screen.findByRole("checkbox", { name: "B", checked: true });
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  notes.delete("B.md");
  refresh();
  await screen.findByText(/Save “B” as UTF-8 first/);
  const submit = screen.getByRole("button", { name: "Create draft" });
  expect(submit.matches(":disabled")).toBe(true);
  notes.set("B.md", "Back");
  refresh();
  await screen.findByRole("checkbox", { name: "B", checked: true });
  expect(submit.matches(":disabled")).toBe(false);
  expect(create).not.toHaveBeenCalled();
});

it("keeps a checked widget when its file temporarily stops resolving", async () => {
  const { notes, source, absent } = setup();
  notes.set("A.md", "Keep").set("B.md", "Bring along");
  const create = vi.fn(async () => {});
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasRehearsal {...source("Original", "AB")} create={create} close={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  await screen.findByRole("checkbox", { name: "B", checked: true });
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  absent.add(ref("B"));
  refresh();
  await screen.findByText(/1 other or unavailable widget/);
  const submit = screen.getByRole("button", { name: "Create draft" });
  expect(submit.matches(":disabled")).toBe(true);
  absent.clear();
  refresh();
  await screen.findByRole("checkbox", { name: "B", checked: true });
  absent.add(ref("B"));
  refresh();
  fireEvent.click(
    await screen.findByRole("button", { name: "Leave unavailable selections behind" }),
  );
  expect(submit.matches(":disabled")).toBe(false);
  absent.clear();
  refresh();
  await screen.findByRole("checkbox", { name: "B", checked: false });
  expect(create).not.toHaveBeenCalled();
});

it("shows each side’s read problem and reserves missing for a removed widget", async () => {
  const { notes, source } = setup();
  notes.set("A.md", "Same").set("D.md", "Same").set("F.md", "Draft only");
  const { layout, ctx } = source("Original", "AB");
  const base = await sha256("Same");
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <RehearsalReview
        {...source("Draft", "DEF")}
        original={{ layout, channel: ctx.channel, hash: "original" }}
        book={{
          origin: layout.id,
          pairs: [
            { from: ref("A"), to: ref("D"), base },
            { from: ref("B"), to: ref("E"), base },
            { from: ref("C"), to: ref("F"), base },
          ],
        }}
        go={vi.fn()}
        close={vi.fn()}
      />
    </WorkspaceSessionProvider>,
  );
  await screen.findByText(/Original · Save “B” as UTF-8 first/);
  expect(screen.getByText(/Draft · Save “E” as UTF-8 first/)).toBeTruthy();
  expect(screen.getAllByText("Can’t read this widget")).toHaveLength(2);
  expect(screen.getAllByText("No matching widget")).toHaveLength(1);
  expect(screen.getByText(/1 original widget and 1 draft widget\./)).toBeTruthy();
});
