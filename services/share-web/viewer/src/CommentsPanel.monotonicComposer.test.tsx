// @vitest-environment jsdom
import { jsonResponse, requestPath, settle, setControlValue } from "./testing";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommentsPanel } from "./CommentsPanel";

const FIRST_SESSION = "abcdefghijkl";
const SECOND_SESSION = "mnopqrstuvwx";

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
});
