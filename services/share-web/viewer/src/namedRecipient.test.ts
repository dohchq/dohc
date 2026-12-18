import { afterEach, expect, it, vi } from "vitest";
import { LiveAuthorityUnavailableError } from "@dohc/ydoc-projection/named-live-browser-transport";
import { AccountSetupRequiredError, namedRequest, ShareAccessRemovedError } from "./namedRecipient";

afterEach(() => vi.unstubAllGlobals());

it("recognises the minimal unverified sign-in refusal", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ok: false, code: "EMAIL_NOT_VERIFIED" }, { status: 403 })),
  );
  await expect(
    namedRequest("/api/account/sign-in", new AbortController().signal, {}),
  ).rejects.toBeInstanceOf(AccountSetupRequiredError);
});

it.each([
  ["/api/account/sign-in", 401, { ok: false, code: "EMAIL_NOT_VERIFIED" }],
  ["/api/account/session", 403, { ok: false, code: "EMAIL_NOT_VERIFIED" }],
  ["/api/account/sign-in", 403, { ok: false, code: "OTHER_REFUSAL" }],
  ["/api/account/sign-in", 403, { ok: true, code: "EMAIL_NOT_VERIFIED" }],
  ["/api/account/sign-in", 403, { code: "EMAIL_NOT_VERIFIED" }],
  [
    "/api/account/sign-in",
    403,
    { ok: false, code: "EMAIL_NOT_VERIFIED", message: "upstream-secret" },
  ],
])("keeps other account refusals opaque (%s, %s, %j)", async (path, status, body) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(body, { status })),
  );
  await expect(namedRequest(path, new AbortController().signal, {})).rejects.toBeInstanceOf(
    LiveAuthorityUnavailableError,
  );
});

it("shows removal for the verified named recipient", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { ok: false, code: "share_access_removed", error: "The owner removed your access." },
        { status: 404 },
      ),
    ),
  );
  await expect(
    namedRequest("/api/live/named-documents", new AbortController().signal),
  ).rejects.toBeInstanceOf(ShareAccessRemovedError);
});

it.each(["/api/live/link-document", "/api/live/link-ticket", "/api/live/named-documents"])(
  "keeps an unverified refusal opaque on %s",
  async (path) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ok: false, error: "not found" }, { status: 404 })),
    );
    await expect(namedRequest(path, new AbortController().signal)).rejects.toThrow("Unavailable");
    await expect(namedRequest(path, new AbortController().signal)).rejects.toBeInstanceOf(
      LiveAuthorityUnavailableError,
    );
  },
);
