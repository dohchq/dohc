// @vitest-environment jsdom
import { jsonResponse, heldJsonResponse, requestPath, settle, setControlValue } from "./testing";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommentsPanel } from "./CommentsPanel";

const FIRST_SESSION = "abcdefghijkl";
const SECOND_SESSION = "mnopqrstuvwx";

const OLD_MESSAGE = {
  messageId: "message-old",
  createdAtMs: 1_000,
  deleted: false as const,
  body: "Old timeline",
  author: { kind: "named" as const, displayName: "Owner" },
};

const NEW_MESSAGE = {
  messageId: "message-new",
  createdAtMs: 2_000,
  deleted: false as const,
  body: "Recovered timeline",
  author: { kind: "named" as const, displayName: "Owner" },
};

function page(
  input: {
    activityRevision?: number;
    messages?: readonly unknown[];
    nextCursor?: string | null;
    profileName?: string | null;
  } = {},
): Response {
  return jsonResponse({
    ok: true,
    activityRevision: input.activityRevision ?? 7,
    messages: [...(input.messages ?? [])].reverse(),
    nextCursor: input.nextCursor ?? null,
    profileName: input.profileName ?? null,
  });
}

function activity(input: {
  composerState?: "available" | "blocked" | "paused";
  cursorRevision: number;
  hasMore?: boolean;
  latestRevision?: number;
  messages?: readonly unknown[];
  profileName?: string | null;
}): Response {
  return jsonResponse({
    ok: true,
    access: "comment",
    latestRevision: input.latestRevision ?? input.cursorRevision,
    cursorRevision: input.cursorRevision,
    hasMore: input.hasMore ?? false,
    messages: input.messages ?? [],
    composerState: input.composerState ?? "available",
    profileName: input.profileName ?? null,
  });
}

