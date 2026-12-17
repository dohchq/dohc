// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import type { NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import WorkspaceApp from "./WorkspaceApp";
import type { WorkspaceTarget } from "./workspaceTarget";
import { memberDocument, memberPageReady, openMemberPage } from "./memberLive";
import "./MemberLivePage";
import { jsonResponse, setControlValue, settle } from "./testing";
import { writeDraft } from "./drafts";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";

// A workspace member's page in a browser: the workspace's files, a page, and
// its Groups, at the member's level, and what it says when that ends.

vi.mock("./memberLive", () => ({
  openMemberPage: vi.fn(),
  memberPageReady: vi.fn(),
  memberDocument: vi.fn(),
}));

type Level = "view" | "comment" | "edit";
const GRANT = "grant-1",
  SESSION = `member.${GRANT}`;
const FILES = [
  {
    path: "trip/plan.md",
    objectId: `share-object:v1:${"1".repeat(64)}`,
    blobSha256: "a".repeat(64),
    contentKind: "text",
  },
  {
    path: "trip/to-pack.md",
    objectId: `share-object:v1:${"2".repeat(64)}`,
    blobSha256: "b".repeat(64),
    contentKind: "text",
  },
  {
    path: "welcome/readme.md",
    objectId: `share-object:v1:${"3".repeat(64)}`,
    blobSha256: "c".repeat(64),
    contentKind: "text",
  },
];
const TEXT: Record<string, string> = {
  ["a".repeat(64)]: "Leave at nine.",
  ["b".repeat(64)]: "Fuel and food.",
  ["c".repeat(64)]: "Welcome.",
};
// A post's later messages pass `startsPost: false`; the relay marks only the message that starts a post.
const chat = (
  relaySeq: number,
  body: string,
  author = "ana",
  thread: {
    threadId?: string;
    lane?: "posts" | "chat";
    parentMessageId?: string | null;
    startsPost?: boolean;
  } = {},
) => ({
  relaySeq,
  messageId: `m${relaySeq}`,
  threadId: thread.threadId ?? `t${relaySeq}`,
  authorUserId: author,
  authorDisplayName: author === "ana" ? "Ana" : "Sam",
  authorKind: "human",
  linkAgent: false,
  authorOwnerDisplayName: null,
  createdAtMs: relaySeq * 1000,
  body,
  bodyTooLarge: false,
  lane: thread.lane ?? "posts",
  parentMessageId: thread.parentMessageId ?? null,
  startsPost: thread.startsPost ?? (thread.lane ?? "posts") === "posts",
});
type Held = {
  path: string;
  url: URL;
  signal: AbortSignal;
  // What the server would have answered when the request arrived.
  body?: unknown;
  answer(value: unknown, status?: number): void;
};

let container: HTMLDivElement,
  root: Root,
  held: Held[],
  posts: Record<string, unknown>[],
  narrow: boolean;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  held = [];
  posts = [];
  narrow = false;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width") ? narrow : false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  // jsdom has no layout, so nothing resizes.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});
