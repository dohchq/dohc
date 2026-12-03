// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import html from "../index.html?raw";

const fixture = new DOMParser().parseFromString(html, "text/html");
let intersections;
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  intersections = [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback) {
        this.callback = callback;
        intersections.push(this);
      }
      observe(target) {
        this.target = target;
      }
      disconnect() {}
      unobserve() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json([
        {
          draft: false,
          prerelease: false,
          assets: [
            { name: "dohc-arm64.dmg", browser_download_url: "https://example.com/arm64.dmg" },
            { name: "dohc-x64.dmg", browser_download_url: "https://example.com/x64.dmg" },
          ],
        },
      ]),
    ),
  );
  document.body.innerHTML = "";
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mount = async (selector) => {
  document.body.append(fixture.querySelector(selector).cloneNode(true));
  await import("../site.js");
  await Promise.resolve();
};

describe("receipt split", () => {
  it("keeps the final participant assigned and allows reassignment through another person", async () => {
    await mount("[data-agent-demo]");
    const choose = (who) => document.querySelector(`[data-person="${who}"]`).click();
    const iceCream = () =>
      Array.from(document.querySelectorAll(".app-item"))
        .find((row) => row.textContent.includes("ice cream"))
        .querySelector("input");
    choose("sam");
    expect(iceCream().checked).toBe(true);
    expect(iceCream().disabled).toBe(true);
    iceCream().click();
    expect(iceCream().checked).toBe(true);
    choose("you");
    iceCream().click();
    choose("sam");
    expect(iceCream().disabled).toBe(false);
    iceCream().click();
    choose("you");
    expect(iceCream().checked).toBe(true);
    expect(iceCream().disabled).toBe(true);
  });

  it("can undo each settled transfer without changing receipt shares", async () => {
    await mount("[data-agent-demo]");
    const button = document.querySelector('[data-settle="you>maya"]');
    const originalAmount = document.querySelector("[data-split-amount]").textContent;
    button.click();
    const undo = document.querySelector('[data-settle="you>maya"]');
    expect(undo.textContent).toBe("Undo");
    expect(undo.getAttribute("aria-label")).toBe("Undo settlement from you to Maya");
    undo.click();
    expect(document.querySelector("[data-split-amount]").textContent).toBe(originalAmount);
    expect(document.querySelector('[data-settle="you>maya"]').textContent).toBe("Settle");
  });
});

describe("download architecture", () => {
  it.each([
    [undefined, "mac", "https://example.com/arm64.dmg", false],
    ["arm", "mac-arm64", "https://example.com/arm64.dmg", true],
    // dohc ships no Intel build, so an Intel Mac gets no preferred badge, while
    // the Apple silicon card still downloads the arm64 .dmg directly.
    ["x86", "mac", "https://example.com/arm64.dmg", false],
  ])(
    "marks only positively reported arm64 Macs as preferred while linking the arm64 .dmg (%s)",
    async (architecture, key, href, preferred) => {
      const navigate = vi.fn();
      vi.stubGlobal("location", { assign: navigate });
      vi.stubGlobal("navigator", {
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        platform: "MacIntel",
        maxTouchPoints: 0,
        userAgentData: { getHighEntropyValues: async () => ({ architecture }) },
      });
      await mount("#downloads");
      const card = document.querySelector(`[data-download-card="${key}"]`);
      expect(fetch).not.toHaveBeenCalled();
      expect(card.getAttribute("href")).toBe("#downloads");
      card.dispatchEvent(new Event("pointerenter"));
      card.dispatchEvent(new Event("focus"));
      expect(fetch).not.toHaveBeenCalled();
      card.click();
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(href));
      expect(fetch).toHaveBeenCalledOnce();
      expect(card.href).toBe(href);
      expect(card.classList.contains("is-preferred")).toBe(preferred);
      expect(Boolean(card.querySelector(".download-card-match"))).toBe(preferred);
    },
  );
});

