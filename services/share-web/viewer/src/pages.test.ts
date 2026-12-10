import { fileURLToPath } from "node:url";
import { build, type Rolldown } from "vite";
import { expect, it } from "vitest";
import { VIEWER_PAGES, viewerPage } from "./pages";

const ROUTES = [
  "App.tsx",
  "NamedRecipientApp.tsx",
  "NamedChatApp.tsx",
  "NamedApp.tsx",
  "JoinApp.tsx",
  "WorkspaceApp.tsx",
];
const EDITOR = [
  "NamedDocumentEditor.tsx",
  "DiscardDraft.tsx",
  "LinkDocumentEditor.tsx",
  "CollectionFileEditor.tsx",
  "linkLive.ts",
  "liveNote.ts",
];

it("loads only each route's own code before it renders", async () => {
  const result = await build({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    logLevel: "silent",
    build: { write: false, emptyOutDir: false },
  });
  if (!("output" in result)) throw new Error("The viewer build returned no output.");
  const chunks = new Map(
    result.output
      .filter((item): item is Rolldown.OutputChunk => item.type === "chunk")
      .map((chunk) => [chunk.fileName, chunk]),
  );
  // A page loads its entry chunk and every chunk that chunk imports statically before it renders.
  const firstLoad = (page: string): string[] => {
    const entry = [...chunks.values()].find(
      (chunk) =>
        chunk.isEntry && chunk.facadeModuleId?.replaceAll("\\", "/").endsWith(`/viewer/${page}`),
    );
    if (!entry) throw new Error(`No entry chunk for ${page}.`);
    const seen = new Set<Rolldown.OutputChunk>();
    const visit = (chunk: Rolldown.OutputChunk) => {
      if (seen.has(chunk)) return;
      seen.add(chunk);
      for (const name of chunk.imports) visit(chunks.get(name)!);
    };
    visit(entry);
    return [...seen].flatMap((chunk) => chunk.moduleIds.map((id) => id.replaceAll("\\", "/")));
  };
  const loads = (modules: string[], names: string[]) =>
    names.filter((name) => modules.some((id) => id.endsWith(`/viewer/src/${name}`)));
  const pages = Object.fromEntries(VIEWER_PAGES.map((page) => [page, firstLoad(page)]));

  expect(
    Object.fromEntries(
      Object.entries(pages).map(([page, modules]) => [page, loads(modules, ROUTES)]),
    ),
  ).toEqual({
    "index.html": ["App.tsx"],
    "edit.html": ["NamedRecipientApp.tsx"],
    "chat.html": ["NamedChatApp.tsx"],
    "apps.html": ["NamedApp.tsx"],
    "join.html": ["JoinApp.tsx"],
    "workspace.html": ["WorkspaceApp.tsx"],
  });
  // A member's page loads the live editor only once a page opens for editing.
  expect(loads(pages["workspace.html"]!, EDITOR)).toEqual([]);
  expect(loads(pages["index.html"]!, EDITOR)).toEqual([]);
  expect(loads(pages["chat.html"]!, EDITOR)).toEqual([]);
  expect(loads(pages["apps.html"]!, EDITOR)).toEqual([]);
  expect(loads(pages["join.html"]!, EDITOR)).toEqual([]);
  // The named-recipient page lazy-loads NamedDocumentEditor (TipTap) on file open,
  // and the view-only share page does not pull in yjs on initial load.
  expect(loads(pages["edit.html"]!, ["NamedDocumentEditor.tsx"])).toEqual([]);
  expect(pages["index.html"]!.some((id) => id.includes("/yjs/"))).toBe(false);
});

it("serves the workspace page for a member, an owner and the list of workspaces", () => {
  expect(viewerPage("/s/workspace/grant-1")).toBe("workspace.html");
  expect(viewerPage("/s/workspace/owner/x")).toBe("workspace.html");
  expect(viewerPage("/workspaces")).toBe("workspace.html");
  expect(viewerPage("/workspaces/x")).toBe("index.html");
  expect(viewerPage("/s/workspace")).toBe("index.html");
});

it("serves the invite link page only at /join", () => {
  expect(viewerPage("/join")).toBe("join.html");
  expect(viewerPage("/s/join/")).toBe("index.html");
});
