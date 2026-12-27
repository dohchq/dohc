import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AccountState, SignIn } from "./account";
import { createCaptureQueue } from "./captureQueue";
import {
  createKeptShares,
  encodeShare,
  MAX_KEPT_SHARES,
  type KeptShares,
  type ShareFile,
  type ShareFolder,
} from "./keptShares";
import { createOutbox } from "./outbox";
import { keptDisk, type KeptDisk } from "./testKeptDisk";

const ORIGIN = "https://dohc.example.com";
const signedIn = (userId: string): AccountState => ({
  status: "signed-in",
  signIn: { origin: ORIGIN, userId, isCurrent: () => true } as SignIn,
});
const signedOut: AccountState = {
  status: "signed-out",
  origin: ORIGIN,
  ended: true,
  forgetFailed: false,
  pendingSignOut: null,
};

/** The app group's folder, and the extension that writes to it. */
function shareFolder() {
  let marker: string | null = null;
  let room = 0;
  const rooms: number[] = [];
  let failRemove: "before" | "after" | null = null;
  let failPublish = false;
  const files = new Map<string, ShareFile>();
  const folder: { -readonly [K in keyof ShareFolder]: ShareFolder[K] } = {
    async publish(generation, left, imported) {
      if (failPublish) throw new Error("The folder couldn't be flushed.");
      marker = generation;
      room = left;
      rooms.push(left);
      await folder.remove(imported);
    },
    files: async () => [...files.values()],
    async remove(ids) {
      if (failRemove === "before") throw new Error("The file couldn't be deleted.");
      for (const id of ids) files.delete(id);
      if (failRemove === "after" && ids.length > 0)
        throw new Error("The folder couldn't be flushed.");
    },
  };
  return {
    folder,
    files,
    rooms,
    marker: () => marker,
    failRemoves: (fail: typeof failRemove) => void (failRemove = fail),
    failPublishes: (fail: boolean) => void (failPublish = fail),
    /** What the extension does: it keeps a share only under a name it finds, while that name has room. */
    share(id: string, text = id) {
      if (marker === null) return false;
      if ([...files.values()].filter((file) => file.generation === marker).length >= room)
        return false;
      files.set(id, { id, generation: marker, text, title: "" });
      return true;
    },
  };
}

function launch(
  disk: KeptDisk,
  shared: ReturnType<typeof shareFolder>,
  state: AccountState,
  options: { held?: () => boolean; claimed?: (id: string) => boolean } = {},
) {
  const followers = new Set<() => void>();
  const store = disk.launch(() => shares.foundDamaged());
  const shares: KeptShares = createKeptShares({
    store,
    folder: shared.folder,
    held: () => false,
    ...options,
  });
  const account = {
    state: () => state,
    subscribe: (listener: () => void) => (
      followers.add(listener),
      () => void followers.delete(listener)
    ),
  };
  shares.follow(account);
  return {
    store,
    shares,
    account,
    become(next: AccountState) {
      state = next;
      for (const listener of followers) listener();
      return settle(shares);
    },
    async refresh() {
      shares.refresh();
      await settle(shares);
    },
  };
}
/** Everything asked before this has run once a count answers. */
const settle = async (shares: ReturnType<typeof createKeptShares>) => void (await shares.count());
const around = (shares: KeptShares) => ({ before: shares.withdraw, after: shares.purge });
const rows = (disk: KeptDisk) => disk.sql("SELECT id, account_id FROM shares ORDER BY sequence");

