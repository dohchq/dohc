import { posix } from "node:path";
import { compile } from "tailwindcss";

/** Any Tailwind at-rule, so a stylesheet that uses one is built by Tailwind rather than shipped as written. */
const TAILWIND_RULE =
  /@(?:reference|apply|theme|utility|variant|custom-variant|source|plugin|config|tailwind)\b|@import\s+["']tailwindcss(?:\/(?:index|theme|preflight|utilities)(?:\.css)?)?["']/;
const TAILWIND_SHEET = /^tailwindcss(?:\/(index|theme|preflight|utilities)(?:\.css)?)?$/;

// dohc's whole renderer, larger than any app may be, holds about 111,000. Tailwind needs about 1.2 KB of memory for each.
export const MAX_TAILWIND_CANDIDATES = 250_000;
const MAX_CANDIDATE_LENGTH = 256;
// esbuild parses what Tailwind writes, about 46 bytes for each utility. A large Tailwind site ships under 200 KB.
export const MAX_TAILWIND_CSS_BYTES = 4 * 1024 * 1024;

/**
 * Whether Tailwind builds this stylesheet. Comments are skipped here only: a rule hidden from this check reaches
 * esbuild, which refuses a `tailwindcss` import. The refusals below read the raw text, so nothing hides from them.
 */
export const usesTailwind = (css: string) => TAILWIND_RULE.test(css.replace(/\/\*[^]*?\*\//g, " "));

/**
 * Every word in the app's source that could be a class name. Tailwind ignores the rest, so this reads more than it
 * needs and never runs code. A quoted arbitrary value such as `content-['*']` is kept whole as well.
 */
export function tailwindCandidates(texts: Iterable<string>): string[] {
  const found = new Set<string>();
  const add = (word: string) => {
    if (!word || word.length > MAX_CANDIDATE_LENGTH || found.has(word)) return;
    if (found.size === MAX_TAILWIND_CANDIDATES)
      throw new Error(
        `The app's files hold more than ${MAX_TAILWIND_CANDIDATES.toLocaleString("en-US")} distinct class-like words, the most Tailwind in dohc reads. Move generated text or data out of the app's source files.`,
      );
    found.add(word);
  };
  for (const text of texts) {
    for (const [word] of text.matchAll(/[^\s"'`]+/g)) {
      if (word.length > MAX_CANDIDATE_LENGTH) continue;
      add(word);
      for (const [part] of word.matchAll(/[^<>=;{}(),]+/g)) add(part);
    }
    for (const [pattern, quote] of [
      [/[^\s"`]+/g, "'"],
      [/[^\s'`]+/g, '"'],
    ] as const)
      for (const [word] of text.matchAll(pattern))
        if (word.length <= MAX_CANDIDATE_LENGTH && word.includes("[") && word.includes(quote))
          add(word);
  }
  return [...found];
}

export interface TailwindSources {
  /** The bytes of a staged Tailwind stylesheet: index, theme, preflight or utilities. */
  sheet(name: string): Uint8Array;
  /** The bytes of an app input, or undefined when the app has no such file. */
  input(path: string): Uint8Array | undefined;
  candidates(): string[];
}

const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

/**
 * Build one stylesheet with Tailwind. It reads only Tailwind's staged sheets and the app's own CSS, and runs no
 * plugin or config file. `loaded` gets every app file it read.
 */
export async function buildTailwind(
  css: string,
  path: string,
  sources: TailwindSources,
  loaded: Set<string>,
): Promise<string> {
  const dir = posix.dirname(path);
  const refuseSource = (file: string, content: string) => {
    if (/@source\b/.test(content))
      throw new Error(
        `${file} uses @source. dohc reads every file in the app for class names, so remove @source.`,
      );
  };
  refuseSource(path, css);
  const compiler = await compile(css, {
    base: dir,
    from: path,
    loadStylesheet: async (id, base) => {
      const sheet = TAILWIND_SHEET.exec(id);
      if (sheet) {
        const name = sheet[1] ?? "index";
        return { path: `tailwindcss/${name}.css`, base, content: text(sources.sheet(name)) };
      }
      if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/)/.test(id))
        throw new Error(
          `${path} loads ${id} from outside the app. Save a copy in the app folder and link to that instead.`,
        );
      const file = posix.normalize(posix.join(base, id));
      const bytes = posix.extname(file).toLowerCase() === ".css" ? sources.input(file) : undefined;
      if (file === ".." || file.startsWith("../") || !bytes)
        throw new Error(`${path} imports ${id}, which is not a stylesheet in the app.`);
      const content = text(bytes);
      refuseSource(file, content);
      // Tailwind inlines the file without rebasing its url()s, which then resolve from this stylesheet's folder.
      if (posix.dirname(file) !== dir && /url\(/i.test(content))
        throw new Error(
          `${file} links to a file with url() and is imported from another folder. Move it next to ${path}.`,
        );
      loaded.add(file);
      return { path: file, base: posix.dirname(file), content };
    },
    loadModule: async () => {
      throw new Error(
        `${path} uses @plugin or @config. Published apps can't run Tailwind plugins or config files. Use @theme, @utility, and @custom-variant in CSS instead.`,
      );
    },
  });
  const built = compiler.build(sources.candidates());
  // Tailwind inlines every import except a URL, which it keeps as written without asking loadStylesheet.
  const kept = /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/.exec(built);
  if (kept)
    throw new Error(
      `${path} loads ${kept[1]} from outside the app. Save a copy in the app folder and link to that instead.`,
    );
  return built;
}
