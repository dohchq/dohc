import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import * as launchers from "./build-cli-bin.mjs";
import { lazySchemas } from "./lazy-schemas.mjs";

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
function run(f, name, shell, path, cwd = f.cwd) {
  const launcher = join(f.cli, name).replaceAll("\\", "/");
  return spawnSync(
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
}
for (const [label, name] of [
  ["Ice Test", "dohc"],
  ["Icé", "dohc-mcp"],
]) {
  for (const shell of ["cmd", "sh"]) {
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

let building;
function builtCli() {
  const outputDir = join(scratch, "built");
  building ??= launchers.buildCliBin({ outputDir, platform: "win32", arch: "x64" });
  return building.then(() => outputDir);
}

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
