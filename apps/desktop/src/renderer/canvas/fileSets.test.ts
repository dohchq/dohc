import { widgetSize } from "@dohc/workspace-contracts/canvas";
import assert from "node:assert/strict";
import { it } from "vitest";
import type { Layout } from "../../canvasLayout";
import {
  applyLineUp,
  fileSets,
  gapCandidate,
  gapSelection,
  lineUp,
  pickedSets,
  rememberLineUp,
  rowFrame,
  rowKey,
  toggleFiles,
} from "./fileSets";
import { freeSpace } from "./stageGeometry";

const widget = (path: string, i: number) => ({
  path,
  id: "file-" + i,
  bounds: { x: i * 26, y: i * 50, width: 300 + (i % 7) * 28, height: 240 + (i % 5) * 67 },
});

it("has no offer for one file, and keeps unrelated items out of a tiny pair", () => {
  assert.equal(fileSets(["Notes/Jetty.md"]), null);
  assert.equal(fileSets(["Notes/Jetty.md", "pictures/Beach.jpg"]), null);
  const pair = ["Notes/Jetty.md", "Proofs/JETTY_v2.pdf"];
  const loose = "harbour/Jetty 2.jpg";
  const plan = fileSets([pair[1]!, loose, pair[0]!])!;
  assert.equal(plan.sets, 1);
  assert.equal(plan.gaps, 0);
  assert.deepEqual(plan.rows[0]!.paths, pair);
  assert.deepEqual(plan.rows[1]!.paths, [loose]);
  assert.deepEqual(toggleFiles([loose, pair[0]!], pair), [loose, ...pair]);
  assert.deepEqual(toggleFiles([loose, ...pair], pair), [loose]);
});

it("fills first, middle and panel-edge gaps through normal placement without moving any rows", () => {
  function fill(count: number, index: number, compact = false, missingNote = false) {
    const all = Array.from({ length: count }, (_, i) => [
      "Notes/Stop " + i + ".md",
      "Prints/Stop " + i + ".pdf",
    ]).flat();
    const path = all[index * 2 + (missingNote ? 0 : 1)]!;
    const files = all
      .filter((name) => name !== path)
      .map((path) => ({
        id: path,
        path,
        bounds: {
          x: 0,
          y: 0,
          ...(compact ? { width: 280, height: 360 } : widgetSize({ kind: "file", path })),
        },
      }));
    const plan = lineUp(files)!;
    const { at } = gapCandidate(plan, index, all)!;
    const size = widgetSize({ kind: "file", path });
    const placed = [...plan.places.values()].map((bounds) => ({ bounds }));
    const bounds = freeSpace(placed, { ...at, ...size }, at, size, at);
    assert.deepEqual(bounds, { ...at, ...size });
    const full = lineUp([...files, { id: path, path, bounds }])!;
    assert.deepEqual(full.places, new Map([...plan.places, [path, bounds]]));
    assert.deepEqual(rowFrame(plan, index, ""), rowFrame(full, index, ""));
  }
  fill(3, 0);
  fill(3, 1);
  fill(3, 1, true);
  fill(3, 1, true, true);
  // The last card changes the panel break from five rows to six if its area wasn't reserved.
  fill(11, 10);
});

it("keeps the arranged rows when a fill would favour folders or recruit a loose PDF", () => {
  const notes = ["Notes/A.md", "Notes/B.md", "Notes/C.md"];
  for (const paths of [
    [
      "Trip/A.md",
      "Trip/A.pdf",
      "Trip/B.md",
      "Trip/B.pdf",
      "Trip/C.md",
      "Trip/map.png",
      "Trip/budget.csv",
      "Exports/cover.png",
    ],
    [...notes, "Notes/D.md", "Prints/A.pdf", "Prints/B.pdf", "Exports/D.pdf", "Exports/Bill.pdf"],
    [...notes, "Prints/A.pdf", "Exports/B.pdf", "Exports/D.pdf"],
  ]) {
    const files = paths.map(widget);
    const plan = lineUp(files)!;
    const index = plan.rows.findIndex((row) => row.label === "C");
    const { path, at } = gapCandidate(plan, index, ["Exports/C.pdf"])!;
    const bounds = { ...at, ...widgetSize({ kind: "file", path }) };
    const added = { id: path, path, bounds };
    const placed = files.map((file) => ({ ...file, bounds: plan.places.get(file.id)! }));
    const full = lineUp([...placed, added], undefined, [plan])!;
    assert.equal(full.by, "name");
    assert.equal(full.sets, plan.sets);
    assert.equal(full.gaps, 0);
    assert.deepEqual(full.rows.slice(full.sets), plan.rows.slice(plan.sets));
    assert.deepEqual(full.places, new Map([...plan.places, [path, bounds]]));
    assert.deepEqual(full.frames, plan.frames);
    assert.deepEqual(lineUp(placed, undefined, [plan])!.holes, plan.holes);

    // A PDF shortened at Start can come back at full size after Remove and Place.
    const pdf = placed.find((file) => file.path.endsWith("A.pdf"))!;
    const remaining = [...placed.filter((file) => file !== pdf), added];
    const partial = lineUp(remaining, undefined, [plan])!;
    const replace = gapCandidate(partial, 0, paths)!;
    const restored = {
      ...pdf,
      id: "replacement",
      bounds: { ...replace.at, ...widgetSize({ kind: "file", path: pdf.path }) },
    };
    const back = lineUp([...remaining, restored], undefined, [plan])!;
    assert.equal(back.by, plan.by);
    assert.deepEqual(back.frames, plan.frames);

    // A new, unrelated file must still participate in a fresh offer.
    const more = [...placed, added, widget("New.md", 99)];
    assert.deepEqual(lineUp(more, undefined, [plan]), lineUp(more));
  }
});

