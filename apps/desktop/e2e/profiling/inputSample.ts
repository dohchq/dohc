import type { Page } from "@playwright/test";
import { percentile } from "../../../../tools/perf-profiling/compare-paired-benchmark.mjs";

export function sampleStats(samples: number[]) {
  return {
    count: samples.length,
    p50: percentile(samples, 0.5) ?? undefined,
    p95: percentile(samples, 0.95) ?? undefined,
    max: percentile(samples, 1) ?? undefined,
  };
}

export type InputTiming = { totalMs: number; inputMs: number; paintMs: number };
// Transport time stays outside the keydown → input → two animation frames sample.
export async function inputSample(page: Page, selector: string) {
  await page.evaluate((selector) => {
    const editor = document.querySelector<HTMLElement>(selector);
    if (!editor || (editor instanceof HTMLInputElement && editor.disabled))
      throw new Error("The editor is unavailable.");
    const value = () => (editor instanceof HTMLInputElement ? editor.value : editor.textContent);
    (window as Window & { pendingInputSample?: Promise<InputTiming> }).pendingInputSample =
      new Promise((resolve, reject) => {
        let started = 0;
        const before = value();
        const timeout = setTimeout(() => {
          editor.removeEventListener("keydown", begin, true);
          editor.removeEventListener("input", changed);
          reject(new Error("The editor did not receive input."));
        }, 10_000);
        function begin() {
          started = performance.now();
        }
        function changed() {
          const inputAt = performance.now();
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              clearTimeout(timeout);
              if (!started || value() === before)
                reject(new Error("The editor did not paint the changed text."));
              else {
                const paintedAt = performance.now();
                resolve({
                  totalMs: paintedAt - started,
                  inputMs: inputAt - started,
                  paintMs: paintedAt - inputAt,
                });
              }
            }),
          );
        }
        editor.addEventListener("keydown", begin, { once: true, capture: true });
        editor.addEventListener("input", changed, { once: true });
      });
  }, selector);
  await page.keyboard.press("x");
  return page.evaluate(
    () => (window as Window & { pendingInputSample?: Promise<InputTiming> }).pendingInputSample!,
  );
}
