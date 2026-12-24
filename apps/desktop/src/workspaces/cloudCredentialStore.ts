import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { atomicReplaceFile } from "../atomicReplaceFile";
import { join } from "node:path";
import { MAX_CLOUD_ORIGIN_LENGTH } from "./cloudConfiguration";

// server session credentials for this desktop install. The token is
// sealed with Electron safeStorage when the OS keychain is available, but
// safeStorage cannot be imported under vitest, so the cipher is injected;
// this module stays unit-testable with a temp dir and a fake cipher.

export interface CloudCredentials {
  serverUrl: string;
  relayUrl?: string;
  networkAccess?: "private" | "public";
  email: string;
  // The Better Auth user id (an opaque uuid). This is the stable author key,
  // so a signed-in session cannot exist without it.
  userId: string;
  token: string;
}

/**
 * A sign-in Disconnect removed. It has no token when this computer couldn't read it, as with a locked keychain, and
 * is "unreadable" when the file didn't even say whose it was.
 */
export type RemovedSignIn =
  | (Pick<CloudCredentials, "serverUrl" | "email"> & { token?: string })
  | "unreadable";
/** Whose sign-in the file holds, with what else of it can be read. Null when there is no file. */
export type SavedAccount = (DeletedAccount & { email?: string }) | "unreadable" | null;

export interface DeletedAccount {
  serverUrl: string;
  userId: string;
}

export interface TokenCipher {
  isAvailable(): boolean;
  // encrypt() must return a string safe to embed in JSON (base64).
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

/**
 * Whether this run may seal the token with the OS keychain. A desktop e2e run
 * gives the app its own HOME, where macOS finds no keychain, opens a dialog to
 * create one, and blocks the main process until someone answers. So an
 * unpackaged test run on a Mac never asks the keychain, and the store keeps the
 * token with its plain fallback in the test's own profile.
 */
export function mayUseKeychain(run: {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}): boolean {
  return run.isPackaged || run.platform !== "darwin" || run.env.DOHC_DESKTOP_TEST !== "1";
}

export interface SystemCredentialStorage {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend(): string;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/**
 * Whether Electron's credential storage encrypts with a key the system keeps.
 * On Linux it falls back to a key fixed in its own source (basic_text) when
 * no keyring answers, and reports unknown before it has chosen one. Neither
 * keeps a secret, so neither counts.
 */
function encryptsWithSystemKey(platform: NodeJS.Platform, linuxBackend: string | null): boolean {
  return platform !== "linux" || (linuxBackend !== "basic_text" && linuxBackend !== "unknown");
}

/** A cipher that reads as available only when it seals with a key the system keeps. */
export function systemKeyCipherFor(
  storage: SystemCredentialStorage,
  run: { isPackaged: boolean; platform: NodeJS.Platform; env: NodeJS.ProcessEnv },
): TokenCipher | undefined {
  if (!mayUseKeychain(run)) return undefined;
  return {
    isAvailable: () =>
      storage.isEncryptionAvailable() &&
      encryptsWithSystemKey(
        run.platform,
        run.platform === "linux" ? storage.getSelectedStorageBackend() : null,
      ),
    encrypt: (plain) => storage.encryptString(plain).toString("base64"),
    decrypt: (cipherText) => storage.decryptString(Buffer.from(cipherText, "base64")),
  };
}

const FILE_NAME = "dohc-cloud.json";
const INVALID_FILE_NAME = "dohc-cloud-invalid.json";
const DELETED_FILE_NAME = "dohc-cloud-deleted.json";
const MAX_CLOUD_CREDENTIAL_EMAIL_LENGTH = 320;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isCloudCredentialEmail(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CLOUD_CREDENTIAL_EMAIL_LENGTH
  );
}

export function createCloudCredentialStore(options: { dir: string; cipher?: TokenCipher }) {
  const { dir, cipher } = options;
  const file = join(dir, FILE_NAME);
  const invalidFile = join(dir, INVALID_FILE_NAME);
  const deletedFile = join(dir, DELETED_FILE_NAME);

  /** The saved record, with its account checked and the rest as it is. Null when there is no file. */
  async function readRecord() {
    // Unlike the workspace registry, a missing, corrupt, or foreign
    // credential file is not data loss — it just means "logged out" — so
    // this never throws; the worst outcome is signing in again. Only
    // Disconnect tells a missing file from one it can't read.
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
      // Heal lax perms on existing installs: the file holds a full account
      // credential, so it must be owner-only. No-op/ignored on Windows.
      await chmod(file, 0o600).catch(() => undefined);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "unreadable";
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1) return "unreadable";
    const { serverUrl, userId } = obj;
    if (
      !nonEmptyString(serverUrl) ||
      serverUrl.length > MAX_CLOUD_ORIGIN_LENGTH ||
      !nonEmptyString(userId)
    ) {
      return "unreadable";
    }
    return { ...obj, serverUrl, userId } as Record<string, unknown> & DeletedAccount;
  }

