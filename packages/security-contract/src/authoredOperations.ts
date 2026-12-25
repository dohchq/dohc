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
const text = (token: string | undefined) =>
  token !== undefined && /^["'][^]+["']$/.test(token) ? token.slice(1, -1) : undefined;

/**
 * The names a source gives its operations, read from its text: the keys of the object it sets
 * `operations` to and each `operations.name = …`. `exact` is false when the source builds them in a way
 * the text does not show, so it may have more.
 */
export function authoredOperations(source: string): {
  names: ReadonlySet<string>;
  exact: boolean;
  empty: boolean;
} {
  const code = tokens(source);
  const names = new Set<string>();
  // An open string means this lost its place.
  let exact = !code.includes('"');
  /** Adds the keys of the object that opens at `open`, and gives where it ends. */
  const literal = (open: number): number => {
    let depth = 0;
    for (let at = open; at < code.length; at += 1) {
      const token = code[at]!;
      if (/^[{([]$/.test(token)) depth += 1;
      if (/^[})\]]$/.test(token)) depth -= 1;
      if (depth === 0) return at;
      if (depth !== 1 || (token !== "{" && token !== ",")) continue;
      let key = at + 1;
      if (/^(?:async|get)$/.test(code[key]!) && /^[\w$"'[]/.test(code[key + 1]!)) key += 1;
      const computed = code[key] === "[" && code[key + 2] === "]";
      const name = computed ? text(code[key + 1]) : (word(code[key]) ?? text(code[key]));
      const after = code[key + (computed ? 3 : 1)] ?? "";
      if (name !== undefined && /^[(:<,}]$/.test(after)) names.add(name);
      // Other than a trailing comma or the end of a type, such as `Record<string, number>`.
      else if (code[key] !== "}" && after !== ">") exact = false;
    }
    exact = false;
    return code.length;
  };
  // What `operations` is made from, such as `handlers` in `operations = { ...handlers }`.
  const parts = new Set<string>();
  let end = 0;
  code.forEach((token, at) => {
    if (text(token) === "operations") exact = false;
    if (token !== "operations") return;
    const [next, second, third, fourth] = code.slice(at + 1, at + 5);
    const property =
      next === "." ? word(second) : next === "[" && third === "]" ? text(second) : undefined;
    if (property !== undefined) {
      if ((next === "." ? third : fourth) === "=") names.add(property);
    } else if (next === "=" && second === "{" && at >= end) {
      const start = at + 2;
      end = literal(start);
      for (const part of code.slice(start, end)) if (word(part)) parts.add(part);
    } else {
      exact = false;
      if (next !== "=" || at < end) return;
      for (end = at + 2; end < code.length && code[end] !== ";"; end += 1)
        if (word(code[end])) parts.add(code[end]!);
    }
  });
  end = 0;
  if (!exact)
    code.forEach((token, at) => {
      // A definition the source goes through, as dohc's own does.
      const name = code[at + 1] === ":" ? text(code[at + 2]) : undefined;
      if (name !== undefined && (token === "name" || text(token) === "name")) names.add(name);
      if (at < end || !/^(?:const|let|var)$/.test(token) || !parts.has(code[at + 1]!)) return;
      // Past the name and a type, such as `Record<string, Operation>`.
      const value = at + code.slice(at, at + 64).indexOf("=") + 1;
      if (code[value] === "{") end = literal(value);
    });
  return { names, exact, empty: !code.length };
}
