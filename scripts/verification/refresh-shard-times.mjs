import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Small files still cost time without rounding them up to a full second.
export const MIN_TASK_SECONDS = 0.05;

// The test file a time belongs to: a package test file's own path, or the path after `node:`,
// `self-host-native:` or a desktop proof tag split by file (`desktop:@tag:`). Other keys, such as
// typecheck steps, whole desktop tags and native test names, name no file.
const testFile = (key) => {
  const path = key.replace(/^(?:node|self-host-native|desktop:@[^\s:]+):/u, "");
  return /^[^\s:]*\/[^\s:]*$/u.test(path) ? path : null;
};

/** New times from passing JavaScript results. A time for a test file that `exists` no longer finds is dropped. */
export function refreshShardTimes(records, current = {}, exists = () => true) {
  const samples = new Map();
  for (const record of records) {
    if (record.scope !== "js" || record.verdict !== "PASS" || !Array.isArray(record.tests))
      throw new Error("Expected a passing JavaScript result.");
    const measured = [
      ...record.tests.map(({ id, seconds }) => ({
        key: Object.hasOwn(current, id) ? id : id.replace(/^vitest:[^:]+:[^:]*:/u, ""),
        seconds,
      })),
      ...(record.steps ?? [])
        .filter(
          ({ name }) =>
            Object.hasOwn(current, name) ||
            /^(?:node:|typecheck:|repository:|desktop:|self-host-native:|accounts$)/u.test(name),
        )
        .map(({ name, seconds }) => ({ key: name, seconds })),
    ];
    for (const { key, seconds } of measured) {
      if (!Number.isFinite(seconds) || seconds < 0)
        throw new Error(`Invalid measured seconds for ${key}.`);
      const values = samples.get(key) ?? [];
      values.push(seconds);
      samples.set(key, values);
    }
  }
  const weights = Object.fromEntries(
    Object.entries(current).filter(([key]) => {
      const file = testFile(key);
      return file === null || exists(file);
    }),
  );
  for (const [key, values] of samples) {
    const file = testFile(key);
    if (file !== null && !exists(file)) continue;
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
    weights[key] = Math.max(MIN_TASK_SECONDS, Math.round(median * 1000) / 1000);
  }
  return Object.fromEntries(Object.entries(weights).sort(([a], [b]) => a.localeCompare(b)));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const paths = process.argv.slice(2);
  if (!paths.length) throw new Error("Supply one or more js-result.json paths.");
  const output = new URL("./shard-times.json", import.meta.url);
  const records = paths.map((path) => JSON.parse(readFileSync(path, "utf8")));
  const root = resolve(import.meta.dirname, "../..");
  const weights = refreshShardTimes(records, JSON.parse(readFileSync(output, "utf8")), (file) =>
    existsSync(resolve(root, file)),
  );
  writeFileSync(output, JSON.stringify(weights, null, 2) + "\n");
}
