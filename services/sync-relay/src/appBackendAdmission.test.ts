import { expect, it } from "vitest";
import { createAppBackendAdmission } from "./appBackendAdmission";
it("bounds datasets, global work, large bodies and participant-map churn", () => {
  const admit = createAppBackendAdmission({
    maxKeys: 1,
    maxUploads: 1,
    maxRecovery: 1,
    dataset: { capacity: 2, refillPerSecond: 1 },
    global: { capacity: 3, refillPerSecond: 1 },
  });
  const scope = (dataset: string, participant: string, owns = false) => ({
    dataset,
    participant,
    owner: owns ? "owner" : null,
  });
  admit(scope("a", "1"), "invoke", 0)();
  admit(scope("a", "2"), "invoke", 0)();
  expect(() => admit(scope("a", "3"), "invoke", 0)).toThrow();
  admit(scope("b", "4"), "invoke", 0)();
  expect(() => admit(scope("c", "5"), "invoke", 0)).toThrow();
  const upload = admit(scope("a", "owner", true), "upload", 0);
  expect(() => admit(scope("a", "helper", true), "upload", 0)).toThrow();
  const restore = admit(scope("a", "owner", true), "restore", 0);
  expect(() => admit(scope("b", "owner", true), "restore", 0)).toThrow();
  upload();
  restore();
  admit(scope("a", "owner", true), "restore", 0)();
  admit(scope("c", "5"), "invoke", 1000)();
  expect(() => createAppBackendAdmission({ maxPending: NaN })).toThrow();
  expect(() =>
    createAppBackendAdmission({ participant: { capacity: 1, refillPerSecond: Infinity } }),
  ).toThrow();
});

it("limits each owner's work by account, and says busy only when the server itself is full", () => {
  const admit = createAppBackendAdmission({ maxOrganizersPending: 10 });
  const owned = (owner: string, dataset: string) => ({ dataset, participant: dataset, owner });
  const refusal = (owner: string, dataset: string, action = "invoke") => {
    try {
      admit(owned(owner, dataset), action, 0)();
    } catch (error) {
      const { code, retryAfterSeconds } = error as { code: string; retryAfterSeconds?: number };
      return { code, retryAfterSeconds };
    }
  };
  const tooMany = { code: "link_read_rate_limited", retryAfterSeconds: 1 };
  // Two workspaces and an app of one account share its eight places.
  const a = Array.from({ length: 8 }, (_, i) => admit(owned("a", `a${i % 3}`), "invoke", 0));
  expect(refusal("a", "a4")).toEqual(tooMany);
  expect(refusal("b", "b1")).toBeUndefined();
  const b = [admit(owned("b", "b1"), "invoke", 0), admit(owned("b", "b1"), "invoke", 0)];
  expect(refusal("c", "c1")).toEqual({ code: "server_busy", retryAfterSeconds: undefined });
  for (const release of [...a, ...b]) release();
  expect(refusal("a", "a4")).toBeUndefined();

  for (const action of ["export", "upload"]) {
    const held = ["a", "b", "c", "d"].map((owner) => admit(owned(owner, owner), action, 0));
    expect(refusal("a", "another", action)).toEqual(tooMany);
    expect(refusal("e", "e", action)).toEqual({
      code: "server_busy",
      retryAfterSeconds: undefined,
    });
    for (const release of held) release();
    expect(refusal("e", "e", action)).toBeUndefined();
  }
});
