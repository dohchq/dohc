// @vitest-environment jsdom
import { jsonResponse, heldJsonResponse, requestPath, settle, setControlValue } from "./testing";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommentsPanel } from "./CommentsPanel";
import { LINK_REFUSALS, linkRefusalBody } from "@dohc/security-contract/link-refusal";

const FIRST_SESSION = "abcdefghijkl";
const SECOND_SESSION = "mnopqrstuvwx";

const NAMED_MESSAGE = {
  messageId: "message-named",
  createdAtMs: 1_000,
  deleted: false as const,
  body: "Named body",
  author: { kind: "named" as const, displayName: "Named Person" },
};
const LINK_MESSAGE = {
  messageId: "message-link",
  createdAtMs: 2_000,
  deleted: false as const,
  body: "Link body",
  author: {
    kind: "link" as const,
    displayName: "Link Person",
    unverified: true as const,
  },
};
const TOMBSTONE = {
  messageId: "message-deleted",
  createdAtMs: 3_000,
  deleted: true as const,
};

function rowText(row: Element): string {
  const clone = row.cloneNode(true) as Element;
  for (const time of clone.querySelectorAll("time")) time.remove();
  return clone.textContent ?? "";
}

function discussionPage(
  messages: readonly unknown[] = [],
  nextCursor: string | null = null,
): Response {
  return jsonResponse({
    ok: true,
    activityRevision: 7,
    messages: [...messages].reverse(),
    nextCursor,
    profileName: null,
  });
}

function discussionPageAt(
  activityRevision: number,
  messages: readonly unknown[] = [],
  nextCursor: string | null = null,
): Response {
  return jsonResponse({
    ok: true,
    activityRevision,
    messages: [...messages].reverse(),
    nextCursor,
    profileName: null,
  });
}

function availableActivityAt(activityRevision: number): Response {
  return jsonResponse({
    profileName: null,
    ok: true,
    access: "comment",
    latestRevision: activityRevision,
    cursorRevision: activityRevision,
    hasMore: false,
    messages: [],
    composerState: "available",
  });
}

function requestSession(init: RequestInit | undefined): string | null {
  return new Headers(init?.headers).get("x-dohc-link-session");
}

