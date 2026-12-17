import { describe, expect, it } from "vitest";
import { createServerRuns } from "./serverRuns";

describe("server automation recovery", () => {
  it("keeps release queued while the original account cannot send", async () => {
    let signedIn = false;
    const server = createServerRuns(async () =>
      signedIn
        ? {
            status: 200,
            body: { ok: true, errorMessage: null },
            asker: { account: "owner", current: () => true },
          }
        : null,
    );
    // Release must distinguish an unavailable account from a server without this copy.
    expect(await server.releaseRestore("ws", "release")).toBe(false);
    signedIn = true;
    expect(await server.releaseRestore("ws", "release")).toBe(true);
  });
});

it("shows the server's reason when it refuses to allow a step", async () => {
  const server = createServerRuns(async () => ({
    status: 400,
    body: { ok: false, error: "Add the secret HOOK in Settings, then allow this step." },
    asker: { account: "owner", current: () => true },
  }));
  await expect(
    server.allow("ws", { automationId: "a", definitionHash: "b", step: "http:0", seq: 1 }),
  ).rejects.toThrow("Add the secret HOOK in Settings, then allow this step.");
});