it("resolves current release assets on first activation before navigating", async () => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  vi.mocked(fetch).mockImplementation(async () =>
    Response.json([
      {
        draft: false,
        prerelease: false,
        assets: [
          { name: "dohc-x64.exe", browser_download_url: "https://example.com/new-release.exe" },
        ],
      },
    ]),
  );
  await mount("#downloads");
  const card = document.querySelector('[data-download-card="windows-x64"]');
  expect(fetch).not.toHaveBeenCalled();
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  card.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(navigate).not.toHaveBeenCalled();
  await vi.waitFor(() =>
    expect(navigate).toHaveBeenCalledWith("https://example.com/new-release.exe"),
  );
  card.dispatchEvent(new Event("pointerenter"));
  card.dispatchEvent(new Event("focus"));
  expect(fetch).toHaveBeenCalledOnce();
});

it("keeps a usable releases link when fresh asset resolution fails", async () => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  vi.mocked(fetch).mockRejectedValue(new Error("offline"));
  await mount("#downloads");
  document.querySelector('[data-download-card="windows-x64"]').click();
  await vi.waitFor(() =>
    expect(navigate).toHaveBeenCalledWith("https://github.com/dohchq/dohc/releases"),
  );
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  expect(document.querySelector(".download-card-action").textContent.trim()).toBe("Download");
});

it.each([
  ["the repository is not public", () => new Response(null, { status: 404 })],
  ["nothing is published", () => Response.json([])],
])("says no build is published, without leaving the page, when %s", async (_case, answer) => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  vi.mocked(fetch).mockImplementation(async () => answer());
  await mount("#downloads");
  const card = document.querySelector('[data-download-card="windows-x64"]');
  card.click();
  await vi.waitFor(() =>
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      "No Windows build is published yet.",
    ),
  );
  expect(navigate).not.toHaveBeenCalled();
  expect(card.hasAttribute("data-unavailable")).toBe(true);
  expect(card.querySelector(".download-card-action").textContent.trim()).toBe("No build yet");
  expect(document.querySelector('[data-download-asset="linux-appimage"]').textContent).toBe(
    "No Linux AppImage yet",
  );
  expect(document.querySelector('[data-download-asset="linux-rpm"]').textContent).toBe(
    "No Linux .rpm yet",
  );
  expect(
    document.querySelector('[data-download-card="mac"] .download-card-action').textContent.trim(),
  ).toBe("No build yet");
  card.click();
  await vi.waitFor(() => expect(document.querySelectorAll('[role="status"]')).toHaveLength(1));
  expect(navigate).not.toHaveBeenCalled();
});

it("sends an unrecognized device to the platform list, not to GitHub", async () => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  vi.stubGlobal("navigator", {
    userAgent: "Mozilla/5.0 (iPhone)",
    platform: "iPhone",
    maxTouchPoints: 5,
  });
  await mount(".hero");
  const primary = document.querySelector("[data-download-primary]");
  await vi.waitFor(() => expect(primary.getAttribute("href")).toBe("#downloads"));
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  primary.dispatchEvent(click);
  expect(navigate).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("sends a Linux visitor to the platform list, since it can't tell .deb from .rpm", async () => {
  vi.stubGlobal("navigator", {
    userAgent: "Mozilla/5.0 (X11; Fedora; Linux x86_64)",
    platform: "Linux x86_64",
    maxTouchPoints: 0,
  });
  document.body.append(fixture.querySelector("#downloads").cloneNode(true));
  await mount(".hero");
  const primary = document.querySelector("[data-download-primary]");
  await vi.waitFor(() => expect(primary.getAttribute("href")).toBe("#downloads"));
  expect(primary.textContent.trim()).toBe("Download dohc");
  expect(document.querySelector(".is-preferred")).toBeNull();
});

it("shows progress for a slow download lookup and navigates only once after repeated activation", async () => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  let finish;
  vi.mocked(fetch).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount("#downloads");
  const card = document.querySelector('[data-download-card="windows-x64"]');
  const action = card.querySelector(".download-card-action");
  const original = action.textContent;
  card.click();
  expect(card.getAttribute("aria-busy")).toBe("true");
  expect(card.getAttribute("aria-disabled")).toBe("true");
  expect(action.textContent).toContain("Checking release");
  expect(document.querySelector('[role="status"]').textContent).toContain(
    "Checking the latest release",
  );
  card.click();
  document.querySelector('[data-download-card="linux-x64"]').click();
  await vi.advanceTimersByTimeAsync(1500);
  expect(navigate).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  finish(
    Response.json([
      {
        draft: false,
        prerelease: false,
        assets: [
          { name: "dohc-x64.exe", browser_download_url: "https://example.com/new-release.exe" },
        ],
      },
    ]),
  );
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(navigate).toHaveBeenCalledWith("https://example.com/new-release.exe");
  expect(card.hasAttribute("aria-busy")).toBe(false);
  expect(card.hasAttribute("aria-disabled")).toBe(false);
  expect(action.textContent).toBe(original);
  expect(document.querySelector('[role="status"]')).toBeNull();
});

