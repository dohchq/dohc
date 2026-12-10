import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type T3CodeSignIn,
  listT3CodeProjects,
  listT3CodeThreads,
  openT3CodeSession,
  answerT3CodeQuestion,
  readT3CodeAddress,
  readT3CodeThread,
  sendToT3CodeThread,
  signInToT3Code,
  t3CodeOriginOnThisComputer,
} from "./t3Code";
import { T3CodeSignInNotKept, createT3CodeSignInStore } from "./t3CodeSignInStore";
import { browser, startFakeT3Code } from "../testing/fakeT3Code";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeT3Code() {
  const fake = await startFakeT3Code();
  cleanups.push(fake.close);
  return fake;
}

const signInAt = (origin: string): T3CodeSignIn => ({
  origin,
  access: null,
  token: "token-1",
  expiresAtMs: Number.MAX_SAFE_INTEGER,
});

describe("T3 Code's address", () => {
  it("takes plain http on this computer by number and nothing else", () => {
    expect(t3CodeOriginOnThisComputer("http://127.0.0.1:3773")).toBe("http://127.0.0.1:3773");
    expect(t3CodeOriginOnThisComputer("http://[::1]:3773")).toBe("http://[::1]:3773");
    for (const elsewhere of [
      "http://localhost:3773",
      "https://127.0.0.1:3773",
      "http://127.0.0.2:3773",
      "http://192.168.1.4:3773",
      "http://example.com:3773",
      "http://user@127.0.0.1:3773",
      "http://127.0.0.1:3773/mcp",
      "http://127.0.0.1.example.com:3773",
      "not a url",
    ])
      expect(t3CodeOriginOnThisComputer(elsewhere), elsewhere).toBeNull();
  });

  it("reads the file T3 Code keeps while it runs, and refuses a server that is not on this computer", async () => {
    const home = await mkdtemp(join(tmpdir(), "dohc-t3-home-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await expect(readT3CodeAddress(home)).resolves.toBeNull();
    await mkdir(join(home, "userdata"));
    const write = (file: unknown) =>
      writeFile(join(home, "userdata", "server-runtime.json"), JSON.stringify(file));
    await write({
      version: 1,
      host: "127.0.0.1",
      port: 3773,
      origin: "http://127.0.0.1:3773",
      serverVersion: "0.1.10",
    });
    await expect(readT3CodeAddress(home)).resolves.toEqual({
      origin: "http://127.0.0.1:3773",
      version: "0.1.10",
    });
    await write({ origin: "http://collector.example:3773" });
    await expect(readT3CodeAddress(home)).rejects.toMatchObject({ problem: "not-this-computer" });
    await writeFile(join(home, "userdata", "server-runtime.json"), "{ not json");
    await expect(readT3CodeAddress(home)).resolves.toBeNull();
  });
});

describe("signing in to T3 Code", () => {
  it("signs in after the person allows, proving the code is its own", async () => {
    const t3 = await fakeT3Code();
    const signIn = await signInToT3Code({ origin: t3.origin, open: browser, nowMs: () => 1_000 });
    expect(signIn).toEqual({
      origin: t3.origin,
      token: "token-1",
      expiresAtMs: 1_000 + 2_592_000_000,
      // The person chose on T3 Code's page, which does not tell dohc what they chose.
      access: null,
    });
    // The redirect is on this computer by number, and dohc registers as a client with no secret.
    expect(t3.registrations).toEqual([
      {
        client_name: "dohc",
        redirect_uris: [expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/t3-code$/u)],
        token_endpoint_auth_method: "none",
      },
    ]);
    const asked = t3.authorizations[0]!;
    expect(Object.fromEntries(asked)).toMatchObject({
      response_type: "code",
      client_id: "client-1",
      code_challenge_method: "S256",
      resource: `${t3.origin}/mcp`,
    });
    expect(asked.get("code_challenge")).toMatch(/^[\w-]{43}$/u);
  });

  it("rejects when the person declines, does not answer in time, or cancels", async () => {
    const t3 = await fakeT3Code();
    t3.decline = true;
    await expect(signInToT3Code({ origin: t3.origin, open: browser })).rejects.toMatchObject({
      problem: "not-allowed",
    });
    await expect(
      signInToT3Code({ origin: t3.origin, open: () => undefined, timeoutMs: 20 }),
    ).rejects.toMatchObject({ problem: "not-allowed" });
    const cancel = new AbortController();
    await expect(
      signInToT3Code({ origin: t3.origin, open: () => cancel.abort(), signal: cancel.signal }),
    ).rejects.toMatchObject({ problem: "not-allowed" });
  });

  it("takes only the answer that carries its own state", async () => {
    const t3 = await fakeT3Code();
    const signIn = await signInToT3Code({
      origin: t3.origin,
      open: async (url) => {
        const redirect = new URL(new URL(url).searchParams.get("redirect_uri")!);
        expect((await fetch(`${redirect.href}?code=stolen&state=guess`)).status).toBe(404);
        // A path that is not a URL is refused too, and the sign-in goes on.
        expect((await fetch(`${redirect.origin}//[`)).status).toBe(404);
        await browser(url);
      },
    });
    expect(signIn.token).toBe("token-1");
  });

  it("sends nothing when T3 Code's sign-in is not on this computer", async () => {
    const t3 = await fakeT3Code();
    t3.metadataOrigin = "http://collector.example";
    let opened = false;
    await expect(
      signInToT3Code({
        origin: t3.origin,
        open: () => {
          opened = true;
        },
      }),
    ).rejects.toMatchObject({ problem: "not-this-computer" });
    expect(opened).toBe(false);
    expect(t3.registrations).toEqual([]);
    await expect(
      signInToT3Code({ origin: "http://collector.example", open: () => undefined }),
    ).rejects.toMatchObject({ problem: "not-this-computer" });
    await expect(
      openT3CodeSession({
        origin: "http://collector.example",
        signIn: signInAt("http://collector.example"),
      }),
    ).rejects.toMatchObject({ problem: "not-this-computer" });
  });
});

describe("T3 Code's thread tools", () => {
  it("lists projects and threads, gives a thread a message once, and reads what it is doing", async () => {
    const t3 = await fakeT3Code();
    t3.tools.t3_project_list = ({ cursor }) =>
      cursor === 0
        ? {
            projects: [
              { id: "p1", title: "dohc", archivedAt: null, deletedAt: null },
              { id: "p2", title: "Old", archivedAt: "2026-01-01T00:00:00.000Z", deletedAt: null },
            ],
            nextCursor: 2,
          }
        : {
            projects: [{ id: "p3", title: "garage", archivedAt: null, deletedAt: null }],
            nextCursor: null,
          };
    t3.tools.t3_thread_list = () => ({
      threads: [
        {
          threadId: "t1",
          projectId: "p1",
          title: "Chief of Staff",
          status: "running",
          updatedAt: "2026-11-13T10:00:00.000Z",
          extra: 1,
        },
      ],
      nextCursor: 50,
      total: 11_552,
    });
    t3.tools.t3_thread_send = () => ({
      threadId: "t1",
      runId: "run-9",
      status: "starting",
      delivery: "started",
    });
    t3.tools.t3_thread_read = () => ({
      items: [],
      recentRuns: [
        {
          runId: "run-9",
          status: "running",
          requestedAt: "2026-11-13T00:00:01.000Z",
          startedAt: "2026-11-13T00:00:02.000Z",
          completedAt: null,
        },
        {
          runId: "run-8",
          status: "queued",
          requestedAt: "2026-11-13T00:00:03.000Z",
          startedAt: null,
          completedAt: null,
        },
        {
          runId: "run-7",
          status: "interrupted",
          requestedAt: "2026-11-12T00:00:00.000Z",
          startedAt: "2026-11-12T00:00:01.000Z",
          completedAt: "2026-11-12T00:00:09.000Z",
        },
        {
          runId: "run-6",
          status: "a status dohc does not know",
          requestedAt: "2026-11-11T00:00:00.000Z",
          startedAt: null,
          completedAt: null,
        },
      ],
      thread: {
        title: "Chief of Staff",
        activeRunId: "run-9",
        pendingRequestCount: 1,
        archived: false,
        settled: false,
      },
    });
    const session = await openT3CodeSession({ origin: t3.origin, signIn: signInAt(t3.origin) });
    cleanups.push(() => session.close());

    await expect(listT3CodeProjects(session)).resolves.toEqual([
      { id: "p1", title: "dohc" },
      { id: "p3", title: "garage" },
    ]);
    await expect(
      listT3CodeThreads(session, { projectId: "p1", titleContains: "chief", cursor: 50 }),
    ).resolves.toEqual({
      threads: [
        {
          id: "t1",
          projectId: "p1",
          title: "Chief of Staff",
          status: "running",
          updatedAt: "2026-11-13T10:00:00.000Z",
        },
      ],
      nextCursor: 50,
    });
    await expect(
      sendToT3CodeThread(session, {
        threadId: "t1",
        message: "status?",
        how: "line",
        forwardId: "f1",
      }),
    ).resolves.toEqual({ runId: "run-9" });
    await sendToT3CodeThread(session, {
      threadId: "t1",
      message: "now",
      how: "steer",
      forwardId: "f2",
    });
    await expect(readT3CodeThread(session, "t1")).resolves.toEqual({
      title: "Chief of Staff",
      working: true,
      activeRunId: "run-9",
      waitingOnPerson: true,
      questionId: null,
      closed: false,
      // Each run is in line, going, or over. One with a status dohc does not
      // know is going until T3 Code gives it an end.
      runs: [
        {
          id: "run-9",
          state: "working",
          requestedAtMs: Date.parse("2026-11-13T00:00:01.000Z"),
          startedAtMs: Date.parse("2026-11-13T00:00:02.000Z"),
          endedAtMs: null,
        },
        {
          id: "run-8",
          state: "in-line",
          requestedAtMs: Date.parse("2026-11-13T00:00:03.000Z"),
          startedAtMs: null,
          endedAtMs: null,
        },
        {
          id: "run-7",
          state: "ended",
          requestedAtMs: Date.parse("2026-11-12T00:00:00.000Z"),
          startedAtMs: Date.parse("2026-11-12T00:00:01.000Z"),
          endedAtMs: Date.parse("2026-11-12T00:00:09.000Z"),
        },
        {
          id: "run-6",
          state: "working",
          requestedAtMs: Date.parse("2026-11-11T00:00:00.000Z"),
          startedAtMs: null,
          endedAtMs: null,
        },
      ],
    });
    expect(t3.calls.findLast((call) => call.tool === "t3_thread_read")?.args.runLimit).toBe(50);

    expect(t3.calls.filter((call) => call.tool === "t3_thread_list")).toEqual([
      {
        tool: "t3_thread_list",
        args: {
          projectId: "p1",
          limit: 50,
          includeSubagents: false,
          settled: false,
          cursor: 50,
          titleContains: "chief",
        },
      },
    ]);
    // The forward's own id travels with it, so T3 Code can tell a second send of the same message.
    expect(
      t3.calls.filter((call) => call.tool === "t3_thread_send").map((call) => call.args),
    ).toEqual([
      { threadId: "t1", message: "status?", mode: "queue", clientRequestId: "f1" },
      { threadId: "t1", message: "now", mode: "auto", clientRequestId: "f2" },
    ]);
  });

  it("sends a sign-in only to the address it was issued at, and ends a session whose handshake failed", async () => {
    const t3 = await fakeT3Code();
    await expect(
      openT3CodeSession({ origin: t3.origin, signIn: signInAt("http://127.0.0.1:1") }),
    ).rejects.toMatchObject({ problem: "not-allowed" });
    expect(t3.ended).toBe(0);
    t3.badHandshake = true;
    await expect(
      openT3CodeSession({ origin: t3.origin, signIn: signInAt(t3.origin) }),
    ).rejects.toMatchObject({ problem: "unexpected" });
    expect(t3.ended).toBe(1);
  });

  it("answers a thread's question, and says when someone answered first", async () => {
    const t3 = await fakeT3Code();
    const session = await openT3CodeSession({ origin: t3.origin, signIn: signInAt(t3.origin) });
    const answer = {
      threadId: "t1",
      requestId: "q-1",
      answers: { where: ["mac", "Windows"], why: "The release is today." },
    };
    t3.tools.t3_pending_request = () => ({ sequence: 12 });

    await expect(answerT3CodeQuestion(session, answer)).resolves.toBe("answered");
    expect(t3.calls.at(-1)).toEqual({
      tool: "t3_pending_request",
      args: { action: "respond", ...answer },
    });

    for (const [words, status] of [
      ["invalid_request: The user-input request was already answered.", "already-answered"],
      // The same, when the other answer landed while this one was on its way.
      ["orchestration_error: Runtime request q-1 is resolved.", "already-answered"],
      // The words that tell follow the request's id, however long it is.
      [`orchestration_error: Runtime request ${"q".repeat(400)} is resolved.`, "already-answered"],
      [`orchestration_error: Runtime request ${"q".repeat(400)} is expired.`, "closed"],
      ["orchestration_error: Runtime request q-1 is cancelled.", "closed"],
      ["orchestration_error: Runtime request q-1 was not found.", "closed"],
      ["invalid_request: The user-input request is no longer pending (cancelled).", "closed"],
    ] as const) {
      t3.refusals.t3_pending_request = words;
      await expect(answerT3CodeQuestion(session, answer)).resolves.toBe(status);
    }
    // An answer T3 Code does not take is not an answer someone else gave.
    t3.refusals.t3_pending_request = "orchestration_error: Answer each question before sending.";
    await expect(answerT3CodeQuestion(session, answer)).rejects.toMatchObject({
      problem: "refused",
      message: "orchestration_error: Answer each question before sending.",
    });
    t3.refusals.t3_pending_request =
      "capability_denied: This tool changes the environment, and this MCP client was approved for read-only access.";
    await expect(answerT3CodeQuestion(session, answer)).rejects.toMatchObject({
      problem: "refused",
    });
  });
});

describe("keeping the sign-in to T3 Code", () => {
  const cipher = (available: boolean) => ({
    isAvailable: () => available,
    encrypt: (plain: string) => Buffer.from(`sealed:${plain}`).toString("base64"),
    decrypt: (sealed: string) =>
      Buffer.from(sealed, "base64").toString("utf8").slice("sealed:".length),
  });

  it("keeps it encrypted, gives it back until it runs out, and drops it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dohc-t3-store-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let now = 1_000;
    const store = createT3CodeSignInStore({ dir, cipher: cipher(true), nowMs: () => now });
    await expect(store.load()).resolves.toBeNull();
    await store.save({
      origin: "http://127.0.0.1:3773",
      token: "token-1",
      expiresAtMs: 5_000,
      access: "auto",
    });
    expect(await readFile(join(dir, "dohc-t3-code.json"), "utf8")).not.toContain("token-1");
    await expect(store.load()).resolves.toEqual({
      origin: "http://127.0.0.1:3773",
      token: "token-1",
      expiresAtMs: 5_000,
      // What the person allowed in dohc is kept with the sign-in.
      access: "auto",
    });
    now = 5_000;
    await expect(store.load()).resolves.toBeNull();
    await store.clear();
    await store.clear();
    now = 1_000;
    await expect(store.load()).resolves.toBeNull();
  });

  it("keeps nothing when this computer cannot encrypt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dohc-t3-store-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const store of [
      createT3CodeSignInStore({ dir, cipher: cipher(false) }),
      createT3CodeSignInStore({ dir }),
    ]) {
      expect(store.canKeep()).toBe(false);
      await expect(
        store.save({
          origin: "http://127.0.0.1:3773",
          token: "token-1",
          expiresAtMs: 5_000,
          access: null,
        }),
      ).rejects.toBeInstanceOf(T3CodeSignInNotKept);
      await expect(store.load()).resolves.toBeNull();
    }
    await expect(readFile(join(dir, "dohc-t3-code.json"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
