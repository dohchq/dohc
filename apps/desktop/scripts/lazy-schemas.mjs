// Builds each Zod schema in a bundle when something first reads it, not at start.
//
// A command or a desktop window uses only a few schemas at startup.
// In our own modules, `const Note = z.object({ ... })` becomes
// `const Note = lazy(() => z.object({ ... }))` and each use of Note becomes
// Note(). A schema in a table, `{ input: Note }`, becomes a getter. Every use
// still gets the one real schema, so what it accepts and refuses is unchanged.
//
// A constant that reads a schema while it is set waits too. Statements and
// functions that run at start still build what they read, so read schemas
// inside the function that needs them.
//
// Nothing builds a constant that nothing reads. So don't set one from a call
// that must run at start, such as `const off = register(Note)`. Make that call
// a statement.

import MagicString from "magic-string";

const LAZY = "__lazySchema";
const TABLE = "__lazyTable";
const RUNTIME = `
function ${LAZY}(build) {
  let built = false;
  let value;
  const read = () => {
    if (!built) {
      value = build();
      built = true;
      build = undefined;
    }
    return value;
  };
  read.lazy = ${LAZY};
  return read;
}
function ${TABLE}(table) {
  for (const [key, { value }] of Object.entries(Object.getOwnPropertyDescriptors(table)))
    if (typeof value === "function" && value.lazy === ${LAZY})
      Object.defineProperty(table, key, { get: value, set: undefined, enumerable: true });
  return table;
}
`;
const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
]);

function children(node) {
  return Object.entries(node).flatMap(([key, value]) =>
    (Array.isArray(value) ? value : [value])
      .filter((child) => typeof child?.type === "string")
      .map((child) => ({ key, child })),
  );
}

// The names a pattern such as `{ a, b: [c] }` binds.
function bound(pattern) {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "MemberExpression") return [];
  if (pattern.type === "Property") return bound(pattern.value);
  if (pattern.type === "AssignmentPattern") return bound(pattern.left);
  return children(pattern).flatMap(({ child }) => bound(child));
}

// Every name `var` declares in a function body, however deeply nested.
function hoisted(node) {
  const own =
    node.type === "VariableDeclaration" && node.kind === "var"
      ? node.declarations.flatMap(({ id }) => bound(id))
      : [];
  return children(node).reduce(
    (names, { child }) => (FUNCTIONS.has(child.type) ? names : names.concat(hoisted(child))),
    own,
  );
}

function declared(statement) {
  if (statement?.type === "VariableDeclaration")
    return statement.declarations.flatMap(({ id }) => bound(id));
  return /^(Function|Class)Declaration$/.test(statement?.type) ? bound(statement.id) : [];
}

// The names a node adds for the code under one of its keys.
function scope(node, key) {
  if (FUNCTIONS.has(node.type)) {
    // Default arguments can't see what the body declares, and a class has no such names.
    const inBody = node.params && key === "body" ? hoisted(node.body) : [];
    return [...bound(node.id), ...(node.params ?? []).flatMap(bound), ...inBody];
  }
  if (node.type === "BlockStatement") return node.body.flatMap(declared);
  if (node.type === "StaticBlock") return [...node.body.flatMap(declared), ...hoisted(node)];
  if (node.type === "SwitchStatement" && key === "cases")
    return node.cases.flatMap(({ consequent }) => consequent.flatMap(declared));
  if (node.type === "CatchClause") return bound(node.param);
  if (node.type.startsWith("For")) return declared(node.init ?? node.left);
  return [];
}

// Calls visit for each use of a module-level name. inFunction is true when the
// use runs later than the statement around it.
function eachUse(root, visit) {
  const walk = (node, parent, key, shadowed, inFunction) => {
    if (node.type === "Identifier") {
      const names =
        ((key === "property" || key === "key") && !parent.computed && !parent.shorthand) ||
        key === "label" ||
        key === "exported" ||
        /^(Import|Meta)/.test(parent?.type);
      if (!names && !shadowed.has(node.name)) visit(node, parent, key, inFunction);
      return;
    }
    const later = inFunction || FUNCTIONS.has(node.type);
    for (const { key: childKey, child } of children(node)) {
      // `{ a }` holds one name as both key and value. Visit the value.
      if (node.type === "Property" && node.shorthand && childKey === "key") continue;
      const added = scope(node, childKey);
      const inner = added.length ? new Set([...shadowed, ...added]) : shadowed;
      walk(child, node, childKey, inner, later);
    }
  };
  walk(root, undefined, undefined, new Set(), false);
}

function readsNow(node, matches) {
  let found = false;
  eachUse(node, (use, parent, key, inFunction) => {
    if (!inFunction && matches(use.name, parent, key)) found = true;
  });
  return found;
}

// Both passes change columns, including on lines that contain a failing parse.
function splice(code, edits, sourcemap, suffix = "") {
  const output = new MagicString(code);
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (start === end) output.appendLeft(start, text);
    else output.overwrite(start, end, text);
  }
  output.append(suffix);
  return { code: output.toString(), map: sourcemap ? output.generateMap({ hires: true }) : null };
}

function constants(ast) {
  return ast.body.flatMap((statement) => {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") return [];
    return declaration.declarations
      .filter(({ id, init }) => id.type === "Identifier" && init && !FUNCTIONS.has(init.type))
      .map(({ id, init }) => ({ name: id.name, init }));
  });
}

