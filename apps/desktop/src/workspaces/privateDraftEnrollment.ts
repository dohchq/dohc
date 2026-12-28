import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { atomicCreateFile } from "../atomicReplaceFile";
import { workspaceRemoteMatchesCredentials } from "./chatRelayIdentity";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { RegistryEntry } from "./registryStore";
import { shareViewIsPresent } from "./shareViewMarker";
import { folderIdentityKey, folderIdentitySync } from "./workspaceRootIdentity";

type Home = Pick<
  RegistryEntry,
  "workspaceId" | "rootPath" | "remote" | "pausedRemote" | "shareView"
>;

export interface DraftSession {
  home: Home;
  credentials: CloudCredentials | null;
  generation: number;
  attachmentId: symbol;
  /** Digest of the binding the engine verified when opening this folder. */
  binding: string;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** A missing paired folder cannot be inventoried from the desktop alone. */
export async function mayHaveDraftOwner(directory: string, workspaceId: string) {
  try {
    const prefix = digest(workspaceId) + ".";
    return (await readdir(directory)).some((name) => name.startsWith(prefix));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function ownerKey({ home, credentials, binding }: DraftSession, enroll: boolean) {
  if (
    !credentials?.userId ||
    !credentials.token ||
    !credentials.serverUrl ||
    shareViewIsPresent(home.shareView) ||
    !/^[a-f0-9]{64}$/u.test(binding)
  )
    return null;
  const remote = home.remote ?? home.pausedRemote;
  // An unlinked folder may recover an existing enrollment after Forget.
  // It cannot authorize the creation of one.
  if (remote ? !workspaceRemoteMatchesCredentials(remote, credentials) : enroll) return null;
  const physical = folderIdentitySync(home.rootPath);
  if (!physical) return null;
  return digest(
    JSON.stringify([
      home.workspaceId,
      folderIdentityKey(physical),
      binding,
      credentials.serverUrl.replace(/\/+$/u, ""),
      credentials.userId,
    ]),
  );
}

/** Keep one independent proof per owner and attachment location, outside the
 * workspace. Only the digest of this proof belongs in a staged filename. */
export async function draftEnrollment(
  directory: string,
  current: () => DraftSession | null,
  mode: "recover" | "enroll",
) {
  const session = current();
  const enrolling = mode === "enroll";
  if (!session) return null;
  const key = ownerKey(session, enrolling);
  if (key === null) return null;
  const path = join(directory, digest(session.home.workspaceId) + "." + key);
  const stillCurrent = () => {
    const next = current();
    return (
      !!next &&
      session.attachmentId === next.attachmentId &&
      session.generation === next.generation &&
      ownerKey(next, enrolling) === key
    );
  };
  const read = async () =>
    readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
  let secret = await read();
  if (secret === null && enrolling) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!stillCurrent()) return null;
    await atomicCreateFile(path, randomBytes(32).toString("hex"), 0o600);
    secret = await read();
  }
  if (!secret || !/^[a-f0-9]{64}$/u.test(secret) || !stillCurrent()) return null;
  const proof = digest(JSON.stringify([key, secret]));
  return { proof, stamp: digest(proof).slice(0, 32), stillCurrent };
}
