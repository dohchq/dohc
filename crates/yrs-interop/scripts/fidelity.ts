import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { formatOneNote, markdownToYDoc, plainTextToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { canonicalContent, contentDiff, contentsEqual, undeclaredRoots } from "./canonical.js";
import { DOHC_SCHEMA, RustPeer } from "./rustPeer.js";
import { CORPUS } from "./corpus.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "harvested");

interface DocCase {
  name: string;
  source: "synthetic" | "harvested";
  updates: Uint8Array[];
}

// Synthetic MULTI-update lineages: drive incremental edits and capture every
// per-transaction update event, so the reverse-order/pending-update-store
// path runs on every fresh checkout even without harvested fixtures.
function incrementalCases(): DocCase[] {
  const capture = (doc: Y.Doc, edits: Array<() => void>): Uint8Array[] => {
    const updates: Uint8Array[] = [Y.encodeStateAsUpdate(doc)];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    for (const edit of edits) doc.transact(edit);
    return updates;
  };

  const plain = plainTextToYDoc("base line\n");
  const t = plain.getText("plainText");
  const plainUpdates = capture(
    plain,
    Array.from({ length: 12 }, (_, i) => () => {
      if (i % 4 === 3) t.delete(0, 2);
      else t.insert(t.length, `edit ${i} — 汉字 ${"😀".repeat((i % 3) + 1)}\n`);
    }),
  );

  const rich = formatOneNote("# Incremental\n\nSeed paragraph.");
  const frag = rich.getXmlFragment("body");
  const richUpdates = capture(
    rich,
    Array.from({ length: 12 }, (_, i) => () => {
      if (i % 3 === 0) {
        const el = new Y.XmlElement("paragraph");
        el.insert(0, [new Y.XmlText(`para ${i} with émoji 😀`)]);
        frag.insert(i % (frag.length + 1), [el]);
      } else {
        const last = frag.get(frag.length - 1);
        const text = last instanceof Y.XmlElement ? last.get(0) : null;
        if (text instanceof Y.XmlText) {
          text.insert(text.length, ` +${i}`, i % 2 === 0 ? { bold: {} } : undefined);
        }
      }
    }),
  );

  if (richUpdates.length !== 13 || !yDocToMarkdown(rich).includes("+11")) {
    throw new Error("Expected 12 XML edits through +11 in the rich note projection");
  }

  return [
    { name: "corpus: incremental plaintext lineage", source: "synthetic", updates: plainUpdates },
    { name: "corpus: incremental richdoc lineage", source: "synthetic", updates: richUpdates },
  ];
}

function loadCases(requireHarvested: boolean): { cases: DocCase[]; harvestedPresent: boolean } {
  const cases: DocCase[] = CORPUS.map((entry) => {
    const doc = entry.kind === "plaintext" ? plainTextToYDoc(entry.markdown) : markdownToYDoc(entry.markdown);
    return {
      name: `corpus: ${entry.name}`,
      source: "synthetic" as const,
      updates: [Y.encodeStateAsUpdate(doc)],
    };
  });
  cases.push(...incrementalCases());
  // "Present" means present and non-degenerate: an empty manifest (e.g. the
  // wrong copied DB with no ydoc_docs) or a doc with zero blob files would
  // let certification report a pass with zero real durable lineages.
  let harvestedPresent = false;
  let emptyReason: string | null = "no harvested fixtures exist (run node crates/yrs-interop/scripts/harvest.mjs)";
  if (existsSync(FIXTURES)) {
    const manifest = JSON.parse(readFileSync(join(FIXTURES, "manifest.json"), "utf8")) as Array<{
      name: string;
      files: string[];
    }>;
    if (manifest.length === 0) {
      emptyReason = "the harvested manifest is EMPTY (harvested a DB with no ydoc_docs?)";
    } else if (manifest.some((doc) => doc.files.length === 0)) {
      emptyReason = `harvested doc(s) with zero blob files: ${manifest
        .filter((doc) => doc.files.length === 0)
        .map((doc) => doc.name)
        .join(", ")}`;
    } else {
      harvestedPresent = true;
      emptyReason = null;
      for (const doc of manifest) {
        cases.push({
          name: `harvested: ${doc.name}`,
          source: "harvested",
          updates: doc.files.map((f) => new Uint8Array(readFileSync(join(FIXTURES, doc.name, f)))),
        });
      }
    }
  }
  if (!harvestedPresent && requireHarvested) {
    console.error(
      `FATAL: --require-harvested was passed but ${emptyReason}. Certification runs must exercise the real-lineage corpus.`,
    );
    process.exit(1);
  }
  return { cases, harvestedPresent };
}

function svMap(sv: Uint8Array): string {
  const decoded = Y.decodeStateVector(sv);
  return JSON.stringify([...decoded.entries()].sort((a, b) => a[0] - b[0]));
}

let docSeq = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail: () => string): void {
  if (!cond) {
    failures.push(`${name}: ${detail()}`);
    console.error(`  FAIL ${name}\n    ${detail().split("\n").join("\n    ")}`);
  }
}

