import { describe, expect, it } from "vitest";
import { createAccount } from "../server/account";
import {
  A,
  appServer,
  ACTION,
  answerLaunch,
  B,
  grantAnswer,
  HANDOFF,
  memberPage,
  memberVersion,
  page,
  signedIn,
  version,
} from "../server/testApps";
import {
  deferred,
  memoryStore,
  serveSessionEnd,
  testServer,
  type Answer,
} from "../server/testServer";
import { createScopedEnds, type ScopedEnds } from "../pages/pageLive";
import { createCacheRows } from "../server/cacheRows";
import { keptDisk } from "../server/testKeptDisk";
import { cacheScope, createReadCache, views, type ReadCache } from "../server/workspaceData";
import { appTeardown, createAppRunner, createWorkspaceApps } from "./appStore";

const app = { ...version(A, true), name: "signup" };
const still = new AbortController().signal;

function setup(
  options: {
    signIn?: ReturnType<typeof signedIn>;
    cache?: ReadCache;
    ends?: ScopedEnds;
  } = {},
) {
  const server = appServer();
  const signIn = options.signIn ?? signedIn(server);
  const runner = createAppRunner();
  const apps = createWorkspaceApps({
    signIn,
    workspaceId: "ws-1",
    runner,
    fetch: server.fetch,
    cache: options.cache ?? createReadCache(),
    ends: options.ends ?? createScopedEnds(),
  });
  return { server, signIn, runner, apps };
}

async function running(opened = app) {
  const context = setup();
  answerLaunch(context.server);
  expect(await context.apps.open(opened, still)).toBe(true);
  expect(context.runner.state()).toMatchObject({
    publicationId: A,
    action: ACTION,
    handoff: HANDOFF,
  });
  return context;
}

/** Holds the grant until the test answers it. */
function holdGrant(server: ReturnType<typeof testServer>) {
  const held = deferred<Answer>();
  server.on("POST", "/sync/ws-1/ops/appLaunch", () => held.promise, grantAnswer);
  server.on("POST", "/api/apps/phone-launch", {
    status: 200,
    body: { action: ACTION, handoff: HANDOFF },
  });
  return () => held.resolve(grantAnswer);
}

describe("a launch", () => {
  it("remounts for each launch, and a superseded launch never shows", async () => {
    const { server, runner, apps } = setup();
    const release = holdGrant(server);
    const first = apps.open(app, still);
    expect(await apps.open(app, still)).toBe(true);
    const key = runner.state()!.key;
    release();
    expect(await first).toBe(false);
    expect(runner.state()!.key).toBe(key);
    expect(await apps.open(app, still)).toBe(true);
    expect(runner.state()!.key).not.toBe(key);
  });

  it("never shows once the review is left, the store stops, the phone signs out or the workspace changes", async () => {
    for (const end of ["review left", "store stopped", "sign-out", "workspace changed"] as const) {
      const { server, runner, apps } = setup();
      const release = holdGrant(server);
      const leaving = new AbortController();
      const launch = apps.open(app, leaving.signal);
      if (end === "review left") leaving.abort();
      else if (end === "store stopped") apps.stop();
      else if (end === "sign-out") runner.end();
      else appTeardown(runner).open("ws-2");
      release();
      expect(await launch.catch(() => false), end).toBe(false);
      expect(runner.state(), end).toBeNull();
    }
  });

  it("remembers an app whose web process died until the next launch", async () => {
    const { server, runner, apps } = await running();
    runner.stop();
    expect(runner.state()).toBeNull();
    expect(runner.stopped()).toMatchObject({ publicationId: A, workspaceId: "ws-1" });
    answerLaunch(server);
    expect(await apps.open(app, still)).toBe(true);
    expect(runner.stopped()).toBeNull();
    runner.stop();
    runner.end((scope) => scope.workspaceId !== "ws-1");
    expect(runner.stopped()).not.toBeNull();
    // The runner's screen leaving keeps it (AppRunner.tsx).
    const kept = runner.stopped();
    runner.end((scope) => scope !== kept);
    expect(runner.stopped()).toBe(kept);
    runner.end();
    expect(runner.stopped()).toBeNull();
  });
});