describe("keptShares", () => {
  it("offers a share once its file is gone, and keeps it for the next launch when left for later", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const first = launch(disk, shared, signedIn("ana"));
    await settle(first.shares);
    expect(shared.share("s-1", "Stall map")).toBe(true);
    shared.failRemoves("before");
    await first.refresh();
    expect(first.shares.next()).toBeNull();
    // Gone from the folder, but not surely from the disk, so it could still come back.
    shared.failRemoves("after");
    await first.refresh();
    expect(shared.files.size).toBe(0);
    expect(first.shares.next()).toBeNull();
    shared.failRemoves(null);
    await first.refresh();
    expect(shared.files.size).toBe(0);
    expect(first.shares.next()).toMatchObject({ id: "s-1", text: "Stall map", kept: true });
    first.shares.hold("s-1");
    expect(first.shares.next()).toBeNull();
    expect(first.shares.get("s-1")).not.toBeNull();
    disk.crash();
    const second = launch(disk, shared, signedIn("ana"));
    await settle(second.shares);
    expect(second.shares.next()).toMatchObject({ id: "s-1" });
    await second.shares.discard("s-1");
    expect(rows(disk)).toEqual([]);
  });

  it("keeps each account's shares its own through a 401 and another account", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    const ana = shared.marker();
    shared.share("anas-row");
    await phone.refresh();
    shared.share("anas-file");
    await phone.become(signedOut);
    // The extension has no name to keep anything under, so it says so instead.
    expect(shared.marker()).toBeNull();
    expect(shared.share("refused")).toBe(false);
    await phone.become(signedIn("ben"));
    expect(shared.marker()).not.toBe(ana);
    shared.share("bens");
    await phone.refresh();
    expect(phone.shares.next()?.id).toBe("bens");
    phone.shares.hold("bens");
    expect(phone.shares.next()).toBeNull();
    expect([...shared.files.keys()]).toEqual(["anas-file"]);
    await phone.become(signedIn("ana"));
    expect(shared.marker()).toBe(ana);
    expect(phone.shares.next()?.id).toBe("anas-row");
    phone.shares.hold("anas-row");
    expect(phone.shares.next()?.id).toBe("anas-file");
  });

  it("leaves every file alone while it can't tell whose they are", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const first = launch(disk, shared, signedIn("ana"));
    await settle(first.shares);
    shared.share("s-1");
    disk.crash();
    disk.locked = true;
    const locked = launch(disk, shared, { status: "loading" });
    await locked.become({ status: "unreadable", what: "sign-out" });
    await locked.become(signedIn("ana"));
    expect([...shared.files.keys()]).toEqual(["s-1"]);
    expect(locked.shares.next()).toBeNull();
    expect(await locked.shares.count()).toBeNull();
    disk.locked = false;
    await locked.refresh();
    expect(locked.shares.next()?.id).toBe("s-1");
  });

  it("deletes a file nobody's name covers, and one it can't read", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    shared.files.set("old", { id: "old", generation: "gone", text: "x", title: "" });
    shared.files.set("bad", { id: "bad", generation: null, text: "", title: "" });
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    expect(shared.files.size).toBe(0);
    expect(rows(disk)).toEqual([]);
  });

  it("holds one limit over its rows and files, and makes room as shares go", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    for (let i = 0; i < 30; i += 1) shared.share(`a-${i}`);
    await phone.refresh();
    for (let i = 0; i < 30; i += 1) shared.share(`b-${i}`);
    expect(await phone.shares.count()).toBe(MAX_KEPT_SHARES);
    await phone.refresh();
    expect(rows(disk)).toHaveLength(MAX_KEPT_SHARES);
    expect(shared.share("full")).toBe(false);
    await phone.shares.discard("a-0");
    await settle(phone.shares);
    expect(shared.share("fits")).toBe(true);
    expect(shared.share("full")).toBe(false);
  });

  it("keeps what the person changed when they leave a share for later", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const first = launch(disk, shared, signedIn("ana"));
    await settle(first.shares);
    shared.share("s-1", "Stall map");
    await first.refresh();
    first.shares.hold("s-1");
    await first.shares.keep("s-1", { text: "Stall map, north side", title: "Market", link: "" });
    expect(first.shares.next()).toBeNull();
    disk.crash();
    const second = launch(disk, shared, signedIn("ana"));
    await settle(second.shares);
    expect(second.shares.next()).toMatchObject({ text: "Stall map, north side", title: "Market" });
  });

  it("takes the name away before it looks for this account's, and leaves none when it can't", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const first = launch(disk, shared, signedIn("ana"));
    await settle(first.shares);
    expect(shared.marker()).not.toBeNull();
    disk.crash();
    disk.failWrites = /share_inbox/;
    const second = launch(disk, shared, signedIn("ben"));
    await settle(second.shares);
    expect(shared.marker()).toBeNull();
  });

  it("stops keeping shares once kept.db is found damaged, signed in or not known to be", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    disk.damaged = true;
    await phone.refresh();
    expect(shared.marker()).toBeNull();
    // One table can still read while another is damaged, so only a new file brings the name back.
    disk.damaged = false;
    await phone.refresh();
    expect(shared.marker()).toBeNull();
    disk.crash();
    writeFileSync(disk.path, "not a database, but long enough to be read as one".repeat(100));
    const next = launch(disk, shared, { status: "loading" });
    await next.become({ status: "unreadable", what: "sign-out" });
    expect(shared.marker()).toBeNull();
  });

  it("takes the name away once a held phone's folder works again, as after a failed Sign out", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    let held = false;
    const phone = launch(disk, shared, signedIn("ana"), { held: () => held });
    await settle(phone.shares);
    held = true;
    shared.failPublishes(true);
    await expect(phone.shares.withdraw()).rejects.toThrow();
    await phone.become(signedOut);
    shared.failPublishes(false);
    await phone.refresh();
    expect(shared.marker()).toBeNull();
    expect(shared.share("late")).toBe(false);
  });

  it("keeps a share for later even when a Discard that reported a failure had gone through", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    shared.share("s-1");
    await phone.refresh();
    phone.shares.hold("s-1");
    disk.failCommits = { match: /DELETE FROM shares/, lands: true };
    await expect(phone.shares.discard("s-1")).rejects.toThrow();
    disk.failCommits = null;
    expect(rows(disk)).toEqual([]);
    await phone.shares.keep("s-1", { text: "s-1", title: "" });
    expect(rows(disk)).toHaveLength(1);
  });

  it("stops keeping shares when anything else finds kept.db damaged", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    disk.damaged = true;
    const write = phone.store.transaction((sql) => sql.run("DELETE FROM captures", []));
    await expect(write).rejects.toThrow();
    // The tables this reads are fine.
    disk.damaged = false;
    await phone.refresh();
    expect(shared.marker()).toBeNull();
  });

  it("keeps the latest edit when a Keep that reported a failure is tried again", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    shared.share("s-1");
    await phone.refresh();
    const queue = createCaptureQueue({ store: phone.store });
    queue.follow(phone.account);
    disk.failCommits = { match: /UPDATE captures SET stage = 'queued'/, lands: false };
    const capture = { workspaceId: "ws-1", body: "s-1", kind: "note" } as const;
    await expect(queue.enqueue({ ...capture, share: "s-1", requestId: "r-1" })).rejects.toThrow();
    const back = (text: string) => ({ id: "s-1", payload: encodeShare({ text, title: "" }) });
    disk.failCommits = { match: /INSERT INTO shares/, lands: true };
    await expect(queue.discard("r-1", back("first edit"))).rejects.toThrow();
    disk.failCommits = null;
    await queue.discard("r-1", back("second edit"));
    expect(disk.sql("SELECT payload FROM shares")).toEqual([
      { payload: encodeShare({ text: "second edit", title: "" }) },
    ]);
  });

  it("keeps an open share's place in the limit while a capture that failed holds it", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    for (let i = 0; i < MAX_KEPT_SHARES; i += 1) shared.share(`s-${i}`);
    await phone.refresh();
    phone.shares.hold("s-0");
    const queue = createCaptureQueue({ store: phone.store });
    queue.follow(phone.account);
    disk.failCommits = { match: /UPDATE captures SET stage = 'queued'/, lands: false };
    const capture = { workspaceId: "ws-1", body: "s-0", kind: "note" } as const;
    await expect(queue.enqueue({ ...capture, share: "s-0", requestId: "r-1" })).rejects.toThrow();
    disk.failCommits = null;
    expect(rows(disk)).toHaveLength(MAX_KEPT_SHARES - 1);
    await phone.refresh();
    expect(shared.share("full")).toBe(false);
    // The form puts it back and lets go while a refresh that read the rows before is still at the folder.
    const files = shared.folder.files;
    const roomy = shared.rooms.length;
    shared.folder.files = async () => {
      shared.folder.files = files;
      await queue.discard("r-1", { id: "s-0", payload: encodeShare({ text: "s-0", title: "" }) });
      phone.shares.settled("s-0");
      return await files();
    };
    await phone.refresh();
    await settle(phone.shares);
    expect(shared.rooms.slice(roomy).every((room) => room === 0)).toBe(true);
    expect(await phone.shares.count()).toBe(MAX_KEPT_SHARES);
    expect(shared.share("full")).toBe(false);
  });

  it("keeps the place of a form that opened as a refresh began", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    for (let i = 0; i < MAX_KEPT_SHARES; i += 1) shared.share(`s-${i}`);
    await phone.refresh();
    const queue = createCaptureQueue({ store: phone.store });
    queue.follow(phone.account);
    const full = shared.rooms.length;
    const release = disk.holdCommits();
    phone.shares.refresh();
    await vi.waitFor(() => expect(disk.waiting()).toBe(1));
    // The form's Add takes its row before the refresh reads the rows, and fails after.
    phone.shares.hold("s-0");
    disk.failCommits = { match: /UPDATE captures SET stage = 'queued'/, lands: false };
    const capture = { workspaceId: "ws-1", body: "s-0", kind: "note" } as const;
    const adding = queue.enqueue({ ...capture, share: "s-0", requestId: "r-1" });
    adding.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const files = shared.folder.files;
    shared.folder.files = async () => {
      shared.folder.files = files;
      await expect(adding).rejects.toThrow();
      disk.failCommits = null;
      await queue.discard("r-1", { id: "s-0", payload: encodeShare({ text: "s-0", title: "" }) });
      phone.shares.settled("s-0");
      return await files();
    };
    release();
    await settle(phone.shares);
    await settle(phone.shares);
    expect(rows(disk)).toHaveLength(MAX_KEPT_SHARES);
    expect(shared.rooms.slice(full).every((room) => room === 0)).toBe(true);
  });

  it("stops keeping shares when the first tidying of kept.db finds it damaged", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    disk.checkpointDamage = true;
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    await phone.refresh();
    expect(shared.marker()).toBeNull();
  });

  it("doesn't offer a share again beside the capture a failed Add still holds", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const claimed = new Set<string>();
    const phone = launch(disk, shared, signedIn("ana"), { claimed: (id) => claimed.has(id) });
    await settle(phone.shares);
    shared.share("s-1");
    await phone.refresh();
    claimed.add("s-1");
    await phone.become(signedOut);
    await phone.become(signedIn("ana"));
    expect(phone.shares.next()).toBeNull();
  });

  it("takes a share in the commit that keeps its capture, once, whatever that commit reports", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    shared.share("s-1");
    await phone.refresh();
    const queue = createCaptureQueue({ store: phone.store, retryMs: () => 60_000 });
    const state = signedIn("ana") as Extract<AccountState, { status: "signed-in" }>;
    Object.assign(state.signIn, { client: { send: () => new Promise(() => undefined) } });
    queue.follow({ state: () => state, subscribe: () => () => undefined });
    const capture = { workspaceId: "ws-1", body: "s-1", kind: "note", share: "s-1" } as const;
    disk.failCommits = { match: /DELETE FROM shares/, lands: false };
    await expect(queue.enqueue({ ...capture, requestId: "r-1" })).rejects.toThrow();
    expect(rows(disk)).toHaveLength(1);
    disk.failCommits = null;
    // Opened again from All work, the draft no longer names its share.
    await queue.enqueue({ workspaceId: "ws-1", body: "s-1", kind: "note", requestId: "r-1" });
    expect(rows(disk)).toEqual([]);
    expect(disk.sql("SELECT request_id, stage FROM captures")).toEqual([
      { request_id: "r-1", stage: "queued" },
    ]);
    await expect(queue.enqueue({ ...capture, requestId: "r-2" })).rejects.toThrow();
    expect(disk.sql("SELECT request_id FROM captures")).toHaveLength(1);
  });

  it("discards or puts back a share with the try that may hold it, whether or not that try landed", async () => {
    for (const lands of [true, false])
      for (const back of [true, false]) {
        const disk = keptDisk();
        const shared = shareFolder();
        const phone = launch(disk, shared, signedIn("ana"));
        await settle(phone.shares);
        shared.share("s-1");
        await phone.refresh();
        const queue = createCaptureQueue({ store: phone.store });
        queue.follow(phone.account);
        disk.failCommits = { match: /DELETE FROM shares/, lands };
        const capture = { workspaceId: "ws-1", body: "s-1", kind: "note" } as const;
        await expect(
          queue.enqueue({ ...capture, share: "s-1", requestId: "r-1" }),
        ).rejects.toThrow();
        disk.failCommits = null;
        await queue.discard(
          "r-1",
          back ? { id: "s-1", payload: encodeShare({ text: "s-1", title: "" }) } : undefined,
        );
        expect(queue.state().items).toEqual([]);
        expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
        expect(rows(disk)).toHaveLength(back ? 1 : 0);
      }
  });

  it("deletes the account's shares at Sign out, keeps another's, and fails Sign out when a file stays", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    let held = () => false;
    const phone = launch(disk, shared, signedIn("ben"), { held: () => held() });
    await settle(phone.shares);
    shared.share("bens-file");
    await phone.become(signedIn("ana"));
    shared.share("anas-row");
    await phone.refresh();
    shared.share("anas-file");
    const outbox = createOutbox({ store: phone.store, deleting: around(phone.shares) });
    held = outbox.holding;
    outbox.follow(phone.account);
    const ana = { origin: ORIGIN, userId: "ana" };
    let left = false;
    const signOut = () => outbox.signOut(async () => void (left = true), ana);
    shared.failPublishes(true);
    await expect(signOut()).rejects.toThrow();
    expect(rows(disk)).toHaveLength(1);
    shared.failPublishes(false);
    shared.failRemoves("before");
    await expect(signOut()).rejects.toThrow();
    expect(left).toBe(false);
    expect(shared.marker()).toBeNull();
    shared.failRemoves(null);
    await signOut();
    expect(left).toBe(true);
    expect([...shared.files.keys()]).toEqual(["bens-file"]);
    expect(rows(disk)).toEqual([]);
    expect(disk.sql("SELECT account_id FROM share_inbox")).toEqual([{ account_id: "ben" }]);
  });

  it("deletes a damaged store once, then every file, since nothing says whose they are", async () => {
    const disk = keptDisk();
    const shared = shareFolder();
    const phone = launch(disk, shared, signedIn("ana"));
    await settle(phone.shares);
    const before = shared.marker();
    shared.share("anas-file");
    disk.crash();
    writeFileSync(disk.path, "not a database, but long enough to be read as one".repeat(100));
    const next = launch(disk, shared, signedIn("ana"));
    const outbox = createOutbox({ store: next.store, deleting: around(next.shares) });
    outbox.follow(next.account);
    await vi.waitFor(() => expect(outbox.state().status).toBe("damaged"));
    expect(shared.marker()).toBeNull();
    // The files can't go, but the store has, so nothing deletes the one that took its place: not a second press, nor
    // Sign out queued behind the first.
    shared.failRemoves("before");
    const destroy = vi.spyOn(next.store, "destroy");
    await Promise.all([outbox.deleteDamaged(), outbox.deleteDamaged()]);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(outbox.state().status).toBe("ready");
    shared.failRemoves(null);
    await next.refresh();
    expect(shared.files.size).toBe(0);
    expect(shared.marker()).not.toBeNull();
    expect(shared.marker()).not.toBe(before);
  });

  it.each(["success", "failed purge", "failed revoke"])(
    "deletes a damaged store and its files at Sign out only after consent (%s)",
    async (outcome) => {
      const disk = keptDisk();
      const shared = shareFolder();
      const phone = launch(disk, shared, signedIn("ana"));
      await settle(phone.shares);
      shared.share("anas-file");
      disk.crash();
      writeFileSync(disk.path, "not a database, but long enough to be read as one".repeat(100));
      const next = launch(disk, shared, signedIn("ben"));
      const outbox = createOutbox({ store: next.store, deleting: around(next.shares) });
      outbox.follow(next.account);
      await vi.waitFor(() => expect(outbox.state().status).toBe("damaged"));
      const destroy = vi.spyOn(next.store, "destroy");
      const leave = vi.fn(async () => undefined);
      await expect(outbox.signOut(leave)).rejects.toThrow();
      expect(destroy).not.toHaveBeenCalled();
      expect(leave).not.toHaveBeenCalled();
      expect(shared.files.size).toBe(1);
      await vi.waitFor(() => expect(outbox.state().status).toBe("damaged"));
      outbox.agreeToDestroy();
      if (outcome === "failed purge") {
        shared.failRemoves("before");
        await expect(outbox.signOut(leave)).rejects.toThrow();
        expect(destroy).toHaveBeenCalledTimes(1);
        expect(leave).not.toHaveBeenCalled();
        expect(shared.files.size).toBe(1);
        await vi.waitFor(() => expect(outbox.state().status).toBe("ready"));

        // The replacement is healthy, but the delete still covers every account's work in memory.
        shared.failRemoves(null);
      }

      if (outcome === "failed revoke") {
        leave.mockRejectedValueOnce(new Error("Could not revoke the session."));
        await expect(outbox.signOut(leave)).rejects.toThrow("Could not revoke the session.");
      } else {
        await outbox.signOut(leave);
      }
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(leave).toHaveBeenCalledWith(null);
      expect(shared.files.size).toBe(0);

      await outbox.signOut(leave);
      expect(leave).toHaveBeenLastCalledWith([{ origin: ORIGIN, userId: "ben" }]);
    },
  );

  it("ends a share as last asked, while a Discard of its capture is still under way", async () => {
    for (const later of [true, false]) {
      const disk = keptDisk();
      const shared = shareFolder();
      const phone = launch(disk, shared, signedIn("ana"));
      await settle(phone.shares);
      shared.share("s-1");
      await phone.refresh();
      const queue = createCaptureQueue({ store: phone.store });
      queue.follow(phone.account);
      disk.failCommits = { match: /DELETE FROM shares/, lands: true };
      const capture = { workspaceId: "ws-1", body: "s-1", kind: "note", share: "s-1" } as const;
      await expect(queue.enqueue({ ...capture, requestId: "r-1" })).rejects.toThrow();
      disk.failCommits = null;
      const back = { id: "s-1", payload: encodeShare({ text: "s-1", title: "" }) };
      await Promise.all([
        queue.discard("r-1", later ? undefined : back),
        queue.discard("r-1", later ? back : undefined),
      ]);
      expect(rows(disk)).toHaveLength(later ? 1 : 0);
      expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
    }
  });
});
