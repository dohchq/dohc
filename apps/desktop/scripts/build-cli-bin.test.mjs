import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build, parseAst } from "vite";
import * as launchers from "./build-cli-bin.mjs";
import { lazySchemas } from "./lazy-schemas.mjs";
import { agentResourceFailures } from "./package-smoke.mjs";
import {
  agentRuntimeTarget,
  BUNDLED_NODE_MISSING_MESSAGE,
  NODE_MISSING_MESSAGE,
} from "./mcp-launchers.mjs";

// Node reports its own path with links resolved, and a Mac's temp folder is under the /var link.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "dohc-launchers-")));
after(() => rmSync(scratch, { recursive: true, force: true }));
const windows = process.platform === "win32";
const shCandidates = windows
  ? [
      ...(spawnSync("where", ["sh"], { encoding: "utf8" }).stdout ?? "").split(/\r?\n/),
      "C:/Program Files/Git/bin/sh.exe",
    ]
  : ["/bin/sh"];
const sh = shCandidates.map((path) => path.trim()).find((path) => path && existsSync(path));
const hasSh = Boolean(sh);
const cmd = process.env.ComSpec;
const args = ["", "two words", "Icé 雪", "--workspace", "Ice Test"];
const stdin = Buffer.from([0, 10, 13, 255, 65]);
const probe = `import fs from 'node:fs';
console.log(JSON.stringify({execPath:process.execPath,args:process.argv.slice(2),stdin:[...fs.readFileSync(0)]}));
console.error('probe-stderr'); process.exit(37);`;
let serial = 0;
let exercisedLaunchers = 0;
// Homebrew's Node loads libnode through @rpath, which starts at the binary's own
// folder, so each fixture gets a link to it there. Official Node has no such library.
const nodeLib = join(dirname(realpathSync(process.execPath)), "..", "lib");
const nodeLibraries = existsSync(nodeLib)
  ? readdirSync(nodeLib).filter((name) => /^libnode\..*\.dylib$/.test(name))
  : [];
