import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { secretHash } from "../cli/socketAdmission";
import { createTestScratch, removeTestScratch } from "../workspaces/testTemp";
import { createAgentSecrets } from "./agentSecrets";

let scratch: string;
let path: string;
beforeEach(async () => {
  scratch = await createTestScratch("dohc-agent-secrets-");
  path = join(scratch, "agent-secrets.json");
});
afterEach(async () => {
  await removeTestScratch(scratch);
});

it("keeps only the hash of each secret, and a new one replaces the old", async () => {
  const secrets = createAgentSecrets(path);
  expect(await secrets.hash({ id: "terminal" })).toBeNull();
  const first = await secrets.issue("terminal");
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(await secrets.hash({ id: "terminal" })).toBe(secretHash(first));
  expect(await readFile(path, "utf8")).not.toContain(first);

  const [second, other] = await Promise.all([secrets.issue("terminal"), secrets.issue("rover")]);
  expect(await secrets.hash({ id: "terminal" })).toBe(secretHash(second));
  expect(await secrets.hash({ id: "rover" })).toBe(secretHash(other));
  // Another session reads the same file.
  expect(await createAgentSecrets(path).hash({ id: "terminal" })).toBe(secretHash(second));
});

it("proves a thread's agent by this session's key, which a restart replaces", async () => {
  const secrets = createAgentSecrets(path);
  const thread = { id: "chief", thread: { provider: "t3-code" } } as never;
  const secret = secrets.threadSecret("chief");
  expect(await secrets.hash(thread)).toBe(secretHash(secret));
  expect(secrets.threadSecret("other")).not.toBe(secret);
  expect(createAgentSecrets(path).threadSecret("chief")).not.toBe(secret);
});

it("proves no agent from a damaged file", async () => {
  await writeFile(path, "{not json");
  expect(await createAgentSecrets(path).hash({ id: "terminal" })).toBeNull();
});
