import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createAppLaunchHandler } from "./appLaunch";

const config = { viewerOrigin: "https://viewer.example.com", appDomain: "example.net" };
const publicationId = "a".repeat(64);
function fixture() {
  let probes = 0,
    relayStatus = 200,
    invokes = 0,
    relayInvokes = (): Promise<Response> =>
      Promise.resolve(Response.json({ result: null, revision: 1, replayed: false })),
    relayEvents = (_request: Request): Promise<Response> =>
      Promise.resolve(Response.json({ changed: [] }));
  const bytes = Buffer.from("console.log('loaded')");
  const file = {
    path: "bundle.js",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
    contentType: "text/javascript; charset=utf-8",
  };
  const handler = createAppLaunchHandler({
    config,
    relayUrl: "https://relay.example.org",
    nowMs: () => 1_000_000,
    resolveMaterial: async (_discriminator, cookie) => {
      probes++;
      if (!cookie?.startsWith("viewer=profile-")) return { ok: false, status: 404 };
      return {
        ok: true,
        capabilityToken: "capability",
        profileSecret: `private:${cookie}`,
        setCookie: null,
        currentCapability: async () => "capability",
      };
    },
    resolveNamedMaterial: async (_workspace, _publication, cookie) => ({
      ok: true,
      kind: "named",
      admissionKey: createHash("sha256")
        .update(cookie ?? "")
        .digest("hex"),
      setCookie: null,
      fetchRelay: async () =>
        cookie === "account=owner"
          ? Response.json({ publicationId, authorityRevision: 1, files: [file] })
          : new Response(null, { status: 403 }),
    }),
    fetchRelay: async (request) =>
      relayStatus !== 200
        ? new Response(null, { status: relayStatus })
        : new URL(request.url).pathname.endsWith("/backend/events")
          ? relayEvents(request)
          : new URL(request.url).pathname.endsWith("/backend/invoke")
            ? (invokes++, relayInvokes().then((answer) => answer.clone()))
            : new URL(request.url).pathname.includes("/blobs/")
              ? new Response(bytes, { headers: { "content-type": file.contentType } })
              : Response.json({ publicationId, authorityRevision: 1, files: [file] }),
  });
  const issue = (
    profile: string,
    address = "event-wifi",
    extra: Record<string, string> = {},
    body: unknown = { discriminator: "abcdefghijkl", publicationId },
  ) =>
    handler.handle(
      new Request(config.viewerOrigin + "/api/apps/launch", {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          host: "viewer.example.com",
          origin: config.viewerOrigin,
          "content-type": "application/json",
          cookie: `viewer=${profile}`,
          "x-dohc-share-web-client-ip": address,
          ...extra,
        },
      }),
    );
  return {
    handler,
    issue,
    probes: () => probes,
    relayStatus(status: number) {
      relayStatus = status;
    },
    relayEvents(answer: (request: Request) => Promise<Response>) {
      relayEvents = answer;
    },
    relayInvokes(answer: () => Promise<Response>) {
      relayInvokes = answer;
      invokes = 0;
    },
    invoking: (count: number) => vi.waitFor(() => expect(invokes).toBe(count)),
    async open(profile: string) {
      const handoff = await (await issue(profile)).json();
      const origin = new URL(handoff.action).origin;
      const bootstrap = await handler.handle(
        new Request(handoff.action, {
          method: "POST",
          body: new URLSearchParams({ handoff: handoff.handoff }).toString(),
          headers: {
            host: new URL(origin).host,
            origin: config.viewerOrigin,
            "content-type": "application/x-www-form-urlencoded",
          },
        }),
      );
      const html = await bootstrap.text();
      const proof = /const proof="([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
      const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0]!;
      const call = (path: string, body?: unknown) =>
        handler.handle(
          new Request(origin + path, {
            method: "POST",
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            headers: {
              host: new URL(origin).host,
              origin,
              cookie,
              "x-dohc-app-proof": proof,
              "content-type": "application/json",
            },
          }),
        );
      return { call, html };
    },
  };
}

