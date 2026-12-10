import { stat } from "node:fs/promises";
import { formatStoredBytes } from "@dohc/cli/account";
import { openRunningRelay } from "./relaySnapshot";

type AccountBytes = { userId: string; bytes: number };
type RelayUsage = Awaited<ReturnType<typeof readRelayUsage>>;

const accountQueries = {
  owners:
    "SELECT w.owner_user_id AS id, u.usage_bytes AS bytes FROM sync_relay_workspace_usage u JOIN sync_relay_workspaces w USING(workspace_id)",
  messages: "SELECT user_id AS id, stored_bytes AS bytes FROM sync_relay_direct_usage",
  attachments:
    "SELECT user_id AS id, stored_bytes AS bytes FROM sync_relay_direct_attachment_usage",
  staged:
    "SELECT uploader_user_id AS id, byte_length AS bytes FROM sync_relay_direct_attachments WHERE conversation_id IS NULL",
};

/** Every figure comes from one read transaction, so they describe the same moment. */
export async function readRelayUsage(relayPath: string) {
  const db = await openRunningRelay(relayPath);
  try {
    db.exec("BEGIN");
    const accounts = Object.fromEntries(
      Object.entries(accountQueries).map(([name, sql]) => [
        name,
        db
          .prepare(
            `SELECT id, sum(bytes) AS bytes FROM (${sql}) GROUP BY id HAVING sum(bytes) > 0 ORDER BY bytes DESC, id`,
          )
          .all()
          .map((row) => ({ userId: String(row.id), bytes: Number(row.bytes) })),
      ]),
    ) as Record<keyof typeof accountQueries, AccountBytes[]>;
    // The relay creates this table with the first dataset file.
    const datasets = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sync_relay_dataset_files'")
      .get();
    const totals = db
      .prepare(
        `SELECT (SELECT count(DISTINCT owner_user_id) FROM sync_relay_workspaces) AS ownerCount,
          (SELECT count(*) FROM sync_relay_workspaces) AS workspaces,
          (SELECT coalesce(sum(byte_length), 0) FROM sync_relay_blobs) AS blobs,
          ${datasets ? "(SELECT coalesce(sum(json_extract(metadata, '$.byteLength')), 0) FROM sync_relay_dataset_files)" : 0} AS datasetFiles,
          (SELECT coalesce(sum(byte_length), 0) FROM sync_relay_direct_attachments) AS directAttachments,
          page_size AS pageSize, page_count AS pages, freelist_count AS freePages
        FROM pragma_page_size(), pragma_page_count(), pragma_freelist_count()`,
      )
      .get() as Record<string, number>;
    const [file, wal] = await Promise.all([stat(relayPath), stat(relayPath + "-wal")]);
    db.exec("COMMIT");
    return { accounts, totals, file: file.size, wal: wal.size };
  } finally {
    db.close();
  }
}

const bytes = (n: number) =>
  n < 1024 ? formatStoredBytes(n) : `${n} bytes (${formatStoredBytes(n)})`;
const sum = (list: AccountBytes[]) => list.reduce((total, { bytes }) => total + bytes, 0);

/** Account ids appear only when `top` asks for them. */
export function formatRelayUsage({ accounts, totals: t, file, wal }: RelayUsage, top = 0): string {
  const sizes = accounts.owners.map((owner) => owner.bytes).reverse();
  // Nearest rank: the smallest size with at least that fraction of owners at or below it.
  const rank = (fraction: number) => bytes(sizes[Math.ceil(fraction * sizes.length) - 1] ?? 0);
  const spread = (label: string, list: AccountBytes[]) =>
    `  ${label}: total ${bytes(sum(list))}, largest ${bytes(list[0]?.bytes ?? 0)}, accounts ${list.length}`;
  const counted = sum(accounts.owners) + sum(accounts.messages) + sum(accounts.attachments);
  return [
    `Workspace owners: ${t.ownerCount}, with ${t.workspaces} workspaces. ${sizes.length} owners have stored bytes.`,
    `Stored bytes per owner with any, percentiles by nearest rank: total ${bytes(sum(accounts.owners))}, median ${rank(0.5)}, 90th percentile ${rank(0.9)}, largest ${rank(1)}`,
    "Direct messages, which belong to no workspace:",
    spread("message text", accounts.messages),
    spread("sent attachments", accounts.attachments),
    spread("staged attachments, not yet sent or counted", accounts.staged),
    "File contents:",
    `  workspace files ${bytes(t.blobs)}`,
    `  dataset files ${bytes(t.datasetFiles)}`,
    `  direct message attachments, sent and staged, ${bytes(t.directAttachments)}`,
    `  total ${bytes(t.blobs + t.datasetFiles + t.directAttachments)}, beside ${bytes(counted)} counted toward storage limits`,
    `Database: file ${bytes(file)}, write-ahead log ${bytes(wal)}, ${t.pages} pages of ${t.pageSize} bytes, ${t.freePages} free`,
    ...(top > 0 ? [`Largest ${Math.min(top, sizes.length)} owners by stored bytes:`] : []),
    ...accounts.owners.slice(0, top).map((owner) => `  ${owner.userId} ${bytes(owner.bytes)}`),
  ].join("\n");
}
