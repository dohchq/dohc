import { describe, expect, it } from "vitest";
import { databaseOpLogPath, databaseSyncStrategy } from "./databases";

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
