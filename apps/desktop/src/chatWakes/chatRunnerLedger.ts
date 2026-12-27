import { rowFile } from "../rowFile";
import { CHAT_RUNNER_INSTALL_ID_MAX_CHARS } from "@dohc/workspace-contracts/chat-wakes";
import { z } from "zod";
import type { DurableFileOperations } from "../atomicReplaceFile";

// Each workspace this computer has told the server about its agents, by
// account and install, saved in the desktop's state folder before the
// declaration goes out. A withdrawal takes its row away only once the server
// confirms it. So a withdrawal that failed, offline or at sign-out, is tried
// again the next time that account signs in here, and never with another
// account's sign-in. It holds IDs only: no credentials.

const ChatRunnerLedgerEntry = z.strictObject({
  /** The account scope, as chatShareSessionKey names it. */
  account: z.string().min(1).max(4_096),
  installId: z.string().min(1).max(CHAT_RUNNER_INSTALL_ID_MAX_CHARS),
  workspaceId: z.string().min(1).max(1_024),
});
export type ChatRunnerLedgerEntry = z.infer<typeof ChatRunnerLedgerEntry>;

/** The saved declarations could not be read. Nothing is declared until it can be, and the file is left as it is. */
export class ChatRunnerLedgerUnreadableError extends Error {
  constructor(cause?: unknown) {
    super("dohc could not read which workspaces this computer declared its agents for.", { cause });
    this.name = "ChatRunnerLedgerUnreadableError";
  }
}

export interface ChatRunnerLedger {
  list(): Promise<ChatRunnerLedgerEntry[]>;
  add(entry: ChatRunnerLedgerEntry): Promise<void>;
  remove(entry: ChatRunnerLedgerEntry): Promise<void>;
}

const same = (a: ChatRunnerLedgerEntry, b: ChatRunnerLedgerEntry) =>
  a.account === b.account && a.installId === b.installId && a.workspaceId === b.workspaceId;

/** Every read, change, and write runs after the one before it settles. */
export function createChatRunnerLedger(
  file: string,
  operations?: DurableFileOperations,
): ChatRunnerLedger {
  const { serial, read, write } = rowFile(
    file,
    z.array(ChatRunnerLedgerEntry),
    ChatRunnerLedgerUnreadableError,
    operations,
  );
  return {
    list: () => serial(read),
    add: (entry) =>
      serial(async () => {
        const rows = await read();
        if (!rows.some((row) => same(row, entry))) await write([...rows, entry]);
      }),
    remove: (entry) =>
      serial(async () => {
        const rows = await read();
        if (rows.some((row) => same(row, entry)))
          await write(rows.filter((row) => !same(row, entry)));
      }),
  };
}
