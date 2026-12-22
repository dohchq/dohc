// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NamedChatApp from "./NamedChatApp";
import { jsonResponse, settle, setControlValue } from "./testing";

const shareId = "share",
  channelWireId = "wire";
const message = (relaySeq: number, body: string, author = "Ana") => ({
  relaySeq,
  messageId: `m${relaySeq}`,
  threadId: `t${relaySeq}`,
  authorUserId: author.toLowerCase(),
  authorDisplayName: author,
  authorKind: "human",
  authorOwnerDisplayName: null,
  createdAtMs: relaySeq * 1000,
  body,
  bodyTooLarge: false,
});
type Follow = {
  grant: string;
  since: string;
  signal: AbortSignal;
  answer(value: unknown, status?: number): void;
};

let container: HTMLDivElement,
  root: Root,
  visibility: DocumentVisibilityState,
  follows: Follow[],
  posts: Record<string, unknown>[];
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  visibility = "visible";
  follows = [];
  posts = [];
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function server(
  options: {
    access?: "read-only" | "read-write";
    signedIn?: boolean;
    channelName?: string;
    maxPostBytes?: number;
    history?: (before: string | null) => unknown;
    post?: (body: Record<string, unknown>) => Response;
  } = {},
) {
  let signedIn = options.signedIn ?? true;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://viewer.test"),
      signal = init?.signal ?? new AbortController().signal;
    if (url.pathname === "/api/account/session")
      return jsonResponse({ user: signedIn ? { id: "alice", name: "Alice" } : null });
    if (url.pathname === "/api/account/sign-in") {
      signedIn = true;
      return jsonResponse({ ok: true });
    }
    if (url.pathname === "/api/named-chat/channels")
      return jsonResponse({
        shareId,
        userId: "alice",
        maxPostBytes: options.maxPostBytes ?? 100_000,
        maxBodyBytes: 65536,
        channels: [
          {
            channelWireId,
            name: options.channelName ?? url.searchParams.get("grantId"),
            kind: "channel",
            access: options.access ?? "read-write",
          },
        ],
      });
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push(body);
      return (
        options.post?.(body) ??
        jsonResponse({
          shareId,
          channelWireId,
          message: {
            ...message(90, String(body.body), "Alice"),
            messageId: `posted-${String(body.id)}`,
          },
        })
      );
    }
    if (url.searchParams.has("since"))
      return new Promise<Response>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
        follows.push({
          grant: String(container.querySelector("h1")?.textContent),
          since: url.searchParams.get("since")!,
          signal,
          // A follow page always lists the messages deleted since its cursor.
          answer: (value, status = 200) =>
            resolve(
              jsonResponse(status === 200 ? { deleted: [], ...(value as object) } : value, status),
            ),
        });
      });
    return jsonResponse(
      (await options.history?.(url.searchParams.get("before"))) ?? {
        shareId,
        channelWireId,
        messages: [message(2, "Second"), message(1, "First")],
        nextCursor: 10,
        olderCursor: null,
      },
    );
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === label);
const composer = () => container.querySelector<HTMLTextAreaElement>('textarea[name="body"]');
async function render(grantId: string | null = "grant") {
  await act(async () => root.render(<NamedChatApp grantId={grantId} />));
}
async function click(label: string) {
  const control = button(label);
  expect(control).toBeDefined();
  await act(async () => control!.click());
}
async function type(value: string) {
  setControlValue(composer()!, value);
}
async function opened() {
  await settle(() => text().includes("Second") && follows.some((follow) => !follow.signal.aborted));
}

it("opens the original channel only when the invitee continues after signing in elsewhere", async () => {
  server({ signedIn: false });
  await render("original-grant");
  await settle(() => button("Sign in")?.disabled === false);
  const fetch = server();
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(fetch).not.toHaveBeenCalled();
  await click("Continue");
  await opened();
  expect(container.querySelector("h1")?.textContent).toBe("original-grant");
  expect(posts).toEqual([]);
});

it("signs in with the shared form, reads the channel oldest first, and posts as the signed-in account", async () => {
  server({ signedIn: false, channelName: "Trip to Lisbon" });
  await render();
  await settle(() => Boolean(container.querySelector('input[name="email"]')));
  expect(text()).toContain("Sign in to chat");
  await act(async () => {
    setControlValue(container.querySelector('input[name="email"]')!, "alice@example.test");
    setControlValue(container.querySelector('input[name="password"]')!, "secret");
  });
  await click("Sign in");
  await opened();
  expect(container.querySelector("h1")?.textContent).toBe("Trip to Lisbon");
  expect(
    [...container.querySelectorAll(".chat-body")].map((node) => node.textContent?.trim()),
  ).toEqual(["First", "Second"]);
  await type("Booked the **hotel**");
  await click("Send");
  await settle(() => composer()?.value === "");
  expect(posts).toEqual([
    {
      shareId,
      channelWireId,
      id: expect.any(String),
      body: "Booked the **hotel**",
      authorKind: "human",
    },
  ]);
  expect(container.querySelector(".chat-list li:last-child strong")?.textContent).toBe("hotel");
});

it("renders message bodies as sanitized Markdown, never raw HTML", async () => {
  server({
    history: () => ({
      shareId,
      channelWireId,
      nextCursor: 3,
      olderCursor: null,
      messages: [
        message(2, "<img src=x onerror=alert(1)>Second"),
        message(1, "[site](javascript:alert(1)) First"),
      ],
    }),
  });
  await render();
  await opened();
  expect(container.querySelector(".chat-list img, .chat-list [onerror]")).toBeNull();
  expect(container.querySelector(".chat-list a[href^='javascript']")).toBeNull();
  expect(text()).toContain("<img src=x onerror=alert(1)>Second");
});

it("refuses a page whose link post names an account", async () => {
  server({
    history: () => ({
      shareId,
      channelWireId,
      nextCursor: 10,
      olderCursor: null,
      messages: [{ ...message(2, "Second", "Alice"), authorKind: "link" }],
    }),
  });
  await render();
  await settle(() => text().includes("Messages didn't load."));
  expect(container.querySelector(".chat-message")).toBeNull();
});
