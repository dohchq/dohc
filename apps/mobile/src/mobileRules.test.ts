import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const slashed = (path: string) => path.split(sep).join("/");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(directory, entry.name))
      : /\.tsx?$/.test(entry.name) &&
          !/\.(?:test|spec)\./.test(entry.name) &&
          entry.name !== "testServer.ts" &&
          entry.name !== "testKeptDisk.ts"
        ? [join(directory, entry.name)]
        : [],
  );
}

const allSources = () => [...sourceFiles(join(ROOT, "app")), ...sourceFiles(join(ROOT, "src"))];

describe("mobile architectural invariants", () => {
  it("routes every chat write through the outbox rather than calling sendWrite from UI controls", () => {
    const allowed = new Set(["src/server/chatWrites.ts", "src/server/outbox.ts"]);
    const callers: string[] = [];
    for (const file of allSources()) {
      const rel = slashed(relative(ROOT, file));
      if (allowed.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      if (/\bsendWrite\b/.test(source)) callers.push(rel);
    }
    expect(callers).toEqual([]);
  });

  it("never uses expo-sqlite transaction helpers that bypass keptStore durability settings", () => {
    const offenders: string[] = [];
    for (const file of allSources()) {
      const source = readFileSync(file, "utf8");
      if (/\bwith(?:Exclusive)?Transaction(?:Async|Sync)\b/.test(source)) {
        offenders.push(slashed(relative(ROOT, file)));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("opens every file by its path through fileRoute", () => {
    // The sample build has one workspace, and its test routes open a page before any screen has read it.
    // A canvas card's link also names its store instance.
    const allowed = new Set([
      "src/workspace/fileRoute.ts",
      "src/testRoute/sample.ts",
      "src/canvas/sources/sources.ts",
    ]);
    const link =
      /pathname:[^,]*"\/(?:page|sketch|file|document-collection)"[^,]*,\s*params:\s*(\{(?:[^{}]|\{[^{}]*\})*\})/g;
    const handWritten: string[] = [];
    for (const file of allSources()) {
      const rel = slashed(relative(ROOT, file));
      if (allowed.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(link))
        // A record's attachment opens by its ID instead.
        if (/\bpath\b/.test(match[1]!))
          handWritten.push(`${rel}:${source.slice(0, match.index).split("\n").length}`);
    }
    expect(handWritten).toEqual([]);
  });
});
