import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkUiRules, scanSource } from "./check-ui-rules.mjs";

const root = join(import.meta.dirname, "..");
const renderer = "apps/desktop/src/renderer/";
const path = `${renderer}ReviewSample.tsx`;
const empty = () => ({ violations: {} });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "dohc-ui-rules-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const put = (path, source) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), source);
  };
  return { directory, put };
}

test("hex colors include CSS short, long, and alpha forms", () => {
  const source = 'const colors = ["#abc", "#abcd", "#ABCDEF", "#12345678"];';
  assert.deepEqual(
    scanSource(path, source).map((finding) => finding.value),
    ["#abc", "#abcd", "#ABCDEF", "#12345678"],
  );
  assert.deepEqual(scanSource(`${renderer}tokens.ts`, source), []);
  assert.equal(scanSource(`${renderer}nested/tokens.ts`, source).length, 4);
  assert.equal(scanSource(`${renderer}tokens.ts`, 'const classes = "bg-blue-500";').length, 1);
  assert.deepEqual(scanSource(path, 'const x = "#12345 #1234567 #abcdefgh";'), []);
});

test("hex colors require a color value rather than an anchor, selector, issue, or URL", () => {
  for (const source of [
    '<a href="#ace" src="#add" to="#abc" id="#feed" hash="#def" />',
    '<a href={"#ace"} />',
    'document.querySelector("#feed"); document.querySelectorAll(`#abc`);',
    'const issue = "#1579"; const text = "see #1234"; const id = "#abc-foo";',
    'const url = "https://example.test/#abc"; const url2 = `https://example.test/#abcd`;',
    "const pattern = /#abc/;",
  ])
    assert.deepEqual(scanSource(path, source), [], source);
  for (const source of [
    '<div style={{color: "#1579", background: "#abcd"}} />',
    '<svg color="#abc" fill={"#def"} />',
    'node.style.color = "#1579"; node.style.setProperty("color", "#1234");',
    "const css = `color: #abc; background: #abcd;`;",
    '<div className="bg-[#abc] text-[#abcdef]/50" />',
    'const color = "#abc"; const fallback = "var(--ink, #def)";',
  ])
    assert.equal(
      scanSource(path, source).filter((finding) => finding.rule === "raw-hex").length,
      2,
      source,
    );
});

test("palette classes cover variants, opacity, gradients, and SVG utilities", () => {
  for (const value of [
    "bg-zinc-900",
    "hover:text-blue-500/50",
    "dark:!border-white",
    "bg-black/20",
    "ring-offset-slate-100",
    "from-red-50",
    "via-amber-200",
    "to-green-950",
    "fill-black",
    "stroke-white",
    "border-x-neutral-300",
    "text-rose-500/[.25]",
  ]) {
    assert.equal(scanSource(path, `<div className="${value}" />`).length, 1, value);
  }
  assert.deepEqual(
    scanSource(
      path,
      '<div className="bg-bg text-ink hover:bg-hover border-line whitespace-nowrap bg-agent ring-accent from-panel to-bg" />',
    ),
    [],
  );
});

test("blur classes and CSS properties fail in TSX and embedded CSS", () => {
  for (const value of [
    "backdrop-blur",
    "sm:backdrop-blur-sm",
    "backdrop-blur-[1.5px]",
    "backdrop-blur-none",
    "[backdrop-filter:blur(2px)]",
    "-webkit-backdrop-filter: blur(2px)",
  ]) {
    assert.equal(scanSource(path, `const classes = '${value}';`).length, 1, value);
  }
  for (const source of [
    'const style = { backdropFilter: "blur(2px)" };',
    'const style = { "WebkitBackdropFilter": "blur(2px)" };',
    'const style = { "backdrop-filter": "blur(2px)" };',
    "const style = { backdropFilter };",
    'node.style.backdropFilter = "blur(2px)";',
    'node.style.WebkitBackdropFilter = "blur(2px)";',
    'node.style.setProperty("backdrop-filter", "blur(2px)");',
    'node.style.setProperty(`-webkit-backdrop-filter`, "blur(2px)");',
  ]) {
    assert.equal(scanSource(path, source).length, 1, source);
  }
  assert.deepEqual(scanSource(path, 'const classes = "blur-sm backdrop-brightness-50";'), []);
});

