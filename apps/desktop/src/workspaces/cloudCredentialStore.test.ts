import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createCloudCredentialStore,
  systemKeyCipherFor,
  type CloudCredentials,
  type SystemCredentialStorage,
  type TokenCipher,
} from "./cloudCredentialStore";
import { createCloudLogin } from "./cloudLogin";
import { createTestScratch } from "./testTemp";

// Stands in for safeStorage: reversible, with a marker so decrypt() can
// reject ciphertext it did not produce (a foreign keychain's token).
const fakeCipher: TokenCipher = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(`fake:${plain}`).toString("base64"),
  decrypt: (cipher) => {
    const decoded = Buffer.from(cipher, "base64").toString("utf8");
    if (!decoded.startsWith("fake:")) throw new Error("unrecognized ciphertext");
    return decoded.slice("fake:".length);
  },
};

const credentials: CloudCredentials = {
  serverUrl: "https://cloud.dohc.example",
  email: "ice@example.com",
  userId: "usr_opaque-uuid",
  token: "session-token-123",
};

let dir: string;

beforeEach(async () => {
  dir = await createTestScratch("dohc-cloud-");
});

function credentialFile(): string {
  return join(dir, "dohc-cloud.json");
}

// Stands in for Electron safeStorage. Electron refuses to decrypt while
// isEncryptionAvailable() is false, and decrypts what it sealed before once it
// is true again.
function fakeSafeStorage(backend: string, available = true): SystemCredentialStorage {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plain) => Buffer.from(`sealed:${plain}`),
    decryptString: (encrypted) => {
      if (!available) throw new Error("Encryption is not available.");
      return encrypted.toString("utf8").slice("sealed:".length);
    },
  };
}

function sealedRecord(): string {
  return JSON.stringify({
    ...credentials,
    version: 1,
    token: `enc:${Buffer.from(`sealed:${credentials.token}`).toString("base64")}`,
  });
}

const packagedLinux = { isPackaged: true, platform: "linux" as const, env: {} };

