// @vitest-environment jsdom
import {
  SHARE_WEB_API_VERSION,
  SHARE_WEB_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
// App discovery has its own request, cancellation, and rendering tests.
let mockPublishedApps: Array<{ publicationId: string; name: string }> | null = null;
let mockPublishedAppsHasMore = false;
vi.mock("./PublishedApps", async () => {
  const { useEffect } = await import("react");
  return {
    PublishedApps: ({
      onState,
      onPublications,
    }: {
      onState?: (state: "loading" | "some" | "none") => void;
      onPublications?: (
        items: readonly { publicationId: string; name: string }[],
        hasMore: boolean,
      ) => void;
    }) => {
      useEffect(() => {
        if (!mockPublishedApps) return;
        onPublications?.(mockPublishedApps, mockPublishedAppsHasMore);
        onState?.(mockPublishedApps.length > 0 ? "some" : "none");
      }, [onState, onPublications]);
      return mockPublishedApps && mockPublishedApps.length > 0 ? (
        <div data-testid="mock-published-apps">
          {mockPublishedApps.map((item) => item.name).join(",")}
        </div>
      ) : null;
    },
  };
});
import { jsonResponse, requestPath as fullRequestPath, settle } from "./testing";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, dohcNavigation } from "./App";
import { loadCurrentState, TEXT_PREVIEW_BYTE_CAP } from "./viewFiles";
import { type RelayOp, type SharedFile, type ViewMeta } from "./model";

const SESSION = "abcdefghijkl";
const FIRST_HANDOFF_CODE = "A".repeat(43);
const PUBLIC_RELAY_URL = "https://relay.example.test";
let exposeHeldLogQuery = false;

// Legacy replay fixtures use Edit; current-only access has explicit coverage.
const LINK_UNAVAILABLE =
  "This link isn't available." +
  "Ask the person who shared it to send the link again. The address in a browser's address bar works only in that browser.";

const DEFAULT_META: ViewMeta = {
  access: "edit",
  subjectName: "Trip plans",
  effectiveSelector: {
    paths: [],
    versionId: null,
    access: "edit",
  },
  lastSettledAtMs: null,
  lastSettledKnown: true,
};

// Follower log requests carry `&hold=30000`; most suites match the held-log
// path without it, so strip the suffix unless a test opts into the full path.
function requestPath(input: RequestInfo | URL): string {
  const path = fullRequestPath(input);
  return exposeHeldLogQuery ? path : path.replace(/&hold=30000$/u, "");
}

function logOpsPage(
  ops: readonly RelayOp[],
  nextCursor: number,
  hasMore = false,
  epochLogFloor = 0,
): Response {
  return jsonResponse({
    ops,
    nextCursor,
    hasMore,
    epochLogFloor,
  });
}

function logPage(files: readonly SharedFile[]): Response {
  return logOpsPage(
    files.length === 0
      ? []
      : [
          {
            relaySeq: 1,
            opKind: "version.create",
            payload: { forkSnapshots: files },
            recordedAtMs: 1,
          },
        ],
    files.length,
  );
}

function currentPage(
  files: readonly SharedFile[],
  nextCursor = files.length,
  epochLogFloor = 0,
  meta: ViewMeta = DEFAULT_META,
): Response {
  return jsonResponse({
    ok: true,
    ...meta,
    files,
    nextCursor,
    epochLogFloor,
  });
}

