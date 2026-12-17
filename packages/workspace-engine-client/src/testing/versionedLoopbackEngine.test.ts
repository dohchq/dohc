import { expect, it } from "vitest";
import mergeFixture from "../../../../crates/dohc-engine-domain/tests/fixtures/markdown-merge.json";
import { mergeMarkdown } from "./versionedLoopbackEngine";

// `crates/dohc-engine-domain/tests/differential_merge.rs` runs the engine's
// merge over the same cases.
const CASES = mergeFixture.vectors.map(
  ({ base, local, remote, merged }) => [base, local, remote, merged] as const,
);

it.each(CASES)("merges %j, %j and %j like the engine", (base, local, remote, merged) => {
  expect(mergeMarkdown(base, local, remote)).toEqual(
    merged === null ? { status: "conflict" } : { status: "merged", text: merged },
  );
});
