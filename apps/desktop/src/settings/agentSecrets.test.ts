import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { secretHash } from "../cli/socketAdmission";
import { createTestScratch, removeTestScratch } from "../workspaces/testTemp";
import { createAgentSecrets, SECRETS_PER_AGENT } from "./agentSecrets";

let scratch: string;
let path: string;
beforeEach(async () => {
  scratch = await createTestScratch("dohc-agent-secrets-");
  path = join(scratch, "agent-secrets.json");
});
afterEach(async () => {
  await removeTestScratch(scratch);
});

it("keeps only hashes, and a config copied in each of two workspaces keeps working", async () => {
  const secrets = createAgentSecrets(path);
  expect(await secrets.hashes({ id: "terminal" })).toEqual([]);
  // One copy for each workspace, and one for another agent, at once.
  const [home, work, other] = await Promise.all([
    secrets.issue("terminal"),
    secrets.issue("terminal"),
    secrets.issue("rover"),
  ]);
  expect(home).toMatch(/^[a-f0-9]{64}$/);
  expect(await secrets.hashes({ id: "terminal" })).toEqual([secretHash(home), secretHash(work)]);
  expect(await secrets.hashes({ id: "rover" })).toEqual([secretHash(other)]);
  const file = await readFile(path, "utf8");
  for (const secret of [home, work, other]) expect(file).not.toContain(secret);
  // Another session reads the same file.
  expect(await createAgentSecrets(path).hashes({ id: "terminal" })).toHaveLength(2);
});

it("keeps an agent's last secrets up to the limit", async () => {
  const secrets = createAgentSecrets(path);
  const issued: string[] = [];
  for (let copy = 0; copy <= SECRETS_PER_AGENT; copy += 1)
    issued.push(await secrets.issue("terminal"));
  expect(await secrets.hashes({ id: "terminal" })).toEqual(issued.slice(1).map(secretHash));
});

it("drops a removed agent's secrets, so a new agent with its id has none", async () => {
  const secrets = createAgentSecrets(path);
  await secrets.issue("agent");
  const kept = await secrets.issue("rover");
  await secrets.keepOnly(new Set(["rover"]));
  expect(await secrets.hashes({ id: "agent" })).toEqual([]);
  expect(await createAgentSecrets(path).hashes({ id: "agent" })).toEqual([]);
  expect(await secrets.hashes({ id: "rover" })).toEqual([secretHash(kept)]);
});

it("drops a removed agent's secret that was being issued as it checked", async () => {
  const secrets = createAgentSecrets(path);
  await secrets.issue("rover");
  const issuing = secrets.issue("agent");
  await secrets.keepOnly(new Set(["rover"]));
  await issuing;
  expect(await secrets.hashes({ id: "agent" })).toEqual([]);
});

it("reads no secret from an object's own names", async () => {
  const secrets = createAgentSecrets(path);
  for (const id of ["constructor", "toString", "__proto__"])
    expect(await secrets.hashes({ id })).toEqual([]);
  const secret = await secrets.issue("constructor");
  expect(await createAgentSecrets(path).hashes({ id: "constructor" })).toEqual([
    secretHash(secret),
  ]);
});

it("proves a thread's agent by this session's key, which a restart replaces", async () => {
  const secrets = createAgentSecrets(path);
  const thread = { id: "chief", thread: { provider: "t3-code" } } as never;
  const secret = secrets.threadSecret("chief");
  expect(await secrets.hashes(thread)).toEqual([secretHash(secret)]);
  expect(secrets.threadSecret("other")).not.toBe(secret);
  expect(createAgentSecrets(path).threadSecret("chief")).not.toBe(secret);
});

it("proves no agent from a damaged file", async () => {
  await writeFile(path, "{not json");
  expect(await createAgentSecrets(path).hashes({ id: "terminal" })).toEqual([]);
});