describe("CommentsPanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(access: "view" | "comment", session = FIRST_SESSION): Promise<void> {
    await act(async () => {
      root.render(<CommentsPanel access={access} session={session} />);
    });
    await settle(() => container.querySelector(".comments-panel") !== null);
  }

  function nameInput(): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>('input[name="claimedName"]');
    if (!input) throw new Error("name input is missing");
    return input;
  }

  function bodyInput(): HTMLTextAreaElement {
    const input = container.querySelector<HTMLTextAreaElement>('textarea[name="body"]');
    if (!input) throw new Error("body input is missing");
    return input;
  }

  function submitButton(): HTMLButtonElement {
    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Post comment",
    );
    if (!button) throw new Error("submit button is missing");
    return button;
  }

  function submit(): void {
    act(() => {
      submitButton().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it.each([
    ["link_read_rate_limited", true],
    ["link_full", false],
  ] as const)(
    "says why a post was refused as %s and preserves the draft",
    async (code, retried) => {
      vi.useFakeTimers();
      let posts = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === "POST") {
            posts++;
            return Promise.resolve(jsonResponse(linkRefusalBody(code), LINK_REFUSALS[code].status));
          }
          const path = requestPath(input);
          if (!path.includes("/activity")) return Promise.resolve(discussionPage());
          if (path.includes("hold=0")) return Promise.resolve(availableActivityAt(7));
          return new Promise<Response>(() => {});
        }),
      );
      await render("comment");
      await settle(() => !bodyInput().disabled);
      setControlValue(bodyInput(), "Keep this draft");
      submit();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      await settle(() => container.textContent!.includes(LINK_REFUSALS[code].error));
      expect(bodyInput().value).toBe("Keep this draft");
      expect(posts > 1).toBe(retried);
    },
  );

  function clickButton(label: string): void {
    const button = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === label,
    );
    if (!button) throw new Error(`${label} button is missing`);
    act(() => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("does not apply a held retry after session replacement", async () => {
    let firstSessionAttempts = 0;
    let resolveRetry: ((response: Response) => void) | undefined;
    let retrySignal: AbortSignal | undefined;
    let replacementSignal: AbortSignal | undefined;
    const heldRetry = new Promise<Response>((resolve) => {
      resolveRetry = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_input, init) => {
        if (requestSession(init) === FIRST_SESSION) {
          firstSessionAttempts += 1;
          if (firstSessionAttempts === 1) return new Response(null, { status: 503 });
          retrySignal = init?.signal ?? undefined;
          return await heldRetry;
        }
        replacementSignal = init?.signal ?? undefined;
        return await new Promise<Response>(() => undefined);
      }),
    );

    await act(async () => {
      root.render(<CommentsPanel access="comment" session={FIRST_SESSION} />);
    });
    await settle(() => container.textContent?.includes("Comments didn't load.") === true);
    clickButton("Try again");
    await settle(() => retrySignal !== undefined);
    await act(async () => {
      root.render(<CommentsPanel access="comment" session={SECOND_SESSION} />);
    });
    await settle(() => replacementSignal !== undefined);
    expect(retrySignal?.aborted).toBe(true);

    resolveRetry?.(discussionPage([{ ...NAMED_MESSAGE, body: "Stale retry body" }]));
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Loading comments…");
    expect(container.textContent).not.toContain("Stale retry body");
    expect(container.textContent).not.toContain("Comments didn't load.");
    expect(container.querySelector("form")).toBeNull();
  });

  it("renders named, link and deleted comments in one timeline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => discussionPage([NAMED_MESSAGE, LINK_MESSAGE, TOMBSTONE])),
    );

    await render("comment");

    expect(container.querySelector("h2")?.textContent).toBe("Comments");
    expect(container.textContent).toContain(
      "Anyone with the link can also comment. Names they give are not verified.",
    );
    expect([...container.querySelectorAll(".comment-row")].map(rowText)).toEqual([
      "Named PersonNamed body",
      "Link PersonUnverifiedLink body",
      "Comment deleted by the owner",
    ]);
    expect(container.querySelectorAll(".comment-row time")).toHaveLength(2);
    expect(container.textContent).not.toContain("message-deleted");
    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(nameInput().labels?.[0]?.textContent).toBe("Name (optional)");
    expect(container.textContent).toContain(
      "Shown with your comments, marked unverified. It can't be changed later.",
    );
  });

  it("renders hostile names and bodies as inert React text", async () => {
    const hostileName = '<img src="https://probe.invalid/name" onerror="attack()">';
    const hostileBody = [
      "<script>window.attack=true</script>",
      "[Markdown probe](https://probe.invalid/markdown)",
      "javascript:window.attack=true",
      "data:text/html,<script>attack()</script>",
      "\u202e bidi e\u0301 😀 %3Cscript%3E &lt;script&gt;",
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        discussionPage([
          {
            ...LINK_MESSAGE,
            body: hostileBody,
            author: { ...LINK_MESSAGE.author, displayName: hostileName },
          },
        ]),
      ),
    );

    await render("view");

    const row = container.querySelector(".comment-row");
    expect(row ? rowText(row) : null).toBe(`${hostileName}Unverified${hostileBody}`);
    expect(
      row?.querySelectorAll("a, img, script, style, svg, iframe, object, embed, form"),
    ).toHaveLength(0);
    expect(row?.querySelectorAll("[href], [src], [onerror], [onload], [onclick]")).toHaveLength(0);
    expect(row?.innerHTML).toContain("&lt;script&gt;");
    expect(row?.innerHTML).not.toContain("<script>");
    expect(row?.querySelector("article.markdown")).toBeNull();
  });

  it("converges ordered activity from the first-page revision without duplicates or hot loops", async () => {
    const external = {
      ...LINK_MESSAGE,
      messageId: "message-external",
      createdAtMs: 2_500,
      body: "External body",
    };
    const deletedExternal = {
      messageId: external.messageId,
      createdAtMs: external.createdAtMs,
      deleted: true as const,
    };
    const appendDelta = heldJsonResponse(200);
    const deleteDelta = heldJsonResponse(200);
    const pausedDelta = heldJsonResponse(200);
    const availableDelta = heldJsonResponse(200);
    const timeoutDelta = heldJsonResponse(200);
    const paths: string[] = [];
    let finalParkSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = requestPath(input);
        paths.push(path);
        if (path === "/api/view/discussion?direction=newest-first") {
          return discussionPageAt(7, [NAMED_MESSAGE, LINK_MESSAGE, external]);
        }
        if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
          return appendDelta.response;
        }
        if (path === "/api/view/discussion/activity?since=8&hold=30000&limit=100") {
          return deleteDelta.response;
        }
        if (path === "/api/view/discussion/activity?since=9&hold=30000&limit=100") {
          return pausedDelta.response;
        }
        if (path === "/api/view/discussion/activity?since=10&hold=0&limit=100") {
          return availableDelta.response;
        }
        if (path === "/api/view/discussion/activity?since=11&hold=30000&limit=100") {
          if (!timeoutDelta.bodyStarted()) return timeoutDelta.response;
          finalParkSignal = init?.signal ?? undefined;
          return await new Promise<Response>(() => undefined);
        }
        throw new Error(`unexpected request: ${path}`);
      }),
    );

    await render("comment");
    await settle(appendDelta.bodyStarted);
    expect(
      [...container.querySelectorAll(".comment-body")].filter(
        (row) => row.textContent === "External body",
      ),
    ).toHaveLength(1);
    appendDelta.release({
      profileName: null,
      ok: true,
      access: "comment",
      latestRevision: 8,
      cursorRevision: 8,
      hasMore: false,
      messages: [external],
      composerState: "available",
    });
    await settle(deleteDelta.bodyStarted);
    expect(
      [...container.querySelectorAll(".comment-body")].filter(
        (row) => row.textContent === "External body",
      ),
    ).toHaveLength(1);
    deleteDelta.release({
      profileName: null,
      ok: true,
      access: "comment",
      latestRevision: 9,
      cursorRevision: 9,
      hasMore: false,
      messages: [deletedExternal],
      composerState: "blocked",
    });
    await settle(
      () =>
        deleteDelta.bodyStarted() &&
        container.textContent?.includes("The owner turned off comments for this browser.") === true,
    );
    await settle(pausedDelta.bodyStarted);
    expect(bodyInput().disabled).toBe(true);
    pausedDelta.release({
      profileName: null,
      ok: true,
      access: "comment",
      latestRevision: 11,
      cursorRevision: 10,
      hasMore: true,
      messages: [],
      composerState: "paused",
    });
    await settle(
      () =>
        container.textContent?.includes(
          "The owner paused comments. You can still read everything.",
        ) === true,
    );
    await settle(availableDelta.bodyStarted);
    expect(bodyInput().disabled).toBe(true);
    availableDelta.release({
      profileName: null,
      ok: true,
      access: "comment",
      latestRevision: 11,
      cursorRevision: 11,
      hasMore: false,
      messages: [],
      composerState: "available",
    });
    await settle(() => bodyInput().disabled === false);
    await settle(timeoutDelta.bodyStarted);
    timeoutDelta.release({
      profileName: null,
      ok: true,
      access: "comment",
      latestRevision: 11,
      cursorRevision: 11,
      hasMore: false,
      messages: [],
      composerState: "available",
    });
    await settle(() => finalParkSignal !== undefined);

    expect(paths.slice(0, 6)).toEqual([
      "/api/view/discussion?direction=newest-first",
      "/api/view/discussion/activity?since=7&hold=0&limit=100",
      "/api/view/discussion/activity?since=8&hold=30000&limit=100",
      "/api/view/discussion/activity?since=9&hold=30000&limit=100",
      "/api/view/discussion/activity?since=10&hold=0&limit=100",
      "/api/view/discussion/activity?since=11&hold=30000&limit=100",
    ]);
    expect(paths.at(-1)).toBe("/api/view/discussion/activity?since=11&hold=30000&limit=100");
    expect([...container.querySelectorAll(".comment-row")].map(rowText)).toEqual([
      "Named PersonNamed body",
      "Link PersonUnverifiedLink body",
      "Comment deleted by the owner",
    ]);
    expect(container.textContent).not.toContain("External body");
    expect(bodyInput().disabled).toBe(false);
  });
});