function checkMarkdown(name: string, expected: string, actual: string): void {
  check(name, expected === actual, () => `expected: ${JSON.stringify(expected.slice(0, 400))}\nactual:   ${JSON.stringify(actual.slice(0, 400))}`);
}

// undeclaredRoot placeholders compare equal without their contents being
// read — any occurrence means the declared schema no longer covers the doc
// and the comparison is unsound. Hard failure.
function checkNoUndeclared(name: string, ...contents: unknown[]): void {
  for (const content of contents) {
    const extra = undeclaredRoots(content);
    check(`${name} / no undeclared roots`, extra.length === 0, () => `undeclared root(s): ${extra.join(", ")}`);
  }
}

async function runCase(rust: RustPeer, c: DocCase): Promise<void> {
  const jsDoc = new Y.Doc();
  for (const u of c.updates) Y.applyUpdate(jsDoc, u);
  const jsContent = canonicalContent(jsDoc, DOHC_SCHEMA);
  const jsMarkdown = yDocToMarkdown(jsDoc);
  const jsSv = Y.encodeStateVector(jsDoc);

  const idFwd = `fid-${(docSeq += 1)}`;
  await rust.newDoc(idFwd);
  for (const u of c.updates) {
    const err = await rust.apply(idFwd, u);
    check(`${c.name} / rust apply`, err === null, () => String(err));
  }
  const rustContent = await rust.content(idFwd);
  checkNoUndeclared(c.name, jsContent, rustContent);
  check(`${c.name} / content JS->Rust (in order)`, contentsEqual(jsContent, rustContent), () =>
    contentDiff(jsContent, rustContent),
  );

  // JS -> Rust, reverse delivery order (pending-update store).
  if (c.updates.length > 1) {
    const idRev = `fid-${(docSeq += 1)}`;
    await rust.newDoc(idRev);
    for (const u of [...c.updates].reverse()) {
      const err = await rust.apply(idRev, u);
      check(`${c.name} / rust apply (reversed)`, err === null, () => String(err));
    }
    const revContent = await rust.content(idRev);
    check(`${c.name} / content JS->Rust (reverse order)`, contentsEqual(jsContent, revContent), () =>
      contentDiff(jsContent, revContent),
    );
    await rust.free(idRev);
  }

  const rustState = await rust.state(idFwd);
  check(
    `${c.name} / state vector`,
    svMap(rustState.sv) === svMap(jsSv),
    () => `js=${svMap(jsSv)} rust=${svMap(rustState.sv)}`,
  );

  // Cross diffs are no-ops: Rust's diff against the JS sv applies nothing new.
  const rustDiff = await rust.diff(idFwd, jsSv);
  const before = canonicalContent(jsDoc, DOHC_SCHEMA);
  Y.applyUpdate(jsDoc, rustDiff);
  check(
    `${c.name} / rust diff vs js sv is a no-op`,
    contentsEqual(before, canonicalContent(jsDoc, DOHC_SCHEMA)),
    () => contentDiff(before, canonicalContent(jsDoc, DOHC_SCHEMA)),
  );

  // Rust -> JS: rebuild a fresh Y.Doc purely from yrs's re-encoded state.
  const fromRust = new Y.Doc();
  Y.applyUpdate(fromRust, rustState.update);
  const fromRustContent = canonicalContent(fromRust, DOHC_SCHEMA);
  check(`${c.name} / content Rust->JS`, contentsEqual(jsContent, fromRustContent), () =>
    contentDiff(jsContent, fromRustContent),
  );
  checkMarkdown(`${c.name} / markdown projection Rust->JS`, jsMarkdown, yDocToMarkdown(fromRust));
  check(
    `${c.name} / projection preserves content`,
    contentsEqual(jsContent, canonicalContent(fromRust, DOHC_SCHEMA)),
    () => contentDiff(jsContent, canonicalContent(fromRust, DOHC_SCHEMA)),
  );

  // JS -> Rust again with the re-encoded lineage (round trip closes).
  const idBack = `fid-${(docSeq += 1)}`;
  await rust.newDoc(idBack);
  const err = await rust.apply(idBack, Y.encodeStateAsUpdate(fromRust));
  check(`${c.name} / re-encoded apply`, err === null, () => String(err));
  const backContent = await rust.content(idBack);
  check(`${c.name} / content JS->Rust (round trip)`, contentsEqual(jsContent, backContent), () =>
    contentDiff(jsContent, backContent),
  );
  await rust.free(idBack);

  // Compaction analog: yrs merges the whole update log into one update; a
  // fresh Y.Doc built from the merged update converges to the same content.
  const merged = await rust.merge(c.updates);
  const fromMerged = new Y.Doc();
  Y.applyUpdate(fromMerged, merged);
  check(
    `${c.name} / yrs merge_updates convergence`,
    contentsEqual(jsContent, canonicalContent(fromMerged, DOHC_SCHEMA)),
    () => contentDiff(jsContent, canonicalContent(fromMerged, DOHC_SCHEMA)),
  );
  checkMarkdown(`${c.name} / markdown after yrs merge`, jsMarkdown, yDocToMarkdown(fromMerged));

  await rust.free(idFwd);
}

