import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkUiRules, isRendererSource, isUiSource, scanSource } from "./check-ui-rules.mjs";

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

test("Tailwind 4.3 palettes and color utilities count", () => {
  for (const value of [
    "bg-mauve-500",
    "text-olive-600",
    "border-mist-200",
    "ring-taupe-300",
    "inset-ring-blue-500",
    "inset-shadow-zinc-900",
    "drop-shadow-red-500",
    "text-shadow-white",
    "divide-x-zinc-200",
    "divide-y-white",
    "bg-[white]",
    "text-[black]",
    "hover:inset-shadow-mauve-500/50",
    "divide-x-[black]/20",
  ]) {
    assert.equal(scanSource(path, `<div className="${value}" />`).length, 1, value);
  }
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

test("transition-all, uppercase, fractional text, and shadows without a token fail", () => {
  const rules = (source) => scanSource(path, source).map((finding) => finding.rule);
  for (const [value, rule] of [
    ["transition-all", "transition-all"],
    ["hover:transition-all", "transition-all"],
    ["uppercase", "uppercase"],
    ["sm:uppercase", "uppercase"],
    ["md:!uppercase", "uppercase"],
    ["text-[12.5px]", "fractional-text"],
    ["md:text-[13.25px]", "fractional-text"],
    ["md:text-[length:12.5px]", "fractional-text"],
    ["text-[.5px]", "fractional-text"],
    ["shadow-[0_8px_30px_rgba(0,0,0,0.12)]", "raw-shadow"],
    ["focus:inset-shadow-[0_1px_2px_black]", "raw-shadow"],
    ["drop-shadow-[0_1px_1px_rgb(0_0_0/0.2)]", "raw-shadow"],
  ]) {
    assert.deepEqual(rules(`const classes = "${value} text-ink";`), [rule], value);
  }
  for (const value of [
    "transition-colors transition-[opacity,color]",
    "normal-case uppercased group/uppercase",
    "text-[12px] text-[2em] leading-[1.15]",
    "shadow-sm shadow-[inset_0_-1px_0_var(--dohc-danger)]",
  ]) {
    assert.deepEqual(rules(`const classes = "${value}";`), [], value);
  }
  assert.deepEqual(rules("const caps = /^uppercase$/u.test(mode) || /uppercase/u.test(mode);"), []);
  assert.deepEqual(rules("const hint = <p>Type uppercase letters</p>;"), []);
  assert.deepEqual(
    rules('const hint = "Names use 1 to 64 uppercase letters, digits, and underscores.";'),
    [],
  );
  assert.deepEqual(
    rules(
      "const chip = `${base} uppercase`; const label = <b className={`${tone} transition-all`} />;",
    ),
    ["uppercase", "transition-all"],
  );
  assert.deepEqual(rules('const b = <button aria-label="Convert to uppercase" />;'), []);
  assert.deepEqual(rules('const dialog = "w-[420px]! max-w-none! p-0! text-[12.5px]";'), [
    "fractional-text",
  ]);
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

test("element.animate counts outside the reduced-motion helper", () => {
  const source =
    "tab.animate([{ opacity: 0 }], 120); el.animate ([], 1); // el.animate(old)\nanimate(el, [], 'move'); row.animate?.([], 1);";
  assert.deepEqual(
    scanSource(path, source).map(({ rule, line }) => [rule, line]),
    [
      ["raw-animate", 1],
      ["raw-animate", 1],
      ["raw-animate", 2],
    ],
  );
  assert.deepEqual(scanSource(`${renderer}reducedMotion.ts`, source), []);
  assert.equal(scanSource(`${renderer}nested/reducedMotion.ts`, source).length, 3);
});

test("motion rules use the allowlist ratchet", (t) => {
  const { directory, put } = fixture(t);
  const allowlist = empty();
  allowlist.violations[path] = { "raw-duration": 1, "raw-animate": 1 };
  put(path, 'const row = "duration-75"; tab.animate([], 1);');
  assert.deepEqual(checkUiRules(directory, allowlist).failures, []);
  put(path, 'const row = "duration-75 delay-150"; tab.animate([], 1);');
  assert.match(
    checkUiRules(directory, allowlist).failures.join("\n"),
    /raw-duration: delay-150 \(count exceeds 1\)\. Use a motion token/u,
  );
  put(path, "tab.animate([], 1);");
  assert.match(
    checkUiRules(directory, allowlist).failures.join("\n"),
    /raw-duration count dropped from 1 to 0/u,
  );
  put(path, 'const row = "motion-safe:animate-spin";');
  assert.match(
    checkUiRules(directory, empty()).failures.join("\n"),
    /motion-variant: motion-safe: \(count exceeds 0\)\. Use the plain class/u,
  );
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

test("JSX text and regex syntax do not hide violations or expose comments", () => {
  for (const source of [
    '<div>https://example.test <span className="bg-zinc-900" /></div>',
    '<div>// words <span className="bg-zinc-900" /></div>',
    '<div>It\'s <span className="bg-zinc-900" />{/* text-white */}</div>',
    'const pattern = /https?:\\/\\//; const classes = "bg-zinc-900";',
    'const pattern = /[/*]/; const classes = "bg-zinc-900";',
    'const classes = `${active ? "bg-zinc-900" : "bg-bg" /* text-white */}`;',
  ])
    assert.deepEqual(
      scanSource(path, source).map((finding) => finding.value),
      ["bg-zinc-900"],
      source,
    );
  assert.deepEqual(scanSource(path, '/** bg-zinc-900 #fff */\nconst value = "bg-bg";'), []);
  assert.deepEqual(scanSource(path, "<div>It's {/* bg-zinc-900 #fff */}</div>"), []);
});

test("comments do not count; quoted URLs and template classes still count", () => {
  assert.deepEqual(
    scanSource(
      path,
      '// #600 bg-blue-500\n/* backdrop-blur import "react-icons/fa" */\n<div>{/* #fff text-white */}</div>',
    ),
    [],
  );
  assert.equal(
    scanSource(path, 'const url = "https://example.test"; const color = "#fff";').length,
    1,
  );
  assert.equal(
    scanSource(path, 'const classes = `bg-blue-500 ${active ? "text-white" : "text-ink"}`;').length,
    2,
  );
  assert.equal(scanSource(path, '\n\nconst color = "#fff";')[0].line, 3);
});

test("source literals survive dead branches and keep JSX expression context", () => {
  const source = `
    const classes = false && "bg-blue-500";
    const css = \`color: #abc; /* text-white */\`;
    const url = "https://example.test/*bg-zinc-900*/";
    <div>It's // text-white{/* bg-red-500 */}{"#def"}</div>;
  `;
  const findings = scanSource(path, source);
  assert.deepEqual(
    findings.filter((finding) => finding.rule === "palette").map((finding) => finding.value),
    ["bg-blue-500", "text-white", "bg-zinc-900", "text-white"],
  );
  assert.deepEqual(
    findings.filter((finding) => finding.rule === "raw-hex").map((finding) => finding.value),
    ["#abc", "#def"],
  );
  assert.deepEqual(scanSource(path, "<div>#abc</div>"), []);
});

test("comments between syntax nodes preserve import and hex context", () => {
  for (const source of [
    'require(/* text-white */ "react-icons/fa");',
    "import(/* text-white */ `@mdi/${pack}`);",
    'export { Icon } from /* text-white */ "react-icons/fa";',
  ])
    assert.deepEqual(
      scanSource(path, source).map((finding) => finding.rule),
      ["icon-library"],
      source,
    );
  assert.deepEqual(scanSource(path, 'export default "react-icons/fa";'), []);
  assert.deepEqual(
    scanSource(path, 'const color = /* text-white */ "#1579";').map((finding) => finding.value),
    ["#1579"],
  );
  assert.deepEqual(
    scanSource(path, 'node.style.setProperty(/* text-white */ "color", "#1579");').map(
      (finding) => finding.value,
    ),
    ["#1579"],
  );
});

test("renderer TS and TSX are scanned, including untracked files; tests are exempt", (t) => {
  const { directory, put } = fixture(t);
  for (const excluded of [
    `${renderer}Sample.test.tsx`,
    `${renderer}Sample.focus.test.ts`,
    `${renderer}Sample.spec.tsx`,
    `${renderer}__tests__/Sample.ts`,
    "apps/site/src/Sample.tsx",
    `${renderer}DesktopWorkspaceShell.testSupport.tsx`,
    `${renderer}EditorTestHarness.tsx`,
    `${renderer}editor/fixture.ts`,
    `${renderer}FileInspector.draft-fixture.ts`,
    `${renderer}editor/testDocs.ts`,
  ]) {
    assert.equal(isRendererSource(excluded), false, excluded);
    put(excluded, 'const color = "#fff";');
  }
  put(`${renderer}tokens.ts`, 'const color = "#fff";');
  assert.deepEqual(checkUiRules(directory, empty()).failures, []);
  put(`${renderer}Sample.ts`, 'const color = "#fff";');
  assert.match(checkUiRules(directory, empty()).failures.join("\n"), /Sample\.ts:1: raw-hex/u);
});

test("collection views are scanned; their tests and test support are exempt", (t) => {
  const { directory, put } = fixture(t);
  const views = "packages/collection-views/src/";
  for (const excluded of [`${views}board/Board.test.tsx`, `${views}testSupport.ts`]) {
    assert.equal(isUiSource(excluded), false, excluded);
    put(excluded, 'const classes = "uppercase";');
  }
  assert.deepEqual(checkUiRules(directory, empty()).failures, []);
  put(`${views}board/Board.tsx`, 'const classes = "uppercase";');
  assert.match(
    checkUiRules(directory, empty()).failures.join("\n"),
    /board\/Board\.tsx:1: uppercase: uppercase \(count exceeds 0\)\. Use sentence case\./u,
  );
  const allowlist = empty();
  allowlist.violations[`${views}board/Board.tsx`] = { uppercase: 1 };
  assert.match(
    checkUiRules(directory, allowlist).failures.join("\n"),
    /invalid entry packages\/collection-views\/src\/board\/Board\.tsx \(uppercase\)/u,
  );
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

test("malformed allowlist entries fail", (t) => {
  const { directory, put } = fixture(t);
  for (const entries of [
    1,
    null,
    [],
    {},
    { typo: 1 },
    { palette: 0 },
    { palette: -1 },
    { palette: 1.5 },
    { palette: "1" },
  ]) {
    assert.match(
      checkUiRules(directory, { violations: { [path]: entries } }).failures.join("\n"),
      /invalid entry/u,
      JSON.stringify(entries),
    );
  }
  for (const allowlist of [null, {}, { violations: null }, { violations: [] }]) {
    assert.match(checkUiRules(directory, allowlist).failures.join("\n"), /invalid violations map/u);
  }
  assert.match(
    checkUiRules(directory, {
      violations: { [`${renderer}Sample.test.tsx`]: { palette: 1 } },
    }).failures.join("\n"),
    /invalid entry/u,
  );
  put(path, '<div className="bg-black/20" />');
  assert.match(checkUiRules(directory, empty()).failures.join("\n"), /palette: bg-black\/20/u);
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

test("repository checks include the guard and its fixture tests", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const source = manifest.scripts["test:repo:source"];
  assert.match(source, /node scripts\/check-ui-rules\.mjs/u);
  assert.match(source, /scripts\/check-ui-rules\.test\.mjs/u);
  assert.match(manifest.scripts["test:repo"], /pnpm test:repo:source/u);
});

test("parser recovery preserves violations before an unclosed brace", () => {
  const source =
    'import "react-icons/fa";\nconst color = "#abc";\nconst classes = "bg-blue-500 backdrop-blur";\nfunction broken() {';
  assert.deepEqual(scanSource(path, source), [
    { rule: "icon-library", value: "react-icons/fa", line: 1 },
    { rule: "raw-hex", value: "#abc", line: 2 },
    { rule: "palette", value: "bg-blue-500", line: 3 },
    { rule: "backdrop", value: "backdrop-blur", line: 3 },
  ]);
});

test("hex colors within longer style values and CSS declarations count", () => {
  for (const [source, expected] of [
    ['const style = { border: "1px solid #ff0000" };', ["#ff0000"]],
    ["const css = `.a { border: 1px solid #f00 }`;", ["#f00"]],
    ['const style = { boxShadow: "0 0 0 1px #000" };', ["#000"]],
    ['const style = { background: "linear-gradient(#abc, #def)" };', ["#abc", "#def"]],
    ["const css = `.a { background: linear-gradient(#abc,#def) }`;", ["#abc", "#def"]],
    ['node.style.border = "1px solid #ff0000";', ["#ff0000"]],
    ['node.style.setProperty("box-shadow", "0 0 0 1px #000");', ["#000"]],
    [
      'const style = { borderTop: "1px solid #abc", "border-inline-start": "1px solid #def" };',
      ["#abc", "#def"],
    ],
    ["const css = `.a { color:#abc; outline: 1px solid #000 }`;", ["#abc", "#000"]],
    ["const css = `:root { --ink: #abc; --line: #000; }`;", ["#abc", "#000"]],
  ]) {
    assert.deepEqual(
      scanSource(path, source).map((finding) => finding.value),
      expected,
      source,
    );
  }
  for (const source of [
    'const issue = "see #1579";',
    'const text = "Fixed: see #1234";',
    'const text = "Error: #add failed";',
    'const borderId = "x #1234";',
    'const borderId = "x #abc"; const shadowLabel = "x #add"; const outlineLabel = "x #def";',
    'const fallback = "var(--reference, #1234)";',
    'const style = { background: "url(https://example.test/#abc)" };',
    "const css = `.a { background: url(https://example.test/#abc) }`;",
    'const style = { border: "solid#abc" };',
  ])
    assert.deepEqual(scanSource(path, source), [], source);
});

test("color property families count in CSS declarations and style objects", () => {
  for (const [cssName, styleName] of [
    ["caret-color", "caretColor"],
    ["accent-color", "accentColor"],
    ["stop-color", "stopColor"],
    ["text-decoration-color", "textDecorationColor"],
    ["flood-color", "floodColor"],
    ["background-position", "backgroundPosition"],
    ["border-image", "borderImage"],
    ["outline-style", "outlineStyle"],
    ["box-shadow", "boxShadow"],
    ["text-shadow", "textShadow"],
    ["fill", "fill"],
    ["stroke", "stroke"],
  ]) {
    for (const source of [
      `const css = \`.a { ${cssName}: #1234 }\`;`,
      `const style = { ${styleName}: " #1234" };`,
      `const style = { "${cssName}": " #1234" };`,
    ])
      assert.deepEqual(
        scanSource(path, source).map((finding) => finding.value),
        ["#1234"],
        source,
      );
  }
});

test("gradient functions count outside a named style property", () => {
  for (const name of [
    "linear-gradient",
    "radial-gradient",
    "conic-gradient",
    "repeating-linear-gradient",
    "repeating-radial-gradient",
    "repeating-conic-gradient",
  ]) {
    const source = `const gradient = "${name}(#1234,#5678)";`;
    assert.deepEqual(
      scanSource(path, source).map((finding) => finding.value),
      ["#1234", "#5678"],
      source,
    );
  }
});

test("typed color declarations retain the declared name", () => {
  for (const sourcePath of [path, path.replace(/tsx$/u, "ts")]) {
    for (const source of [
      'const color: string = "#1579";',
      'const color: string = /* text-white */ "#1579";',
      'const issue: string = "#1234", color: string = "#1579";',
      'const color: string = "#1579", issue: string = "#1234";',
    ])
      assert.deepEqual(
        scanSource(sourcePath, source).map((finding) => finding.value),
        ["#1579"],
        source,
      );
    assert.deepEqual(scanSource(sourcePath, 'const issue: string = "#1579";'), []);
  }
});

test("backdrop comparisons do not count as assignments", () => {
  for (const source of [
    "backdropFilter === x;",
    "backdropFilter == x;",
    "node.style.WebkitBackdropFilter === x;",
    "const compare = backdropFilter => backdropFilter === x;",
  ])
    assert.deepEqual(scanSource(path, source), [], source);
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
