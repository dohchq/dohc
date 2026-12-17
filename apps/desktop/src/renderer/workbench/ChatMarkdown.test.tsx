// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import { bridge } from "../bridge";
import { ChatMarkdown } from "./ChatMarkdown";
import { answerChatParse, type ChatParseRequest } from "./chatMarkdownParse";
import { CHAT_PARSE_DEADLINE_MS } from "./chatMarkdownWorker";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));
vi.mock("./chatMarkdownParse", async (original) => {
  const actual = await original<typeof import("./chatMarkdownParse")>();
  return { ...actual, parseChatMarkdown: vi.fn(actual.parseChatMarkdown) };
});

let workerMode: "answer" | "hang" | "crash" | "hold" = "answer";
const workers: FakeWorker[] = [];
const held: Array<() => void> = [];
class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  terminated = false;
  constructor() {
    workers.push(this);
  }
  postMessage(data: ChatParseRequest) {
    if (workerMode === "hang") return;
    if (workerMode === "crash") {
      queueMicrotask(() => this.onerror?.(new Event("error")));
      return;
    }
    const answer = structuredClone(answerChatParse(data));
    if (workerMode === "hold") held.push(() => this.onmessage?.({ data: answer }));
    else queueMicrotask(() => this.onmessage?.({ data: answer }));
  }
  terminate() {
    this.terminated = true;
  }
}

beforeAll(() => {
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  workerMode = "answer";
  held.length = 0;
});

const CANDIDATES: MentionCandidate[] = [
  { id: "sam", kind: "user", handle: "sam", label: "Sam" },
  { id: "agent", kind: "agent", handle: "agent", label: "Claude Code" },
];

function renderBody(body: string, extra: Partial<Parameters<typeof ChatMarkdown>[0]> = {}) {
  return render(<ChatMarkdown body={body} candidates={CANDIDATES} testId="body" {...extra} />);
}

// The external open waits on the confirm gate, a microtask after the click.
const flushExternalOpen = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ChatMarkdown", () => {
  it("shows raw HTML as text and runs none of it", () => {
    const view = renderBody('Look <img src=x onerror="alert(1)"> and <script>alert(2)</script>');
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("script")).toBeNull();
    expect(view.container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("shows a remote image as a link to it and never loads it", () => {
    const view = renderBody("![the cabin](https://example.com/cabin.png)");
    expect(view.container.querySelector("img")).toBeNull();
    const link = view.getByRole("link", { name: "the cabin" });
    expect(link.getAttribute("href")).toBe("https://example.com/cabin.png");
  });

  it("opens http links through the external-link path and refuses other schemes", async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(undefined);
    vi.mocked(bridge).mockReturnValue({ openExternalUrl } as unknown as ReturnType<typeof bridge>);
    const view = renderBody(
      "[Cabins](https://example.com/cabins) [Bad](javascript:alert(1)) [Data](data:text/html,hi) [Local](notes.md) [Mail](mailto:sam@example.com)",
    );
    expect(view.queryByRole("link", { name: "Bad" })).toBeNull();
    expect(view.queryByRole("link", { name: "Data" })).toBeNull();
    expect(view.queryByRole("link", { name: "Local" })).toBeNull();
    expect(view.container.textContent).toContain("Bad");
    expect(view.getByRole("link", { name: "Mail" })).toBeTruthy();

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    expect(view.getByRole("link", { name: "Cabins" }).dispatchEvent(click)).toBe(false);
    await flushExternalOpen();
    expect(openExternalUrl).toHaveBeenCalledWith({ url: "https://example.com/cabins" });
  });

  describe("bodies the main thread does not parse", () => {
    const long = (unit: string, size = 1500) => unit.repeat(Math.ceil(size / unit.length));

    it("keep their words when the worker runs past its deadline, and a new worker takes the next body", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      workerMode = "hang";
      const view = renderBody(long("stuck **here** ", 1200));
      const stuck = workers.at(-1)!;
      await act(async () => {
        vi.advanceTimersByTime(CHAT_PARSE_DEADLINE_MS);
      });
      expect(stuck.terminated).toBe(true);
      expect(view.container.textContent).toContain("stuck here");
      expect(view.container.querySelector("strong")).toBeNull();
      view.unmount();

      const count = workers.length;
      const again = renderBody(long("stuck **here** ", 1200));
      expect(again.container.textContent).toContain("stuck here");
      again.unmount();
      expect(workers.length).toBe(count);

      workerMode = "answer";
      vi.useRealTimers();
      const next = renderBody(long("next **body** ", 1200));
      await waitFor(() => expect(next.container.querySelector("strong")).not.toBeNull());
      expect(workers.length).toBe(count + 1);
    });
  });
});
