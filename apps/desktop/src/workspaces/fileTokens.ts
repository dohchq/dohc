import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { classifyEngineFilePathForRead } from "@dohc/security-contract/engine-path-floor";
import { resolveWorkspaceFile, WORKSPACE_ASSET_MAX_BYTES } from "./workspaceAssets";

// Read at once for one request, so many widgets checking together don't flood the disk.
const LANES = 4;
const KEPT_HASHES = 4_096;
const CHUNK_BYTES = 256 * 1024;

const missing = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

export const contentToken = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 32);

/**
 * Says what each file holds as a short token, so a widget can tell new content from the content it
 * last showed. Null when a file can't be read now, "gone" when there is none.
 */
export function createFileTokens() {
  // Hashes by file, good while its size and times stay the same.
  const kept = new Map<string, { stamp: string; token: string }>();

  async function tokenOf(rootPath: string, path: string): Promise<string | null> {
    try {
      const file = await resolveWorkspaceFile(rootPath, path, "read");
      const stampOf = (info: { size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
        `${info.size}-${info.mtimeNs}-${info.ctimeNs}`;
      const info = await stat(file.realTarget, { bigint: true });
      if (!info.isFile()) return null;
      const stamp = stampOf(info);
      const secret = [path, file.resolvedPath].some(
        (name) => classifyEngineFilePathForRead(name, process.platform).kind !== "tracked",
      );
      // No hash of a secret is ever handed out, and a very large file is not read just to compare it.
      if (secret || info.size > WORKSPACE_ASSET_MAX_BYTES) return `at-${stamp}`;
      const known = kept.get(file.realTarget);
      if (known?.stamp === stamp) return known.token;
      const handle = await open(file.realTarget, "r");
      let token: string;
      try {
        if (stampOf(await handle.stat({ bigint: true })) !== stamp) return null;
        const hash = createHash("sha256");
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Number(info.size) + 1));
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
          if (bytesRead === 0) break;
          hash.update(buffer.subarray(0, bytesRead));
        }
        token = hash.digest("hex").slice(0, 32);
        // Written while it was read: the activity for that write asks again.
        if (stampOf(await handle.stat({ bigint: true })) !== stamp) return null;
      } finally {
        await handle.close();
      }
      kept.delete(file.realTarget);
      kept.set(file.realTarget, { stamp, token });
      if (kept.size > KEPT_HASHES) kept.delete(kept.keys().next().value!);
      return token;
    } catch (error) {
      return missing(error) ? "gone" : null;
    }
  }

  return async function fileTokens(
    rootPath: string,
    paths: readonly string[],
    // Reads a file that has no copy of its own on this disk, such as one in a received share.
    readShared?: (path: string) => Promise<Uint8Array> | null,
  ): Promise<(string | null)[]> {
    const tokens = new Array<string | null>(paths.length).fill(null);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(LANES, paths.length) }, async () => {
        while (next < paths.length) {
          const at = next++;
          const path = paths[at]!;
          const shared = readShared?.(path);
          tokens[at] = shared
            ? await shared.then(contentToken, (error) => (missing(error) ? "gone" : null))
            : await tokenOf(rootPath, path);
        }
      }),
    );
    return tokens;
  };
}