describe("cloud credential store", () => {
  it("only loads version 1 markers and can clear a missing marker or sign-in", async () => {
    const store = createCloudCredentialStore({ dir });
    const { serverUrl, userId } = credentials;
    const marker = { serverUrl, userId, tokenHash: "test-hash" };
    await store.saveInvalidMarker(marker);
    expect(await store.loadInvalidMarker()).toEqual(marker);
    await writeFile(
      join(dir, "dohc-cloud-invalid.json"),
      JSON.stringify({ ...marker, version: 2 }),
    );
    expect(await store.loadInvalidMarker()).toBeNull();
    await store.clearInvalidMarker();
    await store.clearInvalidMarker();
    await store.clear();
    expect(await readdir(dir)).toEqual([]);
  });

  it.each(["basic_text", "unknown"])(
    "does not count the Linux %s backend as a keyring",
    (backend) => {
      expect(systemKeyCipherFor(fakeSafeStorage(backend), packagedLinux)?.isAvailable()).toBe(
        false,
      );
    },
  );

  it("keeps deleted accounts across restart, apart from the session", async () => {
    const deleted = [{ serverUrl: credentials.serverUrl, userId: credentials.userId }];
    const store = createCloudCredentialStore({ dir, cipher: fakeCipher });
    expect(await store.loadDeletedAccounts()).toEqual([]);
    await store.save(credentials);
    await store.saveDeletedAccounts(deleted);
    await store.clear();
    expect(
      await createCloudCredentialStore({ dir, cipher: fakeCipher }).loadDeletedAccounts(),
    ).toEqual(deleted);

    await writeFile(join(dir, "dohc-cloud-deleted.json"), "{not json");
    expect(await store.loadDeletedAccounts()).toEqual([]);
  });

  it("seals the token on Linux with a keyring, and on Windows and macOS", async () => {
    const linuxKeyring = systemKeyCipherFor(fakeSafeStorage("gnome_libsecret"), packagedLinux);
    expect(linuxKeyring?.isAvailable()).toBe(true);
    for (const platform of ["win32", "darwin"] as const) {
      const storage = {
        ...fakeSafeStorage("basic_text"),
        getSelectedStorageBackend: () => {
          throw new Error("Linux only");
        },
      };
      expect(systemKeyCipherFor(storage, { ...packagedLinux, platform })?.isAvailable()).toBe(true);
    }
    await createCloudCredentialStore({ dir, cipher: linuxKeyring }).save(credentials);
    expect(JSON.parse(await readFile(credentialFile(), "utf8")).token).toMatch(/^enc:/);
    expect((await readdir(dir)).filter((file) => file.includes(".tmp-"))).toEqual([]);
  });

  it("reads a sealed sign-in as signed out when its keyring is gone, and a new sign-in works", async () => {
    await writeFile(credentialFile(), sealedRecord());
    const store = createCloudCredentialStore({
      dir,
      cipher: systemKeyCipherFor(fakeSafeStorage("basic_text", false), packagedLinux),
    });
    expect(await store.load()).toBeNull();
    expect(await store.load()).toBeNull();
    await store.save(credentials);
    expect(JSON.parse(await readFile(credentialFile(), "utf8")).token).toBe(
      `plain:${credentials.token}`,
    );
    expect(await store.load()).toEqual(credentials);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a plain basic_text token owner-only, in a folder it makes owner-only",
    async () => {
      const { statSync, chmodSync } = await import("node:fs");
      chmodSync(dir, 0o755);
      const store = createCloudCredentialStore({
        dir,
        cipher: systemKeyCipherFor(fakeSafeStorage("basic_text"), packagedLinux),
      });
      await store.save(credentials);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(credentialFile()).mode & 0o777).toBe(0o600);
    },
  );

  it("reads an undecryptable token as logged-out", async () => {
    await writeFile(
      credentialFile(),
      JSON.stringify({
        ...credentials,
        version: 1,
        token: `enc:${Buffer.from("sealed-elsewhere").toString("base64")}`,
      }),
    );
    const store = createCloudCredentialStore({ dir, cipher: fakeCipher });
    expect(await store.load()).toBeNull();
  });

  it("lets Disconnect name a sign-in whose token it can't read, and still removes it", async () => {
    const key = { locked: false };
    const cipher: TokenCipher = {
      ...fakeCipher,
      decrypt: (text) => {
        if (key.locked) throw new Error("The keychain is locked.");
        return fakeCipher.decrypt(text);
      },
    };
    const store = createCloudCredentialStore({ dir, cipher });
    await store.save(credentials);
    key.locked = true;
    const login = createCloudLogin({ store });
    expect(await login.status()).toEqual({ connected: false });
    expect(await login.logout()).toEqual({
      serverUrl: credentials.serverUrl,
      email: credentials.email,
    });
    expect(await login.logout()).toBeNull();
  });

  it("lets Disconnect say it removed a sign-in it couldn't read, and nothing when there was none", async () => {
    const store = createCloudCredentialStore({ dir, cipher: fakeCipher });
    const login = createCloudLogin({ store });
    expect(await login.logout()).toBeNull();
    await store.save(credentials);
    await writeFile(credentialFile(), '{"version":1,"serverUrl":');
    expect(await login.status()).toEqual({ connected: false });
    expect(await login.logout()).toBe("unreadable");
    expect(await login.logout()).toBeNull();
  });

  it("has nothing to end for a deleted account whose token it can't read", async () => {
    await createCloudCredentialStore({ dir, cipher: fakeCipher }).save(credentials);
    // No cipher, as when the keychain is gone.
    const store = createCloudCredentialStore({ dir });
    const { serverUrl, userId } = credentials;
    await store.saveDeletedAccounts([{ serverUrl, userId }]);
    expect(await createCloudLogin({ store }).logout()).toBeNull();
    expect(await store.loadAccount()).toBeNull();
  });

  it.each([
    ["no token", { token: undefined }],
    ["an empty token", { token: "" }],
    ["no token or email", { token: undefined, email: undefined }],
  ])("has nothing to end for a deleted account saved with %s", async (_name, damage) => {
    const { serverUrl, userId } = credentials;
    const store = createCloudCredentialStore({ dir, cipher: fakeCipher });
    await store.saveDeletedAccounts([{ serverUrl, userId }]);
    await writeFile(credentialFile(), JSON.stringify({ version: 1, ...credentials, ...damage }));
    expect(await createCloudLogin({ store }).logout()).toBeNull();
  });

  it.each([
    ["an address too long for the notice", { serverUrl: `https://${"a".repeat(2048)}.test` }],
    ["no email", { email: undefined }],
  ])("lets Disconnect say it couldn't read a sign-in saved with %s", async (_name, damage) => {
    const store = createCloudCredentialStore({ dir, cipher: fakeCipher });
    await writeFile(credentialFile(), JSON.stringify({ version: 1, ...credentials, ...damage }));
    expect(await store.load()).toBeNull();
    expect(await createCloudLogin({ store }).logout()).toBe("unreadable");
  });

  it.skipIf(process.platform === "win32")(
    "writes the credential file 0600 (owner-only) and heals lax perms on load",
    async () => {
      const { statSync, chmodSync } = await import("node:fs");
      const store = createCloudCredentialStore({ dir, cipher: fakeCipher });
      await store.save(credentials);
      expect(statSync(credentialFile()).mode & 0o777).toBe(0o600);

      chmodSync(credentialFile(), 0o644);
      await store.load();
      expect(statSync(credentialFile()).mode & 0o777).toBe(0o600);
    },
  );
});