// SPIKE PROBE — surrogate-pair splitting. An insert at a UTF-16 index inside
// a surrogate pair is expressible through the Yjs API; yjs 13.6.30 sanitizes
// the split halves to U+FFFD at insert time, so the wire stays well-formed
// and yrs (whose Rust strings cannot hold lone surrogates) agrees exactly.
// This probe PINS that agreement: if a future yjs stops sanitizing (or a
// future yrs changes substitution), it fails loudly.
async function surrogateProbe(rust: RustPeer): Promise<void> {
  const doc = new Y.Doc();
  const t = doc.getText("plainText");
  t.insert(0, "a😀b");
  t.insert(2, "X"); // mid-pair: yjs sanitizes to a�X�b
  const jsText = t.toString();
  const id = "surrogate-probe";
  await rust.newDoc(id);
  const err = await rust.apply(id, Y.encodeStateAsUpdate(doc));
  const rustContent = (await rust.content(id)) as Record<string, { delta?: Array<{ insert: string }> }>;
  const rustText = (rustContent.plainText?.delta ?? []).map((d) => d.insert).join("");
  await rust.free(id);
  const wellFormed = (jsText as string & { isWellFormed(): boolean }).isWellFormed();
  console.log(
    `surrogate probe: js holds ${wellFormed ? "well-formed (yjs sanitized)" : "LONE-SURROGATE"} text; yrs apply ${err === null ? "accepted" : `rejected (${err})`}; yrs text ${JSON.stringify(rustText)} vs js ${JSON.stringify(jsText)}`,
  );
  check(
    "surrogate probe / mid-pair insert converges",
    err === null && rustText === jsText && wellFormed,
    () => `wellFormed=${wellFormed} err=${String(err)} js=${JSON.stringify(jsText)} rust=${JSON.stringify(rustText)}`,
  );
}

