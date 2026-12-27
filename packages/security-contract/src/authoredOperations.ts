// Someone else may have written the source, so this reads each part of it once, also when a part never ends.
const TOKEN =
  /\s+|\/\/.*|\/\*(?:[^]*?\*\/|[^]*)|"(?:[^"\\\n]|\\[^])*"?|'(?:[^'\\\n]|\\[^])*'?|[\w$\u0080-\uffff]+|\.{3}|=>|[=!]==?|[^]/y;
const PATTERN = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/\w*/y;
const CLOSED = /^(["'])(?:[^\\]|\\[^])*\1$/;
const VALUE_NEXT =
  /^(?:|[^\w$"'`)\]}\u0080-\uffff]+|return|typeof|case|in|of|do|else|void|delete)$/;

/** The words, strings and marks of a source, without its comments, template text and patterns. */
function tokens(source: string): string[] {
  const found: string[] = [];
  // How many `{` were open at each `${` still open.
  const templates: number[] = [];
  let depth = 0;
  let at = 0;
  // No pattern closes on the line that ends here.
  let divided = 0;
  const templateText = () => {
    for (; at < source.length; at += 1) {
      if (source[at] === "\\") at += 1;
      else if (source[at] === "`") break;
      else if (source.startsWith("${", at)) {
        at += 1;
        templates.push(depth);
        // A comma in there starts no key.
        found.push("(");
        break;
      }
    }
    at += 1;
  };
  const read = (pattern: RegExp) => {
    pattern.lastIndex = at;
    return pattern.exec(source)?.[0];
  };
  while (at < source.length) {
    const value =
      source[at] === "/" &&
      !/[/*]/.test(source[at + 1] ?? "") &&
      VALUE_NEXT.test(found.at(-1) ?? "");
    const pattern = value && at >= divided ? read(PATTERN) : undefined;
    if (value && pattern === undefined && at >= divided) {
      const end = source.indexOf("\n", at);
      divided = end < 0 ? source.length : end;
    }
    const token = pattern ?? read(TOKEN)!;
    at += token.length;
    if (pattern !== undefined) found.push("``");
    else if (token === "`") {
      found.push("``");
      templateText();
    } else if (token === "}" && templates.at(-1) === depth) {
      templates.pop();
      found.push(")");
      templateText();
    } else if (!/^(?:\s|\/[/*])/.test(token)) {
      if (token === "{") depth += 1;
      if (token === "}") depth -= 1;
      found.push(/^["']/.test(token) && !CLOSED.test(token) ? '"' : token);
    }
  }
  return found;
}

const word = (token: string | undefined) =>
  token !== undefined && /^[\w$\u0080-\uffff]/.test(token) ? token : undefined;
// Nothing for a string with an escape, which says something else than it shows: `"\u0072ead"` is "read".
const text = (token: string | undefined) =>
  token !== undefined && /^["'][^\\]+["']$/.test(token) ? token.slice(1, -1) : undefined;

/**
 * The operations a source certainly defines, read from its text: the keys of the object it sets
 * `globalThis.operations` to, each `globalThis.operations.name = …`, and `written`, which code before it
 * defined. `exact` is false when it may define more, and then one its code `mentions` is likely its own.
 * `unseen` is true when it may define one that nothing in it mentions.
 */
export function authoredOperations(
  source: string,
  written: Iterable<string> = [],
): {
  names: ReadonlySet<string>;
  exact: boolean;
  unseen: boolean;
  empty: boolean;
  mentions(name: string): boolean;
} {
  const code = tokens(source);
  const names = new Set(written);
  // An open string means this lost its place.
  const lost = code.includes('"');
  let exact = !lost;
  const mentioned = new Set([...names, ...code.map((token) => text(token) ?? token)]);
  /** Adds the keys of the object that opens at `open`, and gives where it ends. */
  const literal = (open: number): number => {
    let depth = 0;
    // How many `<` are open. A comma in a type, such as `Record<string, number>`, starts no key.
    let types = 0;
    for (let at = open; at < code.length; at += 1) {
      const token = code[at]!;
      if (/^[{([]$/.test(token)) depth += 1;
      if (/^[})\]]$/.test(token)) depth -= 1;
      if (depth === 0) return at;
      if (depth !== 1) continue;
      if (token === "<") types += 1;
      if (token === ">" && types > 0) types -= 1;
      if (token !== "{" && token !== ",") continue;
      let key = at + 1;
      if (/^(?:async|get)$/.test(code[key]!) && /^[\w$"'[]/.test(code[key + 1]!)) key += 1;
      const computed = code[key] === "[" && code[key + 2] === "]";
      const name = computed ? text(code[key + 1]) : (word(code[key]) ?? text(code[key]));
      const after = code[key + (computed ? 3 : 1)] ?? "";
      if (types === 0 && name !== undefined && /^[(:<,}]$/.test(after)) names.add(name);
      else if (code[key] !== "}" && after !== ">") exact = false;
    }
    exact = false;
    return code.length;
  };
  // Where the object read last ends.
  let end = 0;
  code.forEach((token, at) => {
    if (text(token) === "operations") exact = false;
    // `declare global { var operations: … }` only names its type.
    if (token !== "operations" || code.slice(at - 3, at).join(" ") === "global { var") return;
    // Nor does `globalThis as unknown as { operations: … }`.
    if (code[at - 1] === "{" && /^(?:as|&)$/.test(code[at - 2] ?? "")) return;
    const start = globalStart(code, at);
    const [next, second, third, fourth] = code.slice(at + 1, at + 5);
    const property =
      next === "." ? word(second) : next === "[" && third === "]" ? text(second) : undefined;
    const after = property === undefined || next === "." ? third : fourth;
    if (start === undefined || at < end) {
      // A call from inside an operation defines nothing.
      if (start === undefined || property === undefined || after !== "(") exact = false;
    } else if (property !== undefined) {
      if (after === "=") names.add(property);
      else if (!/^[(.;]$/.test(after ?? "")) exact = false;
    } else if (next !== "=") exact = false;
    else {
      names.clear();
      const before = code[start - 1] ?? "";
      // Another name for the object may add to it.
      if (VALUE_NEXT.test(before) && !/^[{;]?$/.test(before)) exact = false;
      if (second === "{") end = literal(at + 2);
      const rest = code[end + 1] ?? ";";
      if (second === "{" && (word(rest) || /^[;})]$/.test(rest))) return;
      names.clear();
      exact = false;
    }
  });
  return {
    names,
    exact,
    unseen: code.some((_, at) => reachesUnseen(code, at)),
    empty: !code.length,
    mentions: (name) => lost || mentioned.has(name),
  };
}

/**
 * Whether the code at `at` can reach the operations with nothing in the text to show it: code in a string, an
 * escaped name, or the global object used other than for one property by its name. At the top of a source, `this`
 * is that object.
 */
function reachesUnseen(code: string[], at: number): boolean {
  const token = code[at]!;
  if (token === "\\" || token === "eval") return true;
  if (token === "Function") return code[at + 1] === "(";
  if (token !== "globalThis" && token !== "this") return false;
  let next = at + 1;
  if (code[next] === "as") {
    for (let depth = 0; next < at + 64 && (depth > 0 || code[next] !== ")"); next += 1) {
      if (/^[{([]$/.test(code[next] ?? "")) depth += 1;
      if (/^[})\]]$/.test(code[next] ?? "")) depth -= 1;
    }
    next += 1;
  }
  const named = code[next] === "[" && text(code[next + 1]) !== undefined && code[next + 2] === "]";
  return code[next] !== "." && !named;
}

/** Where `globalThis.operations` or `(globalThis as …).operations` starts, for the `operations` at `at`. */
function globalStart(code: string[], at: number): number | undefined {
  if (code[at - 1] !== ".") return undefined;
  if (code[at - 2] === "globalThis") return code[at - 3] === "." ? undefined : at - 2;
  let depth = 0;
  for (let open = at - 2; open >= Math.max(0, at - 64); open -= 1) {
    if (/^[})\]]$/.test(code[open]!)) depth += 1;
    if (/^[{([]$/.test(code[open]!)) depth -= 1;
    if (depth > 0) continue;
    // After a value, the parenthesis calls it.
    const called = /^[\w$"'`)\]\u0080-\uffff]/.test(code[open - 1] ?? "");
    return !called && code[open + 1] === "globalThis" && code[open + 2] === "as" ? open : undefined;
  }
  return undefined;
}