test("raw timing, curves, motion variants, repainting transitions, and loud motion count", () => {
  const rules = (source) => scanSource(path, source).map((finding) => finding.rule);
  for (const [value, rule] of [
    ["duration-75", "raw-duration"],
    ["hover:duration-150", "raw-duration"],
    ["duration-[160ms]", "raw-duration"],
    ["delay-300", "raw-duration"],
    ["delay-[var(--wait)]", "raw-duration"],
    ["duration-initial", "raw-duration"],
    ["ease-out", "raw-curve"],
    ["ease-initial", "raw-curve"],
    ["ease-in-out", "raw-curve"],
    ["ease-linear", "raw-curve"],
    ["ease-[cubic-bezier(0.2,0.8,0.3,1)]", "raw-curve"],
    ["motion-safe:animate-spin", "motion-variant"],
    ["motion-reduce:transition-none", "motion-variant"],
    ["transition-shadow", "non-compositor"],
    ["transition-[border-radius]", "non-compositor"],
    ["transition-[opacity,max-height]", "non-compositor"],
    ["animate-pulse", "impact"],
    ["group-hover:animate-pulse", "impact"],
    ["animate-ping", "impact"],
    ["animate-[wiggle_1s_infinite]", "impact"],
  ]) {
    assert.deepEqual(rules(`const classes = "${value} text-ink";`), [rule], value);
  }
  for (const value of [
    "transition-colors duration-0 active:duration-0 delay-0",
    "duration-(--dohc-duration-move) ease-(--dohc-ease-exit) ease-settle",
    "transition-[opacity,background-color] transition-[background-color,_border-color]",
    "transition-[transform,color,outline-color,fill,stroke,text-decoration-color]",
    "transition-transform transition-opacity animate-spin animate-none",
    "[animation-delay:0ms]! dohc-target-flash dohc-landed",
  ]) {
    assert.deepEqual(rules(`const classes = "${value}";`), [], value);
  }
  assert.deepEqual(rules('const hint = "Hold the key for 2 seconds, then ease-out.";'), []);
  assert.deepEqual(rules("const row = `${base} duration-75 ${PRESS}`;"), ["raw-duration"]);
});

test("icon import, re-export, require, and dynamic import use lucide-react", () => {
  for (const library of [
    "react-icons/fa",
    "@heroicons/react/24/outline",
    "@phosphor-icons/react",
    "@tabler/icons-react",
    "@mui/icons-material",
    "@fortawesome/react-fontawesome",
    "@iconify/react",
    "react-feather",
    "lucide",
    "lucide-react-native",
    "@radix-ui/react-icons",
    "@primer/octicons-react",
    "@mdi/js",
    "@mdi/react",
    "boxicons",
    "boxicons/css/boxicons.css",
    "@iconoir/react",
    "iconoir-react",
    "hugeicons-react",
    "@hugeicons/react",
  ]) {
    for (const source of [
      `import { Icon } from "${library}";`,
      `export { Icon } from '${library}';`,
      `import "${library}";`,
      `const icons = import('${library}');`,
      `const icons = import(\`${library}\`);`,
      `const icons = require("${library}");`,
    ]) {
      assert.equal(scanSource(path, source).length, 1, source);
    }
  }
  assert.deepEqual(
    scanSource(
      path,
      'import { X } from "lucide-react"; import "lucide-react/dynamic"; import { Icon } from "./icons"; import React from "react";',
    ),
    [],
  );
  assert.equal(scanSource(path, "const icons = import(`@mdi/${pack}`);").length, 1);
  assert.deepEqual(scanSource(path, 'const text = `import("react-icons/fa")`;'), []);
});

test("allowlist rejects growth, new paths, lower counts, and deleted entries", (t) => {
  const { directory, put } = fixture(t);
  const allowlist = empty();
  allowlist.violations[path] = { "raw-hex": 2 };
  put(path, 'const colors = ["#abc", "#def"];');
  assert.deepEqual(checkUiRules(directory, allowlist).failures, []);
  put(path, 'const colors = ["#abc", "#def", "#fff"];');
  assert.match(checkUiRules(directory, allowlist).failures.join("\n"), /count exceeds 2/u);
  put(path, 'const colors = ["#abc"];');
  assert.match(
    checkUiRules(directory, allowlist).failures.join("\n"),
    /count dropped from 2 to 1.*Remove or lower the entry/u,
  );
  rmSync(join(directory, path));
  assert.match(
    checkUiRules(directory, allowlist).failures.join("\n"),
    /count dropped from 2 to 0.*Remove/u,
  );
  put(`${renderer}New.tsx`, 'const color = "#fff";');
  assert.match(checkUiRules(directory, allowlist).failures.join("\n"), /New\.tsx:1: raw-hex/u);
});

