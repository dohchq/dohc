// Runs one table of wire cases against each test engine and, when the binary
// is present, against the real engine. CI sets DOHC_REQUIRE_ENGINE_E2E=1, so
// there the real engine always runs. A loopback rule that drifts from the
// engine fails here instead of in a feature test.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requireEngineBinaryOrSkip } from "../../../../../apps/desktop/src/testing/engineBinary";
import type { JsonValue, Request } from "../../protocol";
import { ChatsLoopbackEngine } from "../chatsLoopbackEngine";
import { RealEngine, REAL_ENGINE_TEST_TIMEOUT_MS } from "../realEngine";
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
  const versions = new VersionedLoopbackEngine();
  const chats = engine === "chats" ? new ChatsLoopbackEngine() : undefined;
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
        const loopback = chats && step.method.startsWith("chats.") ? chats : versions;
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

describe.skipIf(binary.missing)("the real engine", () => {
  let engine: RealEngine;
  beforeAll(async () => {
    engine = await RealEngine.start(binary.require());
  }, REAL_ENGINE_TEST_TIMEOUT_MS);
  afterAll(async () => await engine?.stop());

  async function realSubject(): Promise<Subject> {
    const opened = await engine.open();
    return {
      async send(step) {
        try {
          const response = await opened.client.sendRequest({
            id: 0,
            method: step.method,
            workspace: opened.workspace,
            params: step.params as JsonValue,
            ...(step.idempotencyKey !== undefined ? { idempotencyKey: step.idempotencyKey } : {}),
          });
          return { result: response.result };
        } catch (error) {
          return { error: refusal(error) };
        }
      },
      close: () => opened.close(),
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
    REAL_ENGINE_TEST_TIMEOUT_MS,
  );
});
