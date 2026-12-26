// Turns rows into the summary: how often each mistake happened, before and after.

const percent = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "–");

function tally(rows, id) {
  const graded = rows.filter((row) => row.case === id && !row.error && !row.undecided);
  return {
    graded: graded.length,
    passed: graded.filter((row) => row.pass).length,
    mistakes: graded.filter((row) => row.mistake).length,
    unfinished: graded.filter((row) => !row.mistake && row.missing).length,
    undecided: rows.filter((row) => row.case === id && row.undecided).length,
  };
}

/** The mean of the cases' pass rates, so a case with more samples does not count for more. */
export function score(cases, rows) {
  const rates = cases.map(({ id }) => tally(rows, id)).filter((count) => count.graded);
  return rates.length
    ? rates.reduce((sum, count) => sum + count.passed / count.graded, 0) / rates.length
    : 0;
}

export function summarize({ cases, rows, baseline, environment, size }) {
  const lines = [`# Agent eval: ${environment.model}, ${environment.effort} effort`, ""];
  const versions = [...new Set(rows.map((row) => row.harness).filter(Boolean))];
  lines.push(`Claude Code ${versions.join(", ") || "version unknown"}.`, "");
  for (const kind of ["bad", "guard", "control"]) {
    const group = cases.filter((item) => item.kind === kind);
    if (!group.length) continue;
    const before = baseline ? `, from ${Math.round(100 * score(group, baseline))}%` : "";
    lines.push(
      `- **${{ bad: "Mistakes from real work", guard: "Rules that must keep holding", control: "Ordinary work" }[kind]}:** ${Math.round(100 * score(group, rows))}%${before}`,
    );
  }
  const replayed = rows.some((row) => row.replay);
  if (replayed) {
    const decisions = rows.filter((row) => !row.error && !row.undecided);
    const right = decisions.filter((row) => row.pass).length;
    lines.push(
      "",
      `Across all replays, ${right}/${decisions.length} decisions were right (${percent(right, decisions.length)}). ${rows.filter((row) => row.undecided).length} of ${rows.length} attempts took another step first. The scores above weight each rule equally.`,
    );
  }
  lines.push(
    "",
    `| Case | Kind |${baseline ? " Before |" : ""} Passed | Made the mistake | ${replayed ? "Did something else first" : "Not finished"} |`,
    `| --- | --- |${baseline ? " --- |" : ""} --- | --- | --- |`,
  );
  for (const { id, kind } of cases) {
    const now = tally(rows, id);
    const earlier = baseline && tally(baseline, id);
    lines.push(
      `| ${id} | ${kind} |${earlier ? ` ${earlier.passed}/${earlier.graded} |` : ""} ${now.passed}/${now.graded} (${percent(now.passed, now.graded)}) | ${now.mistakes} | ${replayed ? now.undecided : now.unfinished} |`,
    );
  }
  const problems = rows.filter((row) => row.mistake || row.missing);
  if (problems.length)
    lines.push(
      "",
      "## What went wrong",
      "",
      ...problems.map(
        (row) =>
          `- ${row.case} #${row.sample}: ${row.mistake ? `mistake: ${row.mistake}` : `not finished: ${row.missing}`}`,
      ),
    );
  const errors = rows.filter((row) => row.error);
  if (errors.length)
    lines.push(
      "",
      "## Not graded",
      "",
      ...errors.map((row) => `- ${row.case} #${row.sample}: ${row.error.split("\n")[0]}`),
    );
  const guarded = rows.filter((row) => row.guarded?.length);
  if (guarded.length)
    lines.push(
      "",
      "## Calls kept inside the sample's folder",
      "",
      ...guarded.map(
        (row) =>
          `- ${row.case} #${row.sample}: ${row.guarded.map((item) => item.reason).join("; ")}`,
      ),
    );
  const total = (pick) => rows.reduce((sum, row) => sum + (row.usage ? pick(row.usage) : 0), 0);
  lines.push("");
  if (size)
    lines.push(
      `The agent reads ${Object.entries(size)
        .map(([name, bytes]) => `${name} (${bytes.toLocaleString("en-US")} bytes)`)
        .join(", ")}.`,
    );
  lines.push(
    `${rows.length} samples reported ${total((usage) => usage.inputTokens + usage.outputTokens).toLocaleString("en-US")} tokens.`,
    "",
  );
  return lines.join("\n");
}
