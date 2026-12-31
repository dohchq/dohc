// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import html from "../drive.html?raw";
import { fillPartials } from "../partials.ts";
import { startWaitlist } from "./waitlist.ts";

const fixture = new DOMParser().parseFromString(fillPartials(html), "text/html");
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  document.body.innerHTML = "";
});
afterEach(() => vi.unstubAllGlobals());

describe("Drive invites", () => {
  function collectOutcomes() {
    const outcomes = [];
    const onOutcome = (event) => outcomes.push(event.detail.outcome);
    document.addEventListener("dohc:waitlist-submitted", onOutcome);
    onTestFinished(() => document.removeEventListener("dohc:waitlist-submitted", onOutcome));
    return outcomes;
  }

  const join = async (email = "ada@example.com") => {
    document.body.append(fixture.querySelector("[data-waitlist]").cloneNode(true));
    const form = document.querySelector("[data-waitlist]");
    startWaitlist(form);
    form.querySelector('input[name="email"]').value = email;
    form.querySelector('button[type="submit"]').focus();
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    return form;
  };

  it("sends the waitlist address only to Loops and confirms the signup", async () => {
    const outcomes = collectOutcomes();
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
      "You're on the list",
    );
    expect(document.activeElement).toBe(document.querySelector("[data-waitlist-status]"));
    expect(outcomes).toEqual(["succeeded"]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("explains a rate limit and lets the visitor try again", async () => {
    const outcomes = collectOutcomes();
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
  });

  it("announces a pending request, blocks a second submission, and reports the failure", async () => {
    const outcomes = collectOutcomes();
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
    expect(form.querySelector('button[type="submit"]').getAttribute("aria-disabled")).toBe("true");
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(fetch).toHaveBeenCalledOnce();
    fail(new TypeError("offline"));
    await vi.waitFor(() => expect(form.dataset.state).toBe("error"));
    expect(status.textContent).toContain("Check your connection");
    expect(form.querySelector('button[type="submit"]').hasAttribute("aria-disabled")).toBe(false);
    expect(outcomes).toEqual(["failed"]);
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
      "You're on the list",
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
});
