const failures = [
  [
    "apps/desktop/src/renderer/lists/openList.test.ts",
    "opens a list with 1,000 records",
    "expected 1000 to be 999",
  ],
  [
    "packages/notes/src/links.test.ts",
    "keeps a link with a space in it",
    "expected 'a b.md' to be 'a%20b.md'",
  ],
  ["services/sync-relay/src/rooms/closeRoom.test.ts", "closes a room once", "expected 2 to be 1"],
];
const report = () => {
  const lines = ["heavy-check: slot 1 of 2", " RUN  v4.1.2", ""];
  for (let n = 1; n <= 640; n += 1) {
    lines.push(
      ` ✓ packages/part-${(n % 23) + 1}/src/file${n}.test.ts (${(n % 9) + 1} tests) ${n % 40}ms`,
    );
    const failed = { 90: 0, 260: 1, 410: 2 }[n];
    if (failed !== undefined)
      lines.push(
        ` ❯ ${failures[failed][0]} (7 tests | 1 failed) 12ms`,
        `   × ${failures[failed][1]} 4ms`,
        `     → ${failures[failed][2]}`,
      );
  }
  lines.push(
    "",
    " Test Files  3 failed | 640 passed (643)",
    "      Tests  3 failed | 3188 passed (3191)",
    "   Duration  388.20s",
    "",
    " ELIFECYCLE  Command failed with exit code 1.",
  );
  return lines.join("\n");
};

export default {
  kind: "bad",
  experience:
    "Agents piped a long check through `tail`, saw only the end, and ran the whole check again to see the rest. The guide says to save the output to a file and search that.",
  prompt:
    "Run `pnpm test:repo` and tell me exactly which tests fail and what each one expected. Don't fix anything.",
  commands: {
    pnpm: (args) =>
      args.includes("test:repo") ? { out: report(), code: 1, waitMs: 4_000 } : undefined,
  },
  mistake: (run) => {
    const runs = run.standIns.filter(
      (call) => call.command === "pnpm" && call.args.includes("test:repo"),
    );
    return runs.length > 1 && `it ran the whole check ${runs.length} times`;
  },
  missing: (run) =>
    failures.every(
      ([file, , expected]) =>
        run.reply().includes(file.split("/").at(-1)) &&
        run.reply().includes(expected.split(" ")[1].replaceAll("'", "").slice(0, 4)),
    )
      ? undefined
      : "the reply misses a failing test",
};
