import { randomFillSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule } from "quickjs-emscripten-core";
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { en } from "zod/locales";
import * as z from "zod/mini";
import { automationGuest } from "./automation-guest.js";
import {
  AUTOMATION_LIMITS,
  failure,
  itemLimitMs,
  notReached,
  subjectOf,
} from "./automation-protocol.js";
import type {
  AutomationError,
  AutomationOutcome,
  AutomationTimeSpent,
  AutomationWorkerItem,
  AutomationWorkerReply,
  CodeStepReturn,
} from "./automation-protocol.js";
import type { JsonValue } from "./protocol.js";

const GUEST_SOURCE = `(${automationGuest})`;
const KiB = 1024,
  MiB = KiB * KiB,
  WASM_PAGE = 64 * KiB;
/** The QuickJS build declares 16 MiB of initial memory, so a smaller memory cannot hold it. */
const INITIAL_MEMORY_BYTES = 16 * MiB;

// zod/mini keeps the worker small; English messages explain an invalid code step result.
z.config(en());
const nonEmpty = () => z.string().check(z.minLength(1));
const fieldValues = z.record(nonEmpty(), z.json());
const codeStepReturn: z.ZodMiniType<CodeStepReturn> = z.strictObject({
  set: z.optional(fieldValues),
  records: z.optional(
    z.array(
      z.discriminatedUnion("action", [
        z.strictObject({
          action: z.literal("add"),
          collection: nonEmpty(),
          table: z.optional(nonEmpty()),
          fields: fieldValues,
        }),
        z.strictObject({
          action: z.literal("change"),
          collection: nonEmpty(),
          table: z.optional(nonEmpty()),
          id: nonEmpty(),
          fields: fieldValues,
        }),
      ]),
    ),
  ),
  output: z.optional(z.json()),
});

const codes = new Set<unknown>([
  "syntax",
  "runtime",
  "timeout",
  "memory",
  "too_large",
  "invalid_result",
] satisfies AutomationError["code"][]);

/** Guest code can reach the guest's own built-ins, so the worker checks the reply's shape instead of trusting it. */
function outcome(reply: string): AutomationOutcome<JsonValue> | undefined {
  let parsed: { ok?: unknown; value?: JsonValue; error?: { code?: unknown; message?: unknown } };
  try {
    parsed = JSON.parse(reply);
  } catch {
    return undefined;
  }
  if (parsed?.ok === true && parsed.value !== undefined) return { ok: true, value: parsed.value };
  const { code, message } = parsed?.error ?? {};
  if (parsed?.ok === false && codes.has(code) && typeof message === "string")
    return failure(code as AutomationError["code"], message.slice(0, 1024));
  return undefined;
}

/** How deeply a JSON text nests lists and objects, read without parsing it. */
export function jsonDepth(json: string): number {
  let depth = 0,
    deepest = 0,
    quoted = false;
  for (let index = 0; index < json.length; index++) {
    const code = json.charCodeAt(index);
    if (quoted) {
      if (code === 0x5c) index++;
      else if (code === 0x22) quoted = false;
    } else if (code === 0x22) quoted = true;
    else if (code === 0x5b || code === 0x7b) deepest = Math.max(deepest, ++depth);
    else if (code === 0x5d || code === 0x7d) depth--;
  }
  return deepest;
}

function codeStep(outcome: AutomationOutcome<JsonValue>): AutomationOutcome<JsonValue> {
  if (!outcome.ok) return outcome;
  const parsed = codeStepReturn.safeParse(outcome.value);
  if (parsed.success) return { ok: true, value: parsed.data as JsonValue };
  const problems = parsed.error.issues.map(
    (issue) => `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`,
  );
  return failure(
    "invalid_result",
    `The code returned something the automation cannot use. ${problems.join("; ")}`.slice(0, 1024),
  );
}

const sourceBytes = (item: AutomationWorkerItem) =>
  item.kind === "text"
    ? item.parts.reduce(
        (total, part) =>
          total + Buffer.byteLength(part.kind === "text" ? part.text : part.expression),
        0,
      )
    : Buffer.byteLength(item.source);

