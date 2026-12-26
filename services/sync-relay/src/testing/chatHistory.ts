import { expect, vi } from "vitest";
import type { SyncRelayStorage } from "../storage";
import { CHAT_HISTORY_SCAN_WINDOW } from "../storage/log";
import { inspectDatabase, json, storagePath, writeAfterTransaction, type ChatOp } from "./index";

const MIB = 1024 * 1024;

export const many = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));

export const fileChanges = (count: number): ChatOp[] =>
  many(count, (index) => ({ opKind: "moment.append", payload: { path: `notes/${index}.md` } }));

/** Puts rows straight into the log, numbered from 0 under `originId`. A page of chat reads only the log. */
export function seedLog(
  storage: SyncRelayStorage,
  workspaceId: string,
  originId: string,
  ops: readonly ChatOp[],
): void {
  const db = inspectDatabase(storagePath(storage));
  const insert = db.prepare(`INSERT INTO sync_relay_log
    (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES (?, ?, ?, ?, ?, 1)`);
  db.exec("BEGIN");
  ops.forEach((op, seq) =>
    insert.run(workspaceId, originId, seq, op.opKind, JSON.stringify(op.payload)),
  );
  db.exec("COMMIT");
  db.close();
}

/** Counts the windows a page of one Group reads, and runs `act` once, after the first ends. */
export function watchWindows(storage: SyncRelayStorage, act: () => void = () => {}) {
  const read = storage.fetchChatMessages.bind(storage);
  return vi.spyOn(storage, "fetchChatMessages").mockImplementation((input) => {
    writeAfterTransaction(storage, act);
    act = () => {};
    return read(input);
  });
}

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
 * the same bytes at each limit a page stops at: its messages, and a last window
 * of 2,000 rows or 4 MiB. Either way the cursor names a row of any kind.
 */
export async function expectHiddenChatUnseen(
  storage: SyncRelayStorage,
  workspaceId: string,
  reader: {
    seen(messageId: string): ChatOp;
    hidden(messageId: string, pad?: string): ChatOp;
    /** The windows one answer reads. */
    windows: number;
    /** The page size the reader gets, when it can't ask for one. */
    limit?: number;
    read(page: { limit: number; before?: number }, query: string): Promise<Response>;
  },
): Promise<void> {
  const { seen, hidden, windows, limit = 1 } = reader;
  const filler = (windows - 1) * CHAT_HISTORY_SCAN_WINDOW;
  // Oldest first: a message the reader sees, the hidden row, and what came after it.
  for (const [name, row, newer, firstCursor] of [
    ["messages", hidden("hidden-0"), many(limit, (index) => seen(`seen-0-${index}`)), 3],
    [
      "rows",
      hidden("hidden-1"),
      many(filler + CHAT_HISTORY_SCAN_WINDOW - 1, (index) => hidden(`hidden-1-${index}`)),
      2,
    ],
    [
      "bytes",
      hidden("hidden-2", "x".repeat(2 * MIB)),
      [
        hidden("hidden-2-big", "x".repeat(2.5 * MIB)),
        ...many(filler, (index) => hidden(`hidden-2-${index}`)),
      ],
      3,
    ],
  ] as const) {
    const start = storage.shareLogHead(workspaceId);
    seedLog(storage, workspaceId, `hidden-${name}`, [seen(`seen-${name}`), row, ...newer]);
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
    expect(JSON.parse(asMessage[0]!), name).toMatchObject({ olderCursor: start + firstCursor });
    becomeFileChange(storage, `hidden-${name}`, 1);
    expect(await walk(), name).toEqual(asMessage);
  }
}
