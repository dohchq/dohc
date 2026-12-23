import { describe, expect, it, vi } from "vitest";

import {
  createLiveDocumentHost,
  type HostedSession,
  type LiveDocumentHost,
  type PendingWrite,
} from "./liveDocumentHost";

function harness() {
  const trace: string[] = [];
  const errors: string[] = [];
  const host = createLiveDocumentHost<HostedSession>({
    onError: (context, error) => errors.push(`${context}: ${(error as Error).message}`),
  });
  const openSession = (path: string, status: HostedSession["status"] = "live") => {
    const session: HostedSession = {
      path,
      status,
      session: {
        settleNow: async () => {
          trace.push(`settle ${path}`);
        },
      },
      close: async () => {
        trace.push(`close ${path}`);
        host.sessions.delete(path);
      },
    };
    host.sessions.set(path, session);
    return session;
  };
  const owe = (path: string, options: { lands?: boolean; stoodDown?: boolean } = {}) => {
    const write: PendingWrite = {
      pay: vi.fn(async () => {
        trace.push(`pay ${path}`);
        if (options.lands) host.pendingWrites.delete(path);
      }),
      arm: vi.fn(() => trace.push(`arm ${path}`)),
      discard: vi.fn(async () => {
        trace.push(`discard ${path}`);
      }),
      stoodDown: options.stoodDown ?? false,
    };
    host.pendingWrites.set(path, write);
    return write;
  };
  return { host, trace, errors, openSession, owe };
}

function held(host: LiveDocumentHost<HostedSession>, path: string): string | null {
  return host.removalOver(path)?.inProgress ?? null;
}

describe("vacate", () => {
  it("closes a delete's sessions, holds its paths through the work, and cancels the writes it removed", async () => {
    const { host, trace, errors, openSession, owe } = harness();
    openSession("notes/a.md");
    openSession("other.md");
    owe("notes/b.md");
    await host.vacate(
      { kind: "delete", paths: ["notes"], summary: "Saved latest edits" },
      async (vacancy) => {
        trace.push("work");
        expect(held(host, "notes/a.md")).toBe("dohc is still deleting notes.");
        expect(held(host, "other.md")).toBeNull();
        expect(host.pendingWrites.has("notes/b.md")).toBe(false);
        vacancy.gone(["notes"]);
      },
    );
    expect(trace).toEqual(["settle notes/a.md", "close notes/a.md", "work", "discard notes/b.md"]);
    expect(host.sessions.has("other.md")).toBe(true);
    expect(host.removalOver("notes/a.md")).toBeNull();
    expect(errors).toEqual([
      "ydoc close retry of notes/b.md: locked-write retry cancelled: a delete of notes removed the path while a pending write waited; the edits remain in the document lineage",
    ]);
  });

  it("puts every pending write back and releases the paths when the work throws", async () => {
    const { host, trace, owe } = harness();
    const write = owe("notes/b.md");
    await expect(
      host.vacate({ kind: "delete", paths: ["notes"], summary: "s" }, async () => {
        throw new Error("the trash refused");
      }),
    ).rejects.toThrow("the trash refused");
    expect(host.pendingWrites.get("notes/b.md")).toBe(write);
    expect(trace).toEqual(["arm notes/b.md"]);
    expect(host.removalOver("notes/b.md")).toBeNull();
  });

  it("keeps a path gone once the work reported it, even when the work throws later", async () => {
    const { host, trace, owe } = harness();
    owe("b.md", { stoodDown: true });
    await expect(
      host.vacate({ kind: "move", paths: ["a.md", "b.md"], summary: "s" }, async (vacancy) => {
        vacancy.gone(["a.md", "b.md"]);
        throw new Error("the disk write failed");
      }),
    ).rejects.toThrow("the disk write failed");
    expect(trace).toEqual(["pay b.md", "discard b.md"]);
    expect(host.pendingWrites.size).toBe(0);
  });

  it("cancels a write registered while the work ran at a path the change removed", async () => {
    const { host, trace, owe } = harness();
    await host.vacate({ kind: "delete", paths: ["note.md"], summary: "s" }, async (vacancy) => {
      owe("note.md");
      vacancy.gone(["note.md"]);
    });
    expect(trace).toEqual(["discard note.md"]);
    expect(host.pendingWrites.size).toBe(0);
  });

  it("lands a move's pending writes before it holds the paths", async () => {
    const { host, trace, owe } = harness();
    owe("dir/a.md", { lands: true });
    await host.vacate({ kind: "move", paths: ["dir", "moved"], summary: "s" }, async (vacancy) => {
      trace.push(`work ${held(host, "dir/a.md")}`);
      vacancy.gone(["dir", "moved"]);
    });
    expect(trace).toEqual(["pay dir/a.md", "work dohc is still moving dir."]);
  });

  it("refuses a move whose source still owes a write, and keeps that write", async () => {
    const { host, owe } = harness();
    const write = owe("note.md");
    const work = vi.fn(async () => undefined);
    await expect(
      host.vacate(
        { kind: "move", paths: ["note.md", "chats/note.md"], summary: "s", verb: "archive" },
        work,
      ),
    ).rejects.toThrow(
      "dohc could not archive note.md. Another program still has note.md open, so the last edits are not on disk yet. Close that program. Then archive again.",
    );
    expect(work).not.toHaveBeenCalled();
    expect(host.pendingWrites.get("note.md")).toBe(write);
    expect(host.removalOver("note.md")).toBeNull();
  });

  it("refuses a move whose source write stood down, and lets one on the destination ride", async () => {
    const source = harness();
    source.owe("note.md", { stoodDown: true });
    await expect(
      source.host.vacate({ kind: "move", paths: ["note.md", "b.md"], summary: "s" }, async () => 1),
    ).rejects.toThrow("dohc could not rename note.md. dohc gave up on writing note.md earlier");

    const destination = harness();
    const marker = destination.owe("b.md", { stoodDown: true });
    await expect(
      destination.host.vacate(
        { kind: "move", paths: ["note.md", "b.md"], summary: "s" },
        async () => {
          throw new Error("the disk move failed");
        },
      ),
    ).rejects.toThrow("the disk move failed");
    expect(destination.host.pendingWrites.get("b.md")).toBe(marker);
  });

  it("holds a detached change until its end, and ignores an end after the work threw", async () => {
    const { host } = harness();
    const end = await host.vacate(
      { kind: "move", paths: ["a.md", "b.md"], summary: "s" },
      async (vacancy) => vacancy.detach(),
    );
    expect(held(host, "a.md")).toBe("dohc is still moving a.md.");
    end([]);
    expect(host.removalOver("a.md")).toBeNull();

    let late: ((gone: readonly string[]) => void) | undefined;
    await expect(
      host.vacate({ kind: "move", paths: ["a.md", "b.md"], summary: "s" }, async (vacancy) => {
        late = vacancy.detach();
        throw new Error("policy unreadable");
      }),
    ).rejects.toThrow("policy unreadable");
    expect(host.removalOver("a.md")).toBeNull();
    late?.(["a.md"]);
    expect(host.removalOver("a.md")).toBeNull();
  });

  it("settles a duplicate's sessions in place and holds nothing", async () => {
    const { host, trace, openSession } = harness();
    openSession("a.md");
    await host.vacate({ kind: "duplicate", paths: ["a.md"], summary: "s" }, async () => {
      trace.push(`work ${held(host, "a.md")}`);
    });
    expect(trace).toEqual(["settle a.md", "work null"]);
    expect(host.sessions.has("a.md")).toBe(true);
  });
});

