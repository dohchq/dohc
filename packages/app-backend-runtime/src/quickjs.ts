import { randomFillSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { QuickJSContext } from "quickjs-emscripten-core";

let quickjsCode: Promise<WebAssembly.Module> | undefined;
export const compiledQuickJS = () =>
  (quickjsCode ??= readFile(
    createRequire(import.meta.url).resolve("@jitl/quickjs-wasmfile-release-sync/wasm"),
  ).then((bytes) => WebAssembly.compile(bytes)));

export interface Allocator {
  _malloc(bytes: number): number;
  _free(pointer: number): void;
}

// Locate QuickJS's uint64_t ctx->random_state so snapshot restores reseed native Math.random() without a JS wrapper.
export function locateRandomState(
  vm: QuickJSContext,
  raw: Uint8Array,
): { offset: number; view: DataView } {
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
      const offset = ctxPtr + slot,
        view = new DataView(raw.buffer, offset, 8),
        saved = view.getBigUint64(0, true),
        a = sample(0x123456789abcdef1n, view);
      if (a === sample(0x123456789abcdef1n, view) && a !== sample(0xfedcba9876543211n, view))
        return { offset, view };
      view.setBigUint64(0, saved, true);
    }
    throw new Error("QuickJS's random state layout changed.");
  } finally {
    rand.value.dispose();
  }
}

const seedBuf = new BigUint64Array(1);
export function reseedRandomState(view: DataView): void {
  randomFillSync(seedBuf);
  view.setBigUint64(0, seedBuf[0] || 1n, true);
}