  return {
    async loadAccount(): Promise<SavedAccount> {
      const saved = await readRecord();
      if (saved === null || saved === "unreadable") return saved;
      const { serverUrl, userId, email } = saved;
      return { serverUrl, userId, ...(isCloudCredentialEmail(email) ? { email } : {}) };
    },

    async load(): Promise<CloudCredentials | null> {
      const obj = await readRecord();
      if (obj === null || obj === "unreadable") return null;
      if (!isCloudCredentialEmail(obj.email) || !nonEmptyString(obj.token)) return null;
      let token: string;
      if (obj.token.startsWith("enc:")) {
        // A token sealed on another machine, or orphaned by a keychain
        // reset, is undecryptable; that must read as logged-out, not crash.
        if (!cipher) return null;
        try {
          token = cipher.decrypt(obj.token.slice("enc:".length));
        } catch {
          return null;
        }
      } else if (obj.token.startsWith("plain:")) {
        token = obj.token.slice("plain:".length);
      } else {
        return null;
      }
      // A key that changed (the app's rename) can decrypt to garbage without
      // failing. A real token is visible ASCII, as a request header needs.
      if (!/^[\x21-\x7e]+$/u.test(token)) return null;
      return {
        serverUrl: obj.serverUrl,
        ...(nonEmptyString(obj.relayUrl) ? { relayUrl: obj.relayUrl } : {}),
        ...(obj.networkAccess === "private" || obj.networkAccess === "public"
          ? { networkAccess: obj.networkAccess }
          : {}),
        email: obj.email,
        userId: obj.userId,
        token,
      };
    },

    async save(credentials: CloudCredentials): Promise<void> {
      if (
        !credentials ||
        !nonEmptyString(credentials.serverUrl) ||
        !isCloudCredentialEmail(credentials.email) ||
        !nonEmptyString(credentials.userId) ||
        !nonEmptyString(credentials.token) ||
        (credentials.relayUrl !== undefined && !nonEmptyString(credentials.relayUrl)) ||
        (credentials.networkAccess !== undefined &&
          !["private", "public"].includes(credentials.networkAccess))
      ) {
        throw new Error(
          "Cannot save cloud credentials: serverUrl, email, userId, and token must be non-empty strings; relayUrl must be non-empty when set.",
        );
      }
      // The OS keychain may be absent (Linux without a secret service, CI).
      // The "plain:" prefix documents that fallback on disk so it is never
      // silently lossy, and load() can tell the two formats apart.
      const token = cipher?.isAvailable()
        ? `enc:${cipher.encrypt(credentials.token)}`
        : `plain:${credentials.token}`;
      const payload = {
        version: 1,
        serverUrl: credentials.serverUrl,
        ...(credentials.relayUrl ? { relayUrl: credentials.relayUrl } : {}),
        ...(credentials.networkAccess ? { networkAccess: credentials.networkAccess } : {}),
        email: credentials.email,
        userId: credentials.userId,
        token,
      };
      // 0700 dir + 0600 file: the session token is a full account credential,
      // so it must never be world-readable (the plain: fallback fires exactly
      // on Linux/WSL without a secret service). Mode args are ignored on
      // Windows, so this stays cross-platform safe.
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      // Atomic: write a temp file then rename over the target so a crash or
      // concurrent reader never sees a half-written credential file. The 0600
      // mode is set on the temp file so the rename preserves it.
      await atomicReplaceFile(file, (tmp) =>
        writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 }),
      );
    },

    async clear(): Promise<void> {
      try {
        await unlink(file);
      } catch (error) {
        // Clearing an already-logged-out store is a no-op, not a failure.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },

    // The invalid-session marker: a session the relay proved dead whose
    // credential record could not be deleted. Persisted beside the record so
    // a restart cannot read the dead record back as connected — the marker
    // holds a token hash, never the token, so it needs no sealing.
    async loadInvalidMarker() {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(invalidFile, "utf8"));
      } catch {
        return null;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== 1) return null;
      if (
        !nonEmptyString(obj.serverUrl) ||
        !nonEmptyString(obj.userId) ||
        !nonEmptyString(obj.tokenHash)
      ) {
        return null;
      }
      return {
        serverUrl: obj.serverUrl,
        userId: obj.userId,
        tokenHash: obj.tokenHash,
      };
    },

    async saveInvalidMarker(marker: { serverUrl: string; userId: string; tokenHash: string }) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const payload = { version: 1, ...marker };
      await atomicReplaceFile(invalidFile, (tmp) =>
        writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 }),
      );
    },

    async clearInvalidMarker() {
      try {
        await unlink(invalidFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },

    // Accounts deleted from this computer. A server never reuses a user ID,
    // so the list only grows, and a sign-in to any of them is refused. A
    // missing or unreadable file reads as empty: the server still refuses a
    // deleted account.
    async loadDeletedAccounts(): Promise<DeletedAccount[]> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(deletedFile, "utf8"));
      } catch {
        return [];
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return [];
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== 1 || !Array.isArray(obj.accounts)) return [];
      return obj.accounts.flatMap((entry: unknown) => {
        if (entry === null || typeof entry !== "object") return [];
        const account = entry as Record<string, unknown>;
        return nonEmptyString(account.serverUrl) && nonEmptyString(account.userId)
          ? [{ serverUrl: account.serverUrl, userId: account.userId }]
          : [];
      });
    },

    async saveDeletedAccounts(accounts: DeletedAccount[]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const payload = {
        version: 1,
        accounts: accounts.map(({ serverUrl, userId }) => ({ serverUrl, userId })),
      };
      await atomicReplaceFile(deletedFile, (tmp) =>
        writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 }),
      );
    },
  };
}
