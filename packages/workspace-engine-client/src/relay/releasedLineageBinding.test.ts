import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import vectors from "./releasedLineageBindingVectors.json" with { type: "json" };
import {
  canonicalJson,
  canonicalReleasedLineageBinding,
  decodeReleasedLineageBinding,
  mergedContributionsCommitment,
  releasedLineageBindingDigest,
  releasedLineageBindingFromCanonical,
  releasedTailContributionsCommitment,
} from "./releasedLineageBinding";

describe("released-lineage binding contract", () => {
  // The engine's tests read the same vectors to the same commitments, bytes and digests.
  it.each(vectors.commitments)("commits to $name as the engine does", (vector) => {
    expect(releasedTailContributionsCommitment(vector.contributions)).toEqual({
      count: vector.count,
      digest: vector.digest,
    });
    expect(releasedTailContributionsCommitment([...vector.contributions].reverse())).toEqual({
      count: vector.count,
      digest: vector.digest,
    });
  });

  it.each(vectors.artifacts)(
    "encodes the contribution artifact $name, and commits to its merged list, as the engine does",
    (vector) => {
      const artifact = JSON.parse(vector.canonical);
      expect(canonicalJson(artifact)).toBe(vector.canonical);
      expect(createHash("sha256").update(vector.canonical, "utf8").digest("hex")).toBe(
        vector.sha256,
      );
      expect(mergedContributionsCommitment(artifact.mergedContributionIds)).toEqual(
        vector.mergedContributions,
      );
      if (artifact.mergedContributionIds.length > 0) {
        expect(releasedTailContributionsCommitment(artifact.mergedContributionIds)).toEqual(
          vector.mergedContributions,
        );
      }
    },
  );

  it.each(vectors.valid)("encodes and digests $name as the engine does", (vector) => {
    const binding = releasedLineageBindingFromCanonical(vector.canonical);
    expect(canonicalReleasedLineageBinding(binding)).toBe(vector.canonical);
    expect(releasedLineageBindingDigest(binding)).toBe(vector.digest);
    expect(
      releasedLineageBindingDigest(decodeReleasedLineageBinding(JSON.parse(vector.canonical))),
    ).toBe(vector.digest);
  });

  it.each(vectors.invalid)("refuses $name", (vector) => {
    expect(() => releasedLineageBindingFromCanonical(vector.text)).toThrow(
      "Invalid released-lineage binding",
    );
  });
});