afterEach(async () => {
  try {
    sessionStorage.clear();
  } catch {
    /* A test blocks storage. */
  }
  // A new tab starts with no kept edits, including those the page held in memory.
  writeDraft("unsent-edits", "");
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

function server(
  options: {
    level?: Level;
    // A folder rule's level on a file, where it differs from the member level.
    fileLevels?: Record<string, Level>;
    levelChangedBy?: string;
    signedIn?: boolean;
    // The account's session ended while the page was open.
    expired?: boolean;
    groups?: Array<{ wire: string; name: string; type?: "posts" | "chat" | "both" }>;
    // A Group rule's level, where it differs from the member level. "none" hides the Group.
    groupRules?: Record<string, "read-only" | "read-write" | "none">;
    files?: typeof FILES;
    member?: boolean;
    groupsFail?: number;
    history?: Record<string, unknown[]>;
    older?: Record<string, unknown[]>;
    postFails?: { status: number; code: string };
    moderates?: boolean;
    deleteFails?: number;
    openHeld?: boolean;
    // Holds a read of the log that asks for no wait too, so a test can see what each read asked for.
    holdLogs?: boolean;
    user?: string;
    signOutFails?: boolean;
    // The only account the grant belongs to. Another account's reads are refused.
    memberOf?: string;
    // The read that catches an Edit member's files up to the log fails, as if the log moved on.
    catchUpFails?: boolean;
    // The workspace holds more files than a browser lists.
    tooLarge?: boolean;
    // The relay refuses the file list, as it does past its scan cap, while the grant still opens.
    currentRefused?: boolean;
    // The file list fails to arrive, as on a lost connection.
    currentUnreachable?: boolean;
    // The grant answers this many more reads, then loses its connection.
    metaAnswers?: number;
    // The account's session cannot be checked.
    sessionFails?: boolean;
    // How many reads of the Groups wait for the test to answer them.
    holdGroups?: number;
    // The relay refuses the Groups while the workspace still opens.
    groupsGone?: boolean;
    // The view session the page must send, where it is not the member's.
    session?: string;
    // The account's workspaces, and how many reads of them fail first.
    workspaces?: unknown;
    workspacesFail?: number;
    // The page's chat key, where it is not a grant's, as the owner's `owner:<workspace>`.
    shareId?: string;
    // Each wake read's answer, in turn. The last one repeats.
    wakes?: unknown[][];
    collections?: Array<{ datasetId: string; name: string }>;
    apps?: Array<{
      publicationId: string;
      name: string;
      kind: "workspace" | "member";
      authorName: string | null;
      url: string;
    }>;
  } = {},
) {
  let signedIn = options.signedIn ?? true,
    deleteFails = options.deleteFails ?? 0,
    workspacesFail = options.workspacesFail ?? 0;
  // A test can change the level, the rules or the files while the page is open; the next read carries them.
  const files = () =>
    (options.files ?? FILES).map((file) => ({
      ...file,
      access: options.fileLevels?.[file.path] ?? levelNow(),
    }));
  const levelNow = () => options.level ?? "comment";
  // The relay's keyed signature of the member's reach: it changes with the level or a rule.
  const reach = () =>
    JSON.stringify([levelNow(), options.fileLevels ?? {}, options.groupRules ?? {}]);
  const access = () => (levelNow() === "view" ? "read-only" : "read-write");
  // A test can add a Group, or sign in as another account, while the page is open.
  const groups = () =>
    (
      options.groups ?? [
        { wire: "wire-plans", name: "plans" },
        { wire: "wire-food", name: "food" },
      ]
    ).filter((group) => options.groupRules?.[group.wire] !== "none");
  const user = () => options.user ?? "sam";
  const meta = () => ({
    ok: true,
    effectiveSelector: { paths: [], versionId: null, wholeWorkspace: true },
    access: levelNow(),
    reach: reach(),
    subjectName: "Trip",
    lastSettledAtMs: Date.now(),
    lastSettledKnown: true,
    ...(options.levelChangedBy ? { levelChangedBy: options.levelChangedBy } : {}),
  });
  const hold = (path: string, url: URL, signal: AbortSignal, body?: unknown) =>
    new Promise<Response>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
        once: true,
      });
      const item: Held = {
        path,
        url,
        signal,
        body,
        answer: (value, status = 200) => {
          held.splice(held.indexOf(item), 1);
          // A chat follow page always lists the messages deleted since its cursor.
          const page =
            (path === "chat" || path === "comments") && status === 200
              ? { deleted: [], ...(value as object) }
              : value;
          resolve(jsonResponse(page, status));
        },
      };
      held.push(item);
    });
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://share.test"),
      signal = init?.signal ?? new AbortController().signal;
    const headers = new Headers(init?.headers);
    if (url.pathname === "/api/account/session" && options.sessionFails)
      throw new TypeError("Failed to fetch");
    if (url.pathname === "/api/account/session")
      return jsonResponse({
        user:
          signedIn && !options.expired
            ? { id: user(), name: user() === "sam" ? "Sam Rivera" : "Lee Park" }
            : null,
      });
    if (url.pathname === "/api/account/sign-in") {
      signedIn = true;
      return jsonResponse({ ok: true });
    }
    if (url.pathname === "/api/account/sign-out") {
      if (options.signOutFails) return jsonResponse({ ok: false, error: "internal" }, 500);
      signedIn = false;
      return jsonResponse({ ok: true });
    }
    if (url.pathname === "/api/workspaces") {
      if (!signedIn) return jsonResponse({ ok: false, error: "unauthorized" }, 401);
      if (workspacesFail > 0) {
        workspacesFail -= 1;
        return jsonResponse({ ok: false, error: "unavailable" }, 503);
      }
      return jsonResponse(options.workspaces ?? { ok: true, owned: [], joined: [] });
    }
    // share-web gives an account that holds no membership the answer it gives an unknown grant.
    if (
      (options.member === false ||
        options.expired ||
        (options.memberOf !== undefined && options.memberOf !== user())) &&
      (url.pathname.startsWith("/api/view/") || url.pathname.startsWith("/api/named-chat/"))
    )
      return jsonResponse({ ok: false, error: "not found" }, 404);
    if (url.pathname.startsWith("/api/view/")) {
      expect(headers.get("x-dohc-link-session") ?? url.searchParams.get("session")).toBe(
        options.session ?? SESSION,
      );
      if (url.pathname === "/api/view/current" && options.openHeld)
        return hold("current", url, signal);
      if (url.pathname === "/api/view/current" && options.tooLarge)
        return jsonResponse(linkRefusalBody("link_too_many_files"), 413);
      if (url.pathname === "/api/view/current" && options.currentRefused)
        return jsonResponse({ ok: false, error: "not found" }, 404);
      if (url.pathname === "/api/view/current" && options.currentUnreachable)
        throw new TypeError("Failed to fetch");
      if (url.pathname === "/api/view/current")
        return jsonResponse({ ...meta(), files: files(), nextCursor: 7, epochLogFloor: 0 });
      if (url.pathname === "/api/view/meta") {
        if (options.metaAnswers !== undefined && options.metaAnswers-- <= 0)
          throw new TypeError("Failed to fetch");
        return jsonResponse(meta());
      }
      if (url.pathname === "/api/view/log")
        return url.searchParams.has("hold") || options.holdLogs
          ? hold("log", url, signal)
          : options.catchUpFails
            ? jsonResponse({ ok: false, error: "not found" }, 404)
            : jsonResponse({ ops: [], nextCursor: 7, hasMore: false, epochLogFloor: 0 });
      const sha = url.pathname.slice("/api/view/blob/".length);
      return new Response(TEXT[sha] ?? "", { headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === "/api/named-chat/channels" && options.groupsGone)
      return jsonResponse({ ok: false, error: "not found" }, 404);
    if (url.pathname === "/api/named-chat/channels" && (options.groupsFail ?? 0) > 0) {
      options.groupsFail! -= 1;
      return jsonResponse({ ok: false, error: "unavailable" }, 503);
    }
    const listing = () => ({
      shareId: options.shareId ?? "share",
      userId: user(),
      maxPostBytes: 9000,
      maxBodyBytes: 8000,
      moderates: options.moderates ?? false,
      channels: groups().map((group) => ({
        channelWireId: group.wire,
        name: group.name,
        kind: "channel",
        type: group.type ?? "both",
        access: options.groupRules?.[group.wire] ?? access(),
      })),
    });
    if (url.pathname === "/api/named-chat/channels" && (options.holdGroups ?? 0) > 0) {
      options.holdGroups! -= 1;
      return hold("groups", url, signal, listing());
    }
    if (url.pathname === "/api/named-chat/channels") return jsonResponse(listing());
    if (url.pathname === "/api/named-chat/wakes") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posts.push({ wakes: body });
      const answers = options.wakes ?? [[]];
      return jsonResponse({
        shareId: body.shareId,
        channelWireId: body.channelWireId,
        messageId: body.messageId,
        wakes: answers.length > 1 ? answers.shift() : answers[0],
      });
    }
    if (url.pathname === "/api/named-chat/messages/delete") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      posts.push({ deleted: body });
      if (deleteFails > 0) {
        deleteFails -= 1;
        return jsonResponse({ ok: false, error: "not found" }, 404);
      }
      return jsonResponse({
        shareId: options.shareId ?? "share",
        deleted: { messageId: body.messageId, threadId: body.threadId, deletedAtMs: 50_000 },
      });
    }
    // The relay answers 404 for a file or Group the member no longer reaches.
    const gone = (place: { path?: unknown; channelWireId?: unknown }) =>
      typeof place.path === "string"
        ? !files().some((file) => file.path === place.path)
        : typeof place.channelWireId === "string" &&
          !groups().some((group) => group.wire === place.channelWireId);
    if (url.pathname === "/api/named-chat/messages" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push(body);
      if (gone(body)) return jsonResponse({ ok: false, error: "not found" }, 404);
      if (options.postFails)
        return jsonResponse(
          { ok: false, error: "refused", code: options.postFails.code },
          options.postFails.status,
        );
      const place =
        typeof body.path === "string" ? { path: body.path } : { channelWireId: body.channelWireId };
      const threadId = typeof body.threadId === "string" ? body.threadId : undefined,
        parentMessageId = typeof body.parentMessageId === "string" ? body.parentMessageId : null;
      return jsonResponse({
        shareId: options.shareId ?? "share",
        ...place,
        message: chat(39 + posts.length, String(body.body), "sam", {
          threadId,
          parentMessageId,
          lane: body.lane === "chat" || parentMessageId || threadId === "t-chat" ? "chat" : "posts",
          startsPost: threadId === undefined && body.lane !== "chat",
        }),
      });
    }
    // A file's Comments, by the file's path.
    const path = url.searchParams.get("path");
    if (
      url.pathname === "/api/named-chat/messages" &&
      gone({ path: path ?? undefined, channelWireId: url.searchParams.get("channelWireId") })
    )
      return jsonResponse({ ok: false, error: "not found" }, 404);
    if (url.pathname === "/api/named-chat/messages" && path !== null) {
      if (url.searchParams.has("since")) return hold("comments", url, signal);
      return jsonResponse({
        shareId: options.shareId ?? "share",
        path,
        nextCursor: 30,
        olderCursor: null,
        // The relay keeps Comments on the file's object, so a new file at the same path has none.
        messages: files().some((file) => file.path === path && file.objectId === FILES[0]!.objectId)
          ? [chat(9, "Nine is early")]
          : [],
      });
    }
    if (url.pathname === "/api/named-chat/messages" && url.searchParams.has("since"))
      return hold("chat", url, signal);
    if (url.pathname === "/api/named-chat/messages") {
      const wire = url.searchParams.get("channelWireId") ?? "",
        older = options.older?.[wire];
      // A Group with an older page names its cursor, and that page has none.
      if (url.searchParams.has("before"))
        return jsonResponse({
          shareId: options.shareId ?? "share",
          channelWireId: wire,
          nextCursor: 20,
          olderCursor: null,
          messages: older ?? [],
        });
      return jsonResponse({
        shareId: options.shareId ?? "share",
        channelWireId: wire,
        nextCursor: 20,
        olderCursor: older ? 2 : null,
        messages:
          options.history?.[wire] ??
          (wire === "wire-plans" ? [chat(3, "Plans start here")] : [chat(5, "Bring snacks")]),
      });
    }
    if (url.pathname === "/api/named/collections") {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        operation?: string;
        args?: Record<string, unknown>;
      };
      if (parsed.operation === "collections") {
        return jsonResponse({
          ok: true,
          result: { collections: options.collections ?? [], nextCursor: null },
        });
      }
      if (parsed.operation === "collection") {
        return jsonResponse({
          ok: true,
          result: {
            datasetId: parsed.args?.datasetId ?? "ds-1",
            name: "Tasks",
            revision: 1,
            revisionSha256: "a".repeat(64),
            tables: [
              {
                tableId: "t1",
                name: "Tasks",
                primaryFieldId: "f1",
                canCreate: true,
                canDelete: false,
                createFields: [{ fieldId: "f1", name: "Title", type: "text", required: true }],
                fields: [
                  {
                    fieldId: "f1",
                    name: "Title",
                    type: "text",
                    editable: false,
                    reversible: false,
                  },
                ],
              },
            ],
          },
        });
      }
      if (parsed.operation === "collectionRecords") {
        return jsonResponse({
          ok: true,
          result: {
            status: "ready",
            rows: [{ id: "row-1", version: 1, values: { f1: "Ship browser Collections" } }],
            nextCursor: null,
            files: {},
            relations: {},
          },
        });
      }
      return jsonResponse({ ok: false, error: "not found" }, 404);
    }
    if (url.pathname === "/api/named/apps") {
      return jsonResponse({
        ok: true,
        workspaceId: "ws-1",
        apps: options.apps ?? [],
      });
    }
    throw Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const text = () => container.textContent ?? "";
