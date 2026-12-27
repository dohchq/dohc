import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { RelayHistoryChangedError, RelayWriteOwner, type RelayContinuity } from "./writeOwner";
import type { SqliteDb } from "./types";

function fixture() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(
    "CREATE TABLE work(value INTEGER); CREATE TABLE sync_relay_continuity(singleton INTEGER,stamp INTEGER,nonce TEXT,previous_nonce TEXT); INSERT INTO sync_relay_continuity VALUES(1,0,'initial',NULL)",
  );
  const db: SqliteDb = {
    prepare: (sql) => raw.prepare(sql) as unknown as ReturnType<SqliteDb["prepare"]>,
    close: () => raw.close(),
    exec: (sql) => raw.exec(sql),
  };
  return { raw, db };
}

describe("relay write confirmation", () => {
  it("confirms the committed stamp before returning, and skips continuity for no-op writes", () => {
    const { raw, db } = fixture();
    const calls: string[] = [];
    const continuity: RelayContinuity = {
      confirm(stamp, nonce, previousNonce) {
        expect(stamp).toBe(1);
        expect(previousNonce).toBe("initial");
        expect(
          raw.prepare("SELECT nonce,previous_nonce FROM sync_relay_continuity").get(),
        ).toMatchObject({ nonce, previous_nonce: "initial" });
        expect(raw.prepare("SELECT value FROM work").get()?.value).toBe(7);
        expect(raw.prepare("SELECT stamp FROM sync_relay_continuity").get()?.stamp).toBe(1);
        expect(() => raw.exec("ROLLBACK")).toThrow(/no transaction/);
        calls.push("confirm");
      },
      close() {},
    };
    const owner = new RelayWriteOwner(db, continuity, 0, "initial");
    try {
      expect(
        owner.write(() => {
          raw.exec("INSERT INTO work VALUES(7)");
          return "accepted";
        }),
      ).toBe("accepted");
      calls.push("returned");
      expect(calls).toEqual(["confirm", "returned"]);
      owner.write(() => raw.prepare("SELECT * FROM work").all());
      expect(calls).toEqual(["confirm", "returned"]);
    } finally {
      owner.close();
    }
  });

  it("refuses everything after it was told to fail, and keeps the first reason", () => {
    const { db } = fixture();
    const owner = new RelayWriteOwner(db);
    const reason = new Error("another server took over");
    owner.fail(reason);
    owner.fail(new Error("later"));
    expect(owner.failure).toBe(reason);
    expect(owner.unavailable.aborted).toBe(true);
    expect(() => owner.write(() => 1)).toThrow("unavailable");
    owner.close();

    const closed = new RelayWriteOwner(fixture().db);
    closed.close();
    closed.fail(reason);
    expect(closed.failure).toBeUndefined();
  });

  it("raises the commit number without another change, and confirms it like any commit", () => {
    const { raw, db } = fixture();
    const confirmed: number[] = [];
    const owner = new RelayWriteOwner(
      db,
      { confirm: (stamp) => void confirmed.push(stamp), close: () => {} },
      0,
      "initial",
    );
    owner.raise();
    owner.raise();
    expect(confirmed).toEqual([1, 2]);
    expect(raw.prepare("SELECT stamp FROM sync_relay_continuity").get()?.stamp).toBe(2);
    expect(raw.prepare("SELECT count(*) AS count FROM work").get()?.count).toBe(0);
    expect(() => owner.write(() => owner.raise())).toThrow("Nested");
    expect(() => new RelayWriteOwner(fixture().db).raise()).toThrow("no commit number");
    owner.close();
  });

  it("retires an uncertain confirmation without acknowledging", () => {
    const { raw, db } = fixture();
    const owner = new RelayWriteOwner(
      db,
      {
        confirm() {
          throw new Error("lost confirmation result");
        },
        close() {},
      },
      0,
      "initial",
    );
    try {
      const standing = owner.captureStanding();
      expect(() => owner.write(() => raw.exec("INSERT INTO work VALUES(7)"))).toThrow(
        /lost confirmation/,
      );
      expect(raw.prepare("SELECT value FROM work").get()?.value).toBe(7);
      expect(raw.prepare("SELECT stamp FROM sync_relay_continuity").get()?.stamp).toBe(1);
      expect(standing).toThrow(/unavailable/);
      expect(() => owner.write(() => {})).toThrow(/unavailable/);
    } finally {
      owner.close();
    }
  });

  it.each(["COMMIT", "ROLLBACK"])("keeps the first error when %s fails", (failing) => {
    const { raw, db } = fixture();
    const owner = new RelayWriteOwner(
      {
        ...db,
        exec(sql) {
          if (sql === failing) throw new Error(`${sql} failed`);
          raw.exec(sql);
        },
      },
      undefined,
    );
    try {
      expect(() =>
        owner.write(() => {
          if (failing === "ROLLBACK") throw new Error("disk full");
        }),
      ).toThrow();
      expect(owner.unavailable.aborted).toBe(true);
      expect(owner.failure).toMatchObject({
        message: failing === "ROLLBACK" ? "disk full" : "COMMIT failed",
      });
    } finally {
      owner.close();
    }
  });

  it("tells a changed marker from a failed write, and a close from both", () => {
    const { raw, db } = fixture();
    const owner = new RelayWriteOwner(db, { confirm() {}, close() {} }, 0, "initial");
    raw.exec("UPDATE sync_relay_continuity SET nonce='another writer'");
    expect(() => owner.write(() => raw.exec("INSERT INTO work VALUES(7)"))).toThrow(
      RelayHistoryChangedError,
    );
    expect(owner.failure).toBeInstanceOf(RelayHistoryChangedError);
    expect(raw.prepare("SELECT * FROM work").all()).toEqual([]);
    owner.close();

    const closed = new RelayWriteOwner(fixture().db);
    closed.close();
    expect(closed.unavailable.aborted).toBe(true);
    expect(closed.failure).toBeUndefined();
  });

  it("does not update the record before a transaction commits", () => {
    const { raw, db } = fixture();
    let confirmed = false;
    const owner = new RelayWriteOwner(
      db,
      {
        confirm() {
          confirmed = true;
        },
        close() {},
      },
      0,
      "initial",
    );
    try {
      expect(() =>
        owner.write(() => {
          raw.exec("INSERT INTO work VALUES(7)");
          throw new Error("refused");
        }),
      ).toThrow(/refused/);
      expect(raw.prepare("SELECT * FROM work").all()).toEqual([]);
      expect(raw.prepare("SELECT stamp,nonce FROM sync_relay_continuity").get()).toMatchObject({
        stamp: 0,
        nonce: "initial",
      });
      expect(confirmed).toBe(false);
      expect(owner.unavailable.aborted).toBe(false);
    } finally {
      owner.close();
    }
  });
});