describe("CommentsPanel monotonic composer", () => {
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render(session = FIRST_SESSION): Promise<void> {
    await act(async () => {
      root.render(<CommentsPanel access="comment" session={session} />);
    });
    await settle(() => container.querySelector('textarea[name="body"]') !== null);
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

  function button(label: string): HTMLButtonElement {
    const match = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === label,
    );
    if (!match) throw new Error(`${label} button is missing`);
    return match;
  }

  function click(label: string): void {
    act(() => {
      button(label).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("admits only normalized names and reports body errors before name errors", async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (init?.method === "POST") {
          const intent = JSON.parse(String(init.body)) as Record<string, unknown>;
          posted.push(intent);
          return jsonResponse({
            ok: true,
            message: {
              messageId: `posted-${String(posted.length)}`,
              createdAtMs: 3_000 + posted.length,
              deleted: false,
              body: intent.body,
              author: {
                kind: "link",
                displayName: intent.claimedName ?? "Anonymous",
                unverified: true,
              },
            },
          });
        }
        const path = requestPath(input);
        if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
          return activity({ cursorRevision: 7 });
        }
        if (path.includes("/activity?")) {
          return await new Promise<Response>(() => undefined);
        }
        return page();
      }),
    );

    await render();
    await settle(() => bodyInput().disabled === false);
    setControlValue(bodyInput(), "Valid body");
    setControlValue(nameInput(), "a".repeat(41));
    expect(button("Post comment").disabled).toBe(true);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "This name is too long. Use 40 characters or fewer.",
    );
    expect(nameInput().getAttribute("aria-describedby")).toContain("comment-submit-status");
    click("Post comment");
    expect(posted).toHaveLength(0);

    setControlValue(nameInput(), "\u202e\u0000");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "This name has no visible characters. Type a name or clear the field.",
    );
    setControlValue(bodyInput(), "x".repeat(2_001));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "This comment is too long. Shorten it before posting.",
    );

    setControlValue(bodyInput(), "Normalized body");
    setControlValue(nameInput(), "  Jose\u0301   Reader  ");
    click("Post comment");
    await settle(() => posted.length === 1);
    expect(posted[0]?.claimedName).toBe("Jos\u00e9 Reader");

    await act(async () => {
      root.render(<CommentsPanel access="comment" session={SECOND_SESSION} />);
    });
    await settle(
      () => nameInput().value === "" && bodyInput().value === "" && bodyInput().disabled === false,
    );
    setControlValue(bodyInput(), "No claimed name");
    click("Post comment");
    await settle(() => posted.length === 2);
    expect(posted[1]).not.toHaveProperty("claimedName");
  });

  it("keeps a newer blocked refusal after an older activity body arrives", async () => {
    const heldActivity = heldJsonResponse(200);
    const heldRefusal = heldJsonResponse(403);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = requestPath(input);
        if (init?.method === "POST") return heldRefusal.response;
        if (path === "/api/view/discussion?direction=newest-first") return page();
        if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
          return activity({ cursorRevision: 7 });
        }
        if (path === "/api/view/discussion/activity?since=7&hold=30000&limit=100") {
          return heldActivity.bodyStarted()
            ? await new Promise<Response>(() => undefined)
            : heldActivity.response;
        }
        return await new Promise<Response>(() => undefined);
      }),
    );

    await render();
    await settle(() => heldActivity.bodyStarted() && bodyInput().disabled === false);
    setControlValue(bodyInput(), "Blocked draft");
    click("Post comment");
    await settle(heldRefusal.bodyStarted);
    heldRefusal.release({ ok: false, state: "blocked", activityRevision: 8 });
    await settle(
      () =>
        container.textContent?.includes("The owner turned off comments for this browser.") === true,
    );

    expect(bodyInput().value).toBe("Blocked draft");
    expect(bodyInput().disabled).toBe(true);

    await act(async () => {
      heldActivity.release({
        ok: true,
        access: "comment",
        latestRevision: 7,
        cursorRevision: 7,
        hasMore: false,
        messages: [],
        composerState: "available",
        profileName: null,
      });
      await Promise.resolve();
    });

    expect(bodyInput().value).toBe("Blocked draft");
    expect(bodyInput().disabled).toBe(true);
    expect(container.textContent).toContain("The owner turned off comments for this browser.");
  });

  it("recovers from a terminal follower only after a newest page and valid activity", async () => {
    const terminal = heldJsonResponse(200);
    const recoveryPage = heldJsonResponse(200);
    const recoveryActivity = heldJsonResponse(200);
    const hiddenLive = {
      messageId: "message-hidden",
      createdAtMs: 500,
      deleted: false as const,
      body: "Recovered earlier live row",
      author: { kind: "named" as const, displayName: "Owner" },
    };
    const hiddenTombstone = {
      messageId: hiddenLive.messageId,
      createdAtMs: hiddenLive.createdAtMs,
      deleted: true as const,
    };
    const posted: Array<Record<string, unknown>> = [];
    let newestLoads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = requestPath(input);
        if (init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return posted.length === 1
            ? new Response(null, { status: 404 })
            : jsonResponse({ ok: false, state: "blocked", activityRevision: 11 }, 403);
        }
        if (path === "/api/view/discussion?direction=newest-first") {
          newestLoads += 1;
          return newestLoads === 1
            ? page({ messages: [OLD_MESSAGE], nextCursor: "old_cursor" })
            : recoveryPage.response;
        }
        if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
          return jsonResponse({
            ok: true,
            access: "comment",
            latestRevision: 8,
            cursorRevision: 8,
            hasMore: false,
            messages: [hiddenTombstone],
            composerState: "available",
            profileName: null,
          });
        }
        if (path === "/api/view/discussion/activity?since=8&hold=30000&limit=100") {
          return terminal.response;
        }
        if (path === "/api/view/discussion/activity?since=12&hold=0&limit=100") {
          return recoveryActivity.response;
        }
        if (path === "/api/view/discussion?direction=newest-first&cursor=new_cursor") {
          return page({ messages: [hiddenLive] });
        }
        return await new Promise<Response>(() => undefined);
      }),
    );

    await render();
    await settle(terminal.bodyStarted);
    setControlValue(nameInput(), "Typed Name");
    setControlValue(bodyInput(), "Preserved draft");
    click("Post comment");
    await settle(
      () =>
        posted.length === 1 &&
        container.textContent?.includes("The comment didn't post. Try again.") === true,
    );
    expect(posted[0]?.body).toBe("Preserved draft");
    expect(posted[0]?.claimedName).toBe("Typed Name");

    terminal.release({ ok: true, internal: true });
    await settle(() => container.textContent?.includes("Comments stopped updating.") === true);
    expect(container.textContent).toContain("Old timeline");
    expect(nameInput().value).toBe("Typed Name");
    expect(bodyInput().value).toBe("Preserved draft");
    expect(bodyInput().disabled).toBe(true);

    click("Try again");
    await settle(recoveryPage.bodyStarted);
    expect(button("Try again").disabled).toBe(true);
    expect(container.textContent).toContain("Old timeline");
    recoveryPage.release({
      ok: true,
      activityRevision: 12,
      messages: [NEW_MESSAGE],
      nextCursor: "new_cursor",
      profileName: null,
    });
    await settle(recoveryActivity.bodyStarted);
    expect(container.textContent).toContain("Recovered timeline");
    expect(container.textContent).not.toContain("Old timeline");
    expect(container.textContent).toContain("Comments stopped updating.");
    expect(bodyInput().disabled).toBe(true);
    expect(nameInput().value).toBe("Typed Name");
    expect(bodyInput().value).toBe("Preserved draft");

    recoveryActivity.release({
      ok: true,
      access: "comment",
      latestRevision: 13,
      cursorRevision: 13,
      hasMore: false,
      messages: [],
      composerState: "available",
      profileName: "Stable Name",
    });
    await settle(
      () =>
        !container.textContent?.includes("Comments stopped updating.") &&
        nameInput().value === "Stable Name",
    );
    expect(nameInput().disabled).toBe(true);
    expect(bodyInput().value).toBe("Preserved draft");
    expect(bodyInput().disabled).toBe(false);
    expect(container.textContent).toContain("The comment didn't post. Try again.");

    click("Load earlier comments");
    await settle(() => container.textContent?.includes(hiddenLive.body) === true);
    expect(container.textContent).not.toContain("Comment deleted by the owner");

    click("Post comment");
    await settle(() => posted.length === 2);
    expect(posted[1]?.body).toBe("Preserved draft");
    expect(posted[1]?.claimedName).toBe("Stable Name");
    expect(posted[1]?.idempotencyKey).not.toBe(posted[0]?.idempotencyKey);
    expect(bodyInput().value).toBe("Preserved draft");
    expect(bodyInput().disabled).toBe(false);
    expect(container.textContent).toContain("The comment didn't post. Try again.");
    expect(container.textContent).not.toContain("The owner turned off comments");
  });

  it("keeps a durable limit latched across stopped recovery", async () => {
    const terminal = heldJsonResponse(200);
    let newestLoads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const path = requestPath(input);
        if (init?.method === "POST") {
          return jsonResponse({ ok: false, state: "limit-reached" }, 413);
        }
        if (path === "/api/view/discussion?direction=newest-first") {
          newestLoads += 1;
          return page({ activityRevision: newestLoads === 1 ? 7 : 10 });
        }
        if (path === "/api/view/discussion/activity?since=7&hold=0&limit=100") {
          return activity({ cursorRevision: 7 });
        }
        if (path === "/api/view/discussion/activity?since=7&hold=30000&limit=100") {
          return terminal.response;
        }
        if (path === "/api/view/discussion/activity?since=10&hold=0&limit=100") {
          return activity({ cursorRevision: 10, composerState: "available" });
        }
        return await new Promise<Response>(() => undefined);
      }),
    );

    await render();
    await settle(() => terminal.bodyStarted() && bodyInput().disabled === false);
    setControlValue(bodyInput(), "Limited body");
    click("Post comment");
    await settle(
      () => container.textContent?.includes("You can't post more comments here.") === true,
    );
    terminal.release({ ok: true, internal: true });
    await settle(() => container.textContent?.includes("Comments stopped updating.") === true);
    click("Try again");
    await settle(() => !container.textContent?.includes("Comments stopped updating."));

    expect(bodyInput().value).toBe("Limited body");
    expect(bodyInput().disabled).toBe(true);
    expect(button("Post comment").disabled).toBe(true);
    expect(container.textContent).toContain(
      "You can't post more comments here. You can still read everything.",
    );
  });
});
