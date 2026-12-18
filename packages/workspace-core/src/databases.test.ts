import { describe, expect, it } from "vitest";
import {
  classifyDatabaseFile,
  databaseOpLogPath,
  databaseSyncStrategy,
  isDatabaseSidecar,
} from "./databases";

describe("classifyDatabaseFile", () => {
  it("treats a user .sqlite/.db outside .dohc as visible user data", () => {
    expect(classifyDatabaseFile("finance/wallet.sqlite")).toBe("visible-user");
    expect(classifyDatabaseFile("data/contacts.db")).toBe("visible-user");
    expect(classifyDatabaseFile("notes/log.sqlite3")).toBe("visible-user");
  });

  it("treats databases under .dohc as hidden internal caches", () => {
    expect(classifyDatabaseFile(".dohc/databases/index.sqlite")).toBe("hidden-internal");
    expect(classifyDatabaseFile(".dohc/cache/thumbs.db")).toBe("hidden-internal");
    for (const name of [".DOHC", ".Dohc", ".do‍hc"]) {
      expect(classifyDatabaseFile(`nested/${name}/engine/store.db`)).toBe("hidden-internal");
      expect(databaseSyncStrategy(`nested/${name}/engine/store.db`)).toBe("ignore");
    }
    expect(classifyDatabaseFile("my-dohc/notes.db")).toBe("visible-user");
  });

  it("treats WAL/SHM/journal sidecars as sidecars regardless of location", () => {
    expect(classifyDatabaseFile("finance/wallet.sqlite-wal")).toBe("sidecar");
    expect(classifyDatabaseFile("finance/wallet.sqlite-shm")).toBe("sidecar");
    expect(classifyDatabaseFile("data/contacts.db-journal")).toBe("sidecar");
    expect(classifyDatabaseFile("notes/log.sqlite3-wal")).toBe("sidecar");
    expect(isDatabaseSidecar("finance/wallet.sqlite-wal")).toBe(true);
    expect(isDatabaseSidecar("finance/wallet.sqlite")).toBe(false);
  });
});

describe("databaseSyncStrategy (raw bytes are never CRDT-synced)", () => {
  it("never syncs sidecars or hidden internal databases as files", () => {
    expect(databaseSyncStrategy("finance/wallet.sqlite-wal")).toBe("ignore");
    expect(databaseSyncStrategy(".dohc/databases/index.sqlite")).toBe("ignore");
  });
});

describe("database operation log", () => {
  it("never maps two database paths to the same op log (slug ambiguity)", () => {
    // Both slug to a_b.sqlite — the path tag must keep their logs separate, or
    // unrelated operations and versions would interleave in one log.
    expect(databaseOpLogPath("a/b.sqlite")).not.toBe(databaseOpLogPath("a_b.sqlite"));
  });
});
