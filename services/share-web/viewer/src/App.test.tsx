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
import { LINK_REFUSALS, linkRefusalBody } from "@dohc/security-contract/link-refusal";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, dohcNavigation } from "./App";
import {
  BlobPreviewCache,
  loadCurrentState,
  MAX_LOG_PAGES,
  TEXT_PREVIEW_BYTE_CAP,
} from "./viewFiles";
import { filesFromLog, type RelayOp, type SharedFile, type ViewMeta } from "./model";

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

it.each(["view", "comment"] as const)(
  "current-only %s loading needs no History replay",
  async (access) => {
    const file = { path: "current.md", blobSha256: "a".repeat(64), contentKind: "text" as const };
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      expect(fullRequestPath(input)).toBe("/api/view/current");
      return currentPage([file], 9, 0, {
        ...DEFAULT_META,
        access,
        effectiveSelector: { ...DEFAULT_META.effectiveSelector, access },
      });
    });
    try {
      expect((await loadCurrentState(SESSION)).fileAccumulator.get(file.path)).toEqual(file);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
  },
);

it("retries current state if Edit narrows during the initial raw catch-up", async () => {
  const file: SharedFile = { path: "current.md", blobSha256: "a".repeat(64), contentKind: "text" };
  const viewMeta: ViewMeta = {
    ...DEFAULT_META,
    access: "view",
    effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "view" },
  };
  const paths: string[] = [];
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = fullRequestPath(input);
    paths.push(path);
    if (path === "/api/view/current")
      return currentPage([file], 9, 0, paths.length === 1 ? DEFAULT_META : viewMeta);
    if (path === "/api/view/log?since=9&limit=500") return new Response(null, { status: 404 });
    if (path === "/api/view/meta") return jsonResponse(viewMeta);
    throw new Error(path);
  });
  try {
    const loaded = await loadCurrentState(SESSION);
    expect(loaded.meta.access).toBe("view");
    expect(loaded.fileAccumulator.get(file.path)).toEqual(file);
    expect(paths).toEqual([
      "/api/view/current",
      "/api/view/log?since=9&limit=500",
      "/api/view/meta",
      "/api/view/current",
    ]);
  } finally {
    fetcher.mockRestore();
  }
});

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

  function renderedFilePaths(): Array<string | null> {
    return [...container.querySelectorAll("button.file")].map((button) => button.textContent);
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

  it.each(["downgrade", "reset"] as const)(
    "refreshes current state after a follower %s and keeps following",
    async (reason) => {
      const objectId = "share-object:v1:" + "a".repeat(64);
      const file: SharedFile = {
        path: "note.md",
        objectId,
        blobSha256: "a".repeat(64),
        contentKind: "text",
      };
      const meta: ViewMeta = {
        ...DEFAULT_META,
        access: "view",
        effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "view" },
      };
      const paths: string[] = [];
      let inventories = 0;
      let deliver: ((response: Response) => void) | undefined;
      let following: ((response: Response) => void) | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const path = fullRequestPath(input);
          paths.push(path);
          if (path === "/api/view/current") {
            inventories++;
            return inventories === 1
              ? currentPage([file], 7, 0, reason === "downgrade" ? DEFAULT_META : meta)
              : currentPage([{ ...file, blobSha256: "b".repeat(64) }], 8, 0, meta);
          }
          if (path === "/api/view/meta") return jsonResponse(meta);
          if (path === "/api/view/log?since=7&limit=500") return logOpsPage([], 7);
          if (
            path ===
            `/api/view/log?since=7&limit=500${reason === "reset" ? "&current=true" : ""}&hold=30000`
          ) {
            return new Promise<Response>((resolve) => {
              deliver = resolve;
            });
          }
          if (path === "/api/view/log?since=8&limit=500&current=true&hold=30000") {
            return new Promise<Response>((resolve) => {
              following = resolve;
            });
          }
          if (path === "/api/view/blob/" + file.blobSha256) return new Response("# Original");
          if (path === "/api/view/blob/" + "b".repeat(64)) return new Response("# Refreshed");
          if (path === "/api/view/blob/" + "c".repeat(64)) return new Response("# Changed again");
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }),
      );
      await renderApp();
      await settle(() => deliver !== undefined && container.textContent.includes("Original"));
      await act(async () =>
        deliver?.(
          reason === "downgrade"
            ? new Response(null, { status: 404 })
            : logOpsPage([{ relaySeq: 8, opKind: "files.reset", payload: {} }], 8),
        ),
      );
      await settle(() => following !== undefined && container.textContent.includes("Refreshed"));
      expect(inventories).toBe(2);
      if (reason === "downgrade") {
        expect(paths.indexOf("/api/view/meta")).toBeLessThan(
          paths.lastIndexOf("/api/view/current"),
        );
        expect(
          paths.filter((path) => path.includes("/api/view/log") && !path.includes("current=true")),
        ).toEqual([
          "/api/view/log?since=7&limit=500",
          "/api/view/log?since=7&limit=500&hold=30000",
        ]);
      }
      await act(async () =>
        following?.(
          logOpsPage(
            [
              {
                relaySeq: 9,
                opKind: "file.current",
                payload: { objectId, file: { ...file, blobSha256: "c".repeat(64) } },
              },
            ],
            9,
          ),
        ),
      );
      await settle(() => container.textContent.includes("Changed again"));
      expect(inventories).toBe(2);
      expect(container.querySelector("main.state")).toBeNull();
    },
  );

  it("keeps the page readable when live editing can't start, with a way to try again and a way back", async () => {
    const meta: ViewMeta = {
      ...DEFAULT_META,
      access: "edit",
      effectiveSelector: { access: "edit", versionId: null, paths: ["docs"] },
    };
    const files: SharedFile[] = [
      { path: "doc.md", blobSha256: "a".repeat(64), contentKind: "text" },
    ];
    const fallback = viewerFetch(() => {
      throw new Error("Unexpected handoff");
    });
    let opens = 0,
      states = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const route = requestPath(input);
        if (route === "/api/view/meta") return jsonResponse(meta);
        if (route === "/api/view/current") return currentPage(files, 0, 0, meta);
        if (route.startsWith("/api/view/blob/")) return new Response("Shared content");
        if (route === "/api/live/link-document-state") {
          states += 1;
          return new Response(null, { status: 204 });
        }
        if (route === "/api/live/link-document") {
          opens += 1;
          return jsonResponse(
            linkRefusalBody("link_live_unavailable"),
            LINK_REFUSALS.link_live_unavailable.status,
          );
        }
        return fallback(input, init);
      }),
    );
    // A press takes the shown state only within SHOWN_STATE_FRESH_MS of its fetch. Holding the clock keeps the
    // press "right after" however long a busy machine takes to render; timers still run.
    vi.useFakeTimers({ toFake: ["Date"] });
    await renderApp();
    await settle(() => container.querySelector("article.markdown") !== null);
    // The page asks for the note's state once while it shows it, and a press right after takes that answer.
    await settle(() => states === 1);

    await act(async () => buttonNamed("Edit file")!.click());
    await settle(() => container.querySelector(".edit-notice") !== null);
    expect(states).toBe(1);

    expect(container.querySelector(".edit-notice")?.textContent).toContain(
      "dohc could not start editing this page.You can still read and comment here.",
    );
    expect(container.querySelector("article.markdown")?.textContent).toContain("Shared content");
    expect(buttonNamed("Open in dohc")).toBeDefined();

    await act(async () => buttonNamed("Try again")!.click());
    await settle(() => opens === 2 && container.querySelector(".edit-notice") !== null);
    expect(states).toBe(2);

    await act(async () => buttonNamed("Done")!.click());
    expect(buttonNamed("Edit file")).toBeDefined();
    expect(container.querySelector(".edit-notice")).toBeNull();
    expect(container.querySelector("article.markdown")?.textContent).toContain("Shared content");
  });

  it("mints a handoff directly when Open in dohc is clicked without a second confirmation step", async () => {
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

    expect(buttonNamed("Open in dohc")).toBeDefined();
    expect(handoffCalls(fetchMock)).toHaveLength(0);

    clickButton("Open in dohc");
    expect(buttonNamed("Agree and open")).toBeUndefined();
    await settle(() => handoffCalls(fetchMock).length === 1);

    expect(handoffCalls(fetchMock)).toHaveLength(1);
    await settle(() => navigate.mock.calls.length === 1);
  });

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

  it("retries a throttled file blob and renders it when capacity becomes available", async () => {
    vi.useFakeTimers();
    const file: SharedFile = {
      path: "readme.md",
      blobSha256: "8".repeat(64),
      contentKind: "text",
    };
    let blobRequests = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([file]);
      if (path === `/api/view/blob/${file.blobSha256}`) {
        blobRequests += 1;
        return blobRequests === 1
          ? new Response(null, { status: 429 })
          : new Response("# Retried file\n\nContent after retry.");
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(container.querySelector("main.content")?.textContent).toContain("Content after retry.");
    expect(blobRequests).toBe(2);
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

  it("retries a rejected exchange and establishes the session", async () => {
    vi.useFakeTimers();
    const secret = "r".repeat(43);
    history.replaceState(null, "", `/s/#${secret}`);
    const exchangeBodies: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/exchange") {
        exchangeBodies.push(String(init?.body));
        if (exchangeBodies.length === 1) throw new Error("network error");
        return jsonResponse({ session: SESSION });
      }
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([]);
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp(() => exchangeBodies.length === 1);

    expect(`${location.pathname}${location.hash}`).toBe("/s/");
    expect(exchangeBodies).toEqual([JSON.stringify({ secret })]);
    expect(container.textContent).toContain("Opening shared files");
    expect(container.textContent).not.toContain("This link isn't available.");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(exchangeBodies).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(exchangeBodies).toEqual([JSON.stringify({ secret }), JSON.stringify({ secret })]);
    expect(location.pathname).toBe(`/s/${SESSION}`);
    expect(location.hash).toBe("");
    expect(container.querySelector("main.content")?.textContent).toBe(
      "No files on this link yet. This page shows them as soon as they arrive.",
    );
    expect(container.textContent).not.toContain("This link isn't available.");
  });

  it("refuses a 404 exchange without retrying", async () => {
    vi.useFakeTimers();
    const secret = "t".repeat(43);
    history.replaceState(null, "", `/s/#${secret}`);
    let exchangeAttempts = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/exchange") {
        exchangeAttempts += 1;
        return new Response(null, { status: 404 });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    expect(exchangeAttempts).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(location.hash).toBe("");
    expect(container.textContent).toContain("This link isn't available.");
  });

  it("retries a rate-limited download and delivers only the successful bytes", async () => {
    vi.useFakeTimers();
    const file: SharedFile = {
      path: "payload.bin",
      blobSha256: "d".repeat(64),
      contentKind: "binary",
    };
    const visibleDownloadPath = `/api/view/blob/${file.blobSha256}?session=${SESSION}`;
    const downloadPath = `/api/view/blob/${file.blobSha256}`;
    const downloadRequests: string[] = [];
    const deliveredBlobs: Blob[] = [];
    const objectUrl = "blob:dohc-download";
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      if (!(blob instanceof Blob)) throw new Error("Expected download bytes");
      deliveredBlobs.push(blob);
      return objectUrl;
    });
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const clickedDownloads: Array<{
      href: string;
      download: string;
      connected: boolean;
    }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedDownloads.push({
        href: this.href,
        download: this.download,
        connected: this.isConnected,
      });
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([file]);
      if (path === downloadPath) {
        downloadRequests.push(path);
        return downloadRequests.length === 1
          ? new Response("rate-limit refusal", { status: 429 })
          : new Response("shared file bytes");
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    const visibleDownload = container.querySelector("a[download]");
    expect(visibleDownload?.getAttribute("href")).toBe(visibleDownloadPath);
    expect(visibleDownload?.getAttribute("download")).toBe("payload.bin");
    expect(visibleDownload?.textContent).toBe("Download file");

    let followedRawAnchor = true;
    await act(async () => {
      followedRawAnchor =
        visibleDownload?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        ) ?? true;
      await Promise.resolve();
    });

    expect(followedRawAnchor).toBe(false);
    expect(downloadRequests).toEqual([downloadPath]);
    expect(deliveredBlobs).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(downloadRequests).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(downloadRequests).toEqual([downloadPath, downloadPath]);
    expect(await deliveredBlobs[0]?.text()).toBe("shared file bytes");
    expect(clickedDownloads).toEqual([
      {
        href: objectUrl,
        download: "payload.bin",
        connected: true,
      },
    ]);
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith(objectUrl);
    expect(document.body.querySelector(`a[href="${objectUrl}"]`)).toBeNull();
  });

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

  it("never renders one file's text under the next file's kind", async () => {
    const source: SharedFile = { path: "a.txt", blobSha256: "6".repeat(64), contentKind: "text" };
    const readme: SharedFile = { path: "b.md", blobSha256: "7".repeat(64), contentKind: "text" };
    const sourceText = "SOURCE_ONLY [example](https://example.com)";
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([source, readme], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([source, readme]);
      if (path === `/api/view/blob/${source.blobSha256}`) return new Response(sourceText);
      if (path === `/api/view/blob/${readme.blobSha256}`) return new Response("# Readme");
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();
    expect(container.querySelector("pre.source-text")?.textContent).toBe(sourceText);

    const added: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) added.push(...record.addedNodes);
    });
    observer.observe(container, { childList: true, subtree: true });
    await act(async () => {
      buttonNamed(readme.path)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle(() => container.querySelector("article.markdown h1")?.textContent === "Readme");
    observer.disconnect();

    expect(added.some((node) => node.textContent?.includes("SOURCE_ONLY"))).toBe(false);
  });

  it("follows log deltas from the last cursor", async () => {
    vi.useFakeTimers();
    const file: SharedFile = {
      path: "note.txt",
      blobSha256: "e".repeat(64),
      contentKind: "text",
    };
    const logPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 17);
      if (path.startsWith("/api/view/log?")) {
        logPaths.push(path);
        return logOpsPage([], 17);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    expect(logPaths).toEqual([
      "/api/view/log?since=17&limit=500",
      "/api/view/log?since=17&limit=500",
    ]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(logPaths).toEqual([
      "/api/view/log?since=17&limit=500",
      "/api/view/log?since=17&limit=500",
      "/api/view/log?since=17&limit=500",
    ]);
  });

  it("rebuilds the file tree when the follower observes a new epoch floor", async () => {
    vi.useFakeTimers();
    const removedFile: SharedFile = {
      path: "gone.txt",
      blobSha256: "4".repeat(64),
      contentKind: "text",
    };
    const survivingFile: SharedFile = {
      path: "survives.txt",
      blobSha256: "5".repeat(64),
      contentKind: "text",
    };
    const rotatedFile = { ...survivingFile, blobSha256: "6".repeat(64) };
    const logPaths: string[] = [];
    let currentRequests = 0;
    let sinceSevenRequests = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") {
        currentRequests += 1;
        return currentRequests === 1
          ? currentPage([removedFile, survivingFile], 7, 0)
          : currentPage([rotatedFile], 11, 10);
      }
      if (path.startsWith("/api/view/log?")) logPaths.push(path);
      if (path === "/api/view/log?since=7&limit=500") {
        sinceSevenRequests += 1;
        return sinceSevenRequests === 1
          ? logOpsPage([], 7, false, 0)
          : logOpsPage([], 11, false, 10);
      }
      if (path === "/api/view/log?since=11&limit=500") {
        return logOpsPage([], 11, false, 10);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();
    expect(renderedFilePaths()).toEqual(["survives.txt"]);
    const survivingButton = [...container.querySelectorAll("button.file")].find(
      (button) => button.textContent === "survives.txt",
    );
    await act(async () => {
      survivingButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(renderedFilePaths()).toEqual(["survives.txt"]);
    expect(container.querySelector("h1")?.textContent).toBe("survives.txt");
    expect(logPaths).toEqual(
      expect.arrayContaining([
        "/api/view/log?since=7&limit=500",
        "/api/view/log?since=7&limit=500",
        "/api/view/log?since=11&limit=500",
      ]),
    );
  });

  it("folds followed renames, additions, and deletions onto the initial files", async () => {
    vi.useFakeTimers();
    const fileA: SharedFile = {
      path: "a.txt",
      blobSha256: "1".repeat(64),
      contentKind: "text",
    };
    const fileB: SharedFile = {
      path: "b.txt",
      blobSha256: "2".repeat(64),
      contentKind: "text",
    };
    const firstWriteSha = "3".repeat(64);
    const divergentWriteSha = "4".repeat(64);
    const survivingWriteSha = "5".repeat(64);
    const createdSha = "6".repeat(64);
    const divergentRenameSha = "7".repeat(64);
    const initialOps: RelayOp[] = [
      {
        relaySeq: 1,
        opKind: "version.create",
        payload: { forkSnapshots: [fileA, fileB] },
        recordedAtMs: 1,
      },
    ];
    const deltaOps: RelayOp[] = [
      {
        relaySeq: 2,
        opKind: "moment.append",
        payload: {
          operation: "rename",
          payloadBeforePath: fileB.path,
          payloadBeforeBlobSha256: fileB.blobSha256,
          payloadAfterPath: "renamed-b.txt",
          payloadAfterBlobSha256: fileB.blobSha256,
          payloadAfterContentKind: fileB.contentKind,
        },
        recordedAtMs: 2,
      },
      {
        relaySeq: 3,
        opKind: "moment.append",
        payload: {
          operation: "write",
          payloadBeforePath: null,
          payloadBeforeBlobSha256: null,
          payloadAfterPath: "c.txt",
          payloadAfterBlobSha256: createdSha,
          payloadAfterContentKind: "text",
        },
        recordedAtMs: 3,
      },
      {
        relaySeq: 4,
        opKind: "moment.append",
        payload: {
          operation: "write",
          payloadBeforePath: fileA.path,
          payloadBeforeBlobSha256: fileA.blobSha256,
          payloadAfterPath: fileA.path,
          payloadAfterBlobSha256: firstWriteSha,
          payloadAfterContentKind: "text",
        },
        recordedAtMs: 4,
      },
      {
        relaySeq: 5,
        opKind: "moment.append",
        payload: {
          operation: "write",
          payloadBeforePath: fileA.path,
          payloadBeforeBlobSha256: fileA.blobSha256,
          payloadAfterPath: fileA.path,
          payloadAfterBlobSha256: divergentWriteSha,
          payloadAfterContentKind: "text",
        },
        recordedAtMs: 5,
      },
      {
        relaySeq: 6,
        opKind: "moment.append",
        payload: {
          operation: "write",
          payloadBeforePath: fileA.path,
          payloadBeforeBlobSha256: firstWriteSha,
          payloadAfterPath: fileA.path,
          payloadAfterBlobSha256: survivingWriteSha,
          payloadAfterContentKind: "text",
        },
        recordedAtMs: 6,
      },
      {
        relaySeq: 7,
        opKind: "moment.append",
        payload: {
          operation: "rename",
          payloadBeforePath: "renamed-b.txt",
          payloadBeforeBlobSha256: divergentRenameSha,
          payloadAfterPath: "losing-b.txt",
          payloadAfterBlobSha256: fileB.blobSha256,
          payloadAfterContentKind: fileB.contentKind,
        },
        recordedAtMs: 7,
      },
      {
        relaySeq: 8,
        opKind: "moment.append",
        payload: {
          operation: "rename",
          payloadBeforePath: "renamed-b.txt",
          payloadBeforeBlobSha256: fileB.blobSha256,
          payloadAfterPath: "final-b.txt",
          payloadAfterBlobSha256: fileB.blobSha256,
          payloadAfterContentKind: fileB.contentKind,
        },
        recordedAtMs: 8,
      },
    ];
    const deleteOps: RelayOp[] = [
      {
        relaySeq: 9,
        opKind: "moment.append",
        payload: {
          operation: "delete",
          payloadBeforePath: fileA.path,
          payloadBeforeBlobSha256: fileA.blobSha256,
          path: fileA.path,
        },
        recordedAtMs: 9,
      },
      {
        relaySeq: 10,
        opKind: "moment.append",
        payload: {
          operation: "delete",
          payloadBeforePath: "c.txt",
          payloadBeforeBlobSha256: createdSha,
          path: "c.txt",
        },
        recordedAtMs: 10,
      },
    ];
    const logPaths: string[] = [];
    let sinceOneRequests = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([fileA, fileB], 1);
      if (path.startsWith("/api/view/log?")) logPaths.push(path);
      if (path === "/api/view/log?since=1&limit=500") {
        sinceOneRequests += 1;
        return sinceOneRequests === 1 ? logOpsPage([], 1) : logOpsPage(deltaOps, 8);
      }
      if (path === "/api/view/log?since=8&limit=500") {
        return logOpsPage(deleteOps, 10);
      }
      if (path === "/api/view/log?since=10&limit=500") {
        return logOpsPage([], 10);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    const afterDelete = filesFromLog([...initialOps, ...deltaOps, ...deleteOps]).map(
      (file) => file.path,
    );
    expect(afterDelete).toEqual(["a.txt", "final-b.txt"]);
    expect(renderedFilePaths()).toEqual(afterDelete);
    expect(logPaths).toEqual([
      "/api/view/log?since=1&limit=500",
      "/api/view/log?since=1&limit=500",
      "/api/view/log?since=8&limit=500",
      "/api/view/log?since=10&limit=500",
    ]);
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

  it("keeps loaded files through a network follower failure and retries", async () => {
    vi.useFakeTimers();
    const file: SharedFile = {
      path: "note.txt",
      blobSha256: "7".repeat(64),
      contentKind: "text",
    };
    let metaRequests = 0;
    let logRequests = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") {
        metaRequests += 1;
        if (metaRequests === 1) throw new Error("network error");
        return jsonResponse(
          metaRequests === 2 ? { ...DEFAULT_META, lastSettledAtMs: Date.now() } : DEFAULT_META,
        );
      }
      if (path === "/api/view/current") return currentPage([file], 1);
      if (path === "/api/view/log?since=0&limit=500") {
        logRequests += 1;
        return logPage([file]);
      }
      if (path === "/api/view/log?since=1&limit=500") {
        logRequests += 1;
        return logOpsPage([], 1);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();

    expect(renderedFilePaths()).toEqual([file.path]);
    await settle(() => metaRequests === 1);
    await settle(() => vi.getTimerCount() >= 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(metaRequests).toBe(2);
    expect(container.textContent).not.toContain("This link isn't available.");
    expect(renderedFilePaths()).toEqual([file.path]);

    await settle(() => metaRequests === 2);
    expect(metaRequests).toBe(2);
    expect(logRequests).toBe(3);
    expect(renderedFilePaths()).toEqual([file.path]);
    expect(container.querySelector(".freshness")?.textContent).toBe("Updated just now");
  });

  it.each([401, 403, 404])(
    "stops the follower when an epoch-floor reload returns %i",
    async (status) => {
      vi.useFakeTimers();
      let currentRequests = 0;
      let logRequests = 0;
      const initialFile: SharedFile = {
        path: "terminal-epoch.md",
        blobSha256: "f".repeat(64),
        contentKind: "text",
      };
      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const path = requestPath(input);
        if (path === "/api/view/current") {
          currentRequests += 1;
          if (currentRequests === 2) return new Response(null, { status });
          return currentPage([initialFile], 1, 0);
        }
        if (path === "/api/view/log?since=1&limit=500") {
          logRequests += 1;
          return logRequests === 1 ? logOpsPage([], 1, false, 0) : logOpsPage([], 2, false, 2);
        }
        if (path === `/api/view/blob/${initialFile.blobSha256}`) {
          return new Response("# Settlement before terminal reload");
        }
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
          return await new Promise<Response>((_resolve, reject) => {
            const abort = () => reject(new DOMException("Aborted", "AbortError"));
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          });
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      await renderApp();
      await settle(() => currentRequests === 2);
      await settle(() => container.textContent?.includes("This link isn't available.") === true);
      expect(logRequests).toBe(2);
      expect(container.querySelector("article.markdown")).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(currentRequests).toBe(2);
      expect(logRequests).toBe(2);
    },
  );

  it("caps follower log pagination", async () => {
    vi.useFakeTimers();
    const file: SharedFile = {
      path: "note.txt",
      blobSha256: "9".repeat(64),
      contentKind: "text",
    };
    const heartbeatLogPaths: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
      if (path === "/api/view/current") return currentPage([file], 0);
      if (path === "/api/view/log?since=0&limit=500") return logPage([file]);
      const cursorMatch = /^\/api\/view\/log\?since=(\d+)&limit=500$/u.exec(path);
      if (cursorMatch) {
        heartbeatLogPaths.push(path);
        const cursor = Number(cursorMatch[1]);
        return logOpsPage([], cursor + 1, heartbeatLogPaths.length <= MAX_LOG_PAGES);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderApp();
    await settle(() => heartbeatLogPaths.length === MAX_LOG_PAGES);

    expect(heartbeatLogPaths).toHaveLength(MAX_LOG_PAGES);
    expect(heartbeatLogPaths.at(-1)).toBe("/api/view/log?since=200&limit=500");
    expect(container.textContent).not.toContain("This link isn't available.");
    expect(renderedFilePaths()).toEqual([file.path]);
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

  describe("log rate limits", () => {
    it("retries the same log page with exponential backoff", async () => {
      vi.useFakeTimers();
      const startedAt = new Date("2026-08-26T06:00:00.000Z").getTime();
      vi.setSystemTime(startedAt);
      const logPaths: string[] = [];
      const logTimes: number[] = [];
      const fetchMock = vi.fn<typeof fetch>(async (input) => {
        const path = requestPath(input);
        if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
        if (path === "/api/view/current") return currentPage([], 0);
        if (path === "/api/view/log?since=0&limit=500") {
          logPaths.push(path);
          logTimes.push(Date.now() - startedAt);
          if (logPaths.length < 5) return new Response(null, { status: 429 });
          return logPage([]);
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      await renderApp(() => logPaths.length === 1);

      expect(container.textContent).not.toContain("This link isn't available.");
      expect(logTimes).toEqual([0]);

      for (const [wait, attempts] of [
        [1_000, 2],
        [2_000, 3],
        [4_000, 4],
      ] as const) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(wait - 1);
        });
        expect(logPaths).toHaveLength(attempts - 1);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(logPaths).toHaveLength(attempts);
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(7_999);
      });
      expect(logPaths).toHaveLength(4);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      await settle(() => logPaths.length === 6);
      expect(logPaths).toEqual(Array.from({ length: 6 }, () => logPaths[0]!));
      expect(logTimes).toEqual([0, 1_000, 3_000, 7_000, 15_000, 15_000]);
      expect(container.querySelector("main.content")?.textContent).toBe(
        "No files on this link yet. This page shows them as soon as they arrive.",
      );
    });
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

    function appTrip(signIn: (body: Record<string, string>) => Response) {
      const steps: Array<Record<string, string>> = [];
      const opened: string[] = [];
      vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
        this: HTMLFormElement,
      ) {
        opened.push(this.action);
      });
      const fallback = viewerFetch(() => {
        throw new Error("Unexpected handoff");
      });
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const route = requestPath(input);
          if (route === "/api/apps/sign-in") {
            const body = JSON.parse(String(init?.body)) as Record<string, string>;
            steps.push(body);
            return signIn(body);
          }
          if (route === "/api/apps/launch")
            return jsonResponse({
              action: `https://${"a".repeat(48)}.example.net/bootstrap`,
              handoff: "h".repeat(43),
            });
          return fallback(input, init);
        }),
      );
      return { steps, opened };
    }
    async function send(value: string) {
      const form = container.querySelector<HTMLFormElement>("form.app-sign-in")!;
      form.querySelector("input")!.value = value;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    }

    it("signs a visitor in on the link's page when the app asks, then opens the app again", async () => {
      mockPublishedApps = [{ publicationId: PUBLICATION_ID, name: "Trip poll" }];
      history.replaceState(null, "", `/s/${SESSION}?app=${PUBLICATION_ID}&sign-in`);
      const trip = appTrip((body) =>
        body.step === "code"
          ? jsonResponse({ ok: true })
          : body.code === "123456"
            ? jsonResponse({ email: body.email })
            : body.code === "999999"
              ? new Response(null, { status: 429 })
              : jsonResponse(
                  {
                    code: "APP_SIGN_IN_CODE_WRONG",
                    message: "That code is wrong or has expired. Ask for a new code.",
                  },
                  400,
                ),
      );
      await renderApp();
      await settle(() => container.querySelector("form.app-sign-in") !== null);
      const form = () => container.querySelector("form.app-sign-in")!;
      expect(form().textContent).toContain(
        "One sign-in covers the apps on this link, and the person who shared it can see your email address.",
      );
      expect(buttonNamed("Open app")).toBeUndefined();

      await send(" ada@example.test ");
      expect(form().textContent).toContain("dohc sent a 6-digit code to ada@example.test.");
      await send("000000");
      const input = form().querySelector("input")!;
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(
        "That code is wrong or has expired. Ask for a new code.",
      );
      expect(trip.opened).toEqual([]);
      // A busy link refuses with no words of its own.
      await send("999999");
      expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(
        "Too many attempts. Wait a minute, then try again.",
      );

      await send("123456");
      await settle(() => trip.opened.length === 1);
      expect(trip.steps).toEqual([
        {
          discriminator: SESSION,
          publicationId: PUBLICATION_ID,
          step: "code",
          email: "ada@example.test",
        },
        {
          discriminator: SESSION,
          publicationId: PUBLICATION_ID,
          step: "verify",
          email: "ada@example.test",
          code: "000000",
        },
        {
          discriminator: SESSION,
          publicationId: PUBLICATION_ID,
          step: "verify",
          email: "ada@example.test",
          code: "999999",
        },
        {
          discriminator: SESSION,
          publicationId: PUBLICATION_ID,
          step: "verify",
          email: "ada@example.test",
          code: "123456",
        },
      ]);
      expect(trip.opened).toEqual([`https://${"a".repeat(48)}.example.net/bootstrap`]);
      // A reload later opens the app, not the form.
      expect(location.search).toBe(`?app=${PUBLICATION_ID}`);
    });

    it("opens the app without a sign-in when the visitor chooses", async () => {
      history.replaceState(null, "", `/s/${SESSION}?app=${PUBLICATION_ID}&sign-in`);
      const trip = appTrip(() => {
        throw new Error("Unexpected sign-in");
      });
      await renderApp();
      await settle(() => container.querySelector("form.app-sign-in") !== null);
      clickButton("Open without signing in");
      await settle(() => trip.opened.length === 1);
      expect(trip.steps).toEqual([]);
      expect(location.search).toBe(`?app=${PUBLICATION_ID}`);
    });

    it("signs a visitor out when the app asks, says so when it can't, and opens the app again", async () => {
      history.replaceState(null, "", `/s/${SESSION}?app=${PUBLICATION_ID}&sign-out`);
      let up = false;
      const trip = appTrip(() =>
        up ? new Response(null, { status: 204 }) : new Response(null, { status: 503 }),
      );
      await renderApp();
      await settle(() => container.textContent.includes("dohc could not sign you out. Try again."));
      expect(trip.opened).toEqual([]);
      up = true;
      clickButton("Try again");
      await settle(() => trip.opened.length === 1);
      expect(trip.steps).toEqual([
        { discriminator: SESSION, publicationId: PUBLICATION_ID, step: "sign-out" },
        { discriminator: SESSION, publicationId: PUBLICATION_ID, step: "sign-out" },
      ]);
      expect(location.search).toBe(`?app=${PUBLICATION_ID}`);
    });
  });

  describe("in-session blob preview cache", () => {
    it("reuses cached text previews when switching A -> B -> A and clears on error", async () => {
      const fileA: SharedFile = { path: "a.md", blobSha256: "a".repeat(64), contentKind: "text" };
      const fileB: SharedFile = { path: "b.md", blobSha256: "b".repeat(64), contentKind: "text" };
      const fileC: SharedFile = { path: "c.md", blobSha256: "c".repeat(64), contentKind: "text" };
      let fetchA = 0;
      let fetchB = 0;
      let failC = true;
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input) => {
          const path = requestPath(input);
          if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
          if (path === "/api/view/current") return currentPage([fileA, fileB, fileC], 0);
          if (path === "/api/view/log?since=0&limit=500") return logPage([fileA, fileB, fileC]);
          if (path === `/api/view/blob/${fileA.blobSha256}`) {
            fetchA += 1;
            return new Response("# File A body");
          }
          if (path === `/api/view/blob/${fileB.blobSha256}`) {
            fetchB += 1;
            return new Response("# File B body");
          }
          if (path === `/api/view/blob/${fileC.blobSha256}`) {
            if (failC) return new Response(null, { status: 500 });
            return new Response("# File C body");
          }
          throw new Error(`Unexpected request: ${path}`);
        }),
      );

      await renderApp();
      await settle(() => container.textContent.includes("File A body"));
      expect(fetchA).toBe(1);

      await act(async () => {
        buttonNamed(fileB.path)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await settle(() => container.textContent.includes("File B body"));
      expect(fetchB).toBe(1);

      await act(async () => {
        buttonNamed(fileA.path)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await settle(() => container.textContent.includes("File A body"));
      expect(fetchA).toBe(1);

      // A fetch error clears the session cache so returning to File A re-fetches.
      await act(async () => {
        buttonNamed(fileC.path)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await settle(() => container.textContent.includes("This file isn't available right now."));
      failC = false;
      await act(async () => {
        buttonNamed(fileA.path)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await settle(() => fetchA === 2 && container.textContent.includes("File A body"));
      expect(fetchA).toBe(2);
    });

    it("evicts least-recently-used entries when exceeding the byte budget", () => {
      const cache = new BlobPreviewCache(20);
      cache.set("s:1", { status: "ready", text: "12345" });
      cache.set("s:2", { status: "ready", text: "abcde" });
      expect(cache.get("s:1")).toEqual({ status: "ready", text: "12345" });
      cache.set("s:3", { status: "ready", text: "zzzzz" });
      expect(cache.get("s:2")).toBeUndefined();
      expect(cache.get("s:1")).toEqual({ status: "ready", text: "12345" });
      expect(cache.get("s:3")).toEqual({ status: "ready", text: "zzzzz" });
      cache.clear();
      expect(cache.get("s:1")).toBeUndefined();
    });
  });

  it("applies in-place widening from View to Edit when the follower observes updated metadata", async () => {
    const file: SharedFile = {
      path: "notes.md",
      blobSha256: "b".repeat(64),
      contentKind: "text",
    };
    const viewMeta: ViewMeta = {
      ...DEFAULT_META,
      access: "view",
      effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "view" },
    };
    let metaCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/view/current") return currentPage([file], 1, 0, viewMeta);
      if (path === "/api/view/meta") {
        metaCount += 1;
        return jsonResponse(DEFAULT_META);
      }
      if (path.startsWith("/api/view/log")) {
        if (metaCount === 0) return logOpsPage([], 1);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (path.startsWith("/api/view/blob/")) return new Response("Hello notes");
      if (path.startsWith("/api/view/discussion")) {
        return jsonResponse({
          ok: true,
          activityRevision: 0,
          messages: [],
          nextCursor: null,
          profileName: null,
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await renderApp();
    await settle(() => container.textContent.includes("Edit file"));
    expect(container.textContent).toContain("Edit file");
  });

  it("offers Copy share link in the More menu when admitted with a fragment secret", async () => {
    const secret = "Q".repeat(43);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    history.replaceState(null, "", `/s/#${secret}`);
    const viewMeta: ViewMeta = {
      ...DEFAULT_META,
      access: "view",
      effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: "view" },
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/exchange") return jsonResponse({ session: SESSION });
      if (path === "/api/view/current") return currentPage([], 0, 0, viewMeta);
      if (path === "/api/view/meta") return jsonResponse(viewMeta);
      if (path.startsWith("/api/view/log")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (path.startsWith("/api/view/discussion")) {
        return jsonResponse({
          ok: true,
          activityRevision: 0,
          messages: [],
          nextCursor: null,
          profileName: null,
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await renderApp();
    const copyButton = buttonNamed("Copy share link");
    expect(copyButton).toBeDefined();
    await act(async () => {
      copyButton?.click();
    });
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/s/#${secret}`);
  });
});
