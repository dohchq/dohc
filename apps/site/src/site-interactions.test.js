// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import html from "../index.html?raw";

const fixture = new DOMParser().parseFromString(html, "text/html");
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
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