it("downloads the arm64 .dmg directly for a Mac of unknown architecture once a Mac build exists", async () => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  vi.stubGlobal("navigator", {
    userAgent: "Macintosh; Intel Mac OS X",
    platform: "MacIntel",
    maxTouchPoints: 0,
  });
  await mount("#downloads");
  const card = document.querySelector('[data-download-card="mac"]');
  card.click();
  await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("https://example.com/arm64.dmg"));
  expect(fetch).toHaveBeenCalledOnce();
  expect(card.hasAttribute("aria-busy")).toBe(false);
});

it("leaves modified download activations to the browser, linked to the platforms until GitHub answers", async () => {
  const navigate = vi.fn();
  vi.stubGlobal("location", { assign: navigate });
  await mount("#downloads");
  const card = document.querySelector('[data-download-card="windows-x64"]');
  // Observe prevention before blocking jsdom's own unimplemented navigation.
  let prevented;
  card.addEventListener("click", (event) => {
    prevented = event.defaultPrevented;
    event.preventDefault();
  });
  expect(card.getAttribute("href")).toBe("#downloads");
  card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
  expect(prevented).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it("hands sync autoplay to keyboard input while its typing animation is active", async () => {
  await mount("#sync");
  const editor = document.querySelector('[data-sync-editor="a"]');
  const other = document.querySelector('[data-sync-editor="b"]');
  const initial = editor.value;
  intersections
    .find((io) => io.target.matches("[data-sync-demo]"))
    .callback([{ isIntersecting: true }]);
  await vi.advanceTimersByTimeAsync(1500);
  expect(editor.value.length).toBeGreaterThan(initial.length);
  expect(other.value).not.toBe(editor.value);
  editor.focus();
  editor.value += "X";
  const typed = editor.value;
  editor.dispatchEvent(new Event("input", { bubbles: true }));
  expect(editor.value).toBe(typed);
  expect(document.querySelector("[data-sync-hint]").textContent).toContain("your turn");
  await vi.advanceTimersByTimeAsync(12000);
  expect(editor.value).toBe(typed);
  expect(other.value).toBe(typed);
  expect(document.querySelector("[data-sync-toggle]").checked).toBe(true);
});

it.each(["pointerdown", "disconnect"])(
  "takes over partial connected copies without merging them (%s)",
  async (action) => {
    await mount("#sync");
    const editor = document.querySelector('[data-sync-editor="a"]');
    const other = document.querySelector('[data-sync-editor="b"]');
    const toggle = document.querySelector("[data-sync-toggle]");
    intersections
      .find((io) => io.target.matches("[data-sync-demo]"))
      .callback([{ isIntersecting: true }]);
    await vi.advanceTimersByTimeAsync(1500);
    const canonical = editor.value;
    expect(other.value).not.toBe(canonical);
    if (action === "pointerdown") other.dispatchEvent(new Event("pointerdown"));
    else {
      toggle.checked = false;
      toggle.dispatchEvent(new Event("change"));
    }
    expect(editor.value).toBe(canonical);
    expect(other.value).toBe(canonical);
    await vi.advanceTimersByTimeAsync(5000);
    expect(editor.value).toBe(canonical);
    expect(other.value).toBe(canonical);
  },
);

it("turns sync to the state whose word is clicked, and leaves it there", async () => {
  await mount("#sync");
  const toggle = document.querySelector("[data-sync-toggle]");
  const editor = document.querySelector('[data-sync-editor="a"]');
  const click = (side) => document.querySelector(`[data-sync-side="${side}"]`).click();
  intersections
    .find((io) => io.target.matches("[data-sync-demo]"))
    .callback([{ isIntersecting: true }]);
  await vi.advanceTimersByTimeAsync(100);
  const shown = editor.value;
  click("online");
  await vi.advanceTimersByTimeAsync(5000);
  expect(toggle.checked).toBe(true);
  expect(editor.value).toBe(shown);
  click("offline");
  expect(toggle.checked).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(document.querySelector("[data-sync-link-label]").textContent).toBe("no connection");
  click("offline");
  expect(toggle.checked).toBe(false);
  click("online");
  expect(toggle.checked).toBe(true);
});

it("preserves both completed offline edits when reconnecting", async () => {
  await mount("#sync");
  const editor = document.querySelector('[data-sync-editor="a"]');
  const other = document.querySelector('[data-sync-editor="b"]');
  const toggle = document.querySelector("[data-sync-toggle]");
  toggle.checked = false;
  toggle.dispatchEvent(new Event("change"));
  const initial = editor.value;
  editor.value += " Local edit.";
  editor.dispatchEvent(new Event("input"));
  other.value += " Phone edit.";
  other.dispatchEvent(new Event("input"));
  toggle.checked = true;
  toggle.dispatchEvent(new Event("change"));
  await vi.advanceTimersByTimeAsync(2000);
  expect(editor.value).toBe(`${initial} Local edit. Phone edit.`);
  expect(other.value).toBe(editor.value);
});

it("reconnects both offline autoplay edits without losing their text", async () => {
  await mount("#sync");
  const editor = document.querySelector('[data-sync-editor="a"]');
  const other = document.querySelector('[data-sync-editor="b"]');
  const initial = editor.value;
  intersections
    .find((io) => io.target.matches("[data-sync-demo]"))
    .callback([{ isIntersecting: true }]);
  await vi.advanceTimersByTimeAsync(12000);
  expect(editor.value).toBe(
    `${initial} Underline the bit about habits. Chapter 4 next week. Ask Dana if she has read it.`,
  );
  expect(other.value).toBe(editor.value);
  expect(document.querySelector("[data-sync-toggle]").checked).toBe(true);
});

it("settles a manual receive animation before disconnecting", async () => {
  await mount("#sync");
  const editor = document.querySelector('[data-sync-editor="a"]');
  const other = document.querySelector('[data-sync-editor="b"]');
  const toggle = document.querySelector("[data-sync-toggle]");
  editor.dispatchEvent(new Event("pointerdown"));
  editor.value += " A complete new sentence.";
  const intended = editor.value;
  editor.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(50);
  expect(other.value).not.toBe(intended);
  toggle.checked = false;
  toggle.dispatchEvent(new Event("change"));
  expect(editor.value).toBe(intended);
  expect(other.value).toBe(intended);
  toggle.checked = true;
  toggle.dispatchEvent(new Event("change"));
  await vi.advanceTimersByTimeAsync(2000);
  expect(editor.value).toBe(intended);
  expect(other.value).toBe(intended);
});

it("hands sync to the visitor when reduced motion is enabled during autoplay", async () => {
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  await mount("#sync");
  const editor = document.querySelector('[data-sync-editor="a"]');
  const other = document.querySelector('[data-sync-editor="b"]');
  intersections
    .find((io) => io.target.matches("[data-sync-demo]"))
    .callback([{ isIntersecting: true }]);
  await vi.advanceTimersByTimeAsync(1500);
  const canonical = editor.value;
  expect(other.value).not.toBe(canonical);
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  expect(editor.value).toBe(canonical);
  expect(other.value).toBe(canonical);
  await vi.advanceTimersByTimeAsync(12000);
  expect(editor.value).toBe(canonical);
  editor.value += " My own edit.";
  const intended = editor.value;
  editor.dispatchEvent(new Event("input"));
  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  await vi.advanceTimersByTimeAsync(12000);
  expect(editor.value).toBe(intended);
  expect(other.value).toBe(intended);
});

it("uses native file buttons and moves focus to the human selector after activation", async () => {
  await mount("[data-reader-showcase]");
  const agentSelector = document.querySelector('[data-reader-side="agent"]');
  agentSelector.focus();
  agentSelector.click();
  await vi.advanceTimersByTimeAsync(1000);
  const files = Array.from(document.querySelectorAll("[data-reader-pick]"));
  expect(document.querySelector(".reader-tree").getAttribute("role")).toBe("group");
  expect(document.querySelector('[role="tab"], [role="tabpanel"], [role="tablist"]')).toBeNull();
  expect(files.every((file) => file.tabIndex === 0)).toBe(true);
  const file = files.find((button) => button.dataset.readerPick === "drawing");
  file.focus();
  // Native Enter activation dispatches click; no custom key handler or roving tab index.
  file.click();
  expect(file.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(document.querySelector('[data-reader-side="human"]'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(document.querySelector("[data-reader-name]").textContent).toBe("Flow sketch");
  expect(document.querySelector('[data-reader-face="agent"]').getAttribute("aria-hidden")).toBe(
    "true",
  );
});

it("reads the current motion preference when changing reader content", async () => {
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  await mount("[data-reader-showcase]");
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  document.querySelector('[data-reader-pick="drawing"]').click();
  expect(document.querySelector("[data-reader-name]").textContent).toBe("Flow sketch");
  expect(document.querySelector("[data-reader-view]").classList.contains("is-swapping")).toBe(
    false,
  );
});

it("uses the graph owner visibility without creating another observer", async () => {
  const motion = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () => motion);
  document.body.innerHTML =
    '<div data-graph><div class="principles-graph-canvas"><svg class="principles-edges"></svg></div></div>';
  const { createGraphFlow } = await import("./graph-flow.js");
  const flow = createGraphFlow(document.querySelector("[data-graph]"));
  const layer = document.querySelector(".graph-flow");
  expect(intersections).toHaveLength(0);
  expect(layer.style.display).toBe("none");
  flow.setVisible(true);
  expect(layer.style.display).toBe("");
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  expect(layer.style.display).toBe("none");
  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  expect(layer.style.display).toBe("");
  flow.setVisible(false);
  expect(layer.style.display).toBe("none");
});

it("pauses reader autoplay for external selector focus while finishing the selected turn", async () => {
  document.body.append(fixture.querySelector("[data-reader-showcase]").cloneNode(true));
  const { createReaderFlip } = await import("./reader-flip.js");
  const showcase = document.querySelector("[data-reader-showcase]");
  const flip = createReaderFlip(showcase);
  intersections[0].callback([{ isIntersecting: true }]);
  const selector = showcase.querySelector('[data-reader-side="agent"]');
  const otherSelector = showcase.querySelector('[data-reader-side="human"]');
  selector.focus();
  selector.click();
  await vi.advanceTimersByTimeAsync(250);
  otherSelector.focus();
  await vi.advanceTimersByTimeAsync(750);
  expect(selector.getAttribute("aria-pressed")).toBe("true");
  const transform = showcase.querySelector("[data-readers]").style.transform;
  await vi.advanceTimersByTimeAsync(5000);
  expect(showcase.querySelector("[data-readers]").style.transform).toBe(transform);
  otherSelector.blur();
  await vi.advanceTimersByTimeAsync(3500);
  expect(showcase.querySelector('[data-reader-side="human"]').getAttribute("aria-pressed")).toBe(
    "true",
  );
  flip.destroy();
});

describe("Drive invite requests", () => {
  const join = async (email = "ada@example.com") => {
    await mount("#drive");
    const form = document.querySelector("[data-waitlist]");
    form.querySelector('input[name="email"]').value = email;
    form.querySelector('button[type="submit"]').focus();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    return form;
  };

  it("posts the email and source to Loops, copies them to the dohc webhook, and confirms", async () => {
    const outcomes = [];
    const onOutcome = (event) => outcomes.push(event.detail.outcome);
    document.addEventListener("dohc:waitlist-submitted", onOutcome);
    try {
      vi.mocked(fetch).mockImplementation(async () => Response.json({ success: true }));
      const form = await join();
      await vi.waitFor(() => expect(form.dataset.state).toBe("joined"));
      const [url, request] = vi.mocked(fetch).mock.calls[0];
      expect(url).toBe(form.action);
      expect(url).toMatch(/^https:\/\/app\.loops\.so\/api\/newsletter-form\//);
      expect(request.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
      expect(Object.fromEntries(new URLSearchParams(request.body))).toEqual({
        email: "ada@example.com",
        source: "Drive waitlist",
      });
      expect(document.querySelector("[data-waitlist-status]").textContent).toContain(
        "Request received",
      );
      expect(document.activeElement).toBe(document.querySelector("[data-waitlist-status]"));
      expect(outcomes).toEqual(["succeeded"]);
      const [copyUrl, copy] = vi.mocked(fetch).mock.calls[1];
      expect(copyUrl).toMatch(/^https:\/\/drive\.dohc\.computer\/sync\/hooks\/[\w-]+$/);
      expect(copy).toMatchObject({ method: "POST", body: request.body, keepalive: true });
      expect(copy.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener("dohc:waitlist-submitted", onOutcome);
    }
  });

  it.each([
    ["fails", () => Promise.reject(new TypeError("offline"))],
    ["never answers", () => new Promise(() => {})],
  ])("confirms the signup when the dohc copy %s", async (_, copy) => {
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).startsWith("https://drive.dohc.computer/")
        ? copy()
        : Response.json({ success: true }),
    );
    const form = await join();
    await vi.waitFor(() => expect(form.dataset.state).toBe("joined"));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-waitlist-status]").textContent).toContain(
      "Request received",
    );
  });

  it("leaves focus alone when the visitor moved on before the signup finished", async () => {
    let finish;
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const form = await join();
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    elsewhere.focus();
    finish(Response.json({ success: true }));
    await vi.waitFor(() => expect(form.dataset.state).toBe("joined"));
    expect(document.activeElement).toBe(elsewhere);
  });

  it("explains a rate limit and lets the visitor try again", async () => {
    const outcomes = [];
    const onOutcome = (event) => outcomes.push(event.detail.outcome);
    document.addEventListener("dohc:waitlist-submitted", onOutcome);
    try {
      vi.mocked(fetch).mockImplementation(async () => new Response("{}", { status: 429 }));
      const form = await join();
      await vi.waitFor(() => expect(form.dataset.state).toBe("error"));
      expect(document.querySelector("[data-waitlist-status]").textContent).toContain(
        "Too many requests",
      );
      const submit = form.querySelector('button[type="submit"]');
      expect(submit.hasAttribute("aria-disabled")).toBe(false);
      expect(submit.textContent).toBe("Request an invite");
      expect(outcomes).toEqual(["rate_limited"]);
    } finally {
      document.removeEventListener("dohc:waitlist-submitted", onOutcome);
    }
  });

  it("announces a pending request, blocks a second submission, and reports the failure", async () => {
    const outcomes = [];
    const onOutcome = (event) => outcomes.push(event.detail.outcome);
    document.addEventListener("dohc:waitlist-submitted", onOutcome);
    try {
      let fail;
      vi.mocked(fetch).mockImplementation(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      );
      const form = await join();
      const status = document.querySelector("[data-waitlist-status]");
      expect(status.textContent).toBe("Sending your request…");
      expect(form.querySelector('button[type="submit"]').getAttribute("aria-disabled")).toBe(
        "true",
      );
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(fetch).toHaveBeenCalledOnce();
      fail(new TypeError("offline"));
      await vi.waitFor(() => expect(form.dataset.state).toBe("error"));
      expect(status.textContent).toContain("Check your connection");
      expect(form.querySelector('button[type="submit"]').hasAttribute("aria-disabled")).toBe(false);
      expect(outcomes).toEqual(["failed"]);
    } finally {
      document.removeEventListener("dohc:waitlist-submitted", onOutcome);
    }
  });

  it.each([
    [
      "an accepted but unconfirmed response",
      () => Response.json({ success: true }, { status: 202 }),
    ],
    ["a success flag that is not true", () => Response.json({ success: "false" })],
    [
      "a Loops rejection",
      () => Response.json({ success: false, message: "Invalid email" }, { status: 400 }),
    ],
  ])("does not claim a signup for %s", async (_, respond) => {
    vi.mocked(fetch).mockImplementation(async () => respond());
    const form = await join();
    await vi.waitFor(() => expect(form.dataset.state).toBe("error"));
    expect(document.querySelector("[data-waitlist-status]").textContent).not.toContain(
      "Request received",
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
});