const buttons = () => [...container.querySelectorAll("button")];
const button = (label: string) =>
  buttons().find((node) => node.textContent === label || node.getAttribute("aria-label") === label);
async function click(label: string) {
  const control = button(label);
  expect(control, label).toBeDefined();
  await act(async () => control!.click());
}
async function render(target: WorkspaceTarget | null = { kind: "member", grantId: GRANT }) {
  await act(async () => root.render(<WorkspaceApp target={target} />));
}
const following = (path: "log" | "chat" | "comments") =>
  held.filter((item) => item.path === path && !item.signal.aborted);
async function opened() {
  await settle(
    () =>
      text().includes("Leave at nine.") &&
      text().includes("Plans start here") &&
      following("chat").length === 1,
  );
}
const groupPanel = () => container.querySelector<HTMLElement>("#workspace-chats")!;
const commentsPanel = () => container.querySelector<HTMLElement>("#workspace-comments")!;

it("asks a signed-out browser to sign in with the invited account, then opens the workspace", async () => {
  server({ signedIn: false });
  await render();
  await settle(() => Boolean(container.querySelector('input[name="email"]')));
  expect(container.querySelector(".state-page > .bar-mark")).not.toBeNull();
  expect(container.querySelector(".state-message h1")?.textContent).toBe(
    "Sign in to open this workspace",
  );
  await act(async () => {
    setControlValue(container.querySelector('input[name="email"]')!, "sam@dohc.test");
    setControlValue(container.querySelector('input[name="password"]')!, "secret");
  });
  await click("Sign in");
  await opened();
  expect(container.querySelector(".workspace-name")?.textContent).toBe("Trip");
  expect(text()).toContain("Sam Rivera");
});

it("shows the workspace's tree and a page's settled text at View, and its Groups without a composer", async () => {
  server({ level: "view" });
  await render();
  await opened();
  const tree = container.querySelector('nav[aria-label="Workspace files"]')!;
  expect(
    [...tree.querySelectorAll(".folder span, .file span")].map((node) => node.textContent),
  ).toEqual(["trip", "plan.md", "to-pack.md", "welcome", "readme.md"]);
  expect(container.querySelector(".page-title")?.textContent).toBe("plan");
  expect(container.querySelector(".workspace-page .badge")?.textContent).toBe("View only");
  expect(groupPanel().textContent).toContain("Only people who can comment post here.");
  expect(groupPanel().querySelector('textarea[name="body"]')).toBeNull();
  await act(async () =>
    [...tree.querySelectorAll<HTMLButtonElement>(".file")]
      .find((node) => node.textContent === "to-pack.md")!
      .click(),
  );
  await settle(() => text().includes("Fuel and food."));
  expect(container.querySelector(".file.selected")?.textContent).toBe("to-pack.md");
  expect(vi.mocked(openMemberPage)).not.toHaveBeenCalled();
});

it("follows the member level in an open Group: a raise offers the composer, and a downgrade keeps the draft to copy or discard", async () => {
  const options: { level: Level } = { level: "view" };
  const fetch = server(options);
  await render();
  await opened();
  const composer = () => groupPanel().querySelector<HTMLTextAreaElement>('textarea[name="body"]');
  expect(composer()).toBeNull();
  // The owner raised members to Comment. The next read of the workspace carries it, with no reload.
  options.level = "comment";
  // A read that moves the cursor follows again at once.
  await act(async () =>
    following("log")[0]!.answer({ ops: [], nextCursor: 8, hasMore: false, epochLogFloor: 0 }),
  );
  await settle(() => composer() !== null);
  expect(groupPanel().textContent).not.toContain("Only people who can comment post here.");
  await act(async () => setControlValue(composer()!, "Bring a map"));
  // The owner lowered members to View again.
  options.level = "view";
  await settle(() => following("log").length === 1);
  await act(async () =>
    following("log")[0]!.answer({ ops: [], nextCursor: 9, hasMore: false, epochLogFloor: 0 }),
  );
  await settle(() => composer() === null);
  expect(groupPanel().textContent).toContain("Only people who can comment post here.");
  expect(
    groupPanel().querySelector<HTMLTextAreaElement>('[aria-label="Your unsent message"]')?.value,
  ).toBe("Bring a map");
  expect(
    [...groupPanel().querySelectorAll(".chat-unsent-actions button")].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Copy", "Discard"]);
  // The open Group stayed mounted: its messages read once. The Groups read once, then again after each level change,
  // because a Group can hold its own level.
  expect(text()).toContain("Plans start here");
  const reads = (path: string) =>
    fetch.mock.calls.filter(
      ([input]) =>
        new URL(String(input), "https://share.test").pathname === path &&
        !new URL(String(input), "https://share.test").searchParams.has("since"),
    ).length;
  expect(reads("/api/named-chat/channels")).toBe(3);
});

it("posts in a Group at Comment, counts another Group's new messages, and opens it from the list", async () => {
  server({ level: "comment" });
  await render();
  await opened();
  expect(following("chat")[0]!.url.searchParams.get("channelWireId")).toBeNull();
  const box = groupPanel().querySelector<HTMLTextAreaElement>('textarea[name="body"]')!;
  expect(box.placeholder).toBe("What's happening in #plans?");
  setControlValue(box, "Count me in");
  await click("Send");
  await settle(() => posts.length === 1);
  expect(posts[0]).toMatchObject({
    shareId: "share",
    channelWireId: "wire-plans",
    lane: "posts",
    body: "Count me in",
    authorKind: "human",
  });
  await act(async () =>
    following("chat")[0]!.answer({
      shareId: "share",
      nextCursor: 22,
      hasMore: false,
      messages: [{ ...chat(21, "Bring snacks too"), channelWireId: "wire-food" }],
    }),
  );
  // The count is part of the back button's name, so a screen reader hears it too.
  await settle(() => button("All Groups, 1 unread")?.textContent === "1");
  await click("All Groups, 1 unread");
  const food = buttons().find((node) => node.textContent?.startsWith("food"))!;
  expect(food.textContent).toBe("food1 unread");
  await act(async () => food.click());
  await settle(() => groupPanel().textContent?.includes("Bring snacks too") === true);
  expect(groupPanel().querySelector("h2")?.textContent).toBe("food");
  // One follow serves every Group, whichever is open.
  await settle(() => following("chat").length === 1);
});

it("never reads where a member's post woke an agent", async () => {
  server({ level: "comment" });
  await render();
  await opened();
  setControlValue(composer(), "@claude plan it");
  await click("Send");
  await settle(() => groupPanel().textContent!.includes("@claude plan it"));
  await settle(() => posts.length === 1);
  for (let tick = 0; tick < 5; tick += 1) await act(async () => Promise.resolve());
  expect(posts.filter((post) => "wakes" in post)).toEqual([]);
  expect(groupPanel().querySelector(".chat-wake")).toBeNull();
});

it("stops counting a Group's new messages once a rule hides that Group", async () => {
  const options: { level: Level; groupRules?: GroupRules } = { level: "comment" };
  server(options);
  await render();
  await opened();
  await act(async () =>
    following("chat")[0]!.answer({
      shareId: "share",
      nextCursor: 22,
      hasMore: false,
      messages: [{ ...chat(21, "Bring snacks too"), channelWireId: "wire-food" }],
    }),
  );
  const chatsTab = () =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) =>
      tab.textContent?.startsWith("Chats"),
    )!;
  await settle(() => chatsTab().textContent === "Chats1 unread");
  await click("All Groups, 1 unread");
  // The owner hid food. The relay refuses the files' held read, as for any rule change.
  options.groupRules = { "wire-food": "none" };
  await act(async () => following("log")[0]!.answer({ ok: false, error: "not found" }, 404));
  await settle(() => !groupPanel().textContent?.includes("food"));
  expect(groupPanel().textContent).toContain("plans");
  expect(chatsTab().textContent).toBe("Chats");
});

