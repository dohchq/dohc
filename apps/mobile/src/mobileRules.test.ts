import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..");
const { parse } = createRequire(join(ROOT, "..", "..", "package.json"))("@babel/parser");
const slashed = (path: string) => path.split(sep).join("/");

function findSingleArgAlerts(source: string, isTsx: boolean): number[] {
  const ast = parse(source, {
    sourceType: "module",
    plugins: isTsx ? ["typescript", "jsx"] : ["typescript"],
  }).program;
  const lines: number[] = [];
  const skipKeys = new Set([
    "loc",
    "start",
    "end",
    "extra",
    "comments",
    "leadingComments",
    "trailingComments",
    "innerComments",
  ]);
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (record.type === "CallExpression") {
      const callee = record.callee as Record<string, unknown> | undefined;
      const object = callee?.object as Record<string, unknown> | undefined;
      const property = callee?.property as Record<string, unknown> | undefined;
      const isAlertCall =
        callee?.type === "MemberExpression" &&
        object?.type === "Identifier" &&
        object.name === "Alert" &&
        ((callee.computed === false &&
          property?.type === "Identifier" &&
          property.name === "alert") ||
          (callee.computed === true &&
            property?.type === "StringLiteral" &&
            property.value === "alert"));
      if (isAlertCall && Array.isArray(record.arguments) && record.arguments.length < 2) {
        const loc = record.loc as { start?: { line?: number } } | undefined;
        lines.push(loc?.start?.line ?? 0);
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (skipKeys.has(key)) continue;
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (value && typeof value === "object" && "type" in value) {
        visit(value);
      }
    }
  };
  visit(ast);
  return lines;
}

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

  it("imports lucide icons through src/icons.ts so the bundle skips the package's every-icon index", () => {
    const offenders: string[] = [];
    for (const file of allSources()) {
      const rel = slashed(relative(ROOT, file));
      if (rel === "src/icons.ts") continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(
        /^(import|export)\s+(type\s+)?[^;]*?from\s+["']lucide-react-native(?:\/icons)?["']|require\(\s*["']lucide-react-native(?:\/icons)?["']\s*\)/gms,
      )) {
        if (match[2]) continue;
        const line = source.slice(0, match.index).split("\n").length;
        offenders.push(`${rel}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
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
    expect(
      findSingleArgAlerts(
        [
          "Alert.alert(problemText(problem));",
          'Alert.alert("Try again, please");',
          "Alert.alert(msg,);",
          'Alert.alert("Title", "Body");',
          'Alert.alert("Title", "Body", [{ text: "Delete" }]);',
        ].join("\n"),
        false,
      ),
    ).toEqual([1, 2, 3]);

    const offenders: string[] = [];
    for (const file of allSources()) {
      const rel = slashed(relative(ROOT, file));
      const source = readFileSync(file, "utf8");
      if (!source.includes("Alert")) continue;
      for (const line of findSingleArgAlerts(source, file.endsWith(".tsx"))) {
        offenders.push(`${rel}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
