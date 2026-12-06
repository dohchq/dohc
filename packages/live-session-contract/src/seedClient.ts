import { createHash } from "node:crypto";

function hashed(domain: string, fields: readonly string[]): number {
  const hash = createHash("sha256").update(domain);
  for (const field of fields) {
    const bytes = Buffer.from(field),
      length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return Math.max(1, hash.digest().readUInt32BE(0));
}

/**
 * The Yjs client an editor seeds a note's lineage under, as `dohc_engine_collab::seed_client_id` derives it from the
 * note's workspace, version, object, content kind, head moment and head blob. Format 2 seeds use their own domain.
 */
export function seedClientId(fields: readonly string[], schemaVersion: 1 | 2): number {
  return hashed(
    schemaVersion === 2 ? "dohc:ydoc-seed-client:v1-format2" : "dohc:ydoc-seed-client:v1",
    fields,
  );
}

/**
 * The format-2 seed client for a file whose import stores a link's short spelling, which an older build's import
 * stores differently, so one client never names two different seeds of one file. It is
 * `dohc_engine_collab::reshaped_seed_client_id`, and never either client `seedClientId` gives the same fields.
 */
export function reshapedSeedClientId(fields: readonly string[]): number {
  const older = [seedClientId(fields, 1), seedClientId(fields, 2)];
  for (let attempt = 0; ; attempt += 1) {
    const id = hashed(
      "dohc:ydoc-seed-client:v2-format2",
      attempt === 0 ? fields : [...fields, String(attempt)],
    );
    if (!older.includes(id)) return id;
  }
}
