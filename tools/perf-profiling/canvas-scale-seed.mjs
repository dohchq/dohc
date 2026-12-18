// Seeds a canvas-scale workspace through the checkout CLI's own executeCli in this one process, as
// dataset-cli.mjs does. The request file names the CLI module, so the harness passes
// packages/cli/src/index.ts and runs: node --import tsx tools/perf-profiling/canvas-scale-seed.mjs <request.json>
// cwd selects the workspace and DOHC_STATE_DIR names the app profile; both come from the harness.
//
// Modes (request.mode):
//   mint-links       { targets: [{ key, path, table? }] }            -> { links: { [key]: ref } }
//   seed-dataset     { workspaceId, datasetPath, definition, createOperationId, idFieldId, records }
//   seed-drawings    { drawings: [{ relativePath, elements }] }
//   inspect-runtime  {}                                               -> { documents: [...] }
// Progress goes out as JSON lines; the last line is the JSON result.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// DrawingEdit accepts at most 200 changes; stay below it.
const DRAWING_CHUNK = 180;
const WORK_LINK = /@\[work:([A-Za-z0-9_-]{43})\]/u;

const [requestPath] = process.argv.slice(2);
if (!requestPath) {
  console.error("usage: node --import tsx canvas-scale-seed.mjs <request.json>");
  process.exit(2);
}
const request = JSON.parse(await readFile(requestPath, "utf8"));
const { executeCli } = await import(pathToFileURL(request.cliModule).href);

const UPDATING = /still updating/i;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const run = async (argv, label = argv.slice(1, 3).join(" ")) => {
  for (let attempt = 1; ; attempt += 1) {
    const { exitCode, stdout, stderr } = await executeCli({ argv });
    if (exitCode !== 0) {
      const message = stderr.trim() || stdout.trim() || `dohc ${label} failed`;
      if (attempt < 120 && UPDATING.test(message)) {
        await sleep(500);
        continue;
      }
      throw Error(message);
    }
    const result = JSON.parse(stdout);
    if (result?.kind === "refused")
      throw Error(`dohc ${label} refused: ${result.code}: ${result.message}`);
    if (result?.ok === false)
      throw Error(`dohc ${label} failed: ${result.reason ?? stdout.trim()}`);
    return result;
  }
};
const progress = (value) => console.log(JSON.stringify(value));

async function mintLinks({ targets }) {
  if (!Array.isArray(targets)) throw Error("mint-links needs targets");
  const links = {};
  for (const [index, { key, path, table }] of targets.entries()) {
    const result = await run(
      ["--json", "chat", "link", "--path", path, ...(table ? ["--table", table] : [])],
      `chat link ${path}`,
    );
    // The JSON result is { reference, link: "@[work:<ref>]", kind }; the link is the authority.
    const reference = WORK_LINK.exec(String(result?.link ?? ""))?.[1];
    if (reference && result.reference && result.reference !== reference)
      throw Error(
        `dohc chat link ${path} returned reference ${result.reference} but link ${result.link}`,
      );
    if (!reference) throw Error(`dohc chat link ${path} returned no @[work:...] link`);
    links[key] = reference;
    if ((index + 1) % 100 === 0) progress({ phase: "mint-links", links: index + 1 });
  }
  return { links };
}

// The same protocol as dataset-cli.mjs setup: create the dataset, then each record through the create operation.
async function seedDataset(spec) {
  const { workspaceId } = spec;
  const dataset = (verb, body) =>
    run(["--json", "dataset", verb, JSON.stringify(body)], `dataset ${verb}`);
  const started = performance.now();
  const created = await dataset("create", { workspaceId, definition: spec.definition });
  if (created.kind !== "approved") throw Error(`dohc dataset create answered ${created.kind}`);
  const { datasetId, revision, revisionSha256 } = created.revision;
  for (const [index, values] of spec.records.entries()) {
    await dataset("invoke", {
      workspaceId,
      datasetPath: spec.datasetPath,
      expectedDatasetId: datasetId,
      operationId: spec.createOperationId,
      revision,
      revisionSha256,
      input: { values },
      idempotencyKey: `seed:${values[spec.idFieldId]}`,
    });
    if ((index + 1) % 100 === 0) progress({ phase: "dataset-seed", records: index + 1 });
  }
  return {
    datasetId,
    revision,
    revisionSha256,
    records: spec.records.length,
    seedingObservedMs: performance.now() - started,
  };
}

async function seedDrawings({ drawings }) {
  if (!Array.isArray(drawings)) throw Error("seed-drawings needs drawings");
  const written = [];
  for (const { relativePath, elements } of drawings) {
    const started = performance.now();
    await run(["--json", "drawing", "create", relativePath], `drawing create ${relativePath}`);
    for (let start = 0; start < elements.length; start += DRAWING_CHUNK) {
      const add = elements.slice(start, start + DRAWING_CHUNK);
      await run(
        ["--json", "drawing", "edit", relativePath, JSON.stringify({ add })],
        `drawing edit ${relativePath}`,
      );
      progress({ phase: "drawing-seed", relativePath, elements: start + add.length });
    }
    written.push({
      relativePath,
      elements: elements.length,
      seedingObservedMs: performance.now() - started,
    });
  }
  return { drawings: written };
}

// `dohc document live` lists live documents with their state; follow nextCursor to the end.
async function inspectRuntime() {
  const documents = [];
  let cursor;
  let pages = 0;
  do {
    const page = await run(
      ["--json", "document", "live", ...(cursor ? ["--cursor", cursor] : [])],
      "document live",
    );
    documents.push(...(page.documents ?? []));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
  } while (cursor && pages < 100);
  const byStatus = {};
  for (const document of documents)
    byStatus[document.status] = (byStatus[document.status] ?? 0) + 1;
  return { documents, byStatus };
}

const MODES = {
  "mint-links": mintLinks,
  "seed-dataset": seedDataset,
  "seed-drawings": seedDrawings,
  "inspect-runtime": inspectRuntime,
};

try {
  const mode = MODES[request.mode];
  if (!mode) throw Error(`Unknown mode: ${request.mode}. Use ${Object.keys(MODES).join(", ")}.`);
  console.log(JSON.stringify(await mode(request)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