it("preserves relay admission while keeping unverified link launches opaque", async () => {
  const f = fixture();
  f.relayStatus(429);
  expect((await f.issue("profile-good")).status).toBe(429);
  f.relayStatus(503);
  const unavailable = await f.issue("profile-good");
  expect(unavailable.status).toBe(404);
  expect(await unavailable.json()).toEqual({ ok: false, error: "not found" });
  f.relayStatus(200);
  expect((await f.issue("profile-good")).status).toBe(200);
});

it("limits the resolved profile independently of supplied headers, discriminator, and network", async () => {
  const f = fixture();
  for (let launch = 0; launch < 12; launch++)
    expect((await f.issue("profile-repeat")).status).toBe(200);
  expect(
    (
      await f.issue(
        "profile-repeat",
        "other-network",
        { "x-dohc-link-profile-secret": "invented-profile" },
        { discriminator: "mnopqrstuvwx", publicationId },
      )
    ).status,
  ).toBe(429);
  expect((await f.issue("profile-other")).status).toBe(200);
  expect(
    (
      await f.issue(
        "unused",
        "event-wifi",
        { cookie: "account=owner" },
        { workspaceId: "workspace", publicationId },
      )
    ).status,
  ).toBe(200);
});

it("reserves issue capacity for other addresses and document builds, and releases aborted bodies", async () => {
  const f = fixture(),
    issued = await f.issue("profile-open"),
    handoff = await issued.json();
  const controllers = Array.from({ length: 16 }, () => new AbortController());
  const stalled = controllers.map((controller) =>
    f.handler.handle(
      new Request(config.viewerOrigin + "/api/apps/launch", {
        method: "POST",
        body: new ReadableStream(),
        duplex: "half",
        signal: controller.signal,
        headers: {
          host: "viewer.example.com",
          origin: config.viewerOrigin,
          "content-type": "application/json",
          "x-dohc-share-web-client-ip": "event-wifi",
        },
      } as RequestInit),
    ),
  );
  expect((await f.issue("profile-blocked")).status).toBe(429);
  expect((await f.issue("profile-good", "other-network")).status).toBe(200);
  expect(
    (
      await f.handler.handle(
        new Request(handoff.action, {
          method: "POST",
          body: new URLSearchParams({ handoff: handoff.handoff }).toString(),
          headers: {
            host: new URL(handoff.action).host,
            origin: config.viewerOrigin,
            "content-type": "application/x-www-form-urlencoded",
          },
        }),
      )
    ).status,
  ).toBe(200);
  for (const controller of controllers) controller.abort();
  expect((await Promise.all(stalled)).every((response) => response.status === 404)).toBe(true);
  expect((await f.issue("profile-recovered")).status).toBe(200);
});

it("tells an open link app it called too fast, and any app that this server is busy", async () => {
  const f = fixture();
  const app = await f.open("profile-fast");
  const read = {
    id: "one",
    op: "backend.invoke",
    operation: "list",
    idempotencyKey: "read",
    input: {},
    readOnly: true,
  };
  for (let call = 0; call < 30; call++)
    expect((await app.call("/backend", read)).status).not.toBe(429);
  const refused = await app.call("/backend", read);
  expect(refused.status).toBe(429);
  expect(refused.headers.get("retry-after")).toBe("2");

  const busy = fixture();
  const apps: Array<Awaited<ReturnType<typeof busy.open>>> = [];
  for (let index = 0; index < 5; index++) apps.push(await busy.open(`profile-${index}`));
  const held = Promise.withResolvers<Response>();
  busy.relayInvokes(() => held.promise);
  const waiting = Array.from({ length: 16 }, (_, index) => apps[index % 4]!.call("/backend", read));
  await busy.invoking(16);
  expect((await apps[4]!.call("/backend", read)).status).toBe(429);
  held.resolve(Response.json({ result: null, revision: 1, replayed: false }));
  await Promise.all(waiting);
});
