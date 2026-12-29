// @vitest-environment jsdom
import {
  SHARE_WEB_API_VERSION,
  SHARE_WEB_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
// App discovery has its own request, cancellation, and rendering tests.
let mockPublishedApps: Array<{ publicationId: string; name: string }> | null = null;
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
        onPublications?.(mockPublishedApps, false);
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
import { jsonResponse, requestPath as fullRequestPath, setControlValue, settle } from "./testing";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, dohcNavigation } from "./App";
import { TEXT_PREVIEW_BYTE_CAP } from "./viewFiles";
import { type RelayOp, type SharedFile, type ViewMeta } from "./model";

const SESSION = "abcdefghijkl";
const FIRST_HANDOFF_CODE = "A".repeat(43);
const PUBLIC_RELAY_URL = "https://relay.example.test";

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

// Follower log requests carry `&hold=30000`; the tests match the held-log path without it.
function requestPath(input: RequestInfo | URL): string {
  return fullRequestPath(input).replace(/&hold=30000$/u, "");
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
    mockPublishedApps = null;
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

  function viewerFetch(handoff: () => Response, meta = DEFAULT_META) {
    return vi.fn<typeof fetch>(async (input, init) => {
      const path = requestPath(input);
      if (path === "/api/view/meta") return jsonResponse(meta);
      if (path === "/api/view/current") return currentPage([], 0, 0, meta);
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
        return await new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException("Aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (path === "/api/handoff") return handoff();
      throw new Error(`Unexpected request: ${path}`);
    });
  }

  /** An Edit link whose log reads each wait until the test answers them. */
  function heldEditLink(
    files: readonly SharedFile[],
    blobs: Readonly<Record<string, string>>,
    save?: (body: unknown) => Response,
  ) {
    const reads: string[] = [];
    const waiting = new Map<string, (response: Response) => void>();
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = fullRequestPath(input);
        if (/^\/api\/view\/(?:current|log)/u.test(path)) reads.push(path);
        if (path === "/api/view/current") return currentPage(files, 7);
        if (path === "/api/view/meta") return jsonResponse(DEFAULT_META);
        const blob = blobs[path.slice("/api/view/blob/".length)];
        if (blob !== undefined) return new Response(blob);
        if (save && path === "/api/view/collection-writes")
          return save(JSON.parse(String(init?.body)));
        return new Promise<Response>((resolve, reject) => {
          waiting.set(path, resolve);
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }),
    );
    return {
      reads,
      waits: (path: string) => waiting.has(path),
      reply: (path: string, response: Response) => act(async () => waiting.get(path)!(response)),
      answer: (path: string, ops: readonly RelayOp[], nextCursor: number) =>
        act(async () => waiting.get(path)!(logOpsPage(ops, nextCursor))),
    };
  }
  const HELD_LOG = "/api/view/log?since=7&limit=500&hold=30000";
  const NEXT_HELD_LOG = "/api/view/log?since=9&limit=500&hold=30000";
  const shared = (path: string, id: string): SharedFile => ({
    path,
    objectId: "share-object:v1:" + id.repeat(64),
    blobSha256: id.repeat(64),
    contentKind: "text",
  });
  const changed = (
    relaySeq: number,
    file: SharedFile,
    operation: "write" | "delete",
    after?: string,
  ): RelayOp => ({
    relaySeq,
    opKind: "moment.append",
    recordedAtMs: relaySeq,
    payload: {
      operation,
      objectId: file.objectId,
      payloadBeforePath: file.path,
      payloadBeforeBlobSha256: file.blobSha256,
      ...(after === undefined
        ? {}
        : {
            payloadAfterPath: file.path,
            payloadAfterBlobSha256: after,
            payloadAfterContentKind: "text",
          }),
    },
  });

  it("brings an edit and a delete made just after the file read with the first held answer", async () => {
    const kept = shared("plan.md", "a"),
      gone = shared("budget.md", "b"),
      edited = "c".repeat(64);
    const link = heldEditLink([kept, gone], {
      [kept.blobSha256]: "Fly on Friday.",
      [gone.blobSha256]: "Two hundred.",
      [edited]: "Fly on Saturday.",
    });
    await renderApp();
    await settle(() => link.waits(HELD_LOG));
    await act(async () =>
      [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')]
        .find((row) => row.textContent === "plan.md")!
        .click(),
    );
    await settle(() => container.textContent.includes("Fly on Friday."));

    await link.answer(HELD_LOG, [changed(8, kept, "write", edited), changed(9, gone, "delete")], 9);
    await settle(() => container.textContent.includes("Fly on Saturday."));
    expect(container.textContent).not.toContain("budget.md");
    await settle(() => link.waits(NEXT_HELD_LOG));
    expect(link.reads).toEqual(["/api/view/current", HELD_LOG, NEXT_HELD_LOG]);
  });

  describe("while a replacement preview is loading", () => {
    const file = shared("plan.md", "a");
    const next = { ...file, blobSha256: "b".repeat(64) };
    const blob = "/api/view/blob/" + next.blobSha256;

    async function replace() {
      const link = heldEditLink([file], { [file.blobSha256]: "Leave at nine." });
      await renderApp();
      await settle(() => container.textContent.includes("Leave at nine."));
      const page = container.querySelector("article");
      await link.answer(HELD_LOG, [changed(9, file, "write", next.blobSha256)], 9);
      await settle(() => link.waits(blob) && link.waits(NEXT_HELD_LOG));
      expect(container.querySelector("article")).toBe(page);
      expect(page?.textContent).toContain("Leave at nine.");
      return link;
    }

    it("keeps the page in place and ignores a late body after two quick saves", async () => {
      const link = await replace();
      let stream: ReadableStreamDefaultController<Uint8Array>;
      await link.reply(
        blob,
        new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
            },
          }),
        ),
      );
      const newest = "c".repeat(64);
      await link.answer(NEXT_HELD_LOG, [changed(10, next, "write", newest)], 10);
      await settle(() => link.waits("/api/view/blob/" + newest));
      expect(container.textContent).toContain("Leave at nine.");
      await link.reply("/api/view/blob/" + newest, new Response("Leave at eleven."));
      await settle(() => container.textContent.includes("Leave at eleven."));
      await act(async () => {
        stream.enqueue(new TextEncoder().encode("Leave at ten."));
        stream.close();
      });
      expect(container.textContent).toContain("Leave at eleven.");
    });

    it.each([
      ["deleted", "No files on this link"],
      ["replaced", "Loading file"],
      ["changed to binary", "Download file"],
      ["refused", LINK_UNAVAILABLE],
    ] as const)("drops the page when %s", async (change, expected) => {
      const link = await replace();
      if (change === "refused")
        await link.reply(NEXT_HELD_LOG, new Response(null, { status: 403 }));
      else {
        const ops = [changed(10, next, "delete")];
        if (change !== "deleted") {
          const other =
            change === "replaced" ? shared(file.path, "c") : { ...next, contentKind: "binary" };
          ops.push({
            relaySeq: 11,
            opKind: "version.create",
            recordedAtMs: 11,
            payload: { forkSnapshots: [other] },
          });
        }
        await link.answer(NEXT_HELD_LOG, ops, 11);
      }
      await settle(() => !container.textContent.includes("Leave at nine."));
      await link.reply(blob, new Response("Too late."));
      expect(container.textContent).not.toContain("Too late.");
      expect(container.textContent).toContain(expected);
    });

    it("drops the page while rechecking a missing version", async () => {
      const link = await replace();
      const reload = Promise.withResolvers<Response>();
      const fetch = globalThis.fetch;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
        requestPath(input) === "/api/view/current" ? reload.promise : fetch(input, init),
      );
      await link.reply(blob, new Response(null, { status: 404 }));
      await settle(() => container.textContent.includes("This file changed. Refreshing."));
      expect(container.textContent).not.toContain("Leave at nine.");
      await act(async () => reload.resolve(currentPage([next], 9)));
      await settle(() => buttonNamed("Try again") !== undefined);
    });

    it("clears the previous text on failure and retries the new version", async () => {
      const link = await replace();
      await link.reply(blob, new Response(null, { status: 503 }));
      await settle(() => buttonNamed("Try again") !== undefined);
      expect(container.textContent).not.toContain("Leave at nine.");
      clickButton("Try again");
      expect(container.textContent).toContain("Loading file");
      await link.reply(blob, new Response("Leave at ten."));
      await settle(() => container.textContent.includes("Leave at ten."));
    });
  });

  describe("opened with a link's secret", () => {
    const secret = "m".repeat(43);
    const file = shared("plan.md", "a"),
      edited = "c".repeat(64);
    const list = { ok: true, ...DEFAULT_META, files: [file], nextCursor: 7, epochLogFloor: 0 };
    /** Answers each exchange in turn, in front of the link's other reads. */
    function openLink(...answers: Response[]) {
      const link = heldEditLink([file], {
        [file.blobSha256]: "Fly on Friday.",
        [edited]: "Fly on Saturday.",
      });
      const others = fetch;
      const exchanges: RequestInit[] = [];
      let revoked = false;
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const path = fullRequestPath(input);
          if (path === "/api/exchange") {
            exchanges.push(init!);
            return answers.shift()!;
          }
          return revoked && path === "/api/view/current"
            ? new Response(null, { status: 404 })
            : others(input, init);
        }),
      );
      history.replaceState(null, "", `/s/#${secret}`);
      return { ...link, exchanges, revoke: () => (revoked = true) };
    }
    const asksForFiles = expect.objectContaining({
      headers: expect.objectContaining({ "x-dohc-link-files": "1" }),
      body: JSON.stringify({ secret }),
    });

    it("shows the files that came with the opening answer and follows from them", async () => {
      const link = openLink(jsonResponse({ ok: true, session: SESSION, current: list }));
      await renderApp();
      await settle(() => link.waits(HELD_LOG) && container.textContent.includes("Fly on Friday."));
      expect(link.reads).toEqual([HELD_LOG]);
      // An edit made just after the list was read.
      await link.answer(HELD_LOG, [changed(9, file, "write", edited)], 9);
      await settle(() => container.textContent.includes("Fly on Saturday."));
      expect(link.reads).not.toContain("/api/view/current");
    });

    it.each([
      ["left out, as by an older server", undefined],
      ["not an object", "files"],
      ["without its files", { ...list, files: undefined }],
      ["with a broken file", { ...list, files: [{ ...file, blobSha256: "short" }] }],
      ["without a place to follow from", { ...list, nextCursor: undefined }],
      ["not marked ok", { ...list, ok: false }],
    ])("asks once for a list %s", async (_name, current) => {
      const link = openLink(jsonResponse({ ok: true, session: SESSION, current }));
      await renderApp();
      await settle(() => link.waits(HELD_LOG) && container.textContent.includes("Fly on Friday."));
      expect(link.exchanges).toEqual([asksForFiles]);
      expect(link.reads).toEqual(["/api/view/current", HELD_LOG]);
    });

    it("says a link revoked before its list was read isn't available", async () => {
      const link = openLink(jsonResponse({ ok: true, session: SESSION }));
      link.revoke();
      await renderApp();
      expect(container.querySelector("main.state")?.textContent).toBe(LINK_UNAVAILABLE);
      expect(link.exchanges).toEqual([asksForFiles]);
    });

    it("tries again with the same secret after the opening answer was cut off", async () => {
      const cut = new Response(
        new ReadableStream({ start: (body) => body.error(new TypeError("terminated")) }),
      );
      const link = openLink(cut, jsonResponse({ ok: true, session: SESSION, current: list }));
      await renderApp(() => buttonNamed("Try again") !== undefined);
      clickButton("Try again");
      await settle(() => container.textContent.includes("Fly on Friday."));
      expect(link.exchanges).toEqual([asksForFiles, asksForFiles]);
      expect(link.reads).not.toContain("/api/view/current");
    });
  });

  it("keeps typed text when a Collection file changed just after the file read", async () => {
    const file = shared("trip/packing/collection.yaml", "a"),
      current = "b".repeat(64),
      typed = "name: Packing list\n";
    const saved: unknown[] = [];
    const link = heldEditLink([file], { [file.blobSha256]: "name: Packing\n" }, (body) => {
      saved.push(body);
      return jsonResponse(
        { ok: false, outcome: "stale", path: file.path, currentBlobSha256: current },
        409,
      );
    });
    await renderApp();
    clickButton("Edit file");
    await settle(() => container.querySelector("textarea")?.value === "name: Packing\n");
    setControlValue(container.querySelector("textarea")!, typed);
    clickButton("Save");
    await settle(() => container.textContent.includes("This file changed after you opened it"));
    expect(saved).toEqual([
      expect.objectContaining({
        changes: [expect.objectContaining({ basedOnBlobSha256: file.blobSha256 })],
      }),
    ]);
    expect(container.querySelector("textarea")?.value).toBe(typed);

    await settle(() => link.waits(HELD_LOG));
    await link.answer(HELD_LOG, [changed(9, file, "write", current)], 9);
    await settle(() => link.waits(NEXT_HELD_LOG));
    expect(container.querySelector("textarea")?.value).toBe(typed);
    expect(container.textContent).toContain("Your text is still here.");
  });

  it.each(["downgrade", "reset"] as const)(
    "refreshes current state after a follower %s and keeps following",
    async (reason) => {
      const file = shared("note.md", "a"),
        { objectId } = file;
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
      expect(buttonNamed("Edit file") !== undefined).toBe(reason === "downgrade");
      await act(async () =>
        deliver?.(
          reason === "downgrade"
            ? new Response(null, { status: 404 })
            : logOpsPage([{ relaySeq: 8, opKind: "files.reset", payload: {} }], 8),
        ),
      );
      await settle(() => following !== undefined && container.textContent.includes("Refreshed"));
      expect(inventories).toBe(2);
      expect(container.querySelector(".badge")?.textContent).toBe("View only");
      expect(buttonNamed("Edit file")).toBeUndefined();
      if (reason === "downgrade") {
        expect(paths).toContain("/api/view/meta");
        expect(paths.indexOf("/api/view/meta")).toBeLessThan(
          paths.lastIndexOf("/api/view/current"),
        );
        expect(
          paths.filter((path) => path.includes("/api/view/log") && !path.includes("current=true")),
        ).toEqual([HELD_LOG]);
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

  it("posts only the current viewer contract and navigates with the handoff coordinate", async () => {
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

    expect(navigate).toHaveBeenCalledWith(FIRST_HANDOFF_CODE, PUBLIC_RELAY_URL);
    expect(() => dohcNavigation.urlForCode("bad/code", PUBLIC_RELAY_URL)).toThrow(
      "invalid handoff code",
    );
  });

  it("offers Try again when the handoff answer has a malformed code", async () => {
    const fetchMock = viewerFetch(() =>
      jsonResponse({
        ok: true,
        code: "short",
        relayUrl: PUBLIC_RELAY_URL,
        expiresAtMs: Date.now() + 60_000,
      }),
    );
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

  it("opens a shared Markdown link at the requested heading when the new file arrives", async () => {
    const first = shared("Team #1/A.md", "a"),
      next = shared("Team #1/B.md", "b");
    const link = heldEditLink([first, next], { [first.blobSha256]: "[Next](B.md#plan-1)" });
    const reached: string[] = [];
    const prior = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      value(this: Element) {
        reached.push(this.id);
      },
    });
    try {
      await renderApp();
      const anchor = container.querySelector<HTMLAnchorElement>("article.markdown a");
      expect(anchor?.textContent).toBe("Next");
      await act(async () => anchor!.click());
      const blob = "/api/view/blob/" + next.blobSha256;
      await settle(() => link.waits(blob));
      expect(reached).toEqual([]);
      await link.reply(blob, new Response("# Plan\n# Plan"));
      expect(reached).toEqual(["h-plan-1"]);
      expect(location.hash).toBe("");
    } finally {
      if (prior) Object.defineProperty(Element.prototype, "scrollIntoView", prior);
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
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

  it("describes a saved version consistently in More and About this link", async () => {
    const meta = {
      ...DEFAULT_META,
      effectiveSelector: { ...DEFAULT_META.effectiveSelector, versionId: "saved" },
    };
    vi.stubGlobal(
      "fetch",
      viewerFetch(() => {
        throw new Error("Unexpected handoff");
      }, meta),
    );
    await renderApp();
    expect(container.querySelector(".badge")?.textContent).toBe("Saved version, read-only");
    const more = container.querySelector<HTMLButtonElement>('button[aria-label="More"]')!;
    act(() => more.click());
    const menu = container.querySelector("#link-more:not([hidden])");
    const summary = "Anyone with this link can view this saved version";
    expect(menu?.textContent).toContain(summary);
    expect(menu?.textContent).toContain("use the original link");
    expect(menu?.textContent).not.toContain("Copy share link");
    clickButton("About this link");
    const about = container.querySelector("#link-about:not([hidden])");
    expect(about?.textContent).not.toContain("Anyone with this link can edit");
    expect(about?.textContent).toContain(summary);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.activeElement).toBe(more);
  });

  it("keeps Copy share link available after a clipboard failure and confirms a retry", async () => {
    const secret = "s".repeat(43);
    const link = `${location.origin}/s/#${secret}`;
    const writeText = vi
      .fn()
      .mockRejectedValueOnce(new Error("Denied"))
      .mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const fallback = viewerFetch(() => {
      throw new Error("Unexpected handoff");
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      requestPath(input) === "/api/exchange"
        ? jsonResponse({ session: SESSION })
        : fallback(input, init),
    );
    history.replaceState(null, "", link);
    await renderApp();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="More"]')!.click());
    const menu = container.querySelector("#link-more:not([hidden])")!;
    const copy = menu.querySelector<HTMLButtonElement>('button[aria-label="Copy share link"]')!;
    expect(menu.querySelector("#link-access-summary")?.textContent).toBe(
      "Anyone with this link can edit",
    );
    const result = menu.querySelector('[role="status"]');
    await act(async () => copy.click());
    expect(result?.textContent).toContain("Could not copy");
    expect(copy.textContent).toBe("Copy share link");
    await act(async () => copy.click());
    expect(writeText).toHaveBeenLastCalledWith(link);
    expect(result?.textContent).toBe("Copied");
    expect(location.href).not.toContain(secret);
    expect(menu.textContent).not.toContain(secret);
  });

  it.each(["reload", "another link refused"] as const)(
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
        expect(entry()?.querySelector("button")?.getAttribute("aria-label")).toBe(
          "Copy MCP template",
        );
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

  describe("in a hidden tab", () => {
    const HOLD_MS = 30_000;
    const HELD = "&hold=30000";
    const edited = { ...shared("plan.md", "a"), blobSha256: "b".repeat(64) };

    /** A link with comments whose waiting reads answer after 30 seconds, as the server's do. */
    function timedLink(access: ViewMeta["access"] = "comment") {
      vi.useFakeTimers();
      const link = {
        access,
        file: shared("plan.md", "a"),
        cursor: 7,
        /** Answers a request in place of the link, when it returns a response. */
        instead: (_path: string): Response | undefined => undefined,
        sent: [] as string[],
        aborted: 0,
      };
      const text = (sha: string) => (sha.startsWith("a") ? "Fly on Friday." : "Fly on Saturday.");
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const path = fullRequestPath(input);
          link.sent.push(path);
          const meta: ViewMeta = {
            ...DEFAULT_META,
            access: link.access,
            effectiveSelector: { ...DEFAULT_META.effectiveSelector, access: link.access },
          };
          const answer = () => {
            const instead = link.instead(path);
            if (instead) return instead;
            if (path === "/api/view/current") return currentPage([link.file], link.cursor, 0, meta);
            if (path === "/api/view/meta") return jsonResponse(meta);
            if (path.startsWith("/api/view/blob/")) return new Response(text(path.slice(15)));
            if (path.startsWith("/api/view/log?")) {
              const { cursor, file } = link;
              const payload = { objectId: file.objectId, file };
              return logOpsPage(
                path.includes(`since=${String(cursor)}&`)
                  ? []
                  : [{ relaySeq: cursor, opKind: "file.current", payload }],
                cursor,
              );
            }
            if (path === "/api/view/discussion?direction=newest-first")
              return jsonResponse({
                ok: true,
                activityRevision: 7,
                messages: [],
                nextCursor: null,
                profileName: null,
              });
            if (path.startsWith("/api/view/discussion/activity?"))
              return jsonResponse({
                profileName: null,
                ok: true,
                access: link.access,
                latestRevision: 7,
                cursorRevision: 7,
                hasMore: false,
                messages: [],
                composerState: "available",
              });
            throw new Error(`Unexpected request: ${path}`);
          };
          if (!path.includes(HELD) || link.instead(path)) return answer();
          return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => resolve(answer()), HOLD_MS);
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              link.aborted += 1;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }),
      );
      return link;
    }
    function show(state: "visible" | "hidden") {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
    }
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const access = () => container.querySelector(".badge")?.textContent;
    const comment = () =>
      container.querySelector<HTMLTextAreaElement>('.comments-panel textarea[name="body"]');

    it("stops asking within one wait, and catches up with a typed comment kept", async () => {
      const link = timedLink();
      await renderApp();
      await settle(() => comment()?.disabled === false);
      setControlValue(comment()!, "Can we leave earlier?");
      await pass(HOLD_MS / 2);

      show("hidden");
      link.sent.length = 0;
      await pass(10 * 60_000);
      // The two reads already waiting end by themselves; the first asks for the share's details.
      expect(link.sent).toEqual(["/api/view/meta"]);
      expect(link.aborted).toBe(0);

      link.file = edited;
      link.cursor = 9;
      link.sent.length = 0;
      show("visible");
      await settle(() => container.textContent.includes("Fly on Saturday."));
      await pass(0);
      expect(link.sent.filter((path) => !path.includes("/blob/")).sort()).toEqual([
        "/api/view/discussion/activity?since=7&hold=0&limit=100",
        "/api/view/discussion/activity?since=7&hold=30000&limit=100",
        "/api/view/log?since=7&limit=500&current=true&hold=0",
        "/api/view/log?since=9&limit=500&current=true&hold=30000",
        "/api/view/meta",
      ]);
      expect(comment()?.value).toBe("Can we leave earlier?");
    });

    it("loads once when it opens in the background", async () => {
      const link = timedLink();
      show("hidden");
      await renderApp();
      await settle(() => container.textContent.includes("Fly on Friday."));
      await pass(10 * 60_000);
      expect(link.sent.filter((path) => !path.includes("/blob/")).sort()).toEqual([
        "/api/view/current",
        "/api/view/discussion?direction=newest-first",
      ]);
      show("visible");
      await settle(() => comment()?.disabled === false);
    });

    it("shows a catch-up longer than one read can hold once it has all of it", async () => {
      const link = timedLink();
      await renderApp();
      show("hidden");
      await pass(HOLD_MS);
      link.file = edited;
      link.cursor = 7 + 201 * 500;
      link.sent.length = 0;
      link.instead = (path) => {
        const next = Number(/log\?since=(\d+)/u.exec(path)?.[1] ?? link.cursor) + 500;
        if (next > link.cursor) return undefined;
        const full = next === 7 + 200 * 500;
        // The file is gone in the last change of the first 200 pages, and back in the next page.
        const payload = { objectId: edited.objectId, file: full ? null : edited };
        const change = { relaySeq: next, opKind: "file.current" as const, payload };
        if (full) {
          vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
          link.access = "view";
        }
        const last = next === link.cursor;
        return logOpsPage(full || last ? [change] : [], next, !last);
      };
      const reads = () => link.sent.flatMap((path) => /log\?since=(\d+)/u.exec(path)?.[1] ?? []);
      show("visible");
      await settle(() => access() === "View only");
      await pass(HOLD_MS);
      expect(container.textContent).toContain("Fly on Friday.");
      expect(reads()).toHaveLength(200);

      show("visible");
      await settle(() => container.textContent.includes("Fly on Saturday."));
      expect(new Set(reads()).size).toBe(reads().length);
    });

    it("starts a long catch-up again when the link changes to Edit halfway", async () => {
      const link = timedLink();
      await renderApp();
      show("hidden");
      await pass(HOLD_MS);
      link.cursor = 7 + 201 * 500;
      link.sent.length = 0;
      link.instead = (path) => {
        const next = Number(/log\?since=(\d+)/u.exec(path)?.[1] ?? link.cursor) + 500;
        if (next > link.cursor) return undefined;
        const last = next === link.cursor;
        if (!path.includes("current=true") || next !== 7 + 200 * 500)
          return logOpsPage([], next, !last);
        // The file moves in the last page. A View link's log leaves its old path out before then.
        link.access = "edit";
        const payload = { objectId: link.file.objectId, file: null };
        return logOpsPage([{ relaySeq: next, opKind: "file.current", payload }], next, true);
      };
      show("visible");
      await settle(() => link.sent.some((path) => path.includes(`since=${String(link.cursor)}&`)));
      expect(container.textContent).toContain("Edit file");
      expect(container.textContent).toContain("plan.md");
    });

    it("sends no more waiting reads after the server was busy", async () => {
      const link = timedLink();
      await renderApp();
      link.instead = (path) =>
        path.startsWith("/api/view/log?") && path.includes(HELD)
          ? new Response(null, { status: 429 })
          : undefined;
      await pass(HOLD_MS);
      show("hidden");
      link.sent.length = 0;
      await pass(10 * 60_000);
      expect(link.sent.filter((path) => path.includes(HELD))).toEqual([]);
      link.instead = () => undefined;
      show("visible");
      await settle(() => link.sent.some((path) => path.includes("log?") && path.includes(HELD)));
    });

    it("tries again soon when the first reads on return fail", async () => {
      const link = timedLink();
      await renderApp();
      await settle(() => comment()?.disabled === false);
      const reads = (part: string) => link.sent.filter((path) => path.includes(part)).length;
      link.instead = (path) =>
        /\/(?:log|activity)\?/u.test(path) ? new Response(null, { status: 503 }) : undefined;
      // Long enough for the wait between tries to reach its longest.
      await pass(2 * 60_000);
      show("hidden");
      await pass(HOLD_MS);
      link.sent.length = 0;
      show("visible");
      await pass(500);
      expect([reads("/log?"), reads("/activity?")]).toEqual([1, 1]);
      await pass(1_000);
      expect([reads("/log?"), reads("/activity?")]).toEqual([2, 2]);
    });

    it("catches up when the browser brings the page back", async () => {
      const link = timedLink();
      const listeners = (method: "addEventListener" | "removeEventListener") => {
        const spy = vi.spyOn(window, method);
        return () => spy.mock.calls.filter(([type]) => type === "pageshow").map(([, fn]) => fn);
      };
      const added = listeners("addEventListener"),
        removed = listeners("removeEventListener");
      await renderApp();
      show("hidden");
      await pass(HOLD_MS);
      link.file = edited;
      link.cursor = 9;
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      act(() => void window.dispatchEvent(new Event("pageshow")));
      await settle(() => container.textContent.includes("Fly on Saturday."));
      expect(added().length).toBeGreaterThan(0);
      expect(removed()).toEqual(added());
    });

    it("says a link revoked meanwhile isn't available", async () => {
      const link = timedLink();
      await renderApp();
      show("hidden");
      await pass(HOLD_MS);
      link.instead = () => new Response(null, { status: 404 });
      show("visible");
      await settle(() => container.querySelector("main.state")?.textContent === LINK_UNAVAILABLE);
    });

    it("applies removed access at once and keeps the page when the next read fails", async () => {
      const link = timedLink("edit");
      await renderApp();
      link.access = "view";
      let failures = 0;
      link.instead = (path) => {
        // An Edit link's log is gone once the link only allows viewing.
        if (path.startsWith("/api/view/log?") && !path.includes("current=true"))
          return new Response(null, { status: 404 });
        if (path === "/api/view/current" && failures++ === 0)
          return new Response(null, { status: 503 });
        // Comments would report the new access too.
        if (path.includes("/activity?")) return new Response(null, { status: 503 });
        return undefined;
      };
      await pass(HOLD_MS);
      expect(failures).toBe(1);
      expect(access()).toBe("View only");
      await pass(1_000);
      expect(failures).toBe(2);
      expect(container.querySelector("main.state")).toBeNull();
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
  });
});