describe("closeSessions", () => {
  it("tries every session when asked, settles a dead generation, and throws the first failure", async () => {
    const { host, trace, openSession } = harness();
    const failing = openSession("a.md");
    failing.close = async () => {
      throw new Error("release refused");
    };
    openSession("b.md", "dead-generation");
    await expect(host.closeSessions("all", "s", { tryEvery: true })).rejects.toThrow(
      "release refused",
    );
    expect(trace).toEqual(["settle a.md", "settle b.md", "close b.md"]);
  });

  it("throws the failure its caller makes of the note that failed", async () => {
    const { host, trace, openSession } = harness();
    openSession("a.md");
    openSession("b.md").session.settleNow = async () => {
      throw new Error("locked");
    };
    openSession("c.md");
    await expect(
      host.closeSessions("all", "s", {
        failure: (path, error) => new Error(`${path}: ${(error as Error).message}`),
      }),
    ).rejects.toThrow("b.md: locked");
    expect(trace).toEqual(["settle a.md", "close a.md"]);
  });

  it("leaves pending writes alone", async () => {
    const { host, owe } = harness();
    const write = owe("a.md");
    await host.closeSessions(["a.md"], "s");
    expect(host.pendingWrites.get("a.md")).toBe(write);
  });
});

describe("forget", () => {
  it("cancels the pending write at exactly one path", () => {
    const { host, trace, owe } = harness();
    owe("a.md");
    owe("a.md/child.md");
    host.forget("a.md", "an external delete of a.md");
    host.forget("missing.md", "an external delete of missing.md");
    expect(trace).toEqual(["discard a.md"]);
    expect([...host.pendingWrites.keys()]).toEqual(["a.md/child.md"]);
  });

  it("reaches a stood-down destination write while a move runs, so a failed move cannot put it back", async () => {
    const { host, trace, owe } = harness();
    owe("b.md", { stoodDown: true });
    const end = await host.vacate(
      { kind: "move", paths: ["a.md", "b.md"], summary: "s" },
      async (vacancy) => vacancy.detach(),
    );
    // The watcher looks a deleted path up here before it calls `forget`.
    expect(host.pendingWrites.has("b.md")).toBe(true);
    host.forget("b.md", "an external delete of b.md");
    end([]);
    expect(trace).toEqual(["pay b.md", "discard b.md"]);
    expect(host.pendingWrites.size).toBe(0);
  });
});
