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