test("CLI exits nonzero for a planted violation in a temporary fixture", (t) => {
  const { directory, put } = fixture(t);
  put("scripts/ui-rules-allowlist.json", JSON.stringify(empty()));
  put(path, '<div className="bg-bg text-ink" />');
  const run = () =>
    spawnSync(process.execPath, [join(root, "scripts/check-ui-rules.mjs"), directory], {
      encoding: "utf8",
    });
  assert.equal(run().status, 0);
  put(path, '<div className="bg-blue-500" />');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /UI rules check failed.*ReviewSample\.tsx:1: palette: bg-blue-500/su);
});

test("sparkles, heavy weights, skeletons, bounce/inline animations, bare focus-visible, and Are you sure fail", () => {
  const rules = (source, file = path) => scanSource(file, source).map((finding) => finding.rule);
  assert.deepEqual(rules('import { Sparkles, X } from "lucide-react";'), ["sparkles-icon"]);
  assert.deepEqual(rules('import { Sparkle } from "lucide-react";'), ["sparkles-icon"]);
  assert.deepEqual(rules('import { Bot, X } from "lucide-react";'), []);
  assert.deepEqual(rules('const c = "font-bold font-extrabold font-black";'), [
    "font-weight",
    "font-weight",
    "font-weight",
  ]);
  assert.deepEqual(rules('const c = "font-semibold font-medium";'), []);
  assert.deepEqual(rules('const c = "bg-skeleton dohc-skeleton";'), ["skeleton", "skeleton"]);
  assert.deepEqual(rules('const c = "animate-bounce";'), ["inline-animation"]);
  assert.deepEqual(rules('const s = { animation: "spin 1s linear", animationName: "fade" };'), [
    "inline-animation",
    "inline-animation",
  ]);
  assert.deepEqual(rules("<div style={{ animation: anim }}>x</div>"), ["inline-animation"]);
  assert.deepEqual(rules("const s: CSSProperties = { animationDuration: 200, animation: anim };"), [
    "inline-animation",
    "inline-animation",
  ]);
  assert.deepEqual(
    rules('const css = "  animation: spin 1s; .x { animation-duration: 200ms; }";'),
    ["inline-animation", "inline-animation"],
  );
  assert.deepEqual(rules('<style>{"  animation: spin 1s;"}</style>'), ["inline-animation"]);
  assert.deepEqual(rules("<div>Supported animation: CSS</div>"), []);
  assert.deepEqual(rules('<div>{"animation: CSS"}</div>'), []);
  assert.deepEqual(rules("const cfg = { animation: false };"), []);
  assert.deepEqual(
    rules('const c = "focus-visible:ring-2 focus-visible:bg-hover focus-visible:outline-2";'),
    ["bare-focus-visible", "bare-focus-visible", "bare-focus-visible"],
  );
  assert.deepEqual(
    rules(
      'const c = "focus-visible:outline-none focus-visible:-outline-offset-2 keyboard:focus-visible:bg-hover";',
    ),
    [],
  );
  assert.deepEqual(
    rules(
      'export const FOCUS_RING = "focus-visible:outline-2 focus-visible:outline-focus";',
      `${renderer}ui/ConfirmDialog.tsx`,
    ),
    [],
  );
  assert.deepEqual(rules('const title = "Are you sure?";'), ["are-you-sure"]);
  assert.deepEqual(rules("<p>Are you sure?</p>"), ["are-you-sure"]);
  assert.deepEqual(rules('<ConfirmDialog confirmLabel="Confirm" />'), ["generic-button-label"]);
  assert.deepEqual(rules("<><DangerButton>Yes</DangerButton><Button>OK</Button></>"), [
    "generic-button-label",
    "generic-button-label",
  ]);
  assert.deepEqual(
    rules('<><ConfirmDialog confirmLabel="Delete page" /><option value="true">Yes</option></>'),
    [],
  );
});