describe("teardown", () => {
  it("ends the app before Sign out's delete, and at a 401", async () => {
    for (const end of ["sign-out", "401"] as const) {
      const server = appServer();
      serveSessionEnd(server);
      const stored = { origin: server.origin, token: "tok", userId: "u-1", email: "a@example.com" };
      const runner = createAppRunner();
      const teardown = appTeardown(runner);
      let atDelete: unknown = "not run";
      const account = createAccount({
        store: memoryStore(stored).store,
        fetch: server.fetch,
        onSignOut: teardown.signOut(async (leave) => {
          atDelete = runner.state();
          await leave();
        }),
      });
      teardown.follow(account);
      await account.restore();
      const state = account.state();
      if (state.status !== "signed-in") throw Error("not signed in");
      const apps = createWorkspaceApps({
        signIn: state.signIn,
        workspaceId: "ws-1",
        runner,
        fetch: server.fetch,
        cache: createReadCache(),
        ends: createScopedEnds(),
      });
      answerLaunch(server);
      expect(await apps.open(app, still)).toBe(true);
      if (end === "sign-out") {
        await account.signOut();
        expect(atDelete).toBeNull();
      } else {
        server.on("POST", "/sync/ws-1/ops/apps", { status: 401 });
        await apps.refresh();
      }
      expect(account.state().status, end).toBe("signed-out");
      expect(runner.state(), end).toBeNull();
    }
  });

  it("ends the app before Revoke is sent", async () => {
    const { server, runner, apps } = await running();
    let atRevoke: unknown = "unsent";
    server.on("POST", "/sync/ws-1/ops/appRevoke", () => {
      atRevoke = runner.state();
      return { status: 200, body: { ok: true, result: { revoked: true } } };
    });
    server.on("POST", "/sync/ws-1/ops/apps", page([version(A)]));
    await apps.revoke(version(A));
    expect(atRevoke).toBeNull();
    expect(apps.state().apps).toEqual([version(A)]);
  });

  it("revokes every approved version of the person's own app a fresh catalog lists, and only the Member app asked", async () => {
    const C = "c".repeat(64);
    const D = "d".repeat(64);
    const E = "e".repeat(64);
    const listed = (eApproved: boolean) =>
      page([
        version(A, false, "events/signup", "owner"),
        version(B, true),
        version(E, eApproved, "events/signup", "workspace"),
        version(C, true, "trip"),
      ]);
    const revoked = async (app: ReturnType<typeof version>, ...answers: Answer[]) => {
      const { server, apps } = setup();
      server.on("POST", "/sync/ws-1/ops/apps", listed(false), listed(true));
      server.on(
        "POST",
        "/sync/ws-1/ops/memberApps",
        memberPage([memberVersion(D, "current", true)]),
      );
      await apps.refresh();
      server.on("POST", "/sync/ws-1/ops/appRevoke", ...answers);
      const outcome = await apps.revoke(app).then(
        () => "revoked",
        () => "failed",
      );
      const paths = server.calls.map((call) => call.path.split("/").at(-1));
      return {
        outcome,
        sent: server.calls
          .filter((call) => call.path.endsWith("/appRevoke"))
          .map((call) => (call.body as { publicationId: string }).publicationId),
        readAfter: paths.lastIndexOf("apps") > paths.lastIndexOf("appRevoke"),
      };
    };
    const done: Answer = { status: 200, body: { ok: true, result: { revoked: true } } };
    const owned = version(A, false, "events/signup", "owner");
    expect(await revoked(owned, done)).toEqual({
      outcome: "revoked",
      sent: [A, B, E],
      readAfter: true,
    });
    expect((await revoked(version(B), done)).sent).toEqual([B, E]);
    expect((await revoked(version(C, false, "events/signup"), done)).sent).toEqual([C, B, E]);
    const member = await revoked(memberVersion(D, "current", true), done);
    expect(member.sent).toEqual([D]);
    expect(member.readAfter).toBe(true);
    const unread = setup();
    unread.server.on("POST", "/sync/ws-1/ops/apps", { status: 503 });
    unread.server.on("POST", "/sync/ws-1/ops/appRevoke", done);
    await expect(unread.apps.revoke(owned)).rejects.toThrow();
    expect(unread.server.paths()).toContain("POST /sync/ws-1/ops/appRevoke");
    expect(await revoked(owned, done, { status: 503 })).toEqual({
      outcome: "failed",
      sent: [A, B],
      readAfter: true,
    });
  });

  it("ends the app only when a complete catalog no longer lists it approved", async () => {
    const cases: [string, Answer[], boolean][] = [
      ["withdrawn", [page([version(B, true, "trip")])], true],
      ["revoked elsewhere", [page([version(A)])], true],
      [
        "a link version beside a newer one",
        [page([version(B, false, "events/signup", "owner")])],
        true,
      ],
      ["revoked beside a newer version", [page([version(A), version(B, true)])], true],
      ["still approved", [page([version(A, true)])], false],
      ["a failed read", [{ status: 503 }], false],
      ["an incomplete read", [page([version(B)], B)], false],
    ];
    for (const [name, answers, ends] of cases) {
      const { server, runner, apps } = await running();
      server.on("POST", "/sync/ws-1/ops/apps", ...answers);
      await apps.refresh();
      expect(runner.state() === null, name).toBe(ends);
    }
  });

  it("keeps a replaced running owner app open past thirty minutes while a newer owner version replaces it", async () => {
    const owned = { ...version(A, true, "events/signup", "owner"), name: "signup" };
    const { server, runner, apps } = await running(owned);
    const originalNow = Date.now;
    const base = originalNow();
    try {
      Date.now = () => base + 45 * 60_000;
      server.on("POST", "/sync/ws-1/ops/apps", page([version(B, true, "events/signup", "owner")]));
      await apps.refresh();
      expect(runner.state()?.publicationId).toBe(A);
    } finally {
      Date.now = originalNow;
    }
  });

  it("keeps another workspace's app when this workspace's store stops", async () => {
    const { runner, signIn, server } = await running();
    createWorkspaceApps({
      signIn,
      workspaceId: "ws-2",
      runner,
      fetch: server.fetch,
      cache: createReadCache(),
      ends: createScopedEnds(),
    }).stop();
    expect(runner.state()).not.toBeNull();
  });
});

