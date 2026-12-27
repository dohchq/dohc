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
  const importing = admit(scope("a", "owner", true), "import", 0);
  // Unarchiving a different Collection doesn't use the recovery stream.
  admit(scope("b", "owner", true), "restore", 0)();
  expect(() => admit(scope("b", "owner", true), "import", 0)).toThrow();
  expect(() => admit(scope("b", "owner", true), "export", 0)).toThrow();
  upload();
  importing();
  admit(scope("a", "owner", true), "import", 0)();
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

it("gives an invited person their own rate on each list, under the limits everyone shares", () => {
  const owner = { dataset: "a", participant: "owner", owner: "owner" };
  const visitor = { dataset: "a", participant: "visitor", owner: null };
  const invited = { dataset: "a", participant: "invited", owner: null, invited: true };
  type Admit = ReturnType<typeof createAppBackendAdmission>;
  const admitted = (
    admit: Admit,
    scope: Parameters<Admit>[0],
    nowMs: number,
    action = "invoke",
  ) => {
    for (let count = 0; ; count++) {
      try {
        admit(scope, action, nowMs)();
      } catch {
        return count;
      }
    }
  };
  for (const [scope, burst, perSecond] of [
    [owner, 600, 20],
    // Someone who owns the workspace keeps the owner's rate, however they reached the list.
    [{ ...owner, invited: true }, 600, 20],
    [invited, 60, 2],
    [visitor, 30, 0.5],
    [{ ...visitor, link: "link" }, 30, 0.5],
  ] as const) {
    const admit = createAppBackendAdmission();
    expect(admitted(admit, scope, 0), JSON.stringify(scope)).toBe(burst);
    expect(admitted(admit, scope, 10_000), JSON.stringify(scope)).toBe(perSecond * 10);
  }

  // Files come out of the same allowance as everything else, and another list has its own.
  const admit = createAppBackendAdmission();
  for (let i = 0; i < 20; i++)
    for (const action of ["invoke", "file", "upload"]) admit(invited, action, 0)();
  for (const action of ["invoke", "file", "upload"])
    expect(admitted(admit, invited, 0, action)).toBe(0);
  expect(admitted(admit, { ...invited, dataset: "b" }, 0)).toBe(60);

  // The list's limit, the server's limit and four at once still hold.
  const small = { capacity: 5, refillPerSecond: 1 };
  expect(admitted(createAppBackendAdmission({ dataset: small }), invited, 0)).toBe(5);
  expect(admitted(createAppBackendAdmission({ global: small }), invited, 0)).toBe(5);
  const busy = createAppBackendAdmission();
  const held = Array.from({ length: 4 }, () => busy(invited, "invoke", 0));
  expect(admitted(busy, invited, 0)).toBe(0);
  held[0]!();
  expect(admitted(busy, invited, 0)).toBe(56);
});