let compiled: Promise<WebAssembly.Module> | undefined;
const compileQuickJS = (): Promise<WebAssembly.Module> =>
  (compiled ??= (async () => {
    const wasmPath = fileURLToPath(import.meta.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"));
    return WebAssembly.compile(await readFile(wasmPath));
  })());

/**
 * A new QuickJS instance with its own capped WebAssembly memory, so it never reads memory another instance used.
 * QuickJS's own memory limit cannot measure allocations in this build, so the memory's cap is the bound.
 * The QuickJS code is compiled once.
 */
export async function newQuickJS(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, {
      wasmModule: await compileQuickJS(),
      wasmMemory: new WebAssembly.Memory({
        initial: INITIAL_MEMORY_BYTES / WASM_PAGE,
        maximum: AUTOMATION_LIMITS.memoryBytes / WASM_PAGE,
      }),
    }),
  );
}

interface Allocator {
  _malloc(bytes: number): number;
  _free(pointer: number): void;
}

const seedBuf = new BigUint64Array(1);

// Locate QuickJS's uint64_t ctx->random_state so snapshot restores reseed native Math.random() at full C speed.
function locateRandomState(vm: QuickJSContext, raw: Uint8Array): DataView {
  const ctxPtr = (vm as unknown as { ctx?: { value?: unknown } }).ctx?.value;
  if (typeof ctxPtr !== "number" || ctxPtr <= 0 || ctxPtr + 512 > raw.byteLength)
    throw new Error("QuickJS context pointer missing.");
  const rand = vm.evalCode("(() => Math.random())");
  if (rand.error) throw new Error("QuickJS random probe failed.");
  const sample = (seed?: bigint, view?: DataView) => {
    if (view && seed !== undefined) view.setBigUint64(0, seed, true);
    const res = vm.callFunction(rand.value, vm.undefined);
    if (res.error) throw new Error("QuickJS random probe failed.");
    return res.value.consume(vm.getNumber);
  };
  try {
    sample();
    const before = raw.slice(ctxPtr, ctxPtr + 512);
    sample();
    for (let slot = 0; slot < 512; slot += 8) {
      if (raw.subarray(ctxPtr + slot, ctxPtr + slot + 8).every((b, i) => b === before[slot + i]))
        continue;
      const view = new DataView(raw.buffer, ctxPtr + slot, 8),
        saved = view.getBigUint64(0, true),
        a = sample(0x123456789abcdef1n, view);
      if (a === sample(0x123456789abcdef1n, view) && a !== sample(0xfedcba9876543211n, view))
        return view;
      view.setBigUint64(0, saved, true);
    }
    throw new Error("QuickJS's random state layout changed.");
  } finally {
    rand.value.dispose();
  }
}

function reseedRandomState(view: DataView): void {
  randomFillSync(seedBuf);
  view.setBigUint64(0, seedBuf[0] || 1n, true);
}

function captureSnapshot(raw: Uint8Array): Uint8Array {
  const words = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength >>> 2);
  let end = words.length;
  while (end > 0 && words[end - 1] === 0) end -= 1;
  return raw.slice(0, end << 2);
}

export interface FormulaSession {
  evaluate(item: Exclude<AutomationWorkerItem, { kind: "code" }>): Evaluated;
  /** True when the session encountered a prepare failure or abnormal exit and must not be reused. */
  readonly unusable: boolean;
}

/**
 * Request-local QuickJS formula evaluator that prepares `GUEST_SOURCE` and the frozen scope once,
 * captures a pristine WebAssembly linear memory snapshot before any authored formula runs, and
 * restores linear memory bit-for-bit before each subsequent formula in the same request.
 * Never shared across runs; discarded on `end`, new scope, prepare failure, or abnormal exit.
 */
