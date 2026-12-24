// Pure Node tests for the canvas-scale fixture: node --test tools/perf-profiling/canvas-scale-fixture.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { coldSwitchPlan } from "./canvas-scale-benchmark.mjs";
import {
  buildCanvasLayoutJson,
  buildDrawingElements,
  createPdfBytes,
  isUuidV4,
  mulberry32,
  resolveTierConfig,
  TIERS,
  uuidFrom,
  validateCanvasLayout,
  writeCanvasMarkers,
  writeFreshWorkspace,
  writeMatureDiskFixture,
} from "./canvas-scale-fixture.mjs";

const temps = [];
const tempRoot = async () => {
  const dir = await mkdtemp(join(tmpdir(), "canvas-scale-"));
  temps.push(dir);
  return dir;
};
after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))));

const fakeReference = (key) =>
  Buffer.from(key.padEnd(32, "#"))
    .toString("base64url")
    .replace(/[^A-Za-z0-9_-]/g, "x")
    .padEnd(43, "A")
    .slice(0, 43);
const referenceMapFor = (plan) =>
  Object.fromEntries(plan.linkTargets.map(({ key }) => [key, fakeReference(key)]));

async function countFiles(dir) {
  let count = 0;
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) count += 1;
  return count;
}

test("the same seed gives the same files, ids and manifest", async () => {
  const [a, b] = await Promise.all([tempRoot(), tempRoot()]);
  const first = await writeMatureDiskFixture({ rootDir: a, tier: "tiny", seed: 7 });
  const second = await writeMatureDiskFixture({ rootDir: b, tier: "tiny", seed: 7 });
  assert.deepEqual(first.manifest, second.manifest);
  assert.deepEqual(
    first.plan.canvases.map((canvas) => [
      canvas.id,
      ...canvas.widgets.map((widget) => widget.cardId),
    ]),
    second.plan.canvases.map((canvas) => [
      canvas.id,
      ...canvas.widgets.map((widget) => widget.cardId),
    ]),
  );
  assert.deepEqual(first.plan.prefsFor("ws"), second.plan.prefsFor("ws"));

  const other = await writeMatureDiskFixture({ rootDir: await tempRoot(), tier: "tiny", seed: 8 });
  assert.notEqual(other.manifest.totals.sha256, first.manifest.totals.sha256);
  assert.notEqual(other.plan.heroCanvases.primary.id, first.plan.heroCanvases.primary.id);

  const random = mulberry32(42);
  const again = mulberry32(42);
  assert.equal(uuidFrom(random), uuidFrom(again));
});

test("ids are version 4 UUIDs and every canvas marker is a valid Layout", async () => {
  const random = mulberry32(1);
  for (let index = 0; index < 500; index += 1) assert.ok(isUuidV4(uuidFrom(random)));

  const { workspaceDir, plan } = await writeMatureDiskFixture({
    rootDir: await tempRoot(),
    tier: "tiny",
  });
  const referenceMap = referenceMapFor(plan);
  for (const canvas of plan.canvases) {
    assert.ok(isUuidV4(canvas.id));
    assert.equal(canvas.folder, `canvas-${canvas.id}`);
    const onDisk = JSON.parse(await readFile(join(workspaceDir, canvas.marker), "utf8"));
    assert.deepEqual(validateCanvasLayout(onDisk), []);
    const full = JSON.parse(buildCanvasLayoutJson({ canvas, roomId: null, referenceMap }));
    assert.deepEqual(validateCanvasLayout(full), []);
    assert.equal(full.version, 1);
    assert.equal(full.cards.length, canvas.widgets.length);
    assert.equal(full.deleted, canvas.state === "deleted" ? true : undefined);
    assert.equal(full.channelName, `${full.title} ${full.id.slice(0, 12)}`);
    assert.ok(full.cards.filter((card) => card.reference === "room").length <= 1);
    assert.equal(new Set(full.cards.map((card) => card.id)).size, full.cards.length);
    for (const card of full.cards) {
      assert.ok(card.bounds.width >= 240 && card.bounds.width <= 8000);
      assert.ok(card.bounds.height >= 160 && card.bounds.height <= 8000);
      if (card.reference === "browser") {
        const url = new URL(card.browser.url);
        assert.match(url.protocol, /^https?:$/);
        assert.equal(url.username + url.password, "");
      } else if (card.reference !== "room") assert.match(card.reference, /^[A-Za-z0-9_-]{43}$/);
    }
  }
  const heavy = plan.canvases.find((canvas) => canvas.role === "heavy");
  assert.throws(
    () => buildCanvasLayoutJson({ canvas: heavy, roomId: null, referenceMap: {} }),
    /No work reference/,
  );
  const broken = validateCanvasLayout({
    version: 1,
    id: heavy.id,
    title: "x",
    channelName: "x",
    roomId: null,
    cards: [
      { id: heavy.id, reference: "room", z: 0, bounds: { x: 0, y: 0, width: 100, height: 200 } },
      { id: heavy.id, reference: "room", z: 1, bounds: { x: 0, y: 0, width: 300, height: 200 } },
      {
        id: uuidFrom(random),
        reference: "browser",
        z: 2,
        bounds: { x: 0, y: 0, width: 300, height: 200 },
        browser: { url: "http://user:pw@example.com/" },
      },
    ],
  });
  assert.ok(broken.some((problem) => /size/.test(problem)));
  assert.ok(broken.some((problem) => /duplicate/.test(problem)));
  assert.ok(broken.some((problem) => /at most one Room/.test(problem)));
  assert.ok(broken.some((problem) => /unusable url/.test(problem)));

  const written = await writeCanvasMarkers({ workspaceDir, plan, referenceMap });
  assert.equal(written.files, plan.canvases.length);
  const primary = JSON.parse(
    await readFile(
      join(workspaceDir, plan.heroCanvases.primary.folder, "canvas.dohc.json"),
      "utf8",
    ),
  );
  assert.equal(primary.cards.length, 5);
});

