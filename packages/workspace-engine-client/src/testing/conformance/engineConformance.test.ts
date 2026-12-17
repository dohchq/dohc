// Runs one table of wire cases against each test engine and, when the binary
// is present, against the real engine. CI sets DOHC_REQUIRE_ENGINE_E2E=1, so
// there the real engine always runs. A loopback rule that drifts from the
// engine fails here instead of in a feature test.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireEngineBinaryOrSkip } from "../../../../../apps/desktop/src/testing/engineBinary";
import { EngineDaemonLifecycle } from "../../daemon/engineDaemonLifecycle";
import { EngineWorkspaceSessions } from "../../daemon/engineWorkspaceSessions";
import type { JsonValue, Request } from "../../protocol";
import { ChatsLoopbackEngine } from "../chatsLoopbackEngine";
import { VersionedLoopbackEngine } from "../versionedLoopbackEngine";
import chatsTable from "./chats.json";
import historyTable from "./history.json";

type Json = JsonValue | undefined;
type Expectation = { result: Json } | { error: string } | { sameResultAs: string };

interface Step {
  method: string;
  params: Json;
  idempotencyKey?: string;
  /** Names the result so a later step can refer to it with `{ "$ref": "name.path" }`. */
  save?: string;
  expect?: Expectation;
}

interface Table {
  engine: "chats" | "versioned";
  preludes?: Record<string, Step[]>;
  cases: { name: string; prelude?: string; steps: Step[] }[];
}

type Outcome = { result: JsonValue } | { error: string };

/** One engine with a fresh, empty workspace, answering wire requests. */
interface Subject {
  send(step: Omit<Step, "save" | "expect">): Promise<Outcome>;
  close(): Promise<void>;
}

const TABLES = [chatsTable, historyTable] as Table[];
const WORKSPACE_ID = "workspace";

function refusal(error: unknown): string {
  if (!(error instanceof Error)) throw error;
  const wire = (error as { wireError?: { message?: unknown } }).wireError;
  return typeof wire?.message === "string" ? wire.message : error.message;
}

function lookup(saved: Map<string, JsonValue>, ref: string): JsonValue {
  const [name, ...path] = ref.split(".");
  if (!saved.has(name!)) throw new Error(`No step saved ${name}.`);
  let value: JsonValue = saved.get(name!)!;
  for (const key of path) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new Error(`${ref} does not name a value.`);
    value = value[key] as JsonValue;
  }
  return structuredClone(value);
}

// `{{repeat:x:N}}` spells out a long string; `{ "$ref": "name.path" }` reads a
// saved result, and `$with` replaces fields of the object it reads.
function resolve(value: Json, saved: Map<string, JsonValue>): Json {
  if (typeof value === "string")
    return value.replace(/\{\{repeat:(.+?):(\d+)\}\}/gu, (_, text: string, count: string) =>
      text.repeat(Number(count)),
    );
  if (Array.isArray(value)) return value.map((item) => resolve(item, saved) as JsonValue);
  if (value === null || typeof value !== "object") return value;
  if (typeof value.$ref === "string") {
    const base = lookup(saved, value.$ref);
    const overrides = resolve(value.$with, saved);
    return overrides === undefined ? base : { ...(base as object), ...(overrides as object) };
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, resolve(item, saved)]),
  );
}

async function runCase(subject: Subject, steps: Step[]): Promise<void> {
  const saved = new Map<string, JsonValue>();
  for (const [index, step] of steps.entries()) {
    const label = `step ${index + 1} (${step.method})`;
    const outcome = await subject.send({
      method: step.method,
      params: resolve(step.params, saved),
      ...(step.idempotencyKey !== undefined ? { idempotencyKey: step.idempotencyKey } : {}),
    });
    const wanted = step.expect;
    if (wanted && "error" in wanted) {
      expect(outcome, label).toEqual({ error: wanted.error });
      continue;
    }
    expect(outcome, label).not.toHaveProperty("error");
    const result = (outcome as { result: JsonValue }).result;
    if (wanted && "sameResultAs" in wanted)
      expect(result, label).toEqual(lookup(saved, wanted.sameResultAs));
    if (wanted && "result" in wanted)
      expect(result, label).toMatchObject(resolve(wanted.result, saved) as object);
    if (step.save !== undefined) saved.set(step.save, structuredClone(result));
  }
}

function loopbackSubject(engine: Table["engine"]): Subject {
  const loopback = engine === "chats" ? new ChatsLoopbackEngine() : new VersionedLoopbackEngine();
  let id = 0;
  return {
    async send(step) {
      const request: Request = {
        id: ++id,
        method: step.method,
        workspace: WORKSPACE_ID,
        params: step.params as JsonValue,
        ...(step.idempotencyKey !== undefined ? { idempotencyKey: step.idempotencyKey } : {}),
      };
      try {
        return { result: (await loopback.sendRequest(request)).result };
      } catch (error) {
        return { error: refusal(error) };
      }
    },
    async close() {},
  };
}

function cases() {
  return TABLES.flatMap((table) =>
    table.cases.map((entry) => ({
      engine: table.engine,
      name: `${table.engine}: ${entry.name}`,
      steps: [...(entry.prelude ? table.preludes![entry.prelude]! : []), ...entry.steps],
    })),
  );
}

describe.each(["chats", "versioned"] as const)("the %s test engine", (engine) => {
  it.each(cases().filter((entry) => entry.engine === engine))("$name", async ({ steps }) => {
    const subject = loopbackSubject(engine);
    await runCase(subject, steps);
  });
});

const binary = requireEngineBinaryOrSkip();
const DEADLINE_MS = 20_000;

describe.skipIf(binary.missing)("the real engine", () => {
  let lifecycle: EngineDaemonLifecycle;
  let scratch: string;
  let template: string;

  async function open(rootPath: string) {
    const sessions = new EngineWorkspaceSessions(lifecycle, {
      workspaceOpenDeadlineMs: DEADLINE_MS,
    });
    const binding = await sessions.run({ workspaceId: WORKSPACE_ID, rootPath }, async (b) => b);
    return { sessions, binding };
  }

  // A new store takes seconds to set up in a debug build, and reopening one
  // takes milliseconds. Each case gets its own copy of one empty workspace.
  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "dohc-engine-conformance-"));
    lifecycle = new EngineDaemonLifecycle({
      command: binary.require(),
      requestTimeoutMs: DEADLINE_MS,
    });
    await lifecycle.start();
    template = join(scratch, "template");
    await mkdir(template);
    await (await open(template)).sessions.closeAll();
  }, 3 * DEADLINE_MS);

  afterAll(async () => {
    await lifecycle?.stop();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  let caseNumber = 0;
  async function realSubject(): Promise<Subject> {
    const rootPath = join(scratch, `case-${++caseNumber}`);
    await cp(template, rootPath, { recursive: true });
    const { sessions, binding } = await open(rootPath);
    return {
      async send(step) {
        try {
          const response = await binding.client.sendRequest({
            id: 0,
            method: step.method,
            workspace: binding.workspace,
            params: step.params as JsonValue,
            deadlineMs: DEADLINE_MS,
            ...(step.idempotencyKey !== undefined ? { idempotencyKey: step.idempotencyKey } : {}),
          });
          return { result: response.result };
        } catch (error) {
          return { error: refusal(error) };
        }
      },
      async close() {
        await sessions.closeAll();
      },
    };
  }

  it.each(cases())(
    "$name",
    async ({ steps }) => {
      const subject = await realSubject();
      try {
        await runCase(subject, steps);
      } finally {
        await subject.close();
      }
    },
    3 * DEADLINE_MS,
  );
});