it("restores the named gap when Undo returns from a second line-up by folder", () => {
  const files = [
    "Cases/Trip/Beach.md",
    "Cases/Trip/Beach.svg",
    "Cases/Trip/Jetty.md",
    "Cases/Trip/Market.md",
    "Cases/Trip/Market.svg",
    "Cases/Trip/map.txt",
    "Cases/Trip/budget.csv",
    "Cases/Exports/cover.txt",
  ].map(widget);
  const named = lineUp(files)!;
  const first = rememberLineUp(named);
  const aligned = files.map((file) => ({ ...file, bounds: named.places.get(file.id)! }));
  const { path, at } = gapCandidate(named, 1, ["Cases/Exports/Jetty.svg"])!;
  const bounds = { ...at, ...widgetSize({ kind: "file", path }) };
  const filled = [...aligned, { id: path, path, bounds }];
  const more = [...filled, widget("Cases/New.md", 99)];
  const folders = lineUp(more, undefined, first)!;
  assert.equal(folders.by, "folder");
  const history = rememberLineUp(folders, first);

  // Undo Line up, Add, Place. The filled state also needs its original slots.
  assert.equal(lineUp(more, undefined, history)!.by, "folder");
  assert.deepEqual(lineUp(filled, undefined, history)!.frames, named.frames);
  const restored = lineUp(aligned.toReversed(), undefined, history)!;
  assert.equal(restored.by, "name");
  assert.deepEqual(restored.places, named.places);
  assert.deepEqual(restored.rows, named.rows);
  assert.deepEqual(gapCandidate(restored, 1, [path]), { path, at });

  // Removing two cards at the newer positions should keep the folder layout.
  const remaining = aligned.map((file) => ({ ...file, bounds: folders.places.get(file.id)! }));
  assert.equal(lineUp(remaining, undefined, history)!.by, "folder");
});

it("keeps the current row and its slot when the first file goes, until the whole row goes", () => {
  const files = ["A", "B", "C", "D"].flatMap((name) => ["N/" + name + ".md", name + ".pdf"]);
  const plan = lineUp(files.map(widget))!;
  const key = rowKey(plan, 3);
  const kept = files
    .map(widget)
    .filter((file) => file.path !== "N/D.md")
    .map((file) => ({ ...file, bounds: plan.places.get(file.id)! }));
  const partial = lineUp(kept, undefined, [plan])!;
  assert.equal(rowKey(partial, 3), key);
  assert.deepEqual(partial.rows[3]!.missing, ["Note"]);
  assert.equal(gapCandidate(partial, 3, files)?.path, "N/D.md");
  for (const { id, bounds } of kept) assert.deepEqual(partial.places.get(id), bounds);
  const gone = lineUp(
    kept.filter((file) => file.path !== "D.pdf"),
    undefined,
    [plan],
  )!;
  assert.ok(!gone.rows.some((_, index) => rowKey(gone, index) === key));
});