test("the PDF has exact xref offsets, startxref and page count", () => {
  for (const pages of [1, 3, 50]) {
    const bytes = createPdfBytes({ pages, seed: 9 });
    assert.ok(bytes instanceof Uint8Array);
    const text = Buffer.from(bytes).toString("latin1");
    assert.ok(text.startsWith("%PDF-1.4\n"));
    assert.ok(text.endsWith("%%EOF\n"));
    const objectCount = 3 + pages * 2;
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)[1]);
    assert.equal(text.slice(startxref, startxref + 5), "xref\n");
    const xref = text.slice(startxref).split("\n");
    assert.equal(xref[1], `0 ${objectCount + 1}`);
    assert.equal(xref[2], "0000000000 65535 f ");
    for (let number = 1; number <= objectCount; number += 1) {
      const entry = xref[2 + number];
      assert.match(entry, /^\d{10} 00000 n $/);
      assert.equal(entry.length + 1, 20);
      const offset = Number(entry.slice(0, 10));
      assert.equal(text.slice(offset, offset + `${number} 0 obj\n`.length), `${number} 0 obj\n`);
      assert.equal(text.indexOf(`\n${number} 0 obj\n`), offset - 1);
    }
    assert.match(text, new RegExp(`/Size ${objectCount + 1} /Root 1 0 R`));
    assert.equal(text.match(/\/Type \/Page /g).length, pages);
    assert.match(text, new RegExp(`/Count ${pages} >>`));
    for (const match of text.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
      const start = match.index + match[0].length;
      assert.equal(
        text.slice(start + Number(match[1]), start + Number(match[1]) + 10),
        "\nendstream",
      );
      const stream = text.slice(start, start + Number(match[1]));
      assert.match(stream, / l S/);
      assert.match(stream, /BT\n\/F1 22 Tf[\s\S]*\(Scale report page \d+ of \d+\) Tj/);
    }
  }
  assert.deepEqual(createPdfBytes({ pages: 4, seed: 2 }), createPdfBytes({ pages: 4, seed: 2 }));
});

