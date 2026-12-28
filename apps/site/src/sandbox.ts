import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

// An app's own limits, from DEFAULT_LIMITS in packages/app-backend-runtime/src/protocol.ts.
export const MEMORY_BYTES = 24 * 1024 * 1024;
export const TIME_MS = 1000;

const PAGE_BYTES = 64 * 1024;
const SHOWN_CHARACTERS = 160;

/** `reason` is why the engine stopped the code. Code that only made a mistake has none. */
export type Outcome =
  | { ok: true; text: string }
  | { ok: false; text: string; reason?: "files" | "online" | "time" | "memory" };

const missing = (name: string) => `ReferenceError: '${name}' is not defined`;

/** Runs code in a new QuickJS, the engine that runs an app's actions, with nothing from this page. */
export async function attempt(code: string): Promise<Outcome> {
  // QuickJS can't count its own memory in this build, so the most the memory can grow to is the limit.
  const wasmMemory = new WebAssembly.Memory({
    initial: (16 * 1024 * 1024) / PAGE_BYTES,
    maximum: MEMORY_BYTES / PAGE_BYTES,
  });
  const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, { wasmMemory }));
  const runtime = quickjs.newRuntime();
  const vm = runtime.newContext();
  const started = performance.now();
  let late = false;
  runtime.setInterruptHandler(() => (late ||= performance.now() - started >= TIME_MS));

  const outOfTime: Outcome = { ok: false, text: "InternalError: interrupted", reason: "time" };
  const outOfMemory: Outcome = {
    ok: false,
    text: "InternalError: out of memory",
    reason: "memory",
  };
  try {
    const result = vm.evalCode(code, "app.js");
    // Reading what came back can run more of the code.
    const value: unknown = vm.dump(result.error ?? result.value);
    if (late) return outOfTime;
    if (!result.error) return { ok: true, text: show(value) };
    const text = show(value);
    if (text === outOfMemory.text) return outOfMemory;
    if (text === missing("require")) return { ok: false, text, reason: "files" };
    if (text === missing("fetch")) return { ok: false, text, reason: "online" };
    return { ok: false, text };
  } catch {
    return late ? outOfTime : outOfMemory;
  }
}

function show(value: unknown): string {
  const text =
    value instanceof Object && "name" in value && "message" in value
      ? `${value.name}: ${value.message}`
      : typeof value === "string"
        ? value
        : (JSON.stringify(value, (_, part) =>
            typeof part === "bigint" ? `${part}n` : part,
          )?.replace(/^"|"$/g, "") ?? String(value));
  return text.length > SHOWN_CHARACTERS ? `${text.slice(0, SHOWN_CHARACTERS)}…` : text;
}
