// A stand-in for the dohc app. The real MCP server sends it the requests it would send the
// app, so tool names, descriptions, schemas, and result shapes all come from this checkout.
// Document and file writes change the case's workspace folder as the app would. Every other
// request gets the answer the case lists, and an unlisted one is recorded so the sample ends
// as an error instead of grading an agent against an app that does not answer.

import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { ToolContext } from "../src/tools";
import type { DesktopAnswer } from "./case";

type DesktopRequest = NonNullable<ToolContext["request"]>;
type Args = Record<string, unknown>;

/** Workspace files a sample can report, excluding desktop state. */
export async function sampleFiles(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.flatMap((entry) => {
    if (!entry.isFile()) return [];
    const absolute = join(entry.parentPath, entry.name);
    const rel = relative(root, absolute).split(sep).join("/");
    return rel === ".dohc" || rel.startsWith(".dohc/") ? [] : [{ absolute, rel }];
  });
}

async function readText(root: string, path: string): Promise<string | undefined> {
  return readFile(join(root, path), "utf8").catch(() => undefined);
}

export async function writeText(
  root: string,
  path: string,
  content: string | Buffer,
  onWrite?: (path: string, contentSha256: string) => void,
): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
  if (onWrite) {
    const hash = createHash("sha256").update(content).digest("hex");
    onWrite(path.replaceAll("\\", "/"), hash);
  }
}

export const workspaceVerbs: Record<
  string,
  (
    root: string,
    args: Args,
    onWrite?: (path: string, contentSha256: string) => void,
  ) => Promise<unknown>
> = {
  async documentRead(root, args) {
    const path = String(args.path);
    const markdown = await readText(root, path);
    return markdown === undefined
      ? { ok: false, reason: `${path} does not exist.` }
      : { ok: true, path, markdown };
  },
  async documentEdit(root, args, onWrite) {
    const path = String(args.path);
    const markdown = await readText(root, path);
    if (markdown === undefined) return { ok: false, reason: `${path} does not exist.` };
    const replacement = String(args.replacement);
    if (args.find === undefined) {
      await writeText(root, path, `${markdown.replace(/\n*$/, "")}\n\n${replacement}\n`, onWrite);
      return { ok: true, path, changed: true };
    }
    const find = String(args.find);
    const count = markdown.split(find).length - 1;
    if (count === 0)
      return {
        ok: false,
        reason:
          "The text to replace is not in the document. Read the document again and copy the text exactly.",
      };
    if (count > 1)
      return {
        ok: false,
        reason: `The text to replace occurs ${count} times. Include more of the text around it so it occurs once.`,
      };
    await writeText(
      root,
      path,
      markdown.replace(find, () => replacement),
      onWrite,
    );
    return { ok: true, path, changed: find !== replacement };
  },
  async documentCreate(root, args, onWrite) {
    const path = String(args.path);
    if ((await readText(root, path)) !== undefined)
      return { ok: false, reason: `${path} already exists. Edit it instead.` };
    await writeText(root, path, String(args.markdown ?? ""), onWrite);
    return { ok: true, path };
  },
  async fileWrite(root, args, onWrite) {
    const files = args.files as { path: string; contentBase64: string }[];
    for (const file of files)
      await writeText(root, file.path, Buffer.from(file.contentBase64, "base64"), onWrite);
    return { ok: true, written: files.map((file) => file.path) };
  },
};

export function fakeDesktop(input: {
  root: string;
  answers: Readonly<Record<string, DesktopAnswer>>;
  /** Receives one line per request the case does not answer. */
  unansweredLog: string;
  onWrite?: (path: string, contentSha256: string) => void;
}): DesktopRequest {
  return async (request) => {
    const args = request.args as Args;
    if (Object.hasOwn(input.answers, request.verb)) {
      const answer = input.answers[request.verb];
      return typeof answer === "function"
        ? (answer as (args: Args, root: string) => unknown)(args, input.root)
        : answer;
    }
    const workspaceVerb = workspaceVerbs[request.verb];
    if (workspaceVerb) return workspaceVerb(input.root, args, input.onWrite);
    await appendFile(input.unansweredLog, `${request.verb}\n`);
    throw new Error(`eval: the case lists no answer for the ${request.verb} request`);
  };
}