it("keeps a visible gap for a single file and across picks in another search", () => {
  const jetty = "Trip/Notes/Jetty.md";
  const poster = "Posters/Jetty.svg";
  const trip = [
    jetty,
    "Trip/Notes/Beach.md",
    "Trip/Beach.svg",
    "Trip/Notes/Market.md",
    "Trip/Market.svg",
  ];
  const filtered = fileSets(trip)!;
  const single = gapSelection([jetty], undefined, filtered);
  const alone = lineUp([widget(jetty, 0)], single.selection)!;
  assert.equal(gapCandidate(alone, 0, [poster])?.path, poster);

  const cliff = "Trip/Notes/Cliff.md";
  const cleared = fileSets([...trip, cliff, poster])!;
  assert.equal(cleared.gaps, 1);
  const beach = cleared.rows.find((row) => row.label === "Beach")!;
  const paths = toggleFiles([jetty], beach.paths);
  const both = gapSelection(paths, single.evidence, cleared);
  const plan = lineUp(paths.map(widget), gapSelection(paths, both.evidence, cleared).selection)!;
  assert.equal(plan.sets, 2);
  assert.equal(plan.gaps, 1);
  assert.equal(gapCandidate(plan, 1, [poster])?.path, poster);
  assert.equal(gapSelection([cliff], both.evidence, cleared).selection?.rows[0]!.label, "Cliff");
});

it("keeps a gap picked alone even when the other sets stay in the folder", () => {
  const offered = fileSets(["A.md", "B.md", "B.pdf", "C.md", "C.pdf"])!;
  const picked = pickedSets(offered, ["A.md"])!;
  const only = [widget("A.md", 0)];
  const plan = lineUp(only, picked);
  assert.ok(plan);
  assert.equal(plan.rows.length, 1);
  assert.deepEqual(plan.rows[0]!.missing, ["PDF"]);
  assert.equal(gapCandidate(plan, 0, ["A.pdf"])?.path, "A.pdf");
  const filled = lineUp([...only, widget("A.pdf", 1)], picked)!;
  assert.equal(filled.gaps, 0);
  assert.deepEqual(filled.byPath.get("A.md"), plan.byPath.get("A.md"));
  assert.equal(lineUp(only, picked)!.gaps, 1);
  assert.equal(lineUp([widget("Different.md", 0)], picked), null);
});

it("spots a missing partner in a two-format series without recruiting unrelated folders", () => {
  const plan = fileSets([
    "Notes/Jetty.md",
    "Prints/Jetty.pdf",
    "Notes/Beach.md",
    "Prints/Beach.pdf",
    "Notes/Market.md",
    "Journal/Private.md",
  ])!;
  assert.deepEqual(
    plan.rows.filter((row) => row.missing.length),
    [{ label: "Market", paths: ["Notes/Market.md"], missing: ["PDF"] }],
  );
});

it("recognises a restored arrangement when Undo appends versions and loose files", () => {
  const files = [
    "Notes/Café.md",
    "Notes/Café (1).md",
    "Prints/CAFÉ.pdf",
    "misc/frame-01.png",
    "misc/frame-1.png",
    "misc/receipt.txt",
  ].map(widget);
  const before = lineUp(files)!;
  for (const removed of files) {
    const after = lineUp([...files.filter((file) => file !== removed), removed])!;
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(after.places, before.places);
  }
});

it("keeps identical leaf folders distinct below the common drop folder", () => {
  const files = ["drop/East/Trip", "drop/West/Trip"].flatMap((dir) => [
    dir + "/brief.md",
    dir + "/a.png",
  ]);
  const plan = fileSets(files)!;
  assert.equal(plan.by, "folder");
  assert.deepEqual(
    plan.rows.map((row) => row.label),
    ["East/Trip", "West/Trip"],
  );
  assert.deepEqual(
    plan.rows.flatMap((row) => row.paths),
    files,
  );
});

it("offers a single counterpart in the vacant column but never picks between two revisions", () => {
  const files = ["Beach", "Jetty", "Market"].flatMap((name) => [
    "Notes/" + name + ".md",
    "Audio/" + name + ".wav",
    ...(name === "Jetty" ? [] : ["Proofs/" + name + ".pdf"]),
  ]);
  const plan = lineUp(files.map(widget))!;
  const candidate = "Exports/Jetty final.pdf";
  assert.deepEqual(gapCandidate(plan, 1, [...files, "Jetty 2.pdf", candidate]), {
    path: candidate,
    at: { x: plan.byPath.get("Proofs/Beach.pdf")!.x, y: plan.frames[1]!.y },
  });
  assert.equal(gapCandidate(plan, 1, [candidate, "old/Jetty.pdf"]), undefined);
  assert.equal(gapCandidate(plan, 0, [candidate]), undefined);

  const more = [...files, "Beach.csv", "Market.csv"];
  const two = lineUp(more.map(widget))!;
  assert.equal(gapCandidate(two, 1, [candidate, "Jetty.csv"], "PDF")?.path, candidate);
  assert.equal(gapCandidate(two, 1, [candidate, "Jetty.csv", "old/Jetty.pdf"])?.path, "Jetty.csv");
  const filled = [...more, candidate, "Jetty.csv"].map(widget);
  const resumed = lineUp(filled, undefined, [two])!;
  assert.equal(resumed.gaps, 0);
  assert.deepEqual(resumed.rows, lineUp(filled.toReversed(), undefined, [two])!.rows);
  assert.deepEqual(resumed.rows[1]!.paths, [
    "Notes/Jetty.md",
    "Jetty.csv",
    "Audio/Jetty.wav",
    candidate,
  ]);
});

