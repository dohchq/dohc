import { realpath as realpathCallback } from "node:fs";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ProfileTool } from "./agentToolCatalog";

// What the readers of each tool's own conversations in one workspace folder
// share (agentToolDriver.ts). No tool documents its store, so a reader can
// break when a tool changes it (ADR 0015).

export type AgentTool = ProfileTool;
export type ToolThread = { id: string; title: string; updatedAt: string };
// `limit` is how many Codex conversations the list read before it stopped, or
// null when it read every one it needed.
export type ToolThreadList = { threads: ToolThread[]; limit: number | null };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const SHOWN = 50;
const EDGE_BYTES = 64 * 1024;
const MAX_TITLE = 200;

export interface ToolStores {
  env: NodeJS.ProcessEnv;
  home?: string;
}

// The tool's own folder, as its runs find it: `variable`, or `folder` in the
// home folder. Null when the variable is relative, because the tool resolves
// it against the workspace.
export function toolHome(stores: ToolStores, variable: string, folder: string): string | null {
  const set = stores.env[variable];
  if (set) return isAbsolute(set) ? set : null;
  return join(stores.home ?? homedir(), folder);
}

export const folded = (path: string) => {
  const plain = resolve(path).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? plain.toLowerCase() : plain;
};

const realpathNative = promisify(realpathCallback.native);

// A folder as typed, and as the file system names it, which on macOS can
// differ in case from what was typed.
export async function folderForms(path: string): Promise<Set<string>> {
  const forms = new Set([folded(path)]);
  await realpathNative(path).then(
    (real) => forms.add(folded(real)),
    () => undefined,
  );
  return forms;
}

export async function inFolder(forms: Set<string>, path: string): Promise<boolean> {
  for (const form of await folderForms(path)) if (forms.has(form)) return true;
  return false;
}

export const oneLine = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
};

// Whether a list keeps a thread: one not in `held`, with a title that has the search's words.
export function listed(options: { titleContains?: string; held: ReadonlySet<string> }) {
  const wanted = options.titleContains?.toLowerCase();
  return (thread: ToolThread | null): thread is ToolThread =>
    thread !== null &&
    !options.held.has(thread.id) &&
    (!wanted || thread.title.toLowerCase().includes(wanted));
}

// The first and, with `withTail`, the last part of a file, as whole JSON lines.
export async function edges(
  path: string,
  withTail: boolean,
): Promise<{ head: unknown[]; tail: unknown[]; size: number }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const read = async (at: number) => {
      const buffer = Buffer.alloc(Math.min(EDGE_BYTES, size - at));
      await file.read(buffer, 0, buffer.length, at);
      return buffer.toString("utf8");
    };
    const lines = (text: string, dropFirst: boolean, dropLast: boolean) => {
      const parts = text.split("\n");
      return parts.slice(dropFirst ? 1 : 0, dropLast ? -1 : undefined).flatMap((line) => {
        try {
          return [JSON.parse(line) as unknown];
        } catch {
          return [];
        }
      });
    };
    const head = lines(await read(0), false, size > EDGE_BYTES);
    const tail =
      withTail && size > EDGE_BYTES ? lines(await read(size - EDGE_BYTES), true, false) : [];
    return { head, tail, size };
  } finally {
    await file.close();
  }
}

export const field = (entry: unknown, key: string): unknown =>
  typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)[key] : undefined;
