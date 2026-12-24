import { createHash, randomUUID } from "node:crypto";
import type { AppData } from "../ipc/bridgeContract";
import type { LocalAppLaunchBackend } from "./localAppLaunch";

// Tells an app's widget which reads the app made and which writes were its own, so the widget can
// show a change made elsewhere. Only hashes and revision numbers leave here, never an input or answer.

const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex")
    .slice(0, 16);

export const appFilesDigest = (files: readonly { path: string; sha256: string }[]) =>
  hash(files.map(({ path, sha256 }) => [path, sha256]).sort());

type Invoke = { operation?: unknown; input?: unknown; dataset?: unknown };

/** The read an answer came from. Null for an answer with no revision to compare. */
export function readData(dataset: string, input: Invoke, answer: unknown): AppData | null {
  const { result, revision } = (answer ?? {}) as { result?: unknown; revision?: unknown };
  if (typeof revision !== "number" || !Number.isSafeInteger(revision)) return null;
  return {
    kind: "read",
    dataset,
    read: hash([input.operation, input.input]),
    answer: hash(result),
    revision,
  };
}

/** Runs a write, and says it is out until it ends, however it ends. */
export async function writeData<T>(
  onData: (data: AppData) => void,
  run: () => Promise<T>,
  saved: (answer: T) => { dataset: string; revision: unknown } | null,
): Promise<T> {
  const id = randomUUID();
  onData({ kind: "write", id });
  let own: ReturnType<typeof saved> = null;
  try {
    const answer = await run();
    own = saved(answer);
    return answer;
  } finally {
    onData({
      kind: "wrote",
      id,
      ...(own && typeof own.revision === "number" && Number.isSafeInteger(own.revision)
        ? { saved: { dataset: own.dataset, revision: own.revision } }
        : {}),
    });
  }
}

export type CollectionFile = { path: string; sha256: string; latestMomentId: string };

/** A backend's `request` for one opened app, which also reports the app's reads and writes. */
export function watchedRequest(
  backend: LocalAppLaunchBackend,
  onData: (data: AppData) => void,
): LocalAppLaunchBackend["request"] {
  const { operation, collectionFiles } = backend;
  // The records this app made here, by path, with the write that made each. `listed` once a listing had it.
  const made = new Map<string, { momentId: string; listed: boolean }>();
  const creating = new Set<Promise<unknown>>();
  const filesToken = (files: readonly CollectionFile[]) => {
    const rest: string[][] = [];
    const paths = new Set<string>();
    for (const file of files) {
      paths.add(file.path);
      const own = made.get(file.path);
      if (own) own.listed = true;
      if (own?.momentId !== file.latestMomentId) rest.push([file.path, file.sha256]);
    }
    for (const [path, own] of made) if (own.listed && !paths.has(path)) rest.push([path, "gone"]);
    return hash(rest);
  };
  return async (publicationId, action, input, signal, activated, visitor) => {
    const run = () => backend.request(publicationId, action, input, signal, activated, visitor);
    const { authorityRevision, ...asked } = (input ?? {}) as Invoke & { authorityRevision: number };
    if (action === "create") {
      const creation = writeData(onData, run, (receipt) => {
        const { path, momentId } = receipt as { path: string; momentId: string };
        if (!made.has(path)) made.set(path, { momentId, listed: false });
        return null;
      });
      const settled = creation.catch(() => {}).finally(() => creating.delete(settled));
      creating.add(settled);
      return creation;
    }
    if (action === "list") {
      const files = async () => collectionFiles?.(publicationId, authorityRevision, signal);
      const at = Date.now();
      const before = await files().catch(() => undefined);
      const answer = await run();
      // After the answer, so the app never waits for it.
      void files()
        .then(async (after) => {
          await Promise.all(creating);
          if (!before || !after) return;
          const tokens = [filesToken(before), filesToken(after)];
          onData({
            kind: "read",
            dataset: "files",
            read: hash(asked),
            answer: hash(answer),
            // Files that changed while they were read: neither token is the answer's.
            token: tokens[0] === tokens[1] ? tokens[0]! : hash(tokens),
            at,
          });
        })
        .catch(() => {});
      return answer;
    }
    if (action !== "invoke" && action !== "query") return run();
    const found =
      typeof asked.operation === "string"
        ? operation?.(
            publicationId,
            authorityRevision,
            asked.operation,
            asked.dataset as string | undefined,
          )
        : null;
    if (!found) return run();
    // Someone the owner views the app as gets other answers than the owner does.
    const dataset = visitor ? `${found.dataset}:${visitor.user?.appUserId ?? ""}` : found.dataset;
    if (!found.readOnly)
      return writeData(onData, run, (answer) => ({
        dataset,
        revision: (answer as { revision?: unknown } | null)?.revision,
      }));
    const answer = await run();
    const data = readData(dataset, asked, answer);
    if (data) onData(data);
    return answer;
  };
}