test("the tiny tier writes notes, Orders, apps, a PDF, hero canvases and prefs", async () => {
  const rootDir = await tempRoot();
  const { workspaceDir, config, plan, manifest } = await writeMatureDiskFixture({
    rootDir,
    tier: "tiny",
  });
  assert.deepEqual({ ...config, tier: undefined }, { ...TIERS.tiny, tier: undefined });
  assert.equal(await countFiles(workspaceDir), TIERS.tiny.totalFiles);
  assert.equal(manifest.totals.files, TIERS.tiny.totalFiles);
  assert.equal(
    JSON.parse(await readFile(join(rootDir, "fixture-manifest.json"), "utf8")).totals.sha256,
    manifest.totals.sha256,
  );

  const bench = await readFile(join(workspaceDir, "Library/Notes/bench-note.md"), "utf8");
  assert.equal(bench.match(/^Paragraph \d+:/gm).length, 100);
  const large = await readFile(join(workspaceDir, "Library/Notes/large.md"), "utf8");
  assert.equal(large.match(/^Paragraph \d+:/gm).length, 1000);
  await stat(join(workspaceDir, "Library/Notes/small.md"));
  const areaNotes = (await readdir(join(workspaceDir, "Library/Notes/area-00"))).length;
  assert.ok(areaNotes > 0);
  assert.match(
    await readFile(join(workspaceDir, "Library/Notes/area-00/note-0007.md"), "utf8"),
    /^---\nicon: "/,
  );

  const yaml = await readFile(join(workspaceDir, "Library/Orders/collection.yaml"), "utf8");
  assert.match(yaml, /^version: 1\nname: Orders\nfields:/);
  const orders = (await readdir(join(workspaceDir, "Library/Orders"))).filter((name) =>
    name.endsWith(".md"),
  );
  assert.equal(orders.length, TIERS.tiny.docRecords);
  assert.match(
    await readFile(join(workspaceDir, "Library/Orders/order-000001.md"), "utf8"),
    /^---\nid: rec_[a-z2-7]{26}\nName: Order 1\n/,
  );

  assert.deepEqual(plan.appPaths, [
    "Library/Apps/app-01",
    "Library/Apps/app-02",
    "Library/Apps/app-03",
    "Library/Apps/app-04",
  ]);
  assert.deepEqual(
    JSON.parse(await readFile(join(workspaceDir, "Library/Apps/app-02/dohc.json"), "utf8")),
    {
      version: 1,
      type: "app",
      title: "Scale App 02",
    },
  );
  const app = await readFile(join(workspaceDir, "Library/Apps/app-01/index.html"), "utf8");
  assert.match(app, /data-scale-app="01"/);
  assert.match(app, /setInterval\(tick, 250\)/);
  assert.match(app, /requestAnimationFrame/);

  const pdf = await readFile(join(workspaceDir, "Library/Docs/large-report.pdf"));
  assert.equal(pdf.toString("latin1").match(/\/Type \/Page /g).length, TIERS.tiny.pdfPages);

  const roles = Object.keys(plan.heroCanvases);
  for (const role of ["primary", "heavy", "warm", "cold", "settleTarget", "settledHero"])
    assert.ok(roles.includes(role), role);
  const states = (state) => plan.canvases.filter((canvas) => canvas.state === state).length;
  assert.equal(states("active"), TIERS.tiny.activeCanvases);
  assert.equal(states("settled"), TIERS.tiny.settledCanvases);
  assert.equal(states("deleted"), TIERS.tiny.deletedCanvases);
  const heavy = plan.canvases.find((canvas) => canvas.role === "heavy");
  assert.equal(
    plan.heroCanvases.heavy.inkPath,
    `canvas-${heavy.id}/Drawing-${heavy.id}.excalidraw`,
  );
  assert.deepEqual(
    heavy.widgets.filter((w) => w.kind === "browser").map((w) => w.url),
    ["http://127.0.0.1:41999/page?id=heavy-1", "http://127.0.0.1:41999/page?id=heavy-2"],
  );
  const heavyDrawing = plan.drawingSpecs.find((spec) => spec.canvasId === heavy.id);
  assert.equal(heavyDrawing.elements.length, TIERS.tiny.sketchElements);
  for (const canvas of plan.canvases.filter(
    (c) => !c.role.startsWith("overflow") && c.role.startsWith("filler"),
  ))
    assert.ok(
      canvas.widgets.length >= 3 && canvas.widgets.length <= 10,
      `${canvas.id} has ${canvas.widgets.length}`,
    );

  assert.equal(plan.datasetSpec.records.length, TIERS.tiny.dataRecords);
  assert.equal(plan.datasetSpec.definition.tables[0].tableId, plan.uniqueTableTargets[0].table);
  assert.ok(
    plan.uniqueFileTargets.some((target) => target.path === "Library/Docs/large-report.pdf"),
  );
  for (const { path } of plan.uniqueFileTargets) await stat(join(workspaceDir, path));

  assert.throws(() => plan.prefsFor(""), /workspace id/);
  const prefs = plan.prefsFor("workspace-1");
  assert.deepEqual(Object.keys(prefs).sort(), [
    "current",
    "order",
    "pinned",
    "settled",
    "styles",
    "wheelZoom",
  ]);
  assert.equal(prefs.current, plan.heroCanvases.primary.id);
  assert.equal(prefs.wheelZoom, true);
  assert.deepEqual(prefs.pinned, [plan.heroCanvases.primary.id]);
  assert.equal(prefs.settled.length, TIERS.tiny.settledCanvases);
  assert.ok(prefs.settled.includes(plan.heroCanvases.settledHero.id));
  for (const id of [...prefs.order, ...prefs.settled, ...Object.keys(prefs.styles)])
    assert.ok(isUuidV4(id));
  for (const style of Object.values(prefs.styles))
    assert.ok(["Paper", "Mint", "Dusk", "Lakeside"].includes(style));
  assert.equal(plan.prefsStorageKey("workspace-1"), "dohc:canvas:workspace-1");

  // A rerun replaces the workspace it wrote; a folder it did not write is refused.
  await writeMatureDiskFixture({ rootDir, tier: "tiny" });
  const stranger = await tempRoot();
  await writeFreshWorkspace({ rootDir: stranger });
  await rm(join(stranger, "fixture-manifest.json"));
  await assert.rejects(writeFreshWorkspace({ rootDir: stranger }), /Refusing to replace/);
});

