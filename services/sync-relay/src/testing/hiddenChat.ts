import { expect } from "vitest";
import type { SyncRelayStorage } from "../storage";
import { CHAT_HISTORY_SCAN_WINDOW } from "../storage/log";
import { inspectDatabase, json, storagePath, type ChatOp } from "./index";

const MIB = 1024 * 1024;

/** Turns a seeded message into a file change of the same size, so nothing else in the log differs. */
export function becomeFileChange(storage: SyncRelayStorage, originId: string, originSeq: number) {
  const db = inspectDatabase(storagePath(storage));
  const where = "WHERE origin_id = ? AND origin_seq = ?";
  const row = db
    .prepare(`SELECT length(payload_json) AS size FROM sync_relay_log ${where}`)
    .get(originId, originSeq)!;
  const file = { path: "notes/hidden.md", pad: "" };
  file.pad = "x".repeat(Number(row.size) - JSON.stringify(file).length);
  db.prepare(`UPDATE sync_relay_log SET op_kind = 'moment.append', payload_json = ? ${where}`).run(
    JSON.stringify(file),
    originId,
    originSeq,
  );
  db.close();
}

/**
 * Reads back through a chat twice: while a row the reader can't see is a
 * message, and once it is a file change of the same size. The answers must be
 * the same bytes at each limit a page stops at: its messages, 2,000 rows and
 * 4 MiB. The 2,000 rows are of every kind; only the home's owner's are not.
 */
export async function expectHiddenChatUnseen(
  storage: SyncRelayStorage,
  workspaceId: string,
  reader: {
    seen(messageId: string): ChatOp;
    hidden(messageId: string, pad?: string): ChatOp;
    /** The page size the reader gets, when it can't ask for one. */
    limit?: number;
    read(page: { limit: number; before?: number }, query: string): Promise<Response>;
  },
): Promise<void> {
  const { seen, hidden, limit = 1 } = reader;
  const many = (count: number, make: (index: number) => ChatOp) =>
    Array.from({ length: count }, (_, index) => make(index));
  const db = inspectDatabase(storagePath(storage));
  // Rows go straight in: a page reads only the log.
  const insert = db.prepare(`INSERT INTO sync_relay_log
    (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES (?, ?, ?, ?, ?, 1)`);
  for (const [name, row, newer] of [
    ["messages", hidden("hidden-0"), many(limit, (index) => seen(`seen-0-${index}`))],
    [
      "rows",
      hidden("hidden-1"),
      many(CHAT_HISTORY_SCAN_WINDOW - 1, (index) => hidden(`hidden-1-${index}`)),
    ],
    [
      "bytes",
      hidden("hidden-2", "x".repeat(2 * MIB)),
      [hidden("hidden-2-0", "x".repeat(2.5 * MIB))],
    ],
  ] as const) {
    const start = storage.shareLogHead(workspaceId);
    db.exec("BEGIN");
    [seen(`seen-${name}`), row, ...newer].forEach((op, seq) =>
      insert.run(workspaceId, `hidden-${name}`, seq, op.opKind, JSON.stringify(op.payload)),
    );
    db.exec("COMMIT");
    const walk = async () => {
      const answers: string[] = [];
      let before: number | undefined;
      for (;;) {
        const page = { limit, ...(before === undefined ? {} : { before }) };
        const query = new URLSearchParams(
          Object.entries(page).map(([key, value]) => [key, String(value)]),
        ).toString();
        const response = await reader.read(page, query);
        answers.push(await response.clone().text());
        expect(response.status, answers.at(-1)).toBe(200);
        const { olderCursor } = (await json(response)) as { olderCursor: number | null };
        if (olderCursor === null || olderCursor <= start) return answers;
        before = olderCursor;
      }
    };
    const asMessage = await walk();
    expect(asMessage.join(), name).toContain(`"seen-${name}"`);
    expect(asMessage.join(), name).not.toContain('"hidden-');
    becomeFileChange(storage, `hidden-${name}`, 1);
    const asFile = await walk();
    expect(asFile, name).toEqual(asMessage);
    if (name === "rows")
      expect(JSON.parse(asFile[0]!), name).toMatchObject({ olderCursor: start + 2 });
  }
  db.close();
}
