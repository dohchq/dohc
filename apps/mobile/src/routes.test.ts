import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

// A link can open any route directly, so each route says which builds it serves (src/sampleOnly.tsx). The canvas, Chats, Notices, Needs you, a chat, capture,
// a page, what changed in a file and an agent's card serve both builds: each shows sample data only in a sample build.
const ROOT = join(__dirname, "..");
const APP = join(ROOT, "app");
/** The test that a production build folds to false, written out where a sample module is required (src/sampleBuild.ts). */
const SAMPLE_TEST = '__DEV__ || process.env.EXPO_PUBLIC_DOHC_SAMPLE === "1"';
const BOTH_BUILDS: Readonly<Record<string, string>> = {
  "index.tsx": "export default CanvasScreen;",
  "room.tsx": "export default RoomScreen;",
  "capture.tsx": "export default CaptureScreen;",
  "chats.tsx": "export default demo ? ChatsFromSample : ServerChats;",
  "notices.tsx": "export default ServerNotices;",
  "needs-you.tsx": "export default NeedsYou;",
  "chat/[id].tsx": "export default ServerConversation;",
  "page.tsx": "export default ServerPage;",
  "file-changes.tsx": "export default FileChangesScreen;",
  "agent-card.tsx": `export default ${SAMPLE_TEST} ?`,
};

// The rules below name paths with "/". This turns Windows' "\" into "/", and changes nothing where "/" is the separator.
const slashed = (path: string) => path.split(sep).join("/");

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(directory, entry.name))
      : /\.tsx?$/.test(entry.name)
        ? [join(directory, entry.name)]
        : [],
  );
}

const routes = () =>
  files(APP)
    .filter((path) => !/(?:_layout|\+native-intent)\.tsx$/.test(path))
    .map((path) => slashed(relative(APP, path)));

describe("routes opened from a link", () => {
  it("opens directly on the canvas and keeps the focus and utility routes", () => {
    const all = routes();
    expect(all).toEqual(
      expect.arrayContaining([
        ...Object.keys(BOTH_BUILDS),
        "home.tsx",
        "settings.tsx",
        "outbox.tsx",
        "workspaces.tsx",
        "sharing.tsx",
      ]),
    );
    expect(all.some((route) => route.startsWith("(tabs)/"))).toBe(false);
  });

  it("each serve only the builds they're for", () => {
    const found = routes();
    expect(found.length).toBeGreaterThan(0);
    for (const route of found) {
      const source = readFileSync(join(APP, route), "utf8");
      const both = BOTH_BUILDS[route];
      if (both) {
        expect(source, route).toContain(both);
        continue;
      }
      expect(source, `${route} needs sampleOnly or signedInOnly`).toMatch(
        /^export default (sampleOnly|signedInOnly)\(/m,
      );
    }
  });

  it("keep sample screens out of a signed-in build, and Settings out of a sample build", () => {
    const wrapped = (route: string) =>
      readFileSync(join(APP, route), "utf8").match(/^export default (\w+)\(/m)?.[1];
    for (const route of ["sharing.tsx", "checks.tsx"])
      expect(wrapped(route), route).toBe("sampleOnly");
    for (const route of [
      "home.tsx",
      "received.tsx",
      "received-room.tsx",
      "received-lists.tsx",
      "settings.tsx",
      "settings-notifications.tsx",
      "settings-sessions.tsx",
      "settings-agents.tsx",
      "search.tsx",
      "workspaces.tsx",
      "outbox.tsx",
      "deleted-files.tsx",
      "page-versions.tsx",
      "page-version.tsx",
      "app-review.tsx",
      "app-run.tsx",
      "document-collection.tsx",
      "file.tsx",
      "sketch.tsx",
    ])
      expect(wrapped(route), route).toBe("signedInOnly");
  });

  it("give Chats one screen, which the sample feeds without bringing its sheets to a signed-in build", () => {
    const route = readFileSync(join(APP, "chats.tsx"), "utf8");
    expect(route).toContain("<ChatsScreen");
    expect(readFileSync(join(ROOT, "src/chats/Chats.tsx"), "utf8")).toContain("<ChatsScreen");
    expect(route).toContain(`${SAMPLE_TEST} ? (require("../src/chats/demoSheets")`);
  });
});

// Metro bundles every module a file imports, so only a require behind a test that folds to false keeps the sample's
// data out of a build without it.
describe("sample modules", () => {
  const isSample = (path: string) =>
    /(^|\/)sample\.ts$|(^|\/)Sample[A-Z]\w*\.tsx$/.test(slashed(path));
  const sources = [...files(APP), ...files(join(ROOT, "src"))].filter(
    (path) => !/\.test\.tsx?$/.test(path) && !path.endsWith("testServer.ts"),
  );
  const target = (from: string, specifier: string) => {
    const base = resolve(dirname(from), specifier);
    return [base, `${base}.ts`, `${base}.tsx`].find(isSample);
  };

  it("exist where the rule names them", () => {
    expect(
      sources
        .filter(isSample)
        .map((path) => slashed(relative(ROOT, path)))
        .sort(),
    ).toEqual([
      "src/account/SampleAccount.tsx",
      "src/canvas/sample.ts",
      "src/chats/SampleAgentCard.tsx",
      "src/chats/sample.ts",
      "src/conversation/sample.ts",
      "src/notices/sample.ts",
      "src/pages/sample.ts",
      "src/server/sample.ts",
      "src/sharing/SampleSharing.tsx",
      "src/sharing/sample.ts",
      "src/testRoute/sample.ts",
    ]);
  });

  it("are imported elsewhere only as types, or required behind the sample test", () => {
    for (const path of sources.filter((path) => !isSample(path))) {
      const source = readFileSync(path, "utf8");
      const name = relative(ROOT, path);
      for (const [, kind, specifier] of source.matchAll(
        /^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gms,
      )) {
        if (specifier && target(path, specifier))
          expect(kind, `${name} imports ${specifier}`).toBe("type ");
      }
      for (const match of source.matchAll(/require\("([^"]+)"\)/g)) {
        const specifier = match[1]!;
        if (!target(path, specifier)) continue;
        const before = source.slice(0, match.index);
        expect(
          before.endsWith(`${SAMPLE_TEST} ? (`),
          `${name} requires ${specifier} without the sample test`,
        ).toBe(true);
      }
    }
  });
});