const composer = () => groupPanel().querySelector<HTMLTextAreaElement>('textarea[name="body"]')!;
const listed = () =>
  [...groupPanel().querySelectorAll(".chat-list > .chat-message .chat-body")].map((node) =>
    node.textContent?.trim(),
  );

it("shows a Posts Group's posts with their reply counts, and replies in a post's thread", async () => {
  server({
    groups: [{ wire: "wire-plans", name: "plans", type: "posts" }],
    history: {
      "wire-plans": [
        chat(3, "Plans start here", "ana", { threadId: "t-plan" }),
        chat(4, "Agreed", "sam", { threadId: "t-plan", startsPost: false }),
        chat(6, "Train or car?", "ana", { threadId: "t-ride" }),
      ],
    },
  });
  await render();
  await opened();
  expect(listed()).toEqual(["Plans start here", "Train or car?"]);
  expect(groupPanel().querySelector('[role="tablist"]')).toBeNull();
  expect(composer().placeholder).toBe("What's happening in #plans?");
  setControlValue(composer(), "Who books the hotel?");
  await click("Send");
  await settle(() => posts.length === 1);
  expect(posts[0]).toMatchObject({
    channelWireId: "wire-plans",
    lane: "posts",
    body: "Who books the hotel?",
  });
  expect(posts[0]).not.toHaveProperty("threadId");

  await click("1 reply");
  await settle(() => listed().includes("Agreed"));
  expect(listed()).toEqual(["Plans start here", "Agreed"]);
  expect(composer().placeholder).toBe("Reply…");
  // Focus moves into the thread, onto its back control.
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Back to posts");
  setControlValue(composer(), "I'll book it");
  await click("Send");
  await settle(() => posts.length === 2);
  expect(posts[1]).toMatchObject({
    channelWireId: "wire-plans",
    threadId: "t-plan",
    body: "I'll book it",
  });
  expect(posts[1]).not.toHaveProperty("lane");
  await click("Back to posts");
  expect(listed()).toEqual(["Plans start here", "Train or car?", "Who books the hotel?"]);
  expect(button("2 replies")).toBeDefined();
  // And back to the control that opened the thread.
  expect(document.activeElement).toBe(button("2 replies"));
  expect(composer().placeholder).toBe("What's happening in #plans?");
});

it("shows a Chat Group as one conversation, and answers a message in its thread", async () => {
  server({
    groups: [{ wire: "wire-plans", name: "plans", type: "chat" }],
    history: {
      "wire-plans": [
        chat(3, "Plans start here", "ana", { threadId: "t-chat", lane: "chat" }),
        chat(4, "Agreed", "sam", { threadId: "t-chat", lane: "chat", parentMessageId: "m3" }),
        chat(6, "Train or car?", "ana", { threadId: "t-chat", lane: "chat" }),
      ],
    },
  });
  await render();
  await opened();
  expect(listed()).toEqual(["Plans start here", "Train or car?"]);
  expect(composer().placeholder).toBe("Message #plans");
  setControlValue(composer(), "Train");
  await click("Send");
  await settle(() => posts.length === 1);
  expect(posts[0]).toMatchObject({ channelWireId: "wire-plans", lane: "chat", body: "Train" });

  await click("1 reply");
  await settle(() => listed().includes("Agreed"));
  expect(composer().placeholder).toBe("Reply…");
  setControlValue(composer(), "Same");
  await click("Send");
  await settle(() => posts.length === 2);
  expect(posts[1]).toMatchObject({ threadId: "t-chat", parentMessageId: "m3", body: "Same" });
  await click("Back to the conversation");
  expect(composer().placeholder).toBe("Message #plans");
  expect(document.activeElement).toBe(button("2 replies"));
});

it("shows a Chat Group's reply to a reply in its thread, and a reply to an unloaded message in the conversation, as the desktop does", async () => {
  server({
    groups: [{ wire: "wire-plans", name: "plans", type: "chat" }],
    history: {
      "wire-plans": [
        chat(3, "Plans start here", "ana", { threadId: "t-chat", lane: "chat" }),
        chat(4, "Agreed", "sam", { threadId: "t-chat", lane: "chat", parentMessageId: "m3" }),
        chat(5, "Which day?", "ana", { threadId: "t-chat", lane: "chat", parentMessageId: "m4" }),
        chat(6, "Late to this", "sam", { threadId: "t-chat", lane: "chat", parentMessageId: "m1" }),
      ],
    },
  });
  await render();
  await opened();
  expect(listed()).toEqual(["Plans start here", "Late to this"]);
  expect(
    [...groupPanel().querySelectorAll(".chat-replies")].map((node) => node.textContent),
  ).toEqual(["2 replies", "Reply"]);
  await click("2 replies");
  await settle(() => listed().includes("Agreed"));
  expect(listed()).toEqual(["Plans start here", "Agreed", "Which day?"]);
});

it("keeps a Group's draft and a file's comment draft while the person moves around, and clears each after its send", async () => {
  server({ level: "comment" });
  await render();
  await opened();
  setControlValue(composer(), "Half a thought");
  await click("All Groups");
  await act(async () =>
    buttons()
      .find((node) => node.textContent?.startsWith("food"))!
      .click(),
  );
  await settle(() => groupPanel().textContent?.includes("Bring snacks") === true);
  expect(composer().value).toBe("");
  await click("All Groups");
  await act(async () =>
    buttons()
      .find((node) => node.textContent?.startsWith("plans"))!
      .click(),
  );
  await settle(() => groupPanel().textContent?.includes("Plans start here") === true);
  expect(composer().value).toBe("Half a thought");

  await showComments();
  const comment = () =>
    commentsPanel().querySelector<HTMLTextAreaElement>('textarea[name="body"]')!;
  setControlValue(comment(), "Nine works");
  await click("Chats");
  await click("Comments");
  await settle(() => commentsPanel().textContent?.includes("Nine is early") === true);
  expect(comment().value).toBe("Nine works");
  await act(async () =>
    commentsPanel().querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );
  await settle(() => posts.length === 1 && comment().value === "");
  await click("Chats");
  await click("Comments");
  await settle(() => commentsPanel().textContent?.includes("Nine is early") === true);
  expect(comment().value).toBe("");

  // A new page load in the same tab finds the Group's draft.
  await act(async () => root.unmount());
  root = createRoot(container);
  held = [];
  await render();
  await opened();
  expect(composer().value).toBe("Half a thought");
});

function liveSession() {
  const doc = markdownToYDoc("Leave at nine."),
    listeners = new Set<(value: NamedLiveBrowserState) => void>();
  let state: NamedLiveBrowserState = {
    status: "authorizing",
    reason: null,
    binding: null,
    hostEpoch: null,
    pendingUpdates: 0,
    unsent: false,
    pendingBytes: 0,
    lastApplied: null,
    membership: null,
    typingStopped: false,
    typingAhead: false,
    holds: false,
  };
  const notify = () => {
    for (const listener of listeners) listener(state);
  };
  const session = {
    doc,
    state: () => state,
    subscribe(listener: (value: NamedLiveBrowserState) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onRemovedText: vi.fn(() => () => {}),
    close: vi.fn(),
    reconnect: vi.fn(async () => {
      state = { ...state, status: "live", holds: true };
      notify();
    }),
    disconnect: vi.fn(),
    // An edit that has not reached the workspace yet.
    type(text: string) {
      const sequence = doc.getText("sequence"),
        paragraph = new Y.XmlElement<Record<string, string | string[]>>("block");
      paragraph.setAttribute("type", "paragraph");
      paragraph.setAttribute("path", []);
      doc.transact(() => {
        sequence.insertEmbed(sequence.length, paragraph);
        sequence.insert(sequence.length, text);
      });
      state = { ...state, pendingUpdates: 1, unsent: true };
      notify();
    },
    // The connection drops or the session stops taking changes.
    drop(status: NamedLiveBrowserState["status"], reason = state.reason) {
      state = { ...state, status, reason };
      notify();
    },
    edit(change: () => void) {
      if (state.status !== "live") return false;
      change();
      return true;
    },
  };
  return session;
}
const ADMITTED = {
  kind: "open",
  discriminator: "abcdefghijkl",
  objectId: "object-plan",
  userId: "sam",
  token: "ab".repeat(32),
  limits: {},
} as const;

it("opens a page in the live editor at Edit, as the signed-in account", async () => {
  server({ level: "edit" });
  const session = liveSession();
  vi.mocked(openMemberPage).mockResolvedValue(ADMITTED);
  vi.mocked(memberDocument).mockReturnValue({ session: session as never, close: vi.fn() });
  await render();
  await settle(
    () =>
      container.querySelector('[role="textbox"]') !== null &&
      !container.querySelector(".named-body-editor")?.hasAttribute("hidden"),
  );
  expect(vi.mocked(openMemberPage)).toHaveBeenCalledWith(
    { grantId: GRANT },
    "trip/plan.md",
    expect.any(AbortSignal),
  );
  expect(vi.mocked(memberDocument)).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { grantId: GRANT },
      path: "trip/plan.md",
      accountId: "sam",
      admission: ADMITTED,
    }),
  );
  expect(container.querySelector('[role="textbox"]')?.textContent).toContain("Leave at nine.");
  // The header names the level, as at View and Comment. Only a save on its way shows beside it.
  expect(container.querySelector(".workspace-page .badge")?.textContent).toBe("Can edit");
  expect(container.querySelector("header .named-document-status")).toBeNull();
  await act(async () => session.type("Leave at ten."));
  expect(container.querySelector("header .named-document-status")?.textContent).toBe(
    "Saving changes…",
  );
  // Saving on a healthy connection is not a draft to recover.
  expect(container.querySelector('[aria-label="Unsent edits"]')).toBeNull();
});

