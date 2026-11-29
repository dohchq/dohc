import { createHash } from "node:crypto";

/**
 * The Yjs client an editor seeds a note's lineage under, as `dohc_engine_collab::seed_client_id` derives it from the
 * note's workspace, version, object, content kind, head moment and head blob. Format 2 seeds use their own domain.
 */
export function seedClientId(fields: readonly string[], schemaVersion: 1 | 2): number {
  const hash = createHash("sha256").update(
    schemaVersion === 2 ? "dohc:ydoc-seed-client:v1-format2" : "dohc:ydoc-seed-client:v1",
  );
  for (const field of fields) {
    const bytes = Buffer.from(field),
      length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  }
  return Math.max(1, hash.digest().readUInt32BE(0));
}
