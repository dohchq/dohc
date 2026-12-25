import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ACCOUNT_JS } from "./assets";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUv";

// Run the sign-up page script against a minimal page and return the headers of the sign-up request.
async function signUpHeaders(next: string, stored: string | null, storageThrows = false) {
  let submit: ((event: { preventDefault(): void }) => Promise<void>) | null = null;
  const input = (value: string) => ({ value });
  const elements: Record<string, unknown> = {
    form: {
      querySelector: () => ({ disabled: false }),
      addEventListener: (_: string, handler: typeof submit) => {
        submit = handler;
      },
    },
    name: input("Ada"),
    email: input("ada@example.test"),
    password: input("correct horse battery staple"),
    status: { className: "", textContent: "" },
  };
  const requests: { path: string; headers: Record<string, string> }[] = [];
  runInNewContext(ACCOUNT_JS, {
    document: {
      body: { dataset: { page: "sign-up", next } },
      getElementById: (id: string) => elements[id] ?? null,
      // No fields to fit with a Show button: this test reads the sign-up request only.
      querySelectorAll: () => [],
    },
    location: { host: "server.example.test", assign: () => {} },
    sessionStorage: {
      getItem: (key: string) => {
        if (storageThrows) throw new Error("blocked");
        return key === "dohc.join.token" ? stored : null;
      },
    },
    fetch: async (path: string, init: { headers: Record<string, string> }) => {
      requests.push({ path, headers: init.headers });
      return { ok: true, json: async () => ({}) };
    },
    AbortSignal,
    crypto,
    encodeURIComponent,
  });
  await submit!({ preventDefault() {} });
  expect(requests.map(({ path }) => path)).toEqual(["/api/auth/sign-up/email"]);
  return requests[0]!.headers;
}

describe("sign-up page", () => {
  it("sends the invite link token when the person came from the join page", async () => {
    expect(await signUpHeaders("/join", TOKEN)).toEqual({
      "content-type": "application/json",
      "x-dohc-invite-link": TOKEN,
    });
  });
});

// Send the emailed-link form, have the server refuse it for asking too often, and return what the page says.
async function refusedEmail(retryAfter: string | null, status = 429) {
  let submit: ((event: { preventDefault(): void }) => Promise<void>) | null = null;
  const shown = { className: "", textContent: "" };
  const elements: Record<string, unknown> = {
    "magic-form": {
      querySelector: () => ({ disabled: false }),
      addEventListener: (_: string, handler: typeof submit) => {
        submit = handler;
      },
    },
    "magic-email": { value: "ada@example.test" },
    status: shown,
  };
  runInNewContext(ACCOUNT_JS, {
    document: {
      body: { dataset: {} },
      getElementById: (id: string) => elements[id] ?? null,
      querySelectorAll: () => [],
    },
    location: { host: "server.example.test", assign: () => {} },
    fetch: async () =>
      Response.json(
        { message: "Too many requests. Please try again later." },
        { status, headers: retryAfter === null ? {} : { "X-Retry-After": retryAfter } },
      ),
    AbortSignal,
  });
  await submit!({ preventDefault() {} });
  expect(shown.className).toBe("status error");
  return shown.textContent;
}

describe("asking too often", () => {
  it.each([
    ["1", "1 minute"],
    ["60", "1 minute"],
    ["61", "2 minutes"],
    ["3540", "59 minutes"],
    ["3541", "1 hour"],
    ["3600", "1 hour"],
  ])("turns %s seconds into %s", async (seconds, wait) => {
    expect(await refusedEmail(seconds)).toBe(`Too many tries. Try again in ${wait}.`);
  });

  it.each([null, "", "0", "-5", "soon", "3601", "Infinity"])(
    "keeps the server's message when the wait is %j",
    async (seconds) => {
      expect(await refusedEmail(seconds)).toBe("Too many requests. Please try again later.");
    },
  );

  it("leaves other refusals alone", async () => {
    expect(await refusedEmail("60", 400)).toBe("Too many requests. Please try again later.");
  });
});