describe("App", () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = null;
    history.replaceState(null, "", `/s/${SESSION}`);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container.remove();
    vi.useRealTimers();
    exposeHeldLogQuery = false;
    mockPublishedApps = null;
    mockPublishedAppsHasMore = false;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderApp(
    condition: () => boolean = () =>
      container.querySelector(".viewer") !== null ||
      container.querySelector("main.state")?.textContent === LINK_UNAVAILABLE,
  ): Promise<void> {
    root = createRoot(container);
    await act(async () => {
      root?.render(<App />);
    });
    await settle(condition);
  }

  function buttonNamed(name: string): HTMLButtonElement | undefined {
    return [...container.querySelectorAll("button")].find(
      (button) => button.textContent === name,
    ) as HTMLButtonElement | undefined;
  }

  function clickButton(name: string): void {
    const button = buttonNamed(name);
    expect(button).toBeDefined();
    act(() => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  function handoffCalls(fetchMock: ReturnType<typeof vi.fn>): Array<unknown[]> {
    return fetchMock.mock.calls.filter(
      ([input]) => requestPath(input as RequestInfo | URL) === "/api/handoff",
    );
  }

  function viewerFetch(
    handoff: (init: RequestInit | undefined) => Response | Promise<Response>,
    onDiscussionPark: (signal: AbortSignal) => void = () => undefined,
  ) {
    return vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([]);
      if (path === "/api/view/discussion?direction=newest-first") {
        return jsonResponse({
          ok: true,
          activityRevision: 0,
          messages: [],
          nextCursor: null,
          profileName: null,
        });
      }
      if (path === "/api/view/discussion/activity?since=0&hold=0&limit=100") {
        const signal = init?.signal;
        if (!signal) throw new Error("Discussion activity request has no abort signal");
        onDiscussionPark(signal);
        return await new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (path === "/api/handoff") return handoff(init);
      throw new Error(`Unexpected request: ${path}`);
    });
  }

  it("posts only the current viewer contract and navigates with the handoff coordinate", async () => {
    const secrets = [
      SESSION,
      "cookie-sentinel",
      "https://relay.example/sync",
      "bearer-url-secret",
      "fragment-secret",
      "share-sensitive-id",
      "grant-sensitive-id",
    ];
    const fetchMock = viewerFetch(() =>
      jsonResponse({
        ok: true,
        code: FIRST_HANDOFF_CODE,
        relayUrl: PUBLIC_RELAY_URL,
        expiresAtMs: Date.now() + 60_000,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const navigate = vi.spyOn(dohcNavigation, "openCode").mockImplementation(() => undefined);

    await renderApp();
    clickButton("Open in dohc");
    await settle(() => navigate.mock.calls.length === 1);

    const calls = handoffCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("/api/handoff");
    const init = calls[0]?.[1] as RequestInit | undefined;
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("same-origin");
    expect(init).not.toHaveProperty("body");
    expect(init?.headers).toEqual({
      "x-dohc-link-session": SESSION,
      [SHARE_WEB_API_VERSION_HEADER]: String(SHARE_WEB_API_VERSION),
    });
    expect(Object.keys(init?.headers ?? {}).sort()).toEqual(
      ["x-dohc-link-session", SHARE_WEB_API_VERSION_HEADER].sort(),
    );

    expect(navigate).toHaveBeenCalledWith(FIRST_HANDOFF_CODE, PUBLIC_RELAY_URL);
    const launchedCode = String(navigate.mock.calls[0]?.[0]);
    const launchedRelay = String(navigate.mock.calls[0]?.[1]);
    const launchUrl = dohcNavigation.urlForCode(launchedCode, launchedRelay);
    expect(launchUrl).toBe(
      `dohc://open/${FIRST_HANDOFF_CODE}?relay=https%3A%2F%2Frelay.example.test`,
    );
    for (const secret of secrets) expect(launchUrl).not.toContain(secret);
    expect(launchUrl).not.toContain("#");
    expect(() => dohcNavigation.urlForCode("bad/code", PUBLIC_RELAY_URL)).toThrow(
      "invalid handoff code",
    );
  });

  it.each([
    [
      "a response without ok true",
      { code: FIRST_HANDOFF_CODE, relayUrl: PUBLIC_RELAY_URL, expiresAtMs: Date.now() + 60_000 },
    ],
    [
      "a malformed code",
      { ok: true, code: "short", relayUrl: PUBLIC_RELAY_URL, expiresAtMs: Date.now() + 60_000 },
    ],
    [
      "a missing relay coordinate",
      { ok: true, code: FIRST_HANDOFF_CODE, expiresAtMs: Date.now() + 60_000 },
    ],
    [
      "an empty relay coordinate",
      { ok: true, code: FIRST_HANDOFF_CODE, relayUrl: "", expiresAtMs: Date.now() + 60_000 },
    ],
    [
      "an oversized relay coordinate",
      {
        ok: true,
        code: FIRST_HANDOFF_CODE,
        relayUrl: "x".repeat(2049),
        expiresAtMs: Date.now() + 60_000,
      },
    ],
    [
      "an expired code",
      { ok: true, code: FIRST_HANDOFF_CODE, relayUrl: PUBLIC_RELAY_URL, expiresAtMs: Date.now() },
    ],
    [
      "a non-integer expiry",
      {
        ok: true,
        code: FIRST_HANDOFF_CODE,
        relayUrl: PUBLIC_RELAY_URL,
        expiresAtMs: Date.now() + 60_000.5,
      },
    ],
    [
      "an unexpected response field",
      {
        ok: true,
        code: FIRST_HANDOFF_CODE,
        relayUrl: PUBLIC_RELAY_URL,
        expiresAtMs: Date.now() + 60_000,
        extra: true,
      },
    ],
  ])("rejects %s", async (_label, body) => {
    const fetchMock = viewerFetch(() => jsonResponse(body));
    vi.stubGlobal("fetch", fetchMock);
    const navigate = vi.spyOn(dohcNavigation, "openCode").mockImplementation(() => undefined);

    await renderApp();
    clickButton("Open in dohc");
    await settle(() => buttonNamed("Try again") !== undefined);

    expect(container.textContent).toContain(
      "dohc couldn't prepare the app handoff. Check your connection, then choose Try again.",
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it("invalidates an in-flight handoff when the ready viewer is refused", async () => {
    vi.useFakeTimers();
    let metaRequests = 0;
    let logRequests = 0;
    let resolveHandoff: ((response: Response) => void) | undefined;
    let resolveFollower: ((response: Response) => void) | undefined;
    let handoffSignal: AbortSignal | undefined;
    const heldHandoff = new Promise<Response>((resolve) => {
      resolveHandoff = resolve;
    });
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/view/current") return currentPage([], 0);
      if (path === "/api/view/meta") {
        metaRequests += 1;
        return new Response(null, { status: 404 });
      }
      if (path === "/api/view/log?since=0&limit=500") {
        logRequests += 1;
        if (logRequests === 1) return logPage([]);
        return await new Promise<Response>((resolve) => {
          resolveFollower = resolve;
        });
      }
      if (path === "/api/handoff") {
        handoffSignal = init?.signal ?? undefined;
        return heldHandoff;
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const navigate = vi.spyOn(dohcNavigation, "openCode").mockImplementation(() => undefined);

    await renderApp();
    clickButton("Open in dohc");
    await settle(() => handoffCalls(fetchMock).length === 1);

    resolveFollower?.(logOpsPage([], 0));
    await settle(() => container.textContent.includes("This link isn't available."));
    expect(container.textContent).toContain("This link isn't available.");

    resolveHandoff?.(
      jsonResponse({
        ok: true,
        code: FIRST_HANDOFF_CODE,
        relayUrl: PUBLIC_RELAY_URL,
        expiresAtMs: Date.now() + 60_000,
      }),
    );
    await settle(() => handoffSignal?.aborted === true);

    expect(navigate).not.toHaveBeenCalled();
    expect(container.textContent).toBe(LINK_UNAVAILABLE);
    expect(logRequests).toBe(2);
  });

  it("presents the established session capability on viewer requests", async () => {
    const file: SharedFile = {
      path: "readme.md",
      blobSha256: "0".repeat(64),
      contentKind: "text",
    };
    const requestInits = new Map<string, RequestInit | undefined>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      requestInits.set(path, init);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([file]);
      if (path === `/api/view/blob/${file.blobSha256}`) {
        return new Response("# Shared file");
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    const currentRequestInit = requestInits.get("/api/view/current");
    expect(currentRequestInit).toMatchObject({
      credentials: "same-origin",
      headers: { "x-dohc-link-session": SESSION },
    });
    const logRequestInit = requestInits.get("/api/view/log?since=0&limit=500");
    expect(logRequestInit).toMatchObject({
      credentials: "same-origin",
      headers: { "x-dohc-link-session": SESSION },
    });
    expect(currentRequestInit?.signal).toBeInstanceOf(AbortSignal);
    expect(logRequestInit?.signal).toBeInstanceOf(AbortSignal);
    expect(currentRequestInit?.signal).toBe(logRequestInit?.signal);
    const blobRequestInit = requestInits.get(`/api/view/blob/${file.blobSha256}`);
    expect(blobRequestInit).toMatchObject({
      credentials: "same-origin",
      headers: { "x-dohc-link-session": SESSION },
    });
    expect(blobRequestInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps tree selection and relative Markdown links inside the projected namespace", async () => {
    const readme: SharedFile = {
      path: "docs/guides/readme.md",
      blobSha256: "a".repeat(64),
      contentKind: "text",
    };
    const target: SharedFile = {
      path: "docs/notes/next.txt",
      blobSha256: "b".repeat(64),
      contentKind: "text",
    };
    const markdown = [
      "[Next](../notes/next.txt)",
      "[Missing](../notes/missing.txt)",
      "[Web](https://example.com/docs)",
      "[Mail](mailto:reader@example.com)",
    ].join("\n\n");
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") {
        return jsonResponse({
          ...DEFAULT_META,
          effectiveSelector: {
            ...DEFAULT_META.effectiveSelector,
            paths: ["docs"],
          },
        });
      }
      if (path === "/api/view/current") {
        return currentPage([readme, target], 0, 0, {
          ...DEFAULT_META,
          effectiveSelector: {
            ...DEFAULT_META.effectiveSelector,
            paths: ["docs"],
          },
        });
      }
      if (path === "/api/view/log?since=0&limit=500") {
        return logPage([readme, target]);
      }
      if (path === `/api/view/blob/${readme.blobSha256}`) {
        return new Response(markdown);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    const anchors = [...container.querySelectorAll("a")];
    const internalLink = anchors.find((anchor) => anchor.textContent === "Next");
    const missingLink = anchors.find((anchor) => anchor.textContent === "Missing");
    const webLink = anchors.find((anchor) => anchor.textContent === "Web");
    const mailLink = anchors.find((anchor) => anchor.textContent === "Mail");
    const markdownText = container.querySelector("article.markdown")?.textContent;
    expect(markdownText).toContain("Next");
    expect(markdownText).toContain("Missing");
    expect(internalLink).toBeDefined();
    expect(missingLink).toBeUndefined();
    expect(webLink?.getAttribute("href")).toBe("https://example.com/docs");
    expect(mailLink?.getAttribute("href")).toBe("mailto:reader@example.com");
    expect(container.querySelector("nav")?.textContent).toContain("guides");
    expect(container.querySelector("nav")?.textContent).toContain("notes");
    expect(container.textContent).not.toContain("clients/acme/private");

    let followedPageLink = true;
    act(() => {
      followedPageLink = internalLink!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });

    expect(followedPageLink).toBe(false);
    expect(container.querySelector("h1")?.textContent).toBe("next.txt");
    expect(location.pathname).toBe(`/s/${SESSION}`);

    // Reload keeps the open file, and Back returns to the file before it, never leaving the page.
    act(() => root?.unmount());
    root = null;
    await renderApp(() => container.querySelector("h1")?.textContent === "next.txt");
    expect(location.href).toBe(`${location.origin}/s/${SESSION}`);
    act(() => history.back());
    await settle(() => container.querySelector("h1")?.textContent === "readme");
    expect(location.pathname).toBe(`/s/${SESSION}`);
  });

  it("opens a canvas's work first, without its layout file or the id its folder is named by", async () => {
    const folder = "canvas-e98863c7-2b87-4603-a7de-d0905a9c355f";
    const file = (name: string, hash: string): SharedFile => ({
      path: `${folder}/${name}`,
      blobSha256: hash.repeat(64),
      contentKind: "text",
    });
    const files = [
      file("Drawing-e98863c7-2b87-4603-a7de-d0905a9c355f.excalidraw", "a"),
      file("Trip notes.md", "b"),
      file("canvas.dohc.json", "c"),
    ];
    const meta = { ...DEFAULT_META, subjectName: "Lisbon weekend" };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const path = requestPath(input);
        if (path === "/api/view/meta") return jsonResponse(meta);
        if (path === "/api/view/current") return currentPage(files, 0, 0, meta);
        if (path === "/api/view/log?since=0&limit=500") return logPage(files);
        if (path === `/api/view/blob/${"b".repeat(64)}`) return new Response("Fly Friday night.");
        throw new Error(`Unexpected request: ${path}`);
      }),
    );
    await renderApp();
    await settle(() => container.textContent?.includes("Fly Friday night.") === true);
    expect(container.querySelector("h1")?.textContent).toBe("Trip notes");
    expect(container.querySelector(".crumbs")?.textContent).toBe("Lisbon weekendTrip notes.md");
    const names = [...container.querySelectorAll('[role="treeitem"]')].map(
      (row) => row.textContent,
    );
    expect(names).toHaveLength(2);
    expect(container.textContent).not.toContain("canvas.dohc.json");
    expect(container.textContent).not.toContain(folder);
  });

  it("keeps a canvas's open note when a file that sorts before it arrives", async () => {
    const folder = "canvas-e98863c7-2b87-4603-a7de-d0905a9c355f";
    const file = (name: string, hash: string): SharedFile => ({
      path: `${folder}/${name}`,
      blobSha256: hash.repeat(64),
      contentKind: "text",
    });
    const before = [file("canvas.dohc.json", "c"), file("notes.md", "b")];
    const arrived = Promise.withResolvers<Response>();
    let caughtUp = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const path = requestPath(input);
        if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
        if (path === "/api/view/current") return currentPage(before, 2);
        // The page catches up once before it shows, then waits for changes.
        if (path.startsWith("/api/view/log?since=2&"))
          return caughtUp++ ? arrived.promise : logOpsPage([], 2);
        if (path.startsWith("/api/view/log?")) return new Promise<Response>(() => undefined);
        if (path.startsWith("/api/view/blob/")) return new Response("Fly Friday night.");
        throw new Error(`Unexpected request: ${path}`);
      }),
    );
    await renderApp();
    await settle(() => container.querySelector("h1")?.textContent === "notes");
    const files = [file("Agenda.md", "a"), ...before];
    arrived.resolve(
      logOpsPage(
        [
          {
            relaySeq: 3,
            opKind: "version.create",
            payload: { forkSnapshots: files },
            recordedAtMs: 3,
          },
        ],
        3,
      ),
    );
    await settle(() => container.querySelectorAll('[role="treeitem"]').length === 2);
    expect(container.querySelector("h1")?.textContent).toBe("notes");
  });

  it("scrubs the secret fragment without changing the exchange address", async () => {
    const secret = "s".repeat(43);
    history.replaceState(null, "", `/s/?view=compact#${secret}`);
    let finishExchange: ((response: Response) => void) | undefined;
    const exchangeResponse = new Promise<Response>((resolve) => {
      finishExchange = resolve;
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/exchange") return exchangeResponse;
      if (path === "/api/view/current") return currentPage([]);
      if (path === "/api/view/log?since=0&limit=500") return logOpsPage([], 0);
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    root = createRoot(container);
    await act(async () => {
      root?.render(<App />);
      await Promise.resolve();
    });

    expect(`${location.pathname}${location.search}${location.hash}`).toBe("/s/?view=compact");

    await act(async () => {
      if (!finishExchange) throw new Error("Exchange request did not start");
      finishExchange(jsonResponse({ session: SESSION }));
    });
    await settle(() => location.pathname === `/s/${SESSION}`);

    expect(location.pathname).toBe(`/s/${SESSION}`);
    expect(location.hash).toBe("");
    expect(container.textContent).not.toContain("This link isn't available.");
    await settle(() => container.querySelector("#link-agent-title") !== null);
    expect(container.textContent).toContain(`${location.origin}/mcp/s/${secret}`);
    expect(container.textContent).not.toContain("Replace <secret>");
  });

  it.each(["same page", "reload", "another link refused"] as const)(
    "keeps the real MCP address only for the admitted page: %s",
    async (scenario) => {
      const secret = "m".repeat(43),
        refusedSecret = "n".repeat(43);
      const address = `${location.origin}/mcp/s/${secret}`;
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const store = vi.spyOn(Storage.prototype, "setItem");
      const fallback = viewerFetch(() => {
        throw new Error("Unexpected handoff");
      });
      let refuse = false;
      const exchange = vi.fn(() =>
        refuse ? new Response(null, { status: 403 }) : jsonResponse({ session: SESSION }),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) =>
          requestPath(input) === "/api/exchange" ? exchange() : fallback(input, init),
        ),
      );
      history.replaceState(null, "", `/s/#${secret}`);
      await renderApp();
      const entry = () => container.querySelector('section[aria-labelledby="link-agent-title"]');
      expect(entry()?.querySelector("code")?.textContent).toBe(address);
      expect(container.innerHTML.split(secret).length).toBe(2);
      expect(entry()?.textContent).not.toContain("Replace <secret>");
      expect(entry()?.textContent).toContain(
        "Anyone with the full address gets this link's access",
      );
      expect(location.hash).toBe("");
      expect(location.href).not.toContain(secret);
      await act(async () => (entry()?.querySelector("button") as HTMLButtonElement).click());
      expect(writeText).toHaveBeenLastCalledWith(address);
      expect(store).not.toHaveBeenCalled();
      if (scenario === "same page") return;

      await act(async () => root?.unmount());
      root = null;
      writeText.mockClear();
      if (scenario === "another link refused") {
        refuse = true;
        history.replaceState(null, "", `/s/#${refusedSecret}`);
      }
      await renderApp();
      expect(location.hash).toBe("");
      expect(container.innerHTML).not.toContain(secret);
      expect(container.innerHTML).not.toContain(refusedSecret);
      if (scenario === "another link refused") {
        expect(container.textContent).toContain("This link isn't available.");
        expect(entry()).toBeNull();
        expect(writeText).not.toHaveBeenCalled();
      } else {
        const template = `${location.origin}/mcp/s/<secret>`;
        expect(entry()?.querySelector("code")?.textContent).toBe(template);
        expect(entry()?.textContent).toContain(
          "Replace <secret> with the text after # in the original share link.",
        );
        await act(async () => (entry()?.querySelector("button") as HTMLButtonElement).click());
        expect(writeText).toHaveBeenLastCalledWith(template);
        expect(exchange).toHaveBeenCalledTimes(1);
      }
      expect(store).not.toHaveBeenCalled();
    },
  );

  it("offers oversized Markdown files as downloads without rendering them", async () => {
    const file: SharedFile = {
      path: "oversized.md",
      blobSha256: "1".repeat(64),
      contentKind: "text",
    };
    const encoder = new TextEncoder();
    const markdownChunks = [
      encoder.encode("# Oversized Markdown\n\n"),
      new Uint8Array(TEXT_PREVIEW_BYTE_CAP),
      encoder.encode("# Must not render"),
    ];
    expect(markdownChunks.reduce((size, chunk) => size + chunk.byteLength, 0)).toBeGreaterThan(
      TEXT_PREVIEW_BYTE_CAP,
    );
    let nextChunk = 0;
    let streamCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = markdownChunks[nextChunk];
        nextChunk += 1;
        if (chunk) {
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([file]);
      if (path === `/api/view/blob/${file.blobSha256}`) {
        return new Response(body);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    const downloadCard = container.querySelector(".download-card");
    expect({
      renderedHeading: container.querySelector("article.markdown h1")?.textContent,
      downloadCopy: downloadCard?.querySelector("p")?.textContent,
      downloadLabel: downloadCard?.querySelector("a[download]")?.textContent,
      streamCancelled,
    }).toEqual({
      renderedHeading: undefined,
      downloadCopy: "This file opens as a download.",
      downloadLabel: "Download file",
      streamCancelled: true,
    });
  });

  it("shows an app's source file as plain text without running it", async () => {
    const file: SharedFile = {
      path: "reading-list/index.html",
      blobSha256: "3".repeat(64),
      contentKind: "text",
    };
    const source = [
      "<!doctype html>",
      "<script>window.__sharedSourceRan = true;</script>",
      '<img src="x" onerror="window.__sharedSourceRan = true">',
      '<p id="shared-source-marker">Reading list</p>',
    ].join("\n");
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([file]);
      if (path === `/api/view/blob/${file.blobSha256}`) return new Response(source);
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    const content = container.querySelector("main.content");
    expect(content?.querySelector("pre.source-text")?.textContent).toBe(source);
    expect(content?.querySelector("script, img, #shared-source-marker")).toBeNull();
    expect(content?.querySelector(".download-card")).toBeNull();
    expect(Reflect.has(window, "__sharedSourceRan")).toBe(false);
  });

  it.each([
    [
      "duplicate file paths",
      {
        ...DEFAULT_META,
        ok: true,
        files: [
          { path: "same.txt", blobSha256: "1".repeat(64), contentKind: "text" },
          { path: "same.txt", blobSha256: "2".repeat(64), contentKind: "text" },
        ],
        nextCursor: 2,
        epochLogFloor: 0,
      },
    ],
    [
      "a cursor below the epoch floor",
      {
        ...DEFAULT_META,
        ok: true,
        files: [],
        nextCursor: 1,
        epochLogFloor: 2,
      },
    ],
    [
      "an unsupported access level",
      {
        ...DEFAULT_META,
        ok: true,
        access: "owner",
        files: [],
        nextCursor: 0,
        epochLogFloor: 0,
      },
    ],
    [
      "an invalid file digest",
      {
        ...DEFAULT_META,
        ok: true,
        files: [{ path: "bad.txt", blobSha256: "short", contentKind: "text" }],
        nextCursor: 1,
        epochLogFloor: 0,
      },
    ],
  ])("rejects current state with %s", async (_label, projection) => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const path = requestPath(input);
        if (path === "/api/view/current") return jsonResponse(projection);
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    await expect(loadCurrentState(SESSION)).rejects.toThrow("refused");
  });

  it("loads Comment access without widening file authority", async () => {
    let activitySignal: AbortSignal | undefined;
    let unexpectedRequests = 0;
    const file: SharedFile = {
      path: "docs/commented.md",
      blobSha256: "9".repeat(64),
      contentKind: "text",
    };
    const commentMeta: ViewMeta = {
      ...DEFAULT_META,
      access: "comment",
      effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "comment" },
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/view/current") return currentPage([file], 1, 0, commentMeta);
      if (path === "/api/view/log?since=1&limit=500&current=true") return logOpsPage([], 1);
      if (path === "/api/view/discussion?direction=newest-first") {
        return jsonResponse({
          ok: true,
          activityRevision: 7,
          messages: [
            {
              messageId: "comment-app",
              createdAtMs: 1,
              deleted: false,
              body: "Shared comment",
              author: { kind: "named", displayName: "Named Person" },
            },
          ],
          nextCursor: null,
          profileName: null,
        });
      }
      if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
        const signal = init?.signal;
        if (!signal) throw new Error("Discussion activity request has no abort signal");
        activitySignal = signal;
        return await new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (path === `/api/view/blob/${file.blobSha256}`) {
        return new Response("# Commented file\n\nFile bytes stay read-only.");
      }
      if (path === "/api/view/meta") return jsonResponse(commentMeta);
      // Not a Group share's link, so it has no channel.
      if (path === "/api/view/chat/channels")
        return jsonResponse({ ok: false, error: "not found" }, 404);
      unexpectedRequests += 1;
      throw new Error(`Unexpected request: ${path} ${String(init?.method)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();
    await settle(() => container.textContent?.includes("Shared comment") === true);
    await settle(() => activitySignal !== undefined);

    expect(container.querySelector(".badge")?.textContent).toBe("Can comment");
    expect(container.querySelector("main.content")?.textContent).toContain(
      "File bytes stay read-only.",
    );
    expect(container.querySelector(".comments-panel")?.textContent).toContain("Shared comment");
    expect(container.querySelector(".comments-panel form")).not.toBeNull();
    expect(container.querySelector("main.content textarea")).toBeNull();
    expect(container.querySelector('main.content [contenteditable="true"]')).toBeNull();
    expect(unexpectedRequests).toBe(0);
    act(() => root?.unmount());
    root = null;
    await settle(() => activitySignal?.aborted === true);

    expect(activitySignal).toBeInstanceOf(AbortSignal);
    expect(activitySignal?.aborted).toBe(true);
  });

  it("applies narrowed View access from activity and ignores stale Comment metadata", async () => {
    vi.useFakeTimers();
    const file: SharedFile = {
      path: "docs/narrowed.md",
      blobSha256: "7".repeat(64),
      contentKind: "text",
    };
    const commentMeta: ViewMeta = {
      ...DEFAULT_META,
      access: "comment",
      effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "comment" },
    };
    let metaCalls = 0;
    let parkedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = requestPath(input);
        if (path === "/api/view/current") return currentPage([file], 1, 0, commentMeta);
        if (path === "/api/view/log?since=1&limit=500&current=true") return logOpsPage([], 1);
        if (path === "/api/view/meta") {
          metaCalls += 1;
          return jsonResponse(commentMeta);
        }
        if (path === "/api/view/discussion?direction=newest-first") {
          return jsonResponse({
            ok: true,
            activityRevision: 7,
            messages: [],
            nextCursor: null,
            profileName: null,
          });
        }
        if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
          return jsonResponse({
            profileName: null,
            ok: true,
            access: "view",
            latestRevision: 7,
            cursorRevision: 7,
            hasMore: false,
            messages: [],
            composerState: "available",
          });
        }
        if (path === "/api/view/discussion/activity?since=7&hold=30000&limit=100") {
          parkedSignal = init?.signal ?? undefined;
          return await new Promise<Response>(() => undefined);
        }
        if (path === `/api/view/blob/${file.blobSha256}`) {
          return new Response("# Narrowed link");
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    await renderApp();
    await settle(
      () =>
        parkedSignal !== undefined &&
        container.querySelector(".badge")?.textContent === "View only",
    );

    expect(container.querySelector(".comments-panel form")).toBeNull();
    expect(
      container.querySelector('section[aria-labelledby="link-entry-title"]')?.textContent,
    ).toContain("Anyone with this link can view");
    await settle(() => metaCalls === 1);

    expect(container.querySelector(".badge")?.textContent).toBe("View only");
    expect(container.querySelector(".comments-panel form")).toBeNull();
  });

  it("refuses mismatched top-level and effective Comment access", async () => {
    const mismatched = {
      ...DEFAULT_META,
      access: "comment",
      effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "view" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const path = requestPath(input);
        if (path === "/api/view/current") {
          return jsonResponse({
            ok: true,
            ...mismatched,
            files: [],
            nextCursor: 0,
            epochLogFloor: 0,
          });
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    await renderApp();

    expect(container.textContent).toBe(LINK_UNAVAILABLE);
  });

  describe("direct app links", () => {
    const PUBLICATION_ID = "a".repeat(64);

    it("shows a focused launch card without loading shared files until Browse shared files is clicked", async () => {
      const files: SharedFile[] = [
        { path: "apps/trip-poll/broker.ts", blobSha256: "b".repeat(64), contentKind: "text" },
      ];
      mockPublishedApps = [{ publicationId: PUBLICATION_ID, name: "Trip poll" }];
      history.replaceState(null, "", `/s/${SESSION}?app=${PUBLICATION_ID}`);
      let blobRequests = 0;
      const fallback = viewerFetch(() => {
        throw new Error("Unexpected handoff");
      });
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const route = requestPath(input);
          if (route === "/api/view/current") return currentPage(files, 0);
          if (route === "/api/view/log?since=0&limit=500") return logPage(files);
          if (route.startsWith("/api/view/blob/")) {
            blobRequests += 1;
            return new Response("export const broker = true;");
          }
          return fallback(input, init);
        }),
      );

      await renderApp();
      await settle(() => container.querySelector(".app-landing h1")?.textContent === "Trip poll");

      expect(document.title).toBe("Trip poll · dohc");
      expect(
        container.querySelector("main.column.app-landing-column > section.app-landing"),
      ).not.toBeNull();
      expect(container.querySelector(".app-landing")?.textContent).toContain(
        "This app can use external services. Its author decides where it sends data.",
      );
      expect(container.querySelector("h1.page-title")).toBeNull();
      expect(container.querySelector(".code")).toBeNull();
      expect(blobRequests).toBe(0);
      expect(buttonNamed("Open app")).toBeDefined();
      expect(buttonNamed("Browse shared files")).toBeDefined();

      clickButton("Browse shared files");
      await settle(() => container.textContent.includes("export const broker = true;"));

      expect(container.querySelector(".app-landing")).toBeNull();
      expect(blobRequests).toBe(1);
    });
  });
});