// Emoji occupy four bytes and two UTF-16 units, exposing both misplaced inserts and invalid byte offsets.
async function bytesModeProbe(rust: RustPeer): Promise<void> {
  const textOf = async (peer: RustPeer, id: string): Promise<string> => {
    const content = (await peer.content(id)) as Record<string, { delta?: Array<{ insert: string }> }>;
    return (content.plainText?.delta ?? []).map((d) => d.insert).join("");
  };

  // 1. Positional divergence (no crash): same requests, both modes.
  const run = async (id: string, mode: "utf16" | "bytes"): Promise<string> => {
    await rust.newDoc(id, 222, mode);
    await rust.textInsert(id, "plainText", 0, "😀😀😀");
    await rust.textInsert(id, "plainText", 4, "X"); // utf16 4 = after 2nd emoji; byte 4 = after 1st
    const text = await textOf(rust, id);
    await rust.free(id);
    return text;
  };
  const utf16Text = await run("bytes-probe-16", "utf16");
  const bytesText = await run("bytes-probe-8", "bytes");
  console.log(`bytes-mode probe: utf16=${JSON.stringify(utf16Text)} bytes=${JSON.stringify(bytesText)}`);
  check(
    "bytes probe / utf16 doc lands the edit at the UTF-16 offset",
    utf16Text === "😀😀X😀",
    () => JSON.stringify(utf16Text),
  );
  check(
    "bytes probe / bytes doc lands the SAME request at a different position (wire-hazard pinned)",
    bytesText === "😀X😀😀",
    () => JSON.stringify(bytesText),
  );

  // 2. Mid-char byte offset panics yrs — run on a disposable peer (the panic
  // kills the child; the shared peer must survive the probe).
  const crashPeer = new RustPeer();
  let crashed = false;
  try {
    await crashPeer.newDoc("bytes-probe-crash", 222, "bytes");
    await crashPeer.textInsert("bytes-probe-crash", "plainText", 0, "😀😀😀");
    await crashPeer.textInsert("bytes-probe-crash", "plainText", 2, "X"); // byte 2 = mid-emoji
  } catch (error) {
    crashed = /exited/.test(String(error));
  } finally {
    crashPeer.close();
  }
  console.log(`bytes-mode probe: mid-char byte offset ${crashed ? "panicked yrs (pinned)" : "did NOT panic"}`);
  check(
    "bytes probe / mid-char byte offset panics yrs (block.rs subtract overflow)",
    crashed,
    () => "expected the Bytes-mode harness to die on a byte-invalid offset; it survived — re-characterize the hazard before trusting Bytes mode",
  );
}