// A stop the person did not cause, such as a renamed note or a full file, leaves nothing of theirs to keep.
it.each([
  [null, "Editing stopped."],
  [
    "capacity-refused",
    "This file is full, or your edit is too large for it. To keep editing, continue in a new file copied from this one.",
  ],
])(
  "offers Try again and keeps nothing when a session stops (%s) with nothing typed",
  async (reason, sentence) => {
    server({ level: "edit" });
    const session = liveSession(),
      next = liveSession();
    vi.mocked(openMemberPage).mockResolvedValue(ADMITTED);
    vi.mocked(memberDocument)
      .mockReturnValueOnce({ session: session as never, close: vi.fn() })
      .mockReturnValue({ session: next as never, close: vi.fn() });
    await render();
    await settle(() => container.querySelector('[role="textbox"]') !== null);
    await act(async () => session.drop("quarantined", reason));
    const band = container.querySelector("header + .page-band")!;
    expect(band.querySelector("[role=status]")?.textContent).toBe(sentence);
    expect(recovery()).toBeNull();
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
    await act(async () =>
      [...band.querySelectorAll("button")]
        .find((node) => node.textContent === "Try again")!
        .click(),
    );
    await settle(() => next.reconnect.mock.calls.length === 1);
    expect(vi.mocked(openMemberPage)).toHaveBeenCalledTimes(2);
    expect(recovery()).toBeNull();
    expect(container.querySelector("dialog")).toBeNull();
  },
);

