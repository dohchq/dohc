// Harvest real Y.Doc fixtures from a copy of a dogfood engine.db.
//
// SAFETY: this script must only ever be pointed at a consistent copy, such as
// a SQLite online backup. Never raw-copy a live engine.db or its WAL. It
// refuses paths that resolve (symlinks, junctions, 8.3 short names) to a live
// workspace layout (.dohc/engine/engine.db) and opens read-only regardless. Harvested
// fixtures can contain personal content: they land in
// crates/yrs-interop/fixtures/harvested/, which is gitignored — they stay
// LOCAL and are never committed.
//
// Usage: node harvest.mjs <path-to-copied-engine.db>

import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { decodeUpdate } from "yjs";

const dbPath = process.argv[2];
if (!dbPath) {
  console.error("usage: node harvest.mjs <path-to-COPIED-engine.db>  (Node >= 22.13)");
  process.exit(1);
}
// realpathSync.NATIVE first: the live-DB refusal must see through symlinks,
// junctions, and Windows 8.3 short-name aliases (DOHC~1). The JS
// implementation (fs.realpathSync) resolves links but does not expand 8.3
// aliases; only the native GetFinalPathNameByHandle path does.
let realPath;
try {
  realPath = realpathSync.native(resolve(dbPath));
} catch (error) {
  console.error(`cannot resolve ${dbPath}: ${error.message}`);
  process.exit(1);
}
if (/[\\/]\.dohc[\\/]engine[\\/]engine\.db$/i.test(realPath)) {
  console.error(
    "refusing: this resolves to a LIVE workspace engine.db; harvest only from a copy.",
  );
  process.exit(1);
}

// Validate the source before touching the existing fixture corpus: a typo or
// corrupt copy must not destroy the previous harvested fixtures. Stage into a
// temp sibling dir and swap in only after a fully successful harvest.
const fixturesRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
const outDir = join(fixturesRoot, "harvested");
mkdirSync(fixturesRoot, { recursive: true });
const db = new DatabaseSync(realPath, { readOnly: true });
const workDir = mkdtempSync(join(fixturesRoot, "harvest-stage-"));
const stageDir = join(workDir, "next");
const backupDir = join(workDir, "previous");
let restoreNeeded = false;

try {
  mkdirSync(stageDir);
  const integrity = db.prepare("PRAGMA integrity_check").get();
  if (integrity.integrity_check !== "ok") {
    throw new Error(`integrity_check failed: ${JSON.stringify(integrity)}`);
  }

  const blob = db.prepare("SELECT bytes FROM binary_blobs WHERE sha256 = ?");
  function readBlob(sha) {
    const row = blob.get(sha);
    if (!row) throw new Error(`missing blob ${sha}`);
    // SQLite integrity checks do not validate the Yjs payload.
    decodeUpdate(row.bytes);
    return row.bytes;
  }

  const docs = db
    .prepare(
      "SELECT workspace_id, version_id, object_id, content_kind FROM ydoc_docs ORDER BY object_id",
    )
    .all();

  if (!docs.length) throw new Error("The copy contains no Y.Doc documents.");
  const manifest = [];
  let n = 0;
  for (const doc of docs) {
    n += 1;
    const name = `doc-${String(n).padStart(2, "0")}`;
    const dir = join(stageDir, name);
    mkdirSync(dir, { recursive: true });
    const key = [doc.workspace_id, doc.version_id, doc.object_id];

    const snapshot = db
      .prepare(
        `SELECT up_to_seq, snapshot_blob_sha256 FROM ydoc_snapshots
          WHERE workspace_id = ? AND version_id = ? AND object_id = ?
          ORDER BY up_to_seq DESC LIMIT 1`,
      )
      .get(...key);
    let fromSeq = 0;
    const files = [];
    if (snapshot) {
      writeFileSync(join(dir, "snapshot.bin"), readBlob(snapshot.snapshot_blob_sha256));
      files.push("snapshot.bin");
      fromSeq = Number(snapshot.up_to_seq);
    }
    const updates = db
      .prepare(
        `SELECT seq, update_blob_sha256 FROM ydoc_updates
          WHERE workspace_id = ? AND version_id = ? AND object_id = ? AND seq > ?
          ORDER BY seq ASC`,
      )
      .all(...key, fromSeq);
    for (const u of updates) {
      const file = `update-${String(u.seq).padStart(4, "0")}.bin`;
      writeFileSync(join(dir, file), readBlob(u.update_blob_sha256));
      files.push(file);
    }
    if (!files.length) throw new Error(`${name} has no snapshot or updates.`);
    manifest.push({ name, files });
    console.log(`${name}: kind=${doc.content_kind} snapshot=${!!snapshot} updates=${updates.length}`);
  }

  writeFileSync(join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // Keep the previous corpus in the ignored staging directory until the new one is in place.
  if (existsSync(outDir)) {
    renameSync(outDir, backupDir);
    restoreNeeded = true;
  }
  renameSync(stageDir, outDir);
  restoreNeeded = false;
  console.log(`harvested ${manifest.length} docs into ${outDir} (LOCAL ONLY — gitignored)`);
} catch (error) {
  console.error(`harvest failed: ${error.message}`);
  process.exitCode = 1;
  if (restoreNeeded) {
    try {
      renameSync(backupDir, outDir);
      restoreNeeded = false;
    } catch (restoreError) {
      console.error(`could not restore previous fixtures from ${backupDir}: ${restoreError.message}`);
    }
  }
} finally {
  db.close();
  if (!restoreNeeded) rmSync(workDir, { recursive: true, force: true });
}
