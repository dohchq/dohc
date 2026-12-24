import { expect, it } from "vitest";
import { createLinkSessionSeal } from "./linkSessionSeal";

const seal = createLinkSessionSeal(Buffer.alloc(32, 5).toString("base64url"));
const session = {
  grantId: "grant-alpha",
  capabilityToken: Buffer.alloc(32, 1).toString("base64url"),
  expiresAtMs: 901_000,
  sealedBy: "process-a",
};

it("opens its own seal beside the binding it was made for, and no other", () => {
  const sealed = seal.seal("link:token", session);
  expect(seal.unseal("link:token", sealed)).toEqual(session);
  expect(seal.unseal("link:other", sealed)).toBeNull();
  expect(sealed).not.toContain(session.capabilityToken);
  expect(seal.seal("link:token", session)).not.toBe(sealed);
});
