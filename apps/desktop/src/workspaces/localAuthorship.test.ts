import { describe, expect, it } from "vitest";
import { deferred } from "../testing/deferred";
import { createLocalAuthorship } from "./localAuthorship";

function authorship() {
  const load = deferred<unknown>();
  let loads = 0;
  const local = createLocalAuthorship({
    installationId: () => "local:installation",
    loadCredentials: () => {
      loads += 1;
      return load.promise;
    },
  });
  return { local, load, loads: () => loads };
}

describe("local authorship", () => {
  it("reads a settled account when the request arrives, while a later load is still held", async () => {
    const { local, load, loads } = authorship();
    local.credentialsSettled("account-alice");
    const request = local.person();
    local.credentialsSettled("account-bob");
    load.resolve(undefined);
    await expect(request).resolves.toEqual({ kind: "human", humanId: "account-alice" });
    expect(local.personId()).toBe("account-bob");
    expect(loads()).toBe(0);
  });

  it("credits this installation when the first load cannot read the store, and loads again next time", async () => {
    const { local, load, loads } = authorship();
    load.resolve({ error: new Error("EACCES") });
    await expect(local.person()).resolves.toMatchObject({ humanId: "local:installation" });
    await local.settled();
    expect(loads()).toBe(2);
  });
});