export async function createFormulaSession(
  scopeJson: string,
  clock = () => performance.now(),
): Promise<FormulaSession> {
  const pages = AUTOMATION_LIMITS.memoryBytes / WASM_PAGE;
  const wasmMemory = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const code = await compileQuickJS();
  let booted = false;
  let allocator: Allocator | undefined;
  const state = {
    exhausted: false,
    tainted: false,
    shouldInterrupt: () => false,
  };
  const emscriptenModule = {
    thisProgram: "./automation",
    onAbort: () => {
      state.tainted = true;
    },
    onExit: () => {
      state.tainted = true;
    },
    instantiateWasm(
      imports: WebAssembly.Imports,
      onSuccess: (instance: WebAssembly.Instance) => void,
    ) {
      const glue = imports.a as Record<string, unknown>;
      const names = Object.keys(glue).filter((name) => typeof glue[name] === "function");
      const find = (re: RegExp, label: string) => {
        const found = names.filter((name) => re.test(String(glue[name])));
        if (found.length !== 1) throw new Error(`QuickJS's ${label} changed.`);
        return found[0]!;
      };
      glue[find(/\.grow\(/, "memory resize import")] = () => {
        state.exhausted = true;
        return false;
      };
      const freeRefName = find(/freeHostRef/, "host-ref import");
      const origFreeHostRef = glue[freeRefName] as (...args: unknown[]) => unknown;
      glue[freeRefName] = (...args: unknown[]) => {
        if (booted) state.tainted = true;
        return origFreeHostRef(...args);
      };
      return WebAssembly.instantiate(code, imports).then((instance) => {
        onSuccess(instance);
        return instance.exports;
      });
    },
    postRun: [(loaded: Allocator) => (allocator = loaded)],
  };
  const module = await newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmMemory, emscriptenModule }),
  );
  const heap = allocator;
  if (!heap) throw new Error("QuickJS did not start.");
  const runtime = module.newRuntime();
  runtime.setMaxStackSize(AUTOMATION_LIMITS.stackBytes);
  runtime.removeModuleLoader();
  runtime.setInterruptHandler(() => state.shouldInterrupt());
  const vm = runtime.newContext();
  // Prime cached static handles before capturing the snapshot.
  void [vm.undefined, vm.null, vm.true, vm.false, vm.global];
  const raw = new Uint8Array(wasmMemory.buffer);
  const randomState = locateRandomState(vm, raw);
  const room = (text: string): boolean => {
    const pointer = heap._malloc(3 * Buffer.byteLength(text) + 4096);
    if (pointer) heap._free(pointer);
    return pointer !== 0;
  };
  booted = true;

  let preparedFn: QuickJSHandle | undefined;
  let snapshot: Uint8Array | undefined;
  let fallback = false;
  let unusable = false;

  const dropInitialContext = () => {
    try {
      vm.dispose();
    } finally {
      runtime.dispose();
    }
  };

  const evaluate = (item: Exclude<AutomationWorkerItem, { kind: "code" }>): Evaluated => {
    if (unusable || state.tainted)
      throw new Error("The formula evaluator session can no longer be used.");
    if (fallback) return evaluateItem(module, scopeJson, item, clock);
    const subject = subjectOf(item),
      limitMs = itemLimitMs(item);
    if (sourceBytes(item) > AUTOMATION_LIMITS.sourceBytes) {
      return {
        result: failure(
          "too_large",
          `${subject} is longer than ${AUTOMATION_LIMITS.sourceBytes / KiB} KiB.`,
        ),
        prepareMs: 0,
        runMs: 0,
      };
    }
    const started = clock();
    let ready: number | undefined;
    const done = (result: AutomationOutcome<JsonValue>): Evaluated => {
      const ended = clock();
      return {
        result,
        prepareMs: (ready ?? ended) - started,
        runMs: ready === undefined ? 0 : ended - ready,
      };
    };

    if (snapshot === undefined) {
      let deadline = started + AUTOMATION_LIMITS.prepareMs;
      state.exhausted = false;
      state.shouldInterrupt = () => clock() >= deadline;
      let cleanPrepare = false;
      try {
        if (!room(GUEST_SOURCE) || !room(scopeJson)) {
          dropInitialContext();
          fallback = true;
          cleanPrepare = true;
          return done(failure("too_large", "The record and step results are too large to read."));
        }
        const guest = vm.evalCode(GUEST_SOURCE, "automation.js");
        let prepared = guest;
        if (!guest.error) {
          const scopeArg = vm.newString(scopeJson);
          const modeArg = vm.newString("formula");
          if (scopeArg.value === 0 || modeArg.value === 0) {
            if (scopeArg.value !== 0) scopeArg.dispose();
            if (modeArg.value !== 0) modeArg.dispose();
            guest.value.dispose();
            dropInitialContext();
            fallback = true;
            cleanPrepare = true;
            return done(failure("too_large", "The record and step results are too large to read."));
          }
          prepared = vm.callFunction(guest.value, vm.undefined, scopeArg, modeArg);
          guest.value.dispose();
          scopeArg.dispose();
          modeArg.dispose();
        }
        const prepareTimeout =
          clock() >= deadline
            ? failure(
                "timeout",
                `Reading the record and step results took longer than ${AUTOMATION_LIMITS.prepareMs} ms.`,
              )
            : undefined;
        if (prepared.error) {
          prepared.error.dispose();
          dropInitialContext();
          fallback = true;
          cleanPrepare = true;
          return done(
            prepareTimeout ??
              failure("too_large", "The record and step results are too large to read."),
          );
        }
        if (prepareTimeout || state.exhausted || vm.typeof(prepared.value) !== "function") {
          const reply =
            prepareTimeout ??
            (state.exhausted
              ? failure("too_large", "The record and step results are too large to read.")
              : (outcome(
                  vm.typeof(prepared.value) === "string" ? vm.getString(prepared.value) : "",
                ) ?? failure("too_large", "The record and step results cannot be read.")));
          prepared.value.dispose();
          dropInitialContext();
          fallback = true;
          cleanPrepare = true;
          return done(reply);
        }
        if (state.tainted) {
          unusable = true;
          throw new Error("QuickJS became tainted while preparing the formula scope.");
        }
        preparedFn = prepared.value;
        snapshot = captureSnapshot(raw);
        cleanPrepare = true;
      } finally {
        state.shouldInterrupt = () => false;
        if (!cleanPrepare || state.tainted) unusable = true;
      }
    } else {
      raw.set(snapshot);
      raw.fill(0, snapshot.length);
      state.exhausted = false;
    }

    const timeout = () =>
      failure(
        "timeout",
        `${subject} ran longer than ${limitMs} ms, so it stopped. Check it for a loop that never ends.`,
      );
    const source = item.kind === "text" ? JSON.stringify(item.parts) : item.source;
    if (!room(source)) {
      return done(
        failure("memory", `${subject} used more memory than it is allowed, so it stopped.`),
      );
    }
    reseedRandomState(randomState);
    let cleanRun = false;
    try {
      const args = [
        vm.newString(source),
        vm.newNumber(AUTOMATION_LIMITS.resultBytes),
        vm.newString(item.kind),
      ];
      if (args.some((handle) => handle.value === 0)) {
        for (const handle of args) if (handle.value !== 0) handle.dispose();
        unusable = true;
        throw new Error("QuickJS failed to allocate formula arguments.");
      }
      ready = clock();
      const deadline = ready + limitMs;
      let interrupted = false;
      state.shouldInterrupt = () => (interrupted ||= clock() >= deadline);
      const result = vm.callFunction(preparedFn!, vm.undefined, ...args);
      state.shouldInterrupt = () => false;
      for (const handle of args) handle.dispose();
      if (state.tainted) {
        unusable = true;
        throw new Error("QuickJS became tainted while evaluating the formula.");
      }
      if (result.error) {
        result.error.dispose();
        cleanRun = true;
        return done(
          interrupted || clock() >= deadline
            ? timeout()
            : failure("memory", `${subject} used more memory than it is allowed, so it stopped.`),
        );
      }
      try {
        if (interrupted || clock() >= deadline) {
          cleanRun = true;
          return done(timeout());
        }
        // Only classify host string copy OOM as memory; caught guest OOMs that returned a normal
        // value preserve the exact same behavior as evaluateItem.
        state.exhausted = false;
        const reply = vm.typeof(result.value) === "string" ? vm.getString(result.value) : "";
        if (state.exhausted && reply === "") {
          cleanRun = true;
          return done(
            failure("memory", `${subject} used more memory than it is allowed, so it stopped.`),
          );
        }
        if (Buffer.byteLength(reply) > AUTOMATION_LIMITS.resultBytes) {
          cleanRun = true;
          return done(
            failure(
              "too_large",
              `${subject} produced more than ${AUTOMATION_LIMITS.resultBytes / KiB} KiB.`,
            ),
          );
        }
        if (jsonDepth(reply) > AUTOMATION_LIMITS.resultDepth + 1) {
          cleanRun = true;
          return done(
            failure(
              "invalid_result",
              `${subject} nested lists or objects more than ${AUTOMATION_LIMITS.resultDepth} levels deep.`,
            ),
          );
        }
        cleanRun = true;
        return done(
          outcome(reply) ??
            failure("invalid_result", `${subject} produced a value that cannot be saved.`),
        );
      } finally {
        result.value.dispose();
      }
    } finally {
      state.shouldInterrupt = () => false;
      if (!cleanRun || state.tainted) unusable = true;
    }
  };

  return {
    evaluate,
    get unusable() {
      return unusable || state.tainted;
    },
  };
}

