import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listT3CodeThreadActivity,
  t3CodeThreadLink,
  type T3CodeSignIn,
  openT3CodeSession,
  readT3CodeAddress,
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
});

describe("T3 Code's thread tools", () => {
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

  it("lists the threads at work and the ones that wait, or the ones that moved last", async () => {
    const t3 = await fakeT3Code();
    t3.tools.t3_thread_list = () => ({ threads: [], nextCursor: null });
    const session = await openT3CodeSession({ origin: t3.origin, signIn: signInAt(t3.origin) });
    await listT3CodeThreadActivity(session, { projectId: "shop", open: true });
    await listT3CodeThreadActivity(session, { projectId: "shop", open: false });
    const [open, moved] = t3.calls.filter(({ tool }) => tool === "t3_thread_list");
    expect(open!.args).toMatchObject({
      includeSubagents: true,
      statuses: ["preparing", "starting", "running", "waiting"],
    });
    expect(moved!.args).not.toHaveProperty("statuses");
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

it("opens a delegated child with its literal percent escapes intact as one T3 Code path segment", async () => {
  const link = (threadId: string) =>
    t3CodeThreadLink({
      origin: "http://127.0.0.1:3773",
      threadId,
      fetch: async () => Response.json({ environmentId: "home" }),
    });
  const id = "thread:delegated-task:command%3Amcp%3Aid%3Adelegate-task%3Aworker";
  const url = new URL(await link(id));
  expect(url.protocol).toBe("t3code:");
  expect(url.host).toBe("threads");
  expect(url.pathname.split("/").map(decodeURIComponent)).toEqual(["", "home", id]);
  for (const bad of [".", "..", "x/y", "x?send=1", "x#fragment"])
    await expect(link(bad)).rejects.toThrow("cannot write");
});
