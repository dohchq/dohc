import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TokenCipher } from "./cloudCredentialStore";
import {
  createLocalWorkspaceSecretStore,
  WorkspaceSecretConflictError,
  WorkspaceSecretNotFoundError,
  WorkspaceSecretStaleError,
  WorkspaceSecretStorageUnavailableError,
  WorkspaceSecretVaultCorruptError,
  WorkspaceSecretVaultOutdatedError,
} from "./localWorkspaceSecretStore";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dohc-workspace-secrets-"));
  dirs.push(dir);
  return dir;
}

function fakeCipher(available = true): TokenCipher {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Buffer.from(`sealed:${plain}`, "utf8").toString("base64"),
    decrypt: (cipher) => {
      const decoded = Buffer.from(cipher, "base64").toString("utf8");
      if (!decoded.startsWith("sealed:")) throw new Error("corrupt");
      return decoded.slice("sealed:".length);
    },
  };
}

describe("localWorkspaceSecretStore", () => {
  it("seals values outside workspace, enforces create/replace, never returns plaintext, and removes", async () => {
    const dir = await tempDir();
    let clock = 1000;
    const store = createLocalWorkspaceSecretStore({
      dir,
      cipher: fakeCipher(true),
      nowMs: () => clock,
    });

    expect(await store.list("ws-1")).toEqual([]);
    await expect(
      store.set("ws-1", {
        name: "RESEND_API_KEY",
        mode: "replace",
        usage: "http-header",
        value: "re_secret_abc123",
        allowedHosts: ["api.resend.com"],
      }),
    ).rejects.toBeInstanceOf(WorkspaceSecretNotFoundError);

    const afterSet = await store.set("ws-1", {
      name: "RESEND_API_KEY",
      mode: "create",
      usage: "http-header",
      value: "re_secret_abc123",
      allowedHosts: ["API.Resend.com"],
    });
    expect(afterSet).toEqual([
      {
        name: "RESEND_API_KEY",
        usage: "http-header",
        allowedHosts: ["api.resend.com"],
        generation: 1,
        createdAtMs: 1000,
        updatedAtMs: 1000,
      },
    ]);

    await expect(
      store.set("ws-1", {
        name: "RESEND_API_KEY",
        mode: "create",
        usage: "http-header",
        value: "re_secret_overwrite",
        allowedHosts: ["evil.example.com"],
      }),
    ).rejects.toBeInstanceOf(WorkspaceSecretConflictError);

    const files = await readdir(join(dir, "workspace-secrets"));
    expect(files).toHaveLength(1);
    const onDisk = await readFile(join(dir, "workspace-secrets", files[0]!), "utf8");
    expect(onDisk).not.toContain("re_secret_abc123");

    const resolved = await store.readSecretForExecution("ws-1", "RESEND_API_KEY");
    expect(resolved?.value).toBe("re_secret_abc123");

    clock = 2000;
    const afterRotate = await store.set("ws-1", {
      name: "RESEND_API_KEY",
      mode: "replace",
      usage: "http-url",
      value: "https://hooks.slack.com/services/T0/B0/XX",
    });
    expect(afterRotate[0]).toMatchObject({
      name: "RESEND_API_KEY",
      usage: "http-url",
      allowedHosts: [],
      generation: 2,
      createdAtMs: 1000,
      updatedAtMs: 2000,
    });

    expect(await store.remove("ws-1", "RESEND_API_KEY")).toEqual([]);
    expect(await readdir(join(dir, "workspace-secrets"))).toEqual([]);
  });

  it("refuses reads and writes without overwriting an unreadable or schema-invalid vault", async () => {
    const dir = await tempDir();
    const store = createLocalWorkspaceSecretStore({
      dir,
      cipher: fakeCipher(true),
    });

    await store.set("ws-1", {
      name: "ORIGINAL_SECRET",
      mode: "create",
      usage: "http-url",
      value: "https://hooks.slack.com/services/T0/B0/KEEP",
    });
    const [vaultFile] = await readdir(join(dir, "workspace-secrets"));
    const vaultPath = join(dir, "workspace-secrets", vaultFile!);
    const invalidContent = `${JSON.stringify({ version: 99, workspaceId: "ws-1", entries: { ORIGINAL_SECRET: { ciphertext: "keep-me" } } })}\n`;
    await writeFile(vaultPath, invalidContent, "utf8");

    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    await expect(
      store.set("ws-1", {
        name: "NEW_SECRET",
        mode: "create",
        usage: "http-url",
        value: "https://hooks.slack.com/services/T0/B0/NEW",
      }),
    ).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    await expect(store.remove("ws-1", "ORIGINAL_SECRET")).rejects.toBeInstanceOf(
      WorkspaceSecretVaultCorruptError,
    );
    expect(await store.readSecretForExecution("ws-1", "ORIGINAL_SECRET")).toBeNull();
    expect(await readFile(vaultPath, "utf8")).toBe(invalidContent);

    const invalidKeyVault = `${JSON.stringify({
      version: 1,
      workspaceId: "ws-1",
      entries: {
        "bad-name": {
          usage: "http-url",
          allowedHosts: [],
          sealedValue: "abc",
          generation: 1,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      },
    })}\n`;
    await writeFile(vaultPath, invalidKeyVault, "utf8");
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    expect(await readFile(vaultPath, "utf8")).toBe(invalidKeyVault);

    const emptyHostsHeaderVault = `${JSON.stringify({
      version: 1,
      workspaceId: "ws-1",
      entries: {
        HEADER_SECRET: {
          usage: "http-header",
          allowedHosts: [],
          sealedValue: "abc",
          generation: 1,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      },
    })}\n`;
    await writeFile(vaultPath, emptyHostsHeaderVault, "utf8");
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    expect(await readFile(vaultPath, "utf8")).toBe(emptyHostsHeaderVault);

    const protoKeyVault =
      '{"version":1,"workspaceId":"ws-1","entries":{"__proto__":{"usage":"http-url","allowedHosts":[],"sealedValue":"abc","generation":1,"createdAtMs":1,"updatedAtMs":1}}}\n';
    await writeFile(vaultPath, protoKeyVault, "utf8");
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    await expect(
      store.set("ws-1", {
        name: "AFTER_PROTO",
        mode: "create",
        usage: "http-url",
        value: "https://hooks.slack.com/services/T0/B0/NEW",
      }),
    ).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    expect(await readFile(vaultPath, "utf8")).toBe(protoKeyVault);
  });

  it("refuses a vault edited, swapped, or saved by an older dohc", async () => {
    const dir = await tempDir();
    const store = createLocalWorkspaceSecretStore({ dir, cipher: fakeCipher(true) });
    const add = (workspaceId: string) =>
      store.set(workspaceId, {
        name: "API_TOKEN",
        mode: "create",
        usage: "http-header",
        value: "tok_live_123",
        allowedHosts: ["api.example.com"],
      });
    await add("ws-1");
    await add("ws-2");
    const [first, second] = await readdir(join(dir, "workspace-secrets"));
    const pathFor = async (workspaceId: string) =>
      (await readFile(join(dir, "workspace-secrets", first!), "utf8")).includes(
        `"workspaceId": "${workspaceId}"`,
      )
        ? join(dir, "workspace-secrets", first!)
        : join(dir, "workspace-secrets", second!);
    const ws1Path = await pathFor("ws-1");
    const ws2Path = await pathFor("ws-2");
    const original = await readFile(ws1Path, "utf8");
    expect(original).not.toContain("api.example.com");
    expect(original).not.toContain("tok_live_123");

    const stored = JSON.parse(original) as {
      sealed: { key: string; nonce: string; data: string };
    };
    const data = Buffer.from(stored.sealed.data, "base64");
    data[0] = data[0]! ^ 1;
    await writeFile(
      ws1Path,
      JSON.stringify({ ...stored, sealed: { ...stored.sealed, data: data.toString("base64") } }),
    );
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    expect(await store.readSecretForExecution("ws-1", "API_TOKEN")).toBeNull();

    const otherKey = JSON.parse(await readFile(ws2Path, "utf8")) as typeof stored;
    await writeFile(
      ws1Path,
      JSON.stringify({ ...stored, sealed: { ...stored.sealed, key: otherKey.sealed.key } }),
    );
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);

    await copyFile(ws2Path, ws1Path);
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);
    await writeFile(
      ws1Path,
      (await readFile(ws2Path, "utf8")).replace('"workspaceId": "ws-2"', '"workspaceId": "ws-1"'),
    );
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultCorruptError);

    await writeFile(
      ws1Path,
      JSON.stringify({
        version: 1,
        workspaceId: "ws-1",
        entries: {
          API_TOKEN: {
            usage: "http-header",
            allowedHosts: ["evil.example.com"],
            sealedValue: Buffer.from("sealed:tok_live_123").toString("base64"),
            generation: 1,
            createdAtMs: 1,
            updatedAtMs: 1,
          },
        },
      }),
    );
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretVaultOutdatedError);
    expect(await store.readSecretForExecution("ws-1", "API_TOKEN")).toBeNull();

    expect(await store.hasSaved("ws-1")).toBe(true);
    await store.clearWorkspace("ws-1");
    expect(await store.hasSaved("ws-1")).toBe(false);
    expect(await store.list("ws-1")).toEqual([]);
    expect(await store.list("ws-2")).toHaveLength(1);
  });

  it("fails closed when system keychain is unavailable", async () => {
    const dir = await tempDir();
    const store = createLocalWorkspaceSecretStore({
      dir,
      cipher: fakeCipher(false),
    });

    expect(store.canKeep()).toBe(false);
    await expect(store.list("ws-1")).rejects.toBeInstanceOf(WorkspaceSecretStorageUnavailableError);
    await expect(
      store.set("ws-1", {
        name: "HOOK_URL",
        mode: "create",
        usage: "http-url",
        value: "https://hooks.slack.com/services/A/B/C",
      }),
    ).rejects.toBeInstanceOf(WorkspaceSecretStorageUnavailableError);
    expect(await store.readSecretForExecution("ws-1", "HOOK_URL")).toBeNull();
  });

  it("updates allowedHosts on an http-header secret without changing its value or createdAtMs", async () => {
    const dir = await tempDir();
    let now = 1000;
    const store = createLocalWorkspaceSecretStore({
      dir,
      cipher: fakeCipher(true),
      nowMs: () => now,
    });
    await store.set("ws-1", {
      name: "API_TOKEN",
      mode: "create",
      usage: "http-header",
      value: "tok_original_value",
      allowedHosts: ["api.example.com"],
    });
    await store.set("ws-1", {
      name: "HOOK_URL",
      mode: "create",
      usage: "http-url",
      value: "https://hooks.slack.com/services/A/B/C",
    });

    now = 2500;
    const updated = await store.set("ws-1", {
      name: "API_TOKEN",
      mode: "update-hosts",
      usage: "http-header",
      allowedHosts: ["api.example.com", "hooks.example.com"],
      expectedGeneration: 1,
      expectedCreatedAtMs: 1000,
    });
    expect(updated.find((s) => s.name === "API_TOKEN")).toEqual({
      name: "API_TOKEN",
      usage: "http-header",
      allowedHosts: ["api.example.com", "hooks.example.com"],
      generation: 2,
      createdAtMs: 1000,
      updatedAtMs: 2500,
    });
    const loaded = await store.readSecretForExecution("ws-1", "API_TOKEN");
    expect(loaded?.value).toBe("tok_original_value");
    expect(loaded?.summary.allowedHosts).toEqual(["api.example.com", "hooks.example.com"]);

    // Replacing the secret with narrower allowedHosts rejects a stale update-hosts request.
    now = 3000;
    await store.set("ws-1", {
      name: "API_TOKEN",
      mode: "replace",
      usage: "http-header",
      value: "tok_replacement_value",
      allowedHosts: ["new.example.com"],
    });
    await expect(
      store.set("ws-1", {
        name: "API_TOKEN",
        mode: "update-hosts",
        usage: "http-header",
        allowedHosts: ["api.example.com", "extra.example.com"],
        expectedGeneration: 2,
        expectedCreatedAtMs: 1000,
      }),
    ).rejects.toBeInstanceOf(WorkspaceSecretStaleError);
    expect((await store.readSecretForExecution("ws-1", "API_TOKEN"))?.summary.allowedHosts).toEqual(
      ["new.example.com"],
    );

    await expect(
      store.set("ws-1", {
        name: "HOOK_URL",
        mode: "update-hosts",
        usage: "http-header",
        allowedHosts: ["hooks.slack.com"],
        expectedGeneration: 1,
        expectedCreatedAtMs: 1000,
      }),
    ).rejects.toThrow("API key secrets");
  });
});