export type Evaluated = { result: AutomationOutcome<JsonValue> } & AutomationTimeSpent;

/**
 * Evaluates one formula or code step in its own QuickJS runtime and context, as the dataset guest does for each
 * operation. Reading the scope has its own time limit; the item's limit starts once the scope is ready.
 * `clock` returns milliseconds. The result also says how long each part took.
 */
export function evaluateItem(
  quickjs: QuickJSWASMModule,
  scopeJson: string,
  item: AutomationWorkerItem,
  clock = () => performance.now(),
): Evaluated {
  const subject = subjectOf(item),
    limitMs = itemLimitMs(item);
  if (sourceBytes(item) > AUTOMATION_LIMITS.sourceBytes) {
    return {
      result: failure(
        "too_large",
        `${subject} is longer than ${AUTOMATION_LIMITS.sourceBytes / KiB} KiB.`,
      ),
      prepareMs: 0,
      runMs: 0,
    };
  }
  const started = clock();
  let ready: number | undefined;
  const done = (result: AutomationOutcome<JsonValue>): Evaluated => {
    const ended = clock();
    return {
      result: item.kind === "code" ? codeStep(result) : result,
      prepareMs: (ready ?? ended) - started,
      runMs: ready === undefined ? 0 : ended - ready,
    };
  };
  const runtime = quickjs.newRuntime();
  try {
    runtime.setMaxStackSize(AUTOMATION_LIMITS.stackBytes);
    runtime.removeModuleLoader();
    let deadline = started + AUTOMATION_LIMITS.prepareMs;
    runtime.setInterruptHandler(() => clock() >= deadline);
    const vm = runtime.newContext();
    try {
      const guest = vm.evalCode(GUEST_SOURCE, "automation.js");
      let prepared = guest;
      if (!guest.error) {
        const args = [vm.newString(scopeJson), vm.newString(item.kind)];
        prepared = vm.callFunction(guest.value, vm.undefined, ...args);
        for (const handle of [guest.value, ...args]) handle.dispose();
      }
      // Native work, such as parsing a large scope, can finish past the limit without an interrupt.
      const prepareTimeout =
        clock() >= deadline
          ? failure(
              "timeout",
              `Reading the record and step results took longer than ${AUTOMATION_LIMITS.prepareMs} ms.`,
            )
          : undefined;
      if (prepared.error) {
        // No authored code has run yet, so only the scope's size can exhaust the limits.
        prepared.error.dispose();
        return done(
          prepareTimeout ??
            failure("too_large", "The record and step results are too large to read."),
        );
      }
      if (prepareTimeout || vm.typeof(prepared.value) !== "function") {
        try {
          return done(
            prepareTimeout ??
              outcome(vm.typeof(prepared.value) === "string" ? vm.getString(prepared.value) : "") ??
              failure("too_large", "The record and step results cannot be read."),
          );
        } finally {
          prepared.value.dispose();
        }
      }
      const timeout = () =>
        failure(
          "timeout",
          `${subject} ran longer than ${limitMs} ms, so it stopped. Check it for a loop that never ends.`,
        );
      const source = item.kind === "text" ? JSON.stringify(item.parts) : item.source;
      const args = [vm.newString(source), vm.newNumber(AUTOMATION_LIMITS.resultBytes)];
      ready = clock();
      deadline = ready + limitMs;
      const result = vm.callFunction(prepared.value, vm.undefined, ...args);
      for (const handle of [prepared.value, ...args]) handle.dispose();
      if (result.error) {
        // Only an interrupt or exhausted memory escapes the guest's own error handling.
        result.error.dispose();
        return done(
          clock() >= deadline
            ? timeout()
            : failure("memory", `${subject} used more memory than it is allowed, so it stopped.`),
        );
      }
      try {
        // Native work, such as converting a huge BigInt, can finish past the limit without an interrupt.
        if (clock() >= deadline) return done(timeout());
        const reply = vm.typeof(result.value) === "string" ? vm.getString(result.value) : "";
        if (Buffer.byteLength(reply) > AUTOMATION_LIMITS.resultBytes) {
          return done(
            failure(
              "too_large",
              `${subject} produced more than ${AUTOMATION_LIMITS.resultBytes / KiB} KiB.`,
            ),
          );
        }
        // The envelope adds one level. Deeper values cannot cross to the caller's thread.
        if (jsonDepth(reply) > AUTOMATION_LIMITS.resultDepth + 1) {
          return done(
            failure(
              "invalid_result",
              `${subject} nested lists or objects more than ${AUTOMATION_LIMITS.resultDepth} levels deep.`,
            ),
          );
        }
        return done(
          outcome(reply) ??
            failure("invalid_result", `${subject} produced a value that cannot be saved.`),
        );
      } finally {
        result.value.dispose();
      }
    } finally {
      vm.dispose();
    }
  } finally {
    runtime.dispose();
  }
}

