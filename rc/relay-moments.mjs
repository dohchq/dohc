// Disposable test server only. Keep moment identifiers inside the sealed evidence.
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("/data/sync-relay.sqlite", {readOnly:true,timeout:5000});
try {
  const rows = db.prepare(`SELECT workspace_id, origin_id, origin_seq, op_kind, relay_seq, recorded_at_ms,
    json_extract(payload_json,'$.momentId') AS moment_id, json_extract(payload_json,'$.path') AS path,
    json_extract(payload_json,'$.operation') AS operation, json_extract(payload_json,'$.metadata.summary') AS metadata_summary,
    json_extract(payload_json,'$.objectId') AS object_id, json_extract(payload_json,'$.versionId') AS version_id
    FROM sync_relay_log WHERE op_kind='moment.append' ORDER BY relay_seq`).all();
  console.log(JSON.stringify(rows, null, 2));
} finally {
  db.close();
}
