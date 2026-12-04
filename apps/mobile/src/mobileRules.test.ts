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
  it("gives every SymbolView a fallback prop so Android renders a lucide icon", () => {
    const missing: string[] = [];
    for (const file of allSources()) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/<SymbolView\b[\s\S]*?(?:\/>|<\/SymbolView>)/g)) {
        if (!/\bfallback=/.test(match[0])) {
          const line = source.slice(0, match.index).split("\n").length;
          missing.push(`${slashed(relative(ROOT, file))}:${line}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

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

  it("takes shared error sentences from @dohc/interface-words rather than copying them", () => {
    const ownedSentences = [
      "dohc could not reach the server.",
      "dohc could not sync this workspace.",
      "dohc could not read your notices.",
      "This message has not been sent.",
    ];
    const copies: string[] = [];
    for (const file of allSources()) {
      const source = readFileSync(file, "utf8");
      for (const sentence of ownedSentences) {
        if (source.includes(`"${sentence}"`) || source.includes(`'${sentence}'`)) {
          copies.push(`${slashed(relative(ROOT, file))}: ${sentence}`);
        }
      }
    }
    expect(copies).toEqual([]);
  });

  it("uses Pressable via src/touch.ts instead of legacy Touchable* or react-native Button", () => {
    const offenders: string[] = [];
    for (const file of allSources()) {
      const source = readFileSync(file, "utf8");
      if (/\bTouchable(?:Opacity|Highlight|WithoutFeedback)\b/.test(source)) {
        offenders.push(`${slashed(relative(ROOT, file))}: Touchable*`);
      }
      if (/import\s*\{[^}]*\bButton\b[^}]*\}\s*from\s*["']react-native["']/.test(source)) {
        offenders.push(`${slashed(relative(ROOT, file))}: react-native Button`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("routes ActionSheetIOS through src/confirm.ts so iOS and Android sheets stay paired", () => {
    const offenders: string[] = [];
    for (const file of allSources()) {
      const rel = slashed(relative(ROOT, file));
      if (rel === "src/confirm.ts") continue;
      const source = readFileSync(file, "utf8");
      if (/\bActionSheetIOS\b/.test(source)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it("never calls untitled single-argument Alert.alert(message)", () => {
    const offenders: string[] = [];
    for (const file of allSources()) {
      const rel = slashed(relative(ROOT, file));
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\bAlert\.alert\s*\(([^()]*)\)/g)) {
        if (!match[1].includes(",")) {
          const line = source.slice(0, match.index).split("\n").length;
          offenders.push(`${rel}:${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