/**
 * Evaluates one request's items in order and replies after each. An item that starts after either of the request's
 * time budgets is spent does not run. When `evaluate` throws, the item fails, its result asks for a new worker, and
 * no later item runs here.
 */
export function answerItems(
  items: AutomationWorkerItem[],
  spent: AutomationTimeSpent,
  evaluate: (item: AutomationWorkerItem) => Evaluated,
  reply: (message: AutomationWorkerReply) => void,
): void {
  let { prepareMs, runMs } = spent;
  for (const item of items) {
    const skipped = notReached(item, { prepareMs, runMs });
    let evaluated: Evaluated;
    if (skipped) evaluated = { result: skipped, prepareMs: 0, runMs: 0 };
    else {
      const began = performance.now();
      try {
        evaluated = evaluate(item);
      } catch (error) {
        // An aborted QuickJS module cannot evaluate again. The restart travels on this item's own result, so it can
        // never reach the next request.
        return reply({
          kind: "result",
          restart: true,
          prepareMs: 0,
          runMs: performance.now() - began,
          result:
            error instanceof WebAssembly.RuntimeError
              ? failure(
                  "memory",
                  `${subjectOf(item)} used more memory than it is allowed, so it stopped.`,
                )
              : failure(
                  "runtime",
                  `The evaluator failed while it ran ${subjectOf(item).toLowerCase()}.`,
                ),
        });
      }
    }
    prepareMs += evaluated.prepareMs;
    runMs += evaluated.runMs;
    reply({ kind: "result", ...evaluated });
  }
}