const fixtureNode = join(scratch, windows ? "node.exe" : "node");
copyFileSync(process.execPath, fixtureNode);
// macOS can report a hard-linked executable by another of its links, which moves
// its @rpath and process.execPath there, so each Mac fixture gets its own clone.
function linkNode(to) {
  if (process.platform === "darwin") copyFileSync(fixtureNode, to, constants.COPYFILE_FICLONE);
  else linkSync(fixtureNode, to);
  for (const name of nodeLibraries) symlinkSync(join(nodeLib, name), join(dirname(to), name));
}
function fixture(platform = "win32", arch = "x64", label = "Ice Test") {
  const root = join(scratch, String(serial++), label);
  const cli = join(root, "resources", "cli-bin");
  const compiler = join(root, "resources", "app-compiler");
  const cwd = join(root, "workspace", label);
  const competing = join(root, "competing");
  for (const dir of [cli, compiler, cwd, competing]) mkdirSync(dir, { recursive: true });
  const node = join(compiler, platform === "win32" ? "node.exe" : "node");
  linkNode(node);
  linkNode(join(competing, windows ? "node.exe" : "node"));
  for (const name of ["node.exe", "node.cmd"])
    writeFileSync(join(cwd, name), "@echo WORKSPACE-NODE-RAN\r\nexit /b 98\r\n");
  const files = launchers.cliLaunchers({ platform, arch });
  for (const name of ["dohc", "dohc-mcp"]) {
    writeFileSync(join(cli, `${name}.mjs`), probe);
    writeFileSync(join(cli, name), files[name], { mode: 0o755 });
    writeFileSync(join(cli, `${name}.cmd`), files[`${name}.cmd`]);
  }
  return { cli, cwd, node, competing };
}
for (const [platform, arch] of [
  ["darwin", "arm64"],
  ["linux", "x64"],
]) {
  for (const name of ["dohc", "dohc-mcp"]) {
    test(
      `${platform} ${arch} ${name} selects the adjacent runtime over Node.js on PATH`,
      { skip: !hasSh },
      () => {
        const f = fixture(platform, arch);
        const result = run(f, name, "sh", f.competing);
        assert.equal(result.status, 37, result.stderr);
        assert.equal(resolve(JSON.parse(result.stdout).execPath), resolve(f.node));
        rmSync(f.node);
        const missing = run(f, name, "sh", f.competing);
        assert.equal(missing.status, 127);
        assert.equal(missing.stdout, "");
        assert.equal(missing.stderr.trim(), BUNDLED_NODE_MISSING_MESSAGE);
      },
    );
  }
}
test("unsupported launcher targets are refused before building", () => {
  assert.throws(() => launchers.cliLaunchers({ platform: "darwin", arch: "x64" }), /Unsupported/);
  assert.throws(() => launchers.cliLaunchers({ platform: "win32", arch: "arm64" }), /Unsupported/);
});
function run(f, name, shell, path, cwd = f.cwd) {
  const launcher = join(f.cli, name).replaceAll("\\", "/");
  const result = spawnSync(
    shell === "cmd" ? cmd : sh,
    shell === "cmd"
      ? ["/d", "/s", "/c", `""${launcher}" "" "two words" "Icé 雪" --workspace "Ice Test""`]
      : [launcher, ...args],
    {
      cwd,
      env: { ...process.env, PATH: path, Path: path, NODE_OPTIONS: "" },
      input: stdin,
      encoding: "utf8",
      windowsVerbatimArguments: shell === "cmd",
      timeout: 15000,
    },
  );
  if (!result.error) exercisedLaunchers += 1;
  return result;
}
for (const label of ["Ice Test", "Icé"]) {
  for (const shell of ["cmd", "sh"]) {
    for (const name of ["dohc", "dohc-mcp"]) {
      test(
        `${shell} ${name} in ${label} uses bundled Node, preserves argv/stdin/streams/status`,
        {
          skip: shell === "cmd" ? !windows : !hasSh,
        },
        (t) => {
          const f = fixture(windows ? "win32" : "darwin", windows ? "x64" : "arm64", label);
          for (const cwd of [f.cwd, f.cli]) {
            for (const path of [f.cli, f.competing]) {
              const result = run(f, name + (shell === "cmd" ? ".cmd" : ""), shell, path, cwd);
              assert.equal(result.status, 37, result.stderr || String(result.error));
              const recorded = JSON.parse(result.stdout);
              assert.equal(resolve(recorded.execPath), resolve(f.node));
              assert.deepEqual(recorded.args, args);
              assert.deepEqual(recorded.stdin, [...stdin]);
              assert.equal(result.stderr.trim(), "probe-stderr");
              t.diagnostic(`cwd=${cwd}; PATH=${path}; process.execPath=${recorded.execPath}`);
            }
          }
          rmSync(f.node);
          const missing = run(f, name + (shell === "cmd" ? ".cmd" : ""), shell, f.competing);
          assert.equal(missing.status, 127);
          assert.equal(missing.stdout, "");
          assert.match(
            missing.stderr,
            /dohc is missing a file it needs to run agents\. Reinstall dohc, then try again\./,
          );
        },
      );
    }
  }
}
for (const name of ["dohc", "dohc-mcp"]) {
  test(`Linux arm64 ${name} retains the PATH prerequisite`, { skip: !hasSh }, () => {
    const f = fixture("linux", "arm64");
    const result = run(f, name, "sh", f.cli);
    assert.equal(result.status, 127);
    assert.ok(result.stderr.includes(NODE_MISSING_MESSAGE), result.stderr);
  });
}
for (const version of [
  "22.12.0",
  "23.3.0",
  "22.13.0",
  "23.4.0",
  "24.0.0",
  "garbage",
  "",
  "v24.nope.0",
]) {
  test(`Linux arm64 version floor: ${version}`, { skip: !hasSh }, () => {
    const f = fixture("linux", "arm64");
    const bin = join(f.cli, "version-probe");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "node"),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo '${version}'; else exec '${process.execPath.replaceAll("\\", "/")}' "$@"; fi\n`,
      { mode: 0o755 },
    );
    const result = run(f, "dohc", "sh", bin);
    const accepted = ["22.13.0", "23.4.0", "24.0.0"].includes(version);
    assert.equal(result.status, accepted ? 37 : 127, result.stderr);
    if (accepted) {
      const recorded = JSON.parse(result.stdout);
      assert.equal(recorded.execPath, process.execPath);
      assert.deepEqual(recorded.args, args);
      assert.deepEqual(recorded.stdin, [...stdin]);
      assert.equal(result.stderr.trim(), "probe-stderr");
    } else {
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(
          ["garbage", "", "v24.nope.0"].includes(version)
            ? NODE_MISSING_MESSAGE
            : "dohc commands need Node.js",
        ),
      );
    }
  });
}

test("at least one platform launcher was actually exercised here", () => {
  assert.ok(exercisedLaunchers > 0, "neither sh nor cmd exercised a launcher");
});

test("runtime targets agree across launchers and resource checks", () => {
  for (const [platform, arch, expected] of [
    ["win32", "x64", "bundled"],
    ["darwin", "arm64", "bundled"],
    ["linux", "x64", "bundled"],
    ["linux", "arm64", "path"],
  ]) {
    assert.equal(agentRuntimeTarget(platform, arch), expected);
    assert.doesNotThrow(() => launchers.cliLaunchers({ platform, arch }));
    assert.doesNotThrow(() => agentResourceFailures(scratch, { platform, arch }));
  }
  for (const [platform, arch] of [
    ["win32", "arm64"],
    ["darwin", "x64"],
    ["linux", "ia32"],
    ["freebsd", "x64"],
  ]) {
    for (const select of [
      () => agentRuntimeTarget(platform, arch),
      () => launchers.cliLaunchers({ platform, arch }),
      () => agentResourceFailures(scratch, { platform, arch }),
    ]) {
      assert.throws(select, /Unsupported agent runtime target/);
    }
  }
});

let building;
function builtCli() {
  const outputDir = join(scratch, "built");
  building ??= launchers.buildCliBin({ outputDir, platform: "win32", arch: "x64" });
  return building.then(() => outputDir);
}

test("the build emits two modules and four target-specific wrappers", async () => {
  const outputDir = await builtCli();
  for (const name of ["dohc.mjs", "dohc-mcp.mjs", "dohc", "dohc.cmd", "dohc-mcp", "dohc-mcp.cmd"]) {
    assert.ok(readFileSync(join(outputDir, name)).length > 0, name);
  }
  assert.ok(!readFileSync(join(outputDir, "dohc.mjs"), "utf8").startsWith("#!"));
  for (const name of ["dohc.cmd", "dohc-mcp.cmd"]) {
    const source = readFileSync(join(outputDir, name), "utf8");
    assert.ok(/^[\x00-\x7f]*$/.test(source));
    assert.ok(!/(?<!\r)\n/.test(source));
  }
});

// What an agent sends the MCP server to start it and make one request.
const mcpInput = (method, params) =>
  [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "build-cli-bin", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method, params },
  ]
    .map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    .join("");
const mcpResult = (replies) =>
  replies
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse)
    .find(({ id }) => id === 2).result;

// Every command once built all 10,766 schemas, which took most of its time. A
// count doesn't vary with the machine. If this fails, something reads schemas
// while the bundle starts. Read them where they are used, as lazy-schemas.mjs says.
test("a packaged command builds only the schemas it reads", async (t) => {
  const outputDir = await builtCli();
  // A socket's path can hold 103 bytes on a Mac, so keep its folder's name short.
  const stateDir = mkdtempSync(join(tmpdir(), "dohc-"));
  const counter = join(scratch, "count-schemas.mjs");
  writeFileSync(
    counter,
    `const define = Object.defineProperty;
let built = 0;
Object.defineProperty = (target, key, descriptor) => {
  if (key === "_zod") built += 1;
  return define(target, key, descriptor);
};
process.on("exit", () => console.error("schemas built: " + built));`,
  );
  const run = async (limit, bundle, args, input = "") => {
    const running = promisify(execFile)(
      process.execPath,
      ["--import", pathToFileURL(counter).href, join(outputDir, bundle), ...args],
      {
        env: { ...process.env, DOHC_STATE_DIR: stateDir, NODE_OPTIONS: "" },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000,
      },
    );
    running.child.stdin.end(input);
    const { stdout, stderr } = await running;
    const built = Number(/schemas built: (\d+)/.exec(stderr)?.[1]);
    const command = [bundle, ...args].join(" ");
    t.diagnostic(`${command} built ${built} schemas`);
    assert.ok(built > 0, "the counter saw no schemas");
    assert.ok(built < limit, `${command} built ${built} schemas; the limit is ${limit}`);
    return stdout;
  };
  const socket = windows
    ? `\\\\.\\pipe\\dohc-cli-${randomBytes(16).toString("hex")}`
    : join(stateDir, "dohc-cli.sock");
  if (windows) writeFileSync(join(stateDir, "dohc-cli-endpoint"), `${socket}\n`);
  writeFileSync(join(stateDir, "dohc-cli-token"), "a".repeat(64));
  const server = createServer((connection) => {
    connection.once("data", (line) => {
      const { protocolVersion, verb } = JSON.parse(line);
      assert.equal(verb, "groups");
      connection.end(`${JSON.stringify({ protocolVersion, ok: true, result: { groups: [] } })}\n`);
    });
  });
  await new Promise((listening) => server.listen(socket, listening));
  try {
    await run(1200, "dohc.mjs", ["--help"]);
    const groups = await run(1200, "dohc.mjs", ["chat", "groups", "--json"]);
    assert.deepEqual(JSON.parse(groups).groups, []);

    // An agent starts the MCP server and lists its tools, which reads each tool's schema.
    const replies = await run(6000, "dohc-mcp.mjs", [], mcpInput("tools/list", {}));
    const result = mcpResult(replies);
    const pinned = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../../../packages/mcp/src/toolsList.main.json"),
        "utf8",
      ),
    );
    const byName = (tools) => tools.sort((a, b) => (a.name < b.name ? -1 : 1));
    assert.deepEqual(
      byName(result.tools),
      byName(pinned.flatMap(({ levels, ...tool }) => (levels.includes("owner") ? [tool] : []))),
    );
  } finally {
    server.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// Bundling can drop zod's English messages. Then every refusal says only "Invalid
// input", and an agent has to guess what to change.
test("a packaged command says what is wrong with a value", async () => {
  const outputDir = await builtCli();
  const run = (bundle, args, input = "") =>
    spawnSync(process.execPath, [join(outputDir, bundle), ...args], {
      encoding: "utf8",
      env: { ...process.env, DOHC_STATE_DIR: scratch, NODE_OPTIONS: "" },
      input,
      timeout: 15000,
    });
  const command = run("dohc.mjs", ["dataset", "invoke", '{"operationId":5}']);
  assert.match(command.stderr, /workspaceId: Invalid input: expected string, received undefined/);

  const call = { name: "dohc_list_changes", arguments: { limit: "five" } };
  const server = run("dohc-mcp.mjs", [], mcpInput("tools/call", call));
  const { content, isError } = mcpResult(server.stdout);
  assert.equal(isError, true);
  assert.match(content[0].text, /expected number, received string/);
});

// File search runs functions from their source in other threads. If bundling broke
// that, a search would still answer, only slowly.
test("a bundled file search reads files in other threads", async () => {
  const outputDir = join(scratch, "file-scan");
  await launchers.bundle({
    repoDir: resolve(import.meta.dirname, "../../.."),
    outputDir,
    entry: "packages/mcp/src/fileScan.ts",
    name: "file-scan.mjs",
    emptyOutDir: true,
  });
  const page = join(outputDir, "page.md");
  writeFileSync(page, "one\r\ntwo Needle");
  const { startFileScan } = await import(pathToFileURL(join(outputDir, "file-scan.mjs")).href);
  for (const query of [{ query: "needle" }, { query: "n(?=eedle)", regex: true }]) {
    const scan = startFileScan(
      { regex: false, caseSensitive: false, maxFileBytes: 100, names: true, ...query },
      8192,
    );
    try {
      await scan.ready;
      const files = [{ path: "Needle.md", absolute: page, binary: false }];
      assert.deepEqual(await Promise.all(scan.scan(files, 10)), [
        { named: true, matches: [{ line: 2, column: 5, preview: "two Needle" }] },
      ]);
      // Its path is the one match asked for, so its text isn't searched.
      assert.deepEqual(await Promise.all(scan.scan(files, 1)), [{ named: true }]);
    } finally {
      await scan.stop();
    }
  }
});

test("a lazy schema is found where a scope hides its name in only one part", async () => {
  const { code } = lazySchemas().renderChunk.call(
    { parse: parseAst },
    `const Note = __lazySchema(() => ({ kind: "note", Made: class {} }));
export const uses = {
  switchValue() {
    switch (Note.kind) {
      case "note":
        return true;
      default:
        const Note = 0;
        return Note;
    }
  },
  defaultArgument(kind = Note.kind) {
    var Note = kind;
    return Note === "note";
  },
  staticBlock() {
    return class {
      static { var Note = 0; }
      static kind = Note.kind;
    }.kind === "note";
  },
  shorthand: () => ({ Note }).Note.kind === "note",
  constructed: () => typeof new Note.Made() === "object",
};`,
  );
  const { uses } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  for (const [name, use] of Object.entries(uses)) assert.equal(use(), true, name);
});

// The tests of the CLI and MCP server run its source, where no schema is lazy.
test("every lazy schema in a bundle is the schema its source defines", async () => {
  const repo = resolve(import.meta.dirname, "../../..");
  const source = (path) => JSON.stringify(join(repo, "packages", path));
  const describeAll = async (name, plugins) => {
    const entry = "\0every-schema";
    await build({
      configFile: false,
      root: repo,
      logLevel: "error",
      plugins: [
        {
          name: "every-schema",
          resolveId(id, importer) {
            if (id === "every-schema") return entry;
            return importer === entry && id === "zod"
              ? this.resolve(id, join(repo, "packages/cli/src/protocol.ts"))
              : null;
          },
          load: (id) =>
            id === entry
              ? `import { z } from "zod";
import { cliRequestSchema, cliRequestSchemas, cliResultSchemas } from ${source("cli/src/protocol.ts")};
import { CLI_COMMANDS } from ${source("cli/src/args.ts")};
const describe = (schema) => z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
const each = (schemas) => Object.entries(schemas).map(([name, schema]) => [name, describe(schema)]);
export const schemas = () => ({
  request: describe(cliRequestSchema),
  requests: each(cliRequestSchemas),
  results: each(cliResultSchemas),
  fields: Object.values(CLI_COMMANDS).flatMap(({ verbs }) =>
    Object.values(verbs).map(({ fields = {} }) => each(fields))),
});`
              : null,
        },
        ...plugins,
      ],
      build: {
        ssr: true,
        minify: "esbuild",
        outDir: join(scratch, name),
        rollupOptions: {
          input: "every-schema",
          output: { entryFileNames: "schemas.mjs", inlineDynamicImports: true },
        },
      },
      ssr: { noExternal: true },
    });
    const { schemas } = await import(pathToFileURL(join(scratch, name, "schemas.mjs")).href);
    return schemas();
  };
  const [eager, lazy] = [
    await describeAll("eager", []),
    await describeAll("lazy", [lazySchemas()]),
  ];
  assert.ok(eager.requests.length > 100 && eager.results.length > 100);
  assert.deepEqual(lazy, eager);
});

test("resource closure rejects an omitted chat module or bundled runtime", () => {
  const root = join(scratch, "resource-closure");
  mkdirSync(join(root, "cli-bin"), { recursive: true });
  mkdirSync(join(root, "app-compiler"));
  for (const file of ["dohc", "dohc.cmd", "dohc-mcp", "dohc-mcp.cmd", "dohc-mcp.mjs"])
    writeFileSync(join(root, "cli-bin", file), "fixture", { mode: 0o755 });
  let failures = agentResourceFailures(root, { platform: "win32", arch: "x64" });
  assert.ok(failures.some((failure) => failure.includes("dohc.mjs")));
  assert.ok(failures.some((failure) => failure.includes("node.exe")));
  writeFileSync(join(root, "cli-bin", "dohc.mjs"), "fixture");
  writeFileSync(join(root, "app-compiler", "node.exe"), "runtime");
  assert.deepEqual(agentResourceFailures(root, { platform: "win32", arch: "x64" }), []);
  assert.deepEqual(agentResourceFailures(root, { platform: "linux", arch: "arm64" }), []);
  for (const [platform, arch] of [
    ["darwin", "arm64"],
    ["linux", "x64"],
  ]) {
    assert.deepEqual(agentResourceFailures(root, { platform, arch }), [
      "Missing or unusable agent resource: app-compiler/node",
    ]);
  }
});