test("the fresh workspace holds only its starter page", async () => {
  const { workspaceDir, manifest } = await writeFreshWorkspace({ rootDir: await tempRoot() });
  assert.deepEqual(await readdir(workspaceDir), ["starter.md"]);
  assert.equal(manifest.totals.files, 1);
});

test("drawing elements have valid types, ids and coordinates", () => {
  const elements = buildDrawingElements({ count: 1500, seed: 3 });
  assert.equal(elements.length, 1500);
  assert.equal(new Set(elements.map((element) => element.id)).size, 1500);
  const types = new Set(["rectangle", "ellipse", "diamond", "text", "arrow", "line"]);
  const allowed = new Set([
    "id",
    "type",
    "x",
    "y",
    "width",
    "height",
    "text",
    "strokeColor",
    "backgroundColor",
    "points",
    "link",
    "groupIds",
    "frameId",
    "containerId",
    "start",
    "end",
  ]);
  for (const element of elements) {
    assert.ok(types.has(element.type));
    for (const key of Object.keys(element)) assert.ok(allowed.has(key), key);
    assert.ok(element.id.length >= 1 && element.id.length <= 200);
    assert.ok(Math.abs(element.x) <= 10_000 && Math.abs(element.y) <= 10_000);
    if (element.width !== undefined) {
      assert.ok(element.width >= 0 && element.height >= 0);
      assert.ok(
        Math.abs(element.x + element.width) <= 10_000 &&
          Math.abs(element.y + element.height) <= 10_000,
      );
    }
    if (element.type === "text") assert.ok(element.text.length >= 1);
    if (element.type === "arrow" || element.type === "line") {
      assert.ok(element.points.length >= 2);
      for (const [px, py] of element.points)
        assert.ok(Math.abs(element.x + px) <= 10_000 && Math.abs(element.y + py) <= 10_000);
    }
  }
  assert.deepEqual(new Set(elements.map((element) => element.type)), types);
  assert.deepEqual(
    buildDrawingElements({ count: 50, seed: 3 }),
    buildDrawingElements({ count: 50, seed: 3 }),
  );
});

test("tier settings resolve with overrides and reject impossible ones", () => {
  assert.deepEqual(resolveTierConfig(), { tier: "mature", ...TIERS.mature });
  assert.equal(resolveTierConfig("medium", { apps: 3 }).apps, 3);
  assert.throws(() => resolveTierConfig("huge"), /Unknown tier/);
  assert.throws(() => resolveTierConfig("tiny", { activeCanvases: 2 }), /at least 5/);
  assert.throws(() => resolveTierConfig("tiny", { bogus: 1 }), /Unknown tier setting/);
});

test("cold switches open the same canvases by click and by number across two launches", async () => {
  const { plan } = await writeMatureDiskFixture({ rootDir: await tempRoot(), tier: "tiny" });
  const inputs = [1, 2].map((launch) =>
    coldSwitchPlan(plan, { seed: 7, launch, runningApps: 8 })
      .sort((a, b) => a.number - b.number)
      .map(({ id, input }) => [id, input]),
  );
  const shown = plan.canvases.filter((canvas) => canvas.state === "active").slice(1, 9);
  assert.deepEqual(
    inputs[0].map(([id]) => id),
    shown.map(({ id }) => id),
  );
  const heavyWith = (runningApps) =>
    coldSwitchPlan(plan, { seed: 7, launch: 1, runningApps }).find((c) => c.title === "Heavy");
  assert.equal(heavyWith(1).apps, 0, "The first canvas's app is the only one running");
  const heavy = heavyWith(8);
  assert.deepEqual(
    { cards: heavy.cards, notes: heavy.notes, apps: heavy.apps, pdf: heavy.pdf, ink: heavy.ink },
    { cards: 8, notes: 1, apps: 2, pdf: true, ink: true },
  );
  const swap = { click: "key", key: "click" };
  assert.deepEqual(
    inputs[1],
    inputs[0].map(([id, input]) => [id, swap[input]]),
  );
});