describe("the catalog", () => {
  it("lands only the latest read, and nothing once its sign-in has ended", async () => {
    const server = appServer();
    let current = true;
    const { apps } = setup({ signIn: signedIn(server, () => current) });
    const held = deferred<Answer>();
    server.on("POST", "/sync/ws-1/ops/apps", () => held.promise, page([version(B)]));
    const first = apps.refresh();
    await apps.refresh();
    held.resolve(page([version(A, true)]));
    await first;
    expect(apps.state().apps).toEqual([version(B)]);
    current = false;
    server.on("POST", "/sync/ws-1/ops/apps", page([version(A, true)]));
    await apps.refresh();
    expect(apps.state().apps).toEqual([version(B)]);
  });

  it("empties at a 404 for the workspace, and a read on its way neither shows nor saves", async () => {
    const cache = createReadCache();
    const ends = createScopedEnds();
    const { server, signIn, apps } = setup({ cache, ends });
    const late = deferred<Answer>();
    server.on("POST", "/sync/ws-1/ops/apps", page([version(A)]), () => late.promise);
    await apps.refresh();
    const reading = apps.refresh();
    cache.drop(cacheScope(signIn, "ws-1"));
    appTeardown(ends).hide("ws-1");
    expect(apps.state()).toEqual({
      apps: null,
      unsent: [],
      problem: null,
      failures: 0,
      serverReads: 0,
    });
    late.resolve(page([version(B)]));
    await reading;
    expect(apps.state().apps).toBeNull();
    expect(cache.get(cacheScope(signIn, "ws-1"), "apps")).toBeUndefined();
  });

  it("shows nothing from a cache.db catalog saved in an older shape, and reads the server's", async () => {
    const disk = keptDisk();
    const before = createCacheRows(disk.cache.launch());
    const server = appServer();
    // As a build before Member apps saved its catalog: no `audience`, no `member`.
    const { audience: _audience, member: _member, ...older } = version(A, true);
    createReadCache(before).set(cacheScope(signedIn(server), "ws-1"), {
      view: views.apps,
      value: [older],
      cursor: null,
      stale: false,
    });
    await before.flush();

    const cache = createReadCache(createCacheRows(disk.cache.launch()));
    const { apps } = setup({ cache, signIn: signedIn(server) });
    await cache.restore(cacheScope(signedIn(server), "ws-1"));
    expect(apps.state().apps).toBeNull();
    server.on("POST", "/sync/ws-1/ops/apps", page([version(A, true)]));
    await apps.refresh();
    expect(apps.state().apps).toEqual([version(A, true)]);
  });

  it("approves an app and shows it approved, and a changed one refuses", async () => {
    const { server, apps } = setup();
    server.on("POST", "/sync/ws-1/ops/appApprove", {
      status: 200,
      body: {
        ok: true,
        result: { approvalId: "f".repeat(32), authorityRevision: 1, approvedAtMs: 1 },
      },
    });
    server.on("POST", "/sync/ws-1/ops/apps", page([version(A, true)]));
    await apps.approve(version(A));
    expect(apps.state().apps?.[0]?.approved).toBe(true);
    expect(server.calls.find((call) => call.path.endsWith("appApprove"))?.body).toEqual({
      publicationId: A,
      authorityRevision: 1,
    });
    server.on("POST", "/sync/ws-1/ops/appApprove", {
      status: 409,
      body: { ok: false, error: "This app changed. Review it again.", code: "conflict" },
    });
    await expect(apps.approve({ publicationId: A, authorityRevision: 2 })).rejects.toMatchObject({
      code: "conflict",
    });
  });
});