it("keeps both versions, shows the whole row for a gap and won't overwrite a newer move", () => {
  const files = [
    "Audio/Cafe\u0301.wav",
    "Notes/Café.md",
    "Notes/Café (1).md",
    "Audio/Jetty.wav",
    "Notes/Jetty.md",
    "Proofs/Jetty.pdf",
    "Audio/Market.wav",
    "Notes/Market.md",
    "Proofs/Market.pdf",
  ].map(widget);
  const plan = lineUp(files)!;
  assert.equal(plan.gaps, 1);
  assert.deepEqual(plan.rows[0]!.missing, ["PDF"]);
  assert.equal(rowFrame(plan, 0, "PDF"), plan.frames[0]);
  assert.equal(rowFrame(plan, 0, "Note").height, 307 + 24 + 374);
  assert.deepEqual(rowFrame(plan, 1, "PDF"), plan.byPath.get("Proofs/Jetty.pdf"));
  const cards = files.map(({ id, bounds }, z) => ({ id, bounds, z, reference: "doc:" + id }));
  const layout: Layout = {
    id: "test",
    version: 1,
    title: "Test",
    roomId: null,
    channelName: "Test",
    cards,
  };
  const arranged = applyLineUp(layout, layout, plan);
  assert.notEqual(arranged, layout);
  assert.equal(applyLineUp(arranged, arranged, plan), arranged);
  assert.equal(applyLineUp(arranged, layout, plan), arranged);
  assert.deepEqual(
    arranged.cards.map((card) => ({ ...card, bounds: cards[card.z]!.bounds })),
    cards,
  );
  assert.deepEqual(
    layout.cards.map((card) => card.bounds),
    files.map((file) => file.bounds),
  );
  assert.equal(lineUp([...files, { ...files[0]!, id: "same-path" }]), null);
});

it("fits a messy folder in panels with no overlap, lost sources or shuffled sizes", () => {
  const files = Array.from({ length: 360 }, (_, i) => [
    "Interview " + i + ".md",
    "audio/Interview-" + i + ".wav",
    ...(i % 5 ? ["exports/Interview_" + i + "_final.pdf"] : []),
    ...(i % 8 ? [] : ["archive/Interview " + i + " v2.md"]),
    "misc/frame-" + i + ".png",
  ])
    .flat()
    .map(widget);
  const plan = lineUp(files)!;
  assert.equal(plan.sets, 360);
  assert.equal(plan.gaps, 72);
  assert.equal(plan.places.size, files.length);
  for (const { id, bounds } of files) {
    const { x, y, width, height } = plan.places.get(id)!;
    assert.ok(Math.max(Math.abs(x), Math.abs(y)) <= 1_000_000);
    assert.equal(width, bounds.width);
    assert.equal(height, bounds.height);
  }
  const spots = [...plan.places.values()].sort((a, b) => a.y - b.y);
  for (const [i, a] of spots.entries()) {
    for (let j = i + 1; j < spots.length; j++) {
      const b = spots[j]!;
      if (b.y >= a.y + a.height) break;
      assert.ok(b.x >= a.x + a.width || b.x + b.width <= a.x);
    }
  }
});

it("wraps a long version history before one column goes past the canvas coordinate range", () => {
  const files = Array.from({ length: 3000 }, (_, i) => "old/Talk v" + (i + 1) + ".md");
  const plan = lineUp([...files, "photos/Talk.png", "notes/notes.txt"].map(widget))!;
  assert.equal(plan.places.size, files.length + 2);
  assert.ok(plan.frames[0]!.width < 1_000_000);
  assert.ok(plan.frames[1]!.y < 1_000_000);
  assert.ok(plan.frames[1]!.y > plan.frames[0]!.height);
});
