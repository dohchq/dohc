import { closeProof } from "./closeProof.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client, Pool } from "pg";

export function nativeProofDatabase(
  connectionString: string,
  prefix: "owner_native" | "desktop_named" | "share_web_native" | "service_activation",
  connectionTimeoutMillis: number,
) {
  const schema = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  const admin = new Client({ connectionString, connectionTimeoutMillis });
  const pool = new Pool({
    connectionString,
    options: `-c search_path=${schema}`,
    connectionTimeoutMillis,
  });
  let schemaCreated = false;
  return {
    async open() {
      await admin.connect();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;
      for (const migration of ["0001_better_auth.sql", "0007_session_client_kind.sql"])
        await pool.query(
          readFileSync(
            new URL(
              `../../../../packages/workspace-postgres/src/db/migrations/${migration}`,
              import.meta.url,
            ),
            "utf8",
          ),
        );
      return pool;
    },
    close() {
      return closeProof("Proof database cleanup failed.", [
        () => pool.end(),
        () => (schemaCreated ? admin.query(`DROP SCHEMA "${schema}" CASCADE`) : undefined),
        () => admin.end(),
      ]);
    },
  };
}