// SPIKE PROBE — truncation atomicity, pinned over every cut point (fault
// model: truncation only; arbitrary-byte robustness is future cargo-fuzz
// work). yjs 13.6.30 applyUpdate is not
// atomic on malformed input — a rejected truncated update can leave a
// partially-integrated prefix of the real items. yrs decodes fully before
// applying, so it IS atomic. The invariants pinned here:
//   - neither side ever accepts a truncated update (every cut rejects),
//   - yrs state is byte-unchanged across every rejected cut (atomic),
//   - yjs partial prefixes always converge once the full update arrives
//     (0 permanent divergences across every cut).
async function truncationAtomicityProbe(rust: RustPeer): Promise<void> {
  const doc = new Y.Doc();
  doc.clientID = 42;
  const t = doc.getText("plainText");
  doc.transact(() => t.insert(0, "hello world "));
  doc.transact(() => t.insert(t.length, "second edit 汉字 "));
  doc.transact(() => t.insert(t.length, "third 😀 edit"));
  const full = Y.encodeStateAsUpdate(doc);
  const fullContent = canonicalContent(doc, DOHC_SCHEMA);

  const id = "truncation-probe";
  await rust.newDoc(id);
  // Atomicity is certified at CRDT-STATE level, not just visible content: a
  // rejected cut that advanced the state vector, pending store, or
  // tombstones without changing visible text would silently break later
  // diffs/compaction. Compare the encoded state vector and full state
  // re-encode byte-for-byte, after every rejected cut.
  const bytesEqual = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
  const rustBaselineContent = await rust.content(id, DOHC_SCHEMA);
  const rustBaselineState = await rust.state(id);
  let jsAccepted = 0;
  let rustAccepted = 0;
  let rustStateMutations = 0;
  let jsPartial = 0;
  let jsSvOnlyAdvances = 0;
  let jsPermanent = 0;
  for (let cut = 1; cut < full.length; cut += 1) {
    const bad = full.slice(0, cut);
    const rustErr = await rust.apply(id, bad);
    if (rustErr === null) rustAccepted += 1;
    else {
      const st = await rust.state(id);
      if (!bytesEqual(st.sv, rustBaselineState.sv) || !bytesEqual(st.update, rustBaselineState.update)) {
        rustStateMutations += 1;
      }
    }
    const probe = new Y.Doc();
    let threw = false;
    try {
      Y.applyUpdate(probe, bad);
    } catch {
      threw = true;
    }
    if (!threw) jsAccepted += 1;
    else {
      // CRDT-state view of the partial application: any integrated item
      // advances the state vector even when no text is visible yet.
      const svAdvanced = Y.decodeStateVector(Y.encodeStateVector(probe)).size > 0;
      const contentVisible = !contentsEqual(canonicalContent(probe, DOHC_SCHEMA), {});
      if (contentVisible) jsPartial += 1;
      else if (svAdvanced) jsSvOnlyAdvances += 1;
    }
    try {
      Y.applyUpdate(probe, full);
      if (!contentsEqual(canonicalContent(probe, DOHC_SCHEMA), fullContent)) jsPermanent += 1;
      else if (!bytesEqual(Y.encodeStateVector(probe), Y.encodeStateVector(doc))) jsPermanent += 1;
    } catch {
      jsPermanent += 1;
    }
  }
  const rustAfterContent = await rust.content(id, DOHC_SCHEMA);
  await rust.free(id);
  console.log(
    `truncation probe: ${full.length - 1} cuts — yrs accepted=${rustAccepted} stateMutations=${rustStateMutations}; yjs accepted=${jsAccepted}, partial-prefix applies=${jsPartial} + sv-only advances=${jsSvOnlyAdvances} (non-atomic reject, pinned), permanent divergences=${jsPermanent}`,
  );
  check("truncation probe / yrs never accepts a truncated update", rustAccepted === 0, () => `${rustAccepted} cuts accepted`);
  check("truncation probe / yjs never accepts a truncated update", jsAccepted === 0, () => `${jsAccepted} cuts accepted`);
  check(
    "truncation probe / yrs CRDT state (sv + full re-encode) byte-unchanged after every rejected cut",
    rustStateMutations === 0,
    () => `${rustStateMutations} rejected cut(s) mutated yrs state`,
  );
  check(
    "truncation probe / yrs content unchanged across the sweep",
    contentsEqual(rustBaselineContent, rustAfterContent),
    () => contentDiff(rustBaselineContent, rustAfterContent),
  );
  check(
    "truncation probe / every yjs partial prefix converges (content + sv) on full delivery",
    jsPermanent === 0,
    () => `${jsPermanent} cuts left permanently divergent state`,
  );
}

const requireHarvested = process.argv.includes("--require-harvested");
const { cases, harvestedPresent } = loadCases(requireHarvested);
const rust = new RustPeer();
await surrogateProbe(rust);
await bytesModeProbe(rust);
await truncationAtomicityProbe(rust);
let passed = 0;
for (const c of cases) {
  const beforeFailures = failures.length;
  await runCase(rust, c);
  const ok = failures.length === beforeFailures;
  if (ok) passed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${c.name} (${c.updates.length} update blob${c.updates.length === 1 ? "" : "s"})`);
}
rust.close();

console.log(`\n${passed}/${cases.length} docs passed (${cases.filter((c) => c.source === "harvested").length} harvested, ${cases.filter((c) => c.source === "synthetic").length} synthetic)`);
if (!harvestedPresent) {
  console.warn(
    "\nWARNING: NO HARVESTED FIXTURES — only the synthetic corpus ran. " +
      "Run node crates/yrs-interop/scripts/harvest.mjs against a copied engine.db; certification runs must pass --require-harvested.",
  );
}
if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
