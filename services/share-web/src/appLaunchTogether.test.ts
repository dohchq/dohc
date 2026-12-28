import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { APP_HANDOFF_MS, APP_SESSION_MS, createAppLaunchHandler } from "./appLaunch";

const config = { viewerOrigin: "https://viewer.example.com", appDomain: "example.net" };
const small = "a".repeat(64),
  other = "b".repeat(64),
  third = "c".repeat(64),
  large = "d".repeat(64),
  update = "e".repeat(64);
const js = Buffer.from("document.title='Opened'");
/** Each "<" takes six characters in the document, so there's room for one of these at a time, not two. */
const largeJs = Buffer.from("\r".padEnd(10 * 1024 * 1024, "<"));

const describe = (publicationId: string) => {
  const bytes = publicationId === large ? largeJs : js;
  const file = {
    path: "bundle.js",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
    contentType: "text/javascript; charset=utf-8",
  };
  return Response.json({ publicationId, authorityRevision: 1, files: [file] });
};

function fixture() {
  let now = 1_000_000,
    people = 0,
    nextCheck: Promise<void> | undefined;
  const downloads: string[] = [],
    eventChecks: string[] = [];
  let eventsHeld: Promise<void> | undefined;
  /** What the relay answers for an app in place of its description. */
  const answers = new Map<string, () => Response>();
  /** Apps whose files wait for the test, with the requests waiting for them. */
  const slow = new Map<string, Array<{ request: Request; answer(response: Response): void }>>();
  const files = (publicationId: string) =>
    new Response(publicationId === large ? largeJs : js, {
      headers: { "content-type": "text/javascript; charset=utf-8" },
    });
  const fetchRelay = async (request: Request) => {
    const path = new URL(request.url).pathname,
      publicationId = /[a-e]{64}/.exec(path)![0];
    if (path.includes("/events")) {
      eventChecks.push(publicationId);
      await new Promise<void>((resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
        void Promise.resolve(eventsHeld).then(resolve);
      });
      return Response.json({ changed: [] });
    }
    if (!path.includes("/blobs/")) {
      const held = nextCheck;
      nextCheck = undefined;
      await held;
      return answers.get(publicationId)?.() ?? describe(publicationId);
    }
    downloads.push(publicationId);
    const waiting = slow.get(publicationId);
    if (!waiting) return files(publicationId);
    return new Promise<Response>((answer, reject) => {
      // Holding the request, as fetch does, keeps its abort arriving.
      waiting.push({ request, answer });
      request.signal.addEventListener("abort", () => reject(request.signal.reason));
    });
  };
  const handler = createAppLaunchHandler({
    config,
    relayUrl: "https://relay.example.org",
    nowMs: () => now,
    resolveMaterial: async (_discriminator, cookie) => ({
      ok: true,
      capabilityToken: "capability",
      profileSecret: `profile:${cookie}`,
      setCookie: null,
      currentCapability: async () => "capability",
    }),
    resolveNamedMaterial: async (_workspace, _publication, cookie) => ({
      ok: true,
      kind: "named",
      admissionKey: cookie!,
      setCookie: null,
      fetchRelay,
    }),
    fetchRelay,
  });
  /** Gets a person as far as the app's own page, whose request builds the document. */
  async function arrive(publicationId: string, named = false) {
    const issued = await handler.handle(
      new Request(config.viewerOrigin + "/api/apps/launch", {
        method: "POST",
        body: JSON.stringify({
          ...(named ? { workspaceId: "workspace" } : { discriminator: "abcdefghijkl" }),
          publicationId,
        }),
        headers: {
          host: "viewer.example.com",
          origin: config.viewerOrigin,
          "content-type": "application/json",
          cookie: `viewer=${people++}`,
        },
      }),
    );
    const { action, handoff } = await issued.json(),
      { host, origin } = new URL(action);
    const page = async (sent: Promise<Response>) => {
      const response = await sent,
        proof = /const proof="([\w-]{43})"/.exec(await response.text())?.[1] ?? "",
        cookie = response.headers.get("set-cookie") ?? "";
      const headers = { host, origin, cookie: cookie.split(";")[0]!, "x-dohc-app-proof": proof };
      return {
        status: response.status,
        maxAge: Number(/Max-Age=(\d+)/.exec(cookie)?.[1]),
        read: async () =>
          (await handler.handle(new Request(origin + "/document", { method: "POST", headers })))
            .status,
        reload: (signal?: AbortSignal) =>
          page(handler.handle(new Request(action, { headers, signal }))),
      };
    };
    const abort = new AbortController();
    return {
      leave: () => abort.abort(),
      open: () =>
        page(
          handler.handle(
            new Request(action, {
              method: "POST",
              body: `handoff=${handoff}`,
              signal: abort.signal,
              headers: {
                host,
                origin: config.viewerOrigin,
                "content-type": "application/x-www-form-urlencoded",
              },
            }),
          ),
        ),
    };
  }
  return {
    handler,
    downloads,
    eventChecks,
    answers,
    arrive,
    open: async (publicationId: string) => (await arrive(publicationId)).open(),
    advance: (ms: number) => (now += ms),
    /** Makes an app's files wait, and returns what answers them. */
    slow(publicationId: string) {
      slow.set(publicationId, []);
      return (response = files(publicationId)) => {
        const waiting = slow.get(publicationId)!;
        slow.delete(publicationId);
        for (const { answer } of waiting) answer(response);
      };
    },
    /** Holds the next relay check until the returned function runs. */
    holdNextCheck() {
      const held = Promise.withResolvers<void>();
      nextCheck = held.promise;
      return held.resolve;
    },
    /** Holds every event check until the returned function runs. */
    holdEvents() {
      const held = Promise.withResolvers<void>();
      eventsHeld = held.promise;
      return held.resolve;
    },
    checkHeld: () => vi.waitFor(() => expect(nextCheck).toBeUndefined()),
    downloading: (...ids: string[]) => vi.waitFor(() => expect(downloads).toEqual(ids)),
  };
}
/** Long enough for everything that can go on to go on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

it("opens an app for ten people at the same instant and downloads it once", async () => {
  const f = fixture();
  const people = await Promise.all(Array.from({ length: 10 }, () => f.arrive(small)));
  const pages = await Promise.all(people.map((person) => person.open()));
  expect(pages.map((page) => page.status)).toEqual(Array(10).fill(200));
  expect(await Promise.all(pages.map((page) => page.read()))).toEqual(Array(10).fill(200));
  expect(f.downloads).toEqual([small]);
});

it("keeps one slow app from holding up another, and builds two apps at most at once", async () => {
  const f = fixture(),
    answerSmall = f.slow(small),
    first = f.open(small);
  await f.downloading(small);
  expect((await f.open(third)).status).toBe(200);
  const answerOther = f.slow(other),
    second = f.open(other);
  await f.downloading(small, third, other);
  const waiting = f.open(update);
  await settle();
  expect(f.downloads).not.toContain(update);
  // A build that fails gives up its turn too.
  answerSmall(new Response(null, { status: 404 }));
  expect((await first).status).toBe(404);
  expect((await waiting).status).toBe(200);
  answerOther();
  expect((await second).status).toBe(200);
});

it("lets the people waiting go on when the one downloading leaves, and drops one who leaves while waiting", async () => {
  const f = fixture(),
    answer = f.slow(small);
  const [downloading, leaving, staying] = await Promise.all([
    f.arrive(small),
    f.arrive(small),
    f.arrive(small),
  ]);
  const first = downloading.open();
  await f.downloading(small);
  const second = leaving.open(),
    third = staying.open();
  await settle();
  leaving.leave();
  expect((await second).status).toBe(404);
  expect(f.downloads).toEqual([small]);
  downloading.leave();
  expect((await first).status).toBe(404);
  await f.downloading(small, small);
  answer();
  expect((await third).status).toBe(200);
});

it("checks a launch with the relay after its wait, and refuses one deleted while it waits", async () => {
  for (const status of [404, 409]) {
    const f = fixture(),
      finish = f.slow(small),
      first = f.open(small);
    await f.downloading(small);
    const waiting = f.open(small);
    await settle();
    // Revoked, or replaced by an update.
    f.answers.set(small, () =>
      status === 404 ? new Response(null, { status }) : describe(update),
    );
    finish();
    expect((await first).status).toBe(200);
    expect((await waiting).status).toBe(status);
  }
  const f = fixture();
  f.slow(small);
  const both = [f.open(small), f.open(small)];
  await f.downloading(small);
  await settle();
  f.handler.deleteAccount("owner", [], [small]);
  expect((await Promise.all(both)).map((page) => page.status)).toEqual([404, 404]);
  expect(f.downloads).toEqual([small]);
});

it("can reload again after a reload that left while waiting", async () => {
  const f = fixture(),
    page = await f.open(small);
  expect(await page.read()).toBe(200);
  const answers = [f.slow(other), f.slow(third)];
  const builds = [f.open(other), f.open(third)];
  await vi.waitFor(() => expect(f.downloads).toHaveLength(3));
  const leaving = new AbortController(),
    left = page.reload(leaving.signal);
  await settle();
  leaving.abort();
  expect((await left).status).toBe(404);
  for (const answer of answers) answer();
  await Promise.all(builds);
  expect((await page.reload()).status).toBe(200);
});

it("pushes out the oldest waiting documents when a new one doesn't fit", async () => {
  const f = fixture();
  const oldest = await f.open(large),
    newest = await f.open(large);
  expect(await oldest.read()).toBe(404);
  expect(await newest.read()).toBe(200);
});

it("counts a document being read, and never pushes it out", async () => {
  const f = fixture(),
    page = await f.open(large);
  const release = f.holdNextCheck(),
    read = page.read();
  await f.checkHeld();
  // Reading it twice at once would hold another copy.
  expect(await page.read()).toBe(503);
  // One that doesn't fit is refused, not answered with a page that has nothing to collect, and pushes nobody out.
  const waiting = await f.open(small);
  expect((await f.open(large)).status).toBe(404);
  expect(await waiting.read()).toBe(200);
  expect((await page.reload()).status).toBe(404);
  release();
  expect(await read).toBe(200);
  expect(await (await f.open(large)).read()).toBe(200);
});

it("holds two finished documents at most while their event checks are slow", async () => {
  const f = fixture(),
    release = f.holdEvents();
  const pages = [small, small, other, third].map((app) => f.open(app));
  await f.downloading(small, other);
  await settle();
  expect(f.eventChecks).toEqual([small, other]);
  release();
  expect((await Promise.all(pages)).map((page) => page.status)).toEqual([200, 200, 200, 200]);
  expect(f.eventChecks).toHaveLength(4);
});

it("opens an app whose event check runs out of time, and asks the person behind it to try again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const f = fixture();
    f.holdEvents();
    const page = f.open(small);
    await vi.waitFor(() => expect(f.eventChecks).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await page).status).toBe(200);
    expect(await (await page).read()).toBe(200);
    // A relay check that ignores its deadline keeps its turn past it.
    const people = await Promise.all([f.arrive(other), f.arrive(other, true)]);
    const release = f.holdNextCheck(),
      first = people[0]!.open();
    await f.checkHeld();
    const waiting = people[1]!.open();
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await waiting).status).toBe(503);
    release();
    expect((await first).status).toBe(404);
  } finally {
    vi.useRealTimers();
  }
});

it("gives a reloaded page its own document while the old page's is still being checked", async () => {
  const f = fixture(),
    page = await f.open(small);
  const release = f.holdNextCheck(),
    old = page.read();
  await f.checkHeld();
  const reloaded = await page.reload();
  expect(await reloaded.read()).toBe(200);
  release();
  expect(await old).toBe(404);
});

it("still counts a document that expires while it's being read", async () => {
  const f = fixture(),
    page = await f.open(large);
  const release = f.holdNextCheck(),
    read = page.read();
  await f.checkHeld();
  f.advance(APP_HANDOFF_MS);
  expect((await f.open(large)).status).toBe(404);
  release();
  expect(await read).toBe(404);
  expect(await (await f.open(large)).read()).toBe(200);
});

it("lets go of an uncollected document when its session ends during a reload", async () => {
  const f = fixture(),
    page = await f.open(large);
  expect(await page.read()).toBe(200);
  f.advance(APP_SESSION_MS - 1_000);
  const waiting = await f.open(small),
    uncollected = await page.reload();
  const behind = await f.arrive(large);
  const release = f.holdNextCheck(),
    late = uncollected.reload();
  await f.checkHeld();
  const next = behind.open();
  await settle();
  f.advance(1_000);
  release();
  expect((await late).status).toBe(404);
  // Still held, it would take the room and push out the page that waits.
  expect(await (await next).read()).toBe(200);
  expect(await waiting.read()).toBe(200);
});

it("rebuilds a collected document on reload without extending the session", async () => {
  const f = fixture();
  const page = await f.open(small);
  expect(await page.read()).toBe(200);
  expect(await page.read()).toBe(404);
  f.advance(60_000);
  const reloaded = await page.reload();
  expect(reloaded.maxAge).toBe(page.maxAge - 60);
  expect(await reloaded.read()).toBe(200);
  // One nobody collects expires.
  const uncollected = await reloaded.reload();
  f.advance(APP_HANDOFF_MS);
  expect(await uncollected.read()).toBe(404);
});
