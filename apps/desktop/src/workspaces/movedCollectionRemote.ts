import type { CloudCredentials } from "./cloudCredentialStore";
import { createRemoteDatasetData, type RemoteDatasetData } from "./remoteDataset";

export const MOVED_COLLECTION_SIGN_IN = "Sign in to the server that hosts this Collection.";

// A Collection that moved to a server, as this computer reaches it there:
// with the session for the workspace, only at the origin it moved to, and
// following no redirect, so no other server's answer is taken as the
// Collection's.
export async function movedCollectionRemote<Credentials extends CloudCredentials>(input: {
  workspaceId: string;
  targetOrigin: string;
  session: Promise<{ credentials: Credentials; credentialGeneration: number }>;
  signal: AbortSignal;
  assertCurrent(): void;
  currentCredentialGeneration(): number;
  relayJson(credentials: Credentials, path: string, init: RequestInit): Promise<unknown>;
}): Promise<{ credentials: Credentials; credentialGeneration: number; data: RemoteDatasetData }> {
  const { credentials, credentialGeneration } = await input.session;
  input.assertCurrent();
  if (!credentials.relayUrl || new URL(credentials.relayUrl).origin !== input.targetOrigin)
    throw new Error(MOVED_COLLECTION_SIGN_IN);
  const data = createRemoteDatasetData({
    workspaceId: input.workspaceId,
    credentials,
    credentialGeneration,
    signal: input.signal,
    currentCredentialGeneration: input.currentCredentialGeneration,
    assertCurrent: input.assertCurrent,
    relayJson: (_credentials, path, init) =>
      input.relayJson(credentials, path, { ...init, redirect: "error" }),
  });
  return { credentials, credentialGeneration, data };
}