// A table literal and the table literals inside it.
function tablesIn(table) {
  return [
    table,
    ...table.properties
      .filter(({ value }) => value?.type === "ObjectExpression")
      .flatMap(({ value }) => tablesIn(value)),
  ];
}

// The values a table holds, without its functions and the tables inside it.
const entries = (table) =>
  table.properties
    .filter(({ type, kind }) => type === "Property" && kind === "init")
    .map(({ value }) => value)
    .filter(({ type }) => type !== "ObjectExpression" && !FUNCTIONS.has(type));

const spreads = (table) =>
  tablesIn(table).flatMap(({ properties }) =>
    properties.filter(({ type }) => type === "SpreadElement"),
  );

const isMarked = (node) => node.type === "CallExpression" && node.callee.name === LAZY;

const wrap = ({ start, end }, before, after) => [
  { start, end: start, text: before },
  { start: end, end, text: after },
];

/** @returns {import("vite").Plugin} */
export function lazySchemas() {
  let sourcemap = false;
  return {
    name: "lazy-schemas",
    enforce: "post",
    configResolved(config) {
      sourcemap = Boolean(config.build.sourcemap);
    },

    // Mark derivations before Rollup drops unused exports. IPC contracts also
    // build schemas from shared fields, e.g. WorkspaceIdPayload.strict().
    transform(code, id) {
      const contract = id.includes("/ipc/contracts/");
      if (id.includes("node_modules") || (!contract && !code.includes("zod"))) return null;
      const ast = this.parse(code);
      const schemaImports = new Set(
        ast.body
          .filter(
            ({ type, source }) =>
              type === "ImportDeclaration" &&
              (source.value === "zod" || (contract && source.value === "./fields")),
          )
          .flatMap(({ specifiers }) => specifiers.map(({ local }) => local.name)),
      );
      const all = constants(ast);
      const lazy = new Set();
      const builds = (node) => readsNow(node, (name) => schemaImports.has(name) || lazy.has(name));
      const isTable = (init) => init.type === "ObjectExpression" && !spreads(init).some(builds);
      // Marking what reads a marked value lets Rollup drop it when nothing uses it.
      for (let size = -1; size !== lazy.size;) {
        size = lazy.size;
        for (const { name, init } of all) if (!isTable(init) && builds(init)) lazy.add(name);
      }
      const edits = all
        .flatMap(({ init }) => (isTable(init) ? tablesIn(init).flatMap(entries) : [init]))
        .filter((value) => value.type !== "Identifier" && builds(value))
        .flatMap((value) => wrap(value, `/*@__PURE__*/ ${LAZY}(() => (`, "))"));
      return edits.length ? splice(code, edits, sourcemap) : null;
    },

    // Now that the bundle is one module, find every use of those values.
    renderChunk(code) {
      if (!code.includes(LAZY)) return null;
      const ast = this.parse(code);
      const all = constants(ast);
      const lazy = new Set(all.filter(({ init }) => isMarked(init)).map(({ name }) => name));
      const tables = new Map();
      // Naming a table is free. Reading an entry or spreading it builds schemas.
      const reads = (node) =>
        readsNow(
          node,
          (name, parent, key) =>
            name === LAZY ||
            lazy.has(name) ||
            (tables.has(name) &&
              (parent?.type === "SpreadElement" ||
                (parent?.type === "MemberExpression" && key === "object"))),
        );
      for (let changed = true; changed;) {
        changed = false;
        for (const { name, init } of all) {
          if (lazy.has(name) || !reads(init)) continue;
          if (init.type === "ObjectExpression" && !spreads(init).some(reads)) {
            if (tables.has(name)) continue;
            tables.set(name, init);
          } else {
            tables.delete(name);
            lazy.add(name);
          }
          changed = true;
        }
      }
      const edits = all
        .filter(({ name, init }) => lazy.has(name) && !isMarked(init))
        .flatMap(({ init }) => wrap(init, `${LAZY}(() => (`, "))"));
      // A constant or table holds the lazy value itself, and lazyTable makes it a getter.
      const held = new Set(all.filter(({ init }) => isMarked(init)).map(({ init }) => init.start));
      for (const table of [...tables.values()].flatMap(tablesIn)) {
        const waiting = entries(table).filter(reads);
        if (!waiting.length) continue;
        edits.push(...wrap(table, `${TABLE}(`, ")"));
        for (const value of waiting) {
          if (value.type === "Identifier" || isMarked(value)) held.add(value.start);
          else edits.push(...wrap(value, `${LAZY}(() => (`, "))"));
        }
      }
      eachUse(ast, ({ name, start, end }, parent, key) => {
        if (held.has(start)) return;
        // Marked inside a value that is now lazy as a whole, so build it with the rest.
        if (name === LAZY) edits.push({ start: parent.end, end: parent.end, text: "()" });
        if (!lazy.has(name)) return;
        if (parent.type === "VariableDeclarator" && key === "id") return;
        if (parent.type.startsWith("Export")) this.error(`${name} is a schema a bundle exports.`);
        const label = parent.type === "Property" && parent.shorthand ? `${name}: ` : "";
        // The outer brackets keep `new Note.Error()` from calling `new Note()`.
        edits.push({ start, end, text: `${label}(${name}())` });
      });
      return splice(code, edits, sourcemap, `\n${RUNTIME}`);
    },
  };
}