it("waits for the owner's dohc with the page readable, raises a toast after 15 seconds, and opens by itself once ready", async () => {
  server({ level: "edit" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const session = liveSession();
  let ready!: (value: boolean) => void;
  vi.mocked(openMemberPage)
    .mockResolvedValueOnce({ kind: "refused", code: "live-document-without-lineage" })
    .mockResolvedValue(ADMITTED);
  vi.mocked(memberPageReady).mockImplementation(
    () =>
      new Promise((resolve) => {
        ready = resolve;
      }),
  );
  vi.mocked(memberDocument).mockReturnValue({ session: session as never, close: vi.fn() });
  await render();
  await settle(
    () =>
      text().includes("Editing starts once the owner's dohc is online.") &&
      text().includes("Leave at nine.") &&
      ready !== undefined,
  );
  // As on the desktop, the state line sits in a band between the header and the page. dohc is already trying, so it has no Try again.
  const band = container.querySelector("header + .page-band")!;
  expect(band.querySelector("[role=status]")?.textContent).toBe(
    "Editing starts once the owner's dohc is online.",
  );
  expect(band.querySelector(".live-ring")).not.toBeNull();
  expect(band.querySelector("button")).toBeNull();
  expect(container.querySelector("header")?.textContent).not.toContain("Editing starts");
  expect(container.querySelector(".workspace-toast")).toBeNull();
  await act(async () => vi.advanceTimersByTime(15_000));
  const toast = container.querySelector(".workspace-toast")!;
  // Waiting is a state dohc is fixing, so the toast says what is happening, with the desktop's title and the warning mark.
  expect(toast.querySelector(".edit-notice-title")?.textContent).toBe('Waiting to edit "plan.md"');
  expect(toast.getAttribute("role")).toBe("status");
  expect(toast.querySelector(".tile.warn")).not.toBeNull();
  expect(toast.querySelector(".tile.bad")).toBeNull();
  expect(toast.textContent).toContain(
    "Editing starts once the owner's dohc is online. You can still read it.",
  );
  await act(async () => ready(true));
  await settle(
    () =>
      container.querySelector('[role="textbox"]') !== null &&
      container.querySelector(".workspace-toast") === null,
  );
  expect(vi.mocked(openMemberPage)).toHaveBeenCalledTimes(2);
});

it.each([
  ["live_paused_by_owner", "The owner paused live editing for this page. You can still read it."],
  ["live_host_full", "The server is editing too many pages right now. You can still read it."],
])(
  "keeps a page readable when the host refuses it (%s), with Try again",
  async (code, sentence) => {
    server({ level: "edit" });
    vi.mocked(openMemberPage).mockResolvedValue({ kind: "refused", code });
    await render();
    await settle(
      () =>
        container.querySelector(".workspace-toast") !== null && text().includes("Leave at nine."),
    );
    expect(container.querySelector(".workspace-toast")?.textContent).toContain(sentence);
    const band = container.querySelector("header + .page-band")!;
    expect(band.querySelector("[role=status]")?.textContent).toBe(sentence);
    expect(band.querySelector(".live-ring")).toBeNull();
    await act(async () => band.querySelector<HTMLButtonElement>("button")!.click());
    await settle(() => vi.mocked(openMemberPage).mock.calls.length === 2);
  },
);

async function editing(options: { level?: Level; member?: boolean; catchUpFails?: boolean }) {
  server(options);
  const session = liveSession();
  vi.mocked(openMemberPage).mockResolvedValue(ADMITTED);
  vi.mocked(memberDocument).mockReturnValue({ session: session as never, close: vi.fn() });
  await render();
  await settle(
    () => container.querySelector('[role="textbox"]') !== null && following("log").length === 1,
  );
  // The person typed, and the edit has not reached the workspace yet.
  await act(async () => session.type("Leave at ten."));
  return session;
}
const recovery = () => container.querySelector<HTMLElement>('[aria-label="Unsent edits"]');

// Item 3: the files never go out of date without a sign.
it("marks the files as possibly out of date while their reads fail, raises a toast with Try again and copy, and clears both once they catch up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const options: NonNullable<Parameters<typeof server>[0]> = { level: "comment" };
  server(options);
  await render();
  await opened();
  options.holdLogs = true;
  const asksToWait = () => following("log")[0]!.url.searchParams.has("hold");
  const dated = () => container.querySelector<HTMLElement>("header .workspace-dated");
  const toast = () =>
    [...container.querySelectorAll<HTMLElement>(".workspace-toast")].find((node) =>
      node.textContent?.includes("dohc could not update this workspace's files"),
    );
  expect(dated()).toBeNull();
  for (const [index, wait] of [1000, 2000, 4000].entries()) {
    await settle(() => following("log").length === 1);
    // After a failure, the next read asks the server to answer at once, so a recovery shows at once.
    expect(asksToWait()).toBe(index === 0);
    await act(async () => following("log")[0]!.answer({ ok: false, error: "unavailable" }, 500));
    await settle(() => dated() !== null);
    // The last files that arrived stay readable, marked in the desktop's words.
    expect(dated()!.textContent).toBe("May be out of date");
    expect(text()).toContain("Leave at nine.");
    // A failure or two passes in silence. The third raises the toast.
    if (index < 2) {
      expect(toast()).toBeUndefined();
      await act(async () => vi.advanceTimersByTime(wait));
    }
  }
  await settle(() => toast() !== undefined);
  expect(toast()!.textContent).toContain("Check your connection.");
  expect(toast()!.querySelector('[aria-label="Copy message"]')).not.toBeNull();
  // Try again reads at once, with no wait.
  await act(async () =>
    [...toast()!.querySelectorAll("button")]
      .find((node) => node.textContent === "Try again")!
      .click(),
  );
  await settle(() => following("log").length === 1);
  expect(asksToWait()).toBe(false);
  await act(async () =>
    following("log")[0]!.answer({ ops: [], nextCursor: 8, hasMore: false, epochLogFloor: 0 }),
  );
  await settle(() => dated() === null && toast() === undefined);
  // Caught up, the page waits on the server for changes again.
  await settle(() => following("log").length === 1);
  expect(asksToWait()).toBe(true);
});

// Item 5: another account signed in on the same tab sees none of the first one's unsent work.
it("keeps each account's drafts and unsent edits from another account signed in on the same tab", async () => {
  const options: { level: Level; user?: string } = { level: "edit" };
  await editing(options);
  await settle(() => groupPanel().querySelector('textarea[name="body"]') !== null);
  setControlValue(composer(), "Half a thought");
  options.level = "comment";
  await act(async () =>
    following("log")[0]!.answer({ ops: [], nextCursor: 7, hasMore: false, epochLogFloor: 0 }),
  );
  await settle(() => recovery() !== null);
  const signInAs = async (user: string) => {
    await click("Sign out");
    await settle(() => Boolean(container.querySelector('input[name="email"]')));
    options.user = user;
    held = [];
    await act(async () => {
      setControlValue(container.querySelector('input[name="email"]')!, `${user}@dohc.test`);
      setControlValue(container.querySelector('input[name="password"]')!, "secret");
    });
    await click("Sign in");
    await opened();
  };
  await signInAs("lee");
  expect(recovery()).toBeNull();
  expect(composer().value).toBe("");
  await signInAs("sam");
  expect(recovery()!.querySelector("textarea")?.value).toContain("Leave at ten.");
  expect(composer().value).toBe("Half a thought");
});

it("stops editing when the person loses Edit, and keeps the unsent text to copy, download or discard with Undo", async () => {
  const options: { level: Level } = { level: "edit" };
  await editing(options);
  options.level = "comment";
  await act(async () =>
    following("log")[0]!.answer({ ops: [], nextCursor: 7, hasMore: false, epochLogFloor: 0 }),
  );
  await settle(() => container.querySelector('[role="textbox"]') === null && recovery() !== null);
  // One compact row under the page's band, in the page's flow, that opens in place to the text.
  expect(recovery()!.querySelector("summary")?.textContent).toBe("Unsent edits to plan.md");
  expect(recovery()!.closest(".workspace-corner")).toBeNull();
  expect(
    container.querySelector("#workspace-main > .page-band + .workspace-kept")?.contains(recovery()),
  ).toBe(true);
  // It says where the text lives.
  expect(recovery()!.textContent).toContain(
    "Only this tab has them. Copy or download them before you close it.",
  );
  expect(recovery()!.querySelector("textarea")?.value).toContain("Leave at ten.");
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await act(async () =>
    recovery()!.querySelector<HTMLButtonElement>('button[aria-label="Copy unsent edits"]')!.click(),
  );
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Leave at ten."));
  expect(
    recovery()!.querySelector<HTMLButtonElement>('button[aria-label="Copy unsent edits"]')!
      .textContent,
  ).toBe("Copied");
  expect(recovery()!.querySelector('.copy-status[role="status"]')?.textContent).toBe("Copied");
  const download = recovery()!.querySelector<HTMLAnchorElement>("a[download]")!;
  expect(download.getAttribute("download")).toBe("plan (unsent edits).md");
  // Discard takes the text away, and Undo brings it back.
  await act(async () =>
    [...recovery()!.querySelectorAll("button")]
      .find((node) => node.textContent === "Discard")!
      .click(),
  );
  expect(recovery()).toBeNull();
  const discarded = container.querySelector<HTMLElement>('[aria-label="Discarded edits"]')!;
  expect(discarded.textContent).toContain("Discarded your unsent edits to plan.md.");
  await act(async () =>
    [...discarded.querySelectorAll("button")].find((node) => node.textContent === "Undo")!.click(),
  );
  expect(recovery()!.querySelector("textarea")?.value).toContain("Leave at ten.");
  expect(container.querySelector('[aria-label="Discarded edits"]')).toBeNull();
});

it("keeps unsent edits through a reload of the tab, and warns before the tab closes until they are discarded", async () => {
  const options: { level: Level } = { level: "edit" };
  await editing(options);
  options.level = "comment";
  await act(async () =>
    following("log")[0]!.answer({ ops: [], nextCursor: 7, hasMore: false, epochLogFloor: 0 }),
  );
  await settle(() => container.querySelector('[role="textbox"]') === null && recovery() !== null);
  const unload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(unload()).toBe(true);
  expect(Object.values(sessionStorage).some((value) => value.includes("Leave at ten."))).toBe(true);
  // The tab reloads: a new page reads what the tab kept.
  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  await settle(() => recovery() !== null);
  expect(recovery()!.querySelector("textarea")?.value).toContain("Leave at ten.");
  expect(unload()).toBe(true);
  await act(async () =>
    [...recovery()!.querySelectorAll("button")]
      .find((node) => node.textContent === "Discard")!
      .click(),
  );
  expect(unload()).toBe(false);
  expect(Object.values(sessionStorage).some((value) => value.includes("Leave at ten."))).toBe(
    false,
  );
});

it("says the membership ended and shows none of the workspace once the member is removed", async () => {
  const options: { level: Level; member?: boolean } = { level: "comment" };
  server(options);
  await render();
  await opened();
  // The owner removed the member: every workspace read now refuses, so a fresh read confirms it.
  options.member = false;
  await act(async () => following("log")[0]!.answer({ ok: false, error: "not found" }, 404));
  await settle(() => text().includes("Your membership in Trip ended."));
  // A browser keeps no copy of the workspace. The next step is one a browser can take.
  expect(container.querySelector(".state-message h1")?.textContent).toBe(
    "Your membership in Trip ended.",
  );
  expect(container.querySelector(".state-message p")?.textContent).toBe(
    "Ask the owner to invite you again to keep working in it.",
  );
  expect(container.querySelector('nav[aria-label="Workspace files"]')).toBeNull();
  expect(text()).not.toContain("Leave at nine.");
  expect(text()).not.toContain("Plans start here");
  // The browser is still signed in, so it names the account and offers Sign out.
  expect(text()).toContain("Signed in as Sam Rivera · Sign out");
  await click("Sign out");
  await settle(() => text().includes("Sign in to open this workspace"));
});

it("refuses an account that is not a member, names it, and offers Switch account", async () => {
  server({ member: false });
  await render();
  await settle(() => text().includes("dohc could not open this workspace with this account."));
  expect(container.querySelector(".state-message p")?.textContent).toBe(
    "This browser is signed in as Sam Rivera. Ask the owner to invite this account, or switch to another.",
  );
  await click("Switch account");
  await settle(() => text().includes("Sign in to open this workspace"));
});

async function showComments() {
  await click("Comments");
  await settle(
    () =>
      commentsPanel().textContent?.includes("Nine is early") === true &&
      following("comments").length === 1,
  );
}

it("shows the open file's Comments at Comment and posts one on the file", async () => {
  server({ level: "comment" });
  await render();
  await opened();
  await showComments();
  expect(following("comments")[0]!.url.searchParams.get("path")).toBe("trip/plan.md");
  expect(commentsPanel().querySelector("h2")?.textContent).toBe("Comments");
  expect(commentsPanel().textContent).toContain("plan.md");
  const box = commentsPanel().querySelector<HTMLTextAreaElement>('textarea[name="body"]')!;
  expect(box.getAttribute("aria-label")).toBe("Comment");
  expect(box.placeholder).toBe("Comment on this file…");
  setControlValue(box, "Ten, then");
  await act(async () =>
    commentsPanel().querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
  );
  await settle(() => posts.length === 1);
  expect(posts[0]).toMatchObject({
    shareId: "share",
    path: "trip/plan.md",
    body: "Ten, then",
    authorKind: "human",
  });
  expect(posts[0]).not.toHaveProperty("channelWireId");
  await settle(() => commentsPanel().textContent?.includes("Ten, then") === true);

  // Another file shows its own Comments.
  const tree = container.querySelector('nav[aria-label="Workspace files"]')!;
  await act(async () =>
    [...tree.querySelectorAll<HTMLButtonElement>(".file")]
      .find((node) => node.textContent === "to-pack.md")!
      .click(),
  );
  await settle(() => commentsPanel().textContent?.includes("No comments yet.") === true);
  await settle(
    () =>
      following("comments").length === 1 &&
      following("comments")[0]!.url.searchParams.get("path") === "trip/to-pack.md",
  );
});

describe("deleting a Group message", () => {
  const history = {
    "wire-plans": [chat(3, "Plans start here"), chat(4, "Mine to take back", "sam")],
  };
  const deletes = () => [
    ...groupPanel().querySelectorAll<HTMLButtonElement>('button[aria-label="Delete message"]'),
  ];
  const dialog = () => container.querySelector<HTMLDialogElement>("dialog[open]");
  const inDialog = (label: string) =>
    [...dialog()!.querySelectorAll("button")].find((node) => node.textContent === label)!;
  async function settledOpen() {
    await settle(
      () =>
        text().includes("Mine to take back") &&
        text().includes("Plans start here") &&
        following("chat").length === 1,
    );
  }

  it("lets a member delete only their own message, says why a refused delete failed, and leaves the line", async () => {
    server({ history, deleteFails: 1 });
    await render();
    await settledOpen();
    expect(deletes()).toHaveLength(1);
    await act(async () => deletes()[0]!.click());
    expect(dialog()!.querySelector("h2")?.textContent).toBe("Delete this message?");
    expect(dialog()!.querySelector(".chat-delete-quote")?.textContent).toBe("Mine to take back");
    expect(dialog()!.querySelector("#chat-delete-body")?.textContent).toContain(
      "This removes the message from this conversation for everyone. You can't undo it. People who already read it may keep a copy.",
    );
    // Delete takes focus, as on the desktop. A held Enter does nothing, and the arrows move between the buttons.
    expect(document.activeElement).toBe(inDialog("Delete"));
    const held = new KeyboardEvent("keydown", {
      key: "Enter",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    inDialog("Delete").dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    await act(async () =>
      inDialog("Delete").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      ),
    );
    expect(document.activeElement).toBe(inDialog("Cancel"));
    await act(async () => inDialog("Delete").click());
    await settle(() => dialog()?.querySelector('[role="alert"]') !== null);
    const alert = dialog()!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(
      "dohc could not delete the message. It is gone, or your role does not let you delete it.",
    );
    expect(alert.classList.contains("chat-delete-error")).toBe(true);
    expect(alert.querySelector(".icon")).not.toBeNull();
    // Delete was disabled while it ran; Try again takes focus back.
    expect(document.activeElement).toBe(inDialog("Try again"));
    await act(async () => inDialog("Try again").click());
    await settle(() => dialog() === null && !text().includes("Mine to take back"));
    expect(posts.filter((post) => "deleted" in post)).toEqual([
      { deleted: { shareId: "share", threadId: "t4", messageId: "m4" } },
      { deleted: { shareId: "share", threadId: "t4", messageId: "m4" } },
    ]);
    // The desktop's line: the Ban mark before the words.
    const line = groupPanel().querySelector(".chat-deleted")!;
    expect(line.textContent).toBe("Message deleted");
    expect(line.querySelector(".icon circle")).not.toBeNull();
    expect(groupPanel().textContent).toContain("Plans start here");
    expect(deletes()).toHaveLength(0);
    // As on the desktop, the deleted line offers no Reply; Ana's post keeps hers.
    expect(groupPanel().querySelector('.chat-message[data-seq="4"] .chat-replies')).toBeNull();
    expect(
      groupPanel().querySelector('.chat-message[data-seq="3"] .chat-replies')?.textContent,
    ).toBe("Reply");
    // Its Delete has gone and no message follows, so focus goes to the composer, not the pane.
    expect(document.activeElement).toBe(groupPanel().querySelector(".chat-composer textarea"));
  });

  it("offers Delete on every message to the owner or an admin, and Cancel deletes nothing", async () => {
    server({ history, moderates: true });
    await render();
    await settledOpen();
    expect(deletes()).toHaveLength(2);
    await act(async () => deletes()[0]!.click());
    // Another person's message names its author.
    expect(dialog()!.querySelector("h2")?.textContent).toBe("Delete Ana's message?");
    expect(dialog()!.querySelector(".chat-delete-quote")?.textContent).toBe("Plans start here");
    await act(async () => inDialog("Cancel").click());
    expect(dialog()).toBeNull();
    expect(posts.filter((post) => "deleted" in post)).toEqual([]);
    expect(text()).toContain("Plans start here");
    // Escape hands focus back to the Delete that opened the dialog.
    deletes()[1]!.focus();
    await act(async () => deletes()[1]!.click());
    expect(document.activeElement).toBe(inDialog("Delete"));
    await act(async () => dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(deletes()[1]);
  });
});

// A folder rule gives a member a level on its files that can differ from the member level.
const badge = () => container.querySelector(".workspace-page .badge")?.textContent;
const commentBox = () => commentsPanel().querySelector('textarea[name="body"]');

it("opens the editor and the comment box where a rule gives a View member Edit, and says Can edit", async () => {
  server({ level: "view", fileLevels: { "trip/plan.md": "edit", "trip/to-pack.md": "edit" } });
  vi.mocked(openMemberPage).mockResolvedValue(ADMITTED);
  vi.mocked(memberDocument).mockReturnValue({ session: liveSession() as never, close: vi.fn() });
  await render();
  await settle(() => container.querySelector('[role="textbox"]') !== null);
  expect(vi.mocked(openMemberPage)).toHaveBeenCalledWith(
    { grantId: GRANT },
    "trip/plan.md",
    expect.any(AbortSignal),
  );
  expect(badge()).toBe("Can edit");
  await showComments();
  expect(commentBox()).not.toBeNull();
  // The member level still holds outside the folder.
  const tree = container.querySelector('nav[aria-label="Workspace files"]')!;
  await act(async () =>
    [...tree.querySelectorAll<HTMLButtonElement>(".file")]
      .find((node) => node.textContent === "readme.md")!
      .click(),
  );
  await settle(() => text().includes("Welcome.") && badge() === "View only");
  expect(commentBox()).toBeNull();
});

it("shows View only, no editor and no comment box where a rule lowers an Edit member to View", async () => {
  server({ level: "edit", fileLevels: { "trip/plan.md": "view" } });
  await render();
  await opened();
  expect(badge()).toBe("View only");
  expect(vi.mocked(openMemberPage)).not.toHaveBeenCalled();
  await click("Comments");
  await settle(() => commentsPanel().textContent?.includes("Nine is early") === true);
  expect(commentBox()).toBeNull();
});

// A Group rule gives a member a level in that Group that can differ from the member level.
type GroupRules = Record<string, "read-only" | "read-write" | "none">;
const groupComposer = () =>
  groupPanel().querySelector<HTMLTextAreaElement>('textarea[name="body"]');

it("offers no message box to a Comment member in a Group set to View only", async () => {
  server({ level: "comment", groupRules: { "wire-plans": "read-only" } });
  await render();
  await opened();
  expect(groupComposer()).toBeNull();
  // The member can comment, so the Group's own rule is why, and the note says who posts.
  expect(groupPanel().textContent).toContain("Only admins and the owner post in plans.");
  expect(groupPanel().textContent).not.toContain("Only people who can comment post here.");
});

describe("the owner's page", () => {
  const OWNER = { kind: "owner", workspaceId: "ws-1" } as const,
    OWNER_SESSION = "owner.ws-1";
  const paths = (fetch: ReturnType<typeof server>) =>
    fetch.mock.calls.map(([input]) => new URL(String(input), "https://share.test").pathname);

  it("reads the files with the owner's session, opens Markdown live as the owner, and reads the Groups by workspace", async () => {
    const fetch = server({ level: "edit", session: OWNER_SESSION });
    const admitted = {
      kind: "owner",
      objectId: "object-plan",
      lineageClaimId: "c".repeat(64),
      token: "ab".repeat(32),
      limits: {},
    } as const;
    vi.mocked(openMemberPage).mockResolvedValue(admitted);
    vi.mocked(memberDocument).mockReturnValue({ session: liveSession() as never, close: vi.fn() });
    await render(OWNER);
    await settle(() => container.querySelector('[role="textbox"]') !== null);
    expect(container.querySelector(".workspace-name")?.textContent).toBe("Trip");
    expect(container.querySelector(".badge")?.textContent).toBe("Owner");
    expect(vi.mocked(openMemberPage)).toHaveBeenCalledWith(
      { workspaceId: "ws-1" },
      "trip/plan.md",
      expect.any(AbortSignal),
    );
    expect(vi.mocked(memberDocument)).toHaveBeenCalledWith(
      expect.objectContaining({ target: { workspaceId: "ws-1" }, admission: admitted }),
    );
    await settle(() => groupPanel().textContent!.includes("plans"));
    expect(
      [...container.querySelectorAll('.side-tabs [role="tab"], .workspace-tabs [role="tab"]')].map(
        (tab) => tab.textContent,
      ),
    ).toEqual(["Comments", "Chats"]);
    const all = container.querySelector<HTMLAnchorElement>('a[aria-label="All workspaces"]');
    expect(all?.getAttribute("href")).toBe("/workspaces");
    const views = fetch.mock.calls.filter(([input]) =>
      new URL(String(input), "https://share.test").pathname.startsWith("/api/view/"),
    );
    expect(views.length).toBeGreaterThan(0);
    for (const [input, init] of views)
      expect(
        new Headers(init?.headers).get("x-dohc-link-session") ??
          new URL(String(input), "https://share.test").searchParams.get("session"),
      ).toBe(OWNER_SESSION);
    expect(paths(fetch).filter((path) => path.startsWith("/api/live"))).toEqual([]);
    const listings = fetch.mock.calls
      .map(([input]) => new URL(String(input), "https://share.test"))
      .filter((url) => url.pathname === "/api/named-chat/channels");
    expect(listings.map((url) => url.search)).toEqual(["?workspaceId=ws-1"]);
  });

  it("refuses an account that does not own the workspace and offers Switch account", async () => {
    server({ member: false, session: OWNER_SESSION });
    await render(OWNER);
    await settle(() => text().includes("dohc could not open this workspace with this account."));
    expect(container.querySelector(".state-message p")?.textContent).toBe(
      "This browser is signed in as Sam Rivera. Switch to the account that owns this workspace.",
    );
    expect(button("Switch account")).toBeDefined();
  });
});

describe("the list of workspaces", () => {
  const LIST = { kind: "list" } as const;
  const WORKSPACES = {
    ok: true,
    owned: [
      { workspaceId: "ws:1", name: "Trip" },
      { workspaceId: "ws-3", name: null },
    ],
    joined: [{ workspaceId: "ws-9", name: "Fundraiser", grantId: "grant-9" }],
  };
  const rows = (heading: string) =>
    [...container.querySelectorAll("section")]
      .find((section) => section.querySelector("h2")?.textContent === heading)!
      .querySelectorAll("li");

  it("links each owned and joined workspace to its page", async () => {
    server({ workspaces: WORKSPACES });
    await render(LIST);
    await settle(() => text().includes("Joined"));
    const owned = [...rows("Your workspaces")];
    expect(owned.map((row) => row.querySelector("a")?.getAttribute("href") ?? null)).toEqual([
      "/s/workspace/owner/ws%3A1",
      "/s/workspace/owner/ws-3",
    ]);
    expect(owned[1]!.textContent).toBe("Unnamed workspace");
    const joined = [...rows("Joined")];
    expect(joined.map((row) => row.querySelector("a")?.getAttribute("href"))).toEqual([
      "/s/workspace/grant-9",
    ]);
    expect(joined[0]!.textContent).toBe("Fundraiser");
    expect(text()).toContain("Signed in as Sam Rivera");
    await click("Sign out");
    await settle(() => text().includes("Sign in to see your workspaces"));
  });
});

describe("workspace Collections and Apps", () => {
  it("lists and opens Collections and links reachable Apps in the sidebar for both members and owners", async () => {
    const fetch = server({
      level: "edit",
      session: "owner.ws-1",
      collections: [{ datasetId: "ds-tasks", name: "Tasks" }],
      apps: [
        {
          publicationId: "a".repeat(64),
          name: "Tracker",
          kind: "workspace",
          authorName: null,
          url: `/s/apps/ws-1/${"a".repeat(64)}`,
        },
        {
          publicationId: "b".repeat(64),
          name: "Calc",
          kind: "member",
          authorName: "Ben",
          url: `/s/apps/ws-1/${"b".repeat(64)}`,
        },
      ],
    });
    await render({ kind: "owner", workspaceId: "ws-1" });
    await settle(() => text().includes("Tasks") && text().includes("Calc · by Ben"));

    // Owner requests pass workspaceId.
    const appCall = fetch.mock.calls.find(
      ([input]) => new URL(String(input), "https://share.test").pathname === "/api/named/apps",
    );
    expect(JSON.parse(String(appCall?.[1]?.body))).toEqual({ workspaceId: "ws-1" });

    // App links point to /s/apps/<workspaceId>/<publicationId>.
    const links = [...container.querySelectorAll<HTMLAnchorElement>("#workspace-files a")];
    expect(links.map((a) => a.getAttribute("href"))).toContain(`/s/apps/ws-1/${"b".repeat(64)}`);

    // Clicking a Collection opens CollectionTable in the main panel, suppresses the file badge and unrelated file comments.
    await click("Tasks");
    await settle(() => text().includes("Ship browser Collections"));
    expect(container.querySelector(".badge")).toBeNull();
    await click("Comments");
    await settle(() => text().includes("Choose a file to read or add comments."));

    // Dirty Collection draft guards Sign out and App navigation with DiscardDraft.
    await click("New record");
    await settle(() => container.querySelector("form.named-create-form") !== null);
    await click("Sign out");
    await settle(() => container.querySelector("dialog") !== null);
    await click("Keep reviewing");
    const appLink = container.querySelector<HTMLAnchorElement>(
      `a[href="/s/apps/ws-1/${"b".repeat(64)}"]`,
    )!;
    act(() => appLink.click());
    await settle(() => container.querySelector("dialog") !== null);
    await click("Keep reviewing");
  });

  it("re-arms draft protection after a failed sign-out discards a Collection draft", async () => {
    const fetch = server({
      level: "edit",
      session: "owner.ws-1",
      collections: [{ datasetId: "ds-tasks", name: "Tasks" }],
    });
    const baseFetch = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (input, init) => {
      if (new URL(String(input), "https://share.test").pathname === "/api/account/sign-out") {
        return new Response(null, { status: 500 });
      }
      return baseFetch(input, init);
    });
    await render({ kind: "owner", workspaceId: "ws-1" });
    await settle(() => text().includes("Tasks"));
    await click("Tasks");
    await settle(() => text().includes("Ship browser Collections"));
    await click("New record");
    await settle(() => container.querySelector("form.named-create-form") !== null);

    // Confirm discarding draft on Sign out, then Sign out fails.
    await click("Sign out");
    await settle(() => container.querySelector("dialog") !== null);
    await click("Discard draft and continue");
    await settle(() => text().includes("dohc could not sign you out"));
    expect(container.querySelector("form.named-create-form")).toBeNull();

    // Starting a new draft again re-arms BOTH beforeunload and Sign out confirmation.
    await click("New record");
    await settle(() => container.querySelector("form.named-create-form") !== null);
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    await click("Sign out");
    await settle(() => container.querySelector("dialog") !== null);
    await click("Keep reviewing");
  });

  it("lists Collections and reachable Apps for a joined workspace member using grantId", async () => {
    const fetch = server({
      level: "edit",
      collections: [{ datasetId: "ds-tasks", name: "Tasks" }],
      apps: [
        {
          publicationId: "a".repeat(64),
          name: "Tracker",
          kind: "workspace",
          authorName: null,
          url: `/s/apps/ws-1/${"a".repeat(64)}`,
        },
      ],
    });
    await render({ kind: "member", grantId: "grant-1" });
    await settle(() => text().includes("Tasks") && text().includes("Tracker"));
    const appCall = fetch.mock.calls.find(
      ([input]) => new URL(String(input), "https://share.test").pathname === "/api/named/apps",
    );
    expect(JSON.parse(String(appCall?.[1]?.body))).toEqual({ grantId: "grant-1" });
  });
});
