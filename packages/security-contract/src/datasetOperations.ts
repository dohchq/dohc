import { APP_BACKEND_LONG_PAGE_ROWS } from "./appBackend";
import { authoredOperations } from "./authoredOperations";
import {
  datasetColumnFields,
  parseDatasetDefinition,
  type DatasetColumnField,
  type DatasetDefinition,
  type DatasetOperation,
} from "./dataset";

/** Display names, source paths and buttons do not change executable rules. */
export function generateDatasetOperations(value: DatasetDefinition): string {
  const definition = parseDatasetDefinition(value);
  definition.name = definition.datasetId;
  definition.schemaPath = "schema.sql";
  definition.operationsPath = "operations.js";
  for (const table of definition.tables) {
    table.name = table.tableId;
    table.fields = datasetColumnFields(table);
    for (const field of table.fields) field.name = field.fieldId;
  }
  // Vector lines are added only where a vector field is, so other Collections' rules keep their exact source.
  const vector = definition.tables.some((table) =>
    table.fields.some((field) => field.type === "vector"),
  );
  let source = vector
    ? operationsSource
        .replace(VALID_ANCHOR, `${VALID_ANCHOR}\n${VECTOR_VALID}`)
        .replaceAll(JSON_ANCHOR, `field.type === 'vector' || ${JSON_ANCHOR}`)
    : operationsSource;
  // Row rule lines, likewise, are added only where an operation declares one.
  if (definition.operations.some((operation) => operation.rowFilter || operation.rowStamp))
    for (const [anchor, replacement] of ROW_RULES)
      source = source.replace(anchor, () => replacement);
  return `const definition = ${JSON.stringify(definition)};\n${source}`;
}

export function hasGeneratedDatasetOperations(
  source: string,
  definition: DatasetDefinition,
): boolean {
  // dohc generates no actions, so rules with one are someone's own.
  if (definition.operations.some((operation) => operation.kind === "action")) return false;
  return source === generateDatasetOperations(definition);
}

const COMPLETED_START =
  "// dohc wrote this part for operations that dataset.json declares. Code above it comes first.";
const COMPLETED_END = "// End of the part dohc wrote.";
const COMPLETED = new RegExp(`^${COMPLETED_START}\\r?\\n[^]*?^${COMPLETED_END}(?:\\r?\\n|$)`, "m");

interface DatasetFiles {
  definition: DatasetDefinition;
  schemaSql: string;
  operationSource: string;
}

/** The most bytes a schema or an operation source may hold. */
export const DATASET_ARTIFACT_BYTES = 256 * 1024;

/**
 * A Collection's own source with dohc's code added for each read, create, edit and delete it declares
 * and doesn't show code for, so the rules a person approves hold all the code that runs. An operation of
 * its own still runs first. What dohc wrote before is replaced, so it follows the definition.
 */
export function completeDatasetOperations(files: DatasetFiles): string {
  const { source } = complete(files);
  const bytes = new TextEncoder().encode(source).length;
  if (bytes <= DATASET_ARTIFACT_BYTES) return source;
  // A long source of someone's own keeps working when dohc's code no longer fits beside it.
  if (ownDatasetOperations(files.operationSource) === files.operationSource)
    return files.operationSource;
  throw new Error(
    `${files.definition.operationsPath} would be ${bytes} bytes with the part dohc writes, and it can have ${DATASET_ARTIFACT_BYTES}. Shorten the code above that part.`,
  );
}

/** A source without the part dohc wrote for the operations it left out. */
export function ownDatasetOperations(source: string): string {
  return source.replace(COMPLETED, "");
}

/**
 * The operations a Collection declares that could never run: `unwritten` ones nobody wrote and dohc can't,
 * for want of a version column, and `unfilled` creates dohc writes that leave out a field a record needs.
 */
export function brokenDatasetOperations(files: DatasetFiles): {
  unwritten: DatasetOperation[];
  unfilled: Array<{ operation: DatasetOperation; field: DatasetColumnField }>;
} {
  const { unwritten, written } = complete(files);
  const unfilled = written.flatMap((operation) => {
    const field = unfilledCreateField(files.definition, operation);
    return field ? [{ operation, field }] : [];
  });
  return { unwritten, unfilled };
}

/**
 * The names of the operations dohc's code answers in an approved source. Someone's own always runs instead, so
 * there are none when the source may define more than its text shows.
 */
export function dohcDatasetOperations(files: DatasetFiles): ReadonlySet<string> {
  const { definition, operationSource } = files;
  const own = ownDatasetOperations(operationSource);
  const generated = generatedDefinition(own);
  // Someone may have added code below what dohc generated.
  const added = generated ? own.slice(generateDatasetOperations(generated).length) : own;
  const authored = authoredOperations(added);
  if (!authored.exact || authored.unseen) return new Set();
  const { source, written } = complete(files);
  const names = new Set(source === operationSource ? written.map(({ name }) => name) : []);
  if (!generated) return names;
  const before = generated.operations.filter(({ operationId, name }) =>
    definition.operations.some((now) => now.operationId === operationId && now.name === name),
  );
  const kept = authoredOperations(
    added,
    before.map(({ name }) => name),
  );
  for (const { name } of before)
    if (kept.names.has(name) && !authored.names.has(name)) names.add(name);
  return names;
}

/** The first field dohc's code for a create needs and the operation leaves out. dohc gives a record its text id. */
export function unfilledCreateField(
  definition: DatasetDefinition,
  operation: DatasetOperation,
): DatasetColumnField | undefined {
  if (operation.kind !== "create") return undefined;
  const table = definition.tables.find(({ tableId }) => tableId === operation.tableId)!;
  return datasetColumnFields(table).find(
    (field) =>
      !operation.fieldIds.includes(field.fieldId) &&
      (field.sqlColumn === table.primaryKey
        ? field.type !== "text"
        : field.required && !Object.hasOwn(field, "default")),
  );
}

function complete({ definition, schemaSql, operationSource }: DatasetFiles): {
  source: string;
  written: DatasetOperation[];
  unwritten: DatasetOperation[];
} {
  const own = ownDatasetOperations(operationSource);
  const generated = generatedDefinition(own);
  const added = generated ? own.slice(generateDatasetOperations(generated).length) : own;
  // What dohc generated follows the definition until someone adds to it.
  const kept = added && own;
  const authored = authoredOperations(
    added,
    kept ? generated?.operations.map(({ name }) => name) : [],
  );
  const unwritten: DatasetOperation[] = [];
  const missing = definition.operations.filter((operation) => {
    const { kind, name, tableId } = operation;
    if (kind === "action" || authored.names.has(name)) return false;
    if (!authored.exact && authored.mentions(name)) return false;
    const { sqlName } = definition.tables.find((table) => table.tableId === tableId)!;
    if (
      generated?.operations.some((before) => before.tableId === tableId) ||
      !lacksRecordVersion(schemaSql, sqlName)
    )
      return true;
    // Otherwise the source may define it in a way its text doesn't show.
    if (authored.exact) unwritten.push(operation);
    return false;
  });
  if (!missing.length) return { source: own, written: missing, unwritten };
  // With no code of its own, a Collection gets everything dohc does for its generated rules.
  if (missing.length === definition.operations.length && authored.empty)
    return { source: generateDatasetOperations(definition), written: missing, unwritten };
  const source = `${!kept || kept.endsWith("\n") ? kept : `${kept}\n`}${COMPLETED_START}
// To change one, write it above. dohc replaces this part.
;(() => {
const authored = Object.getOwnPropertyDescriptors(globalThis.operations ?? {});
${generateDatasetOperations({ ...definition, operations: missing })}Object.defineProperties(globalThis.operations, authored);
})();
${COMPLETED_END}
`;
  return { source, written: missing, unwritten };
}

/** The definition dohc generated the start of a source for, or null for a source someone wrote or changed. */
function generatedDefinition(source: string): DatasetDefinition | null {
  const json = /^const definition = (\{.*\});\n/.exec(source)?.[1];
  if (!json) return null;
  try {
    const definition = parseDatasetDefinition(JSON.parse(json));
    return source.startsWith(generateDatasetOperations(definition)) ? definition : null;
  } catch {
    return null;
  }
}

function lacksRecordVersion(schemaSql: string, sqlName: string): boolean {
  const named = new RegExp(`\\b${sqlName}\\b`, "i");
  const statements = schemaSql
    .replace(/'(?:[^']|'')*'|--.*|\/\*(?:[^]*?\*\/|[^]*)/g, " ")
    .split(";")
    .filter((statement) => {
      const head = statement.split("(", 1)[0]!;
      return /\btable\b/i.test(head) && named.test(head);
    });
  return (
    statements.length > 0 && !statements.some((sql) => /(?<![\w$])_record_version\b/i.test(sql))
  );
}

/**
 * The generated operations a host runs itself to answer a list page longer than an app may ask for, one row alone, or
 * only the rows named in `ids`.
 * Stored and approved rules are always the text above.
 */
export function longPageDatasetOperations(definition: DatasetDefinition): string {
  const source = generateDatasetOperations(definition);
  // The first line is the definition, whose labels and options may hold any text.
  const start = source.indexOf("\n");
  let rules = source.slice(start);
  for (const [anchor, replacement] of LONG_PAGES) rules = rules.replace(anchor, replacement);
  return source.slice(0, start) + rules;
}

const LONG_PAGES: Array<[anchor: string, replacement: string]> = [
  ["limit > 100)", `limit > ${APP_BACKEND_LONG_PAGE_ROWS})`],
  [
    "'group','groupBy','groupAfter'].includes(key)",
    "'group','groupBy','groupAfter','ids'].includes(key)",
  ],
  [
    "    const selected = [",
    "    if (input.ids !== undefined) { terms.push(pk + ' IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(input.ids)); }\n    const selected = [",
  ],
  // One row is read without the next, which may be too large beside it. The page after the last row is then empty.
  [
    "    params.push(limit + 1);\n    const rows",
    "    params.push(limit === 1 ? 1 : limit + 1);\n    const rows",
  ],
  [
    "const more = rows.length > limit; if (more) rows.pop();\n    const last",
    "const more = limit === 1 ? rows.length === 1 : rows.length > limit; if (rows.length > limit) rows.pop();\n    const last",
  ],
];

const VALID_ANCHOR =
  "    case 'attachment': return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);";
const VECTOR_VALID =
  "    case 'vector': return Array.isArray(value) && value.length === field.dimensions && value.every(item => typeof item === 'number' && Number.isFinite(item));";
// encode and decode store a vector as JSON text, as they store a multi-select.
const JSON_ANCHOR = "field.type === 'multi-select' || field.relation?.many";

// The caller value a row rule needs, or null for the owner and automations, who reach every record and stamp null.
// A caller without the value is refused, so a filter never matches records that hold none.
// The current-row check runs inside the operation's transaction, so the edit or delete that follows reaches only that record.
const ROW_RULES: Array<[anchor: string, replacement: string]> = [
  [
    "function invalid(ctx) { ctx.refuse('invalid_input', 'Check the fields and try again.'); }",
    String.raw`function invalid(ctx) { ctx.refuse('invalid_input', 'Check the fields and try again.'); }
function rowOwner(ctx, operation) {
  const rule = operation.rowFilter ? operation.rowFilter.equals : operation.rowStamp?.value;
  if (rule === undefined || ctx.caller.kind === 'owner' || ctx.caller.kind === 'automation') return null;
  const value = rule === 'caller.grantId' ? ctx.caller.grantId : ctx.caller.kind === 'link' ? ctx.caller.appUserId : ctx.caller.kind === 'named' ? ctx.caller.userId : undefined;
  if (typeof value === 'string' && value.length) return value;
  if (ctx.caller.kind === 'link') ctx.refuse('sign_in_required', 'Sign in to use this.');
  ctx.refuse('forbidden', 'You do not have access to this operation.');
}`,
  ],
  [
    "  if (!object(input)) invalid(ctx);",
    "  const owner = rowOwner(ctx, operation);\n  if (!object(input)) invalid(ctx);",
  ],
  [
    "  const name = q(table.sqlName), pk = q(table.primaryKey);",
    "  const name = q(table.sqlName), pk = q(table.primaryKey);\n  const ownerField = table.fields.find(field => field.fieldId === (operation.rowFilter || operation.rowStamp)?.fieldId);",
  ],
  [
    "    const column = q(sortField.sqlColumn), terms = [], params = [], compare = direction === 'asc' ? '>' : '<';",
    "    const column = q(sortField.sqlColumn), terms = [], params = [], compare = direction === 'asc' ? '>' : '<';\n    if (owner !== null) { terms.push(q(ownerField.sqlColumn) + ' = ?'); params.push(owner); }",
  ],
  [
    "    let id = supplied.find(entry => entry.field.sqlColumn === table.primaryKey)?.value;",
    "    if (ownerField) supplied.push({field:ownerField,value:owner});\n    let id = supplied.find(entry => entry.field.sqlColumn === table.primaryKey)?.value;",
  ],
  [
    " + ' WHERE ' + pk + '=?',[id])[0];",
    " + ' WHERE ' + pk + '=?' + (owner === null ? '' : ' AND ' + q(ownerField.sqlColumn) + ' = ?'),owner === null ? [id] : [id,owner])[0];",
  ],
];

// This source runs inside the existing synchronous, transaction-scoped guest API.
const operationsSource = String.raw`
const q = name => '"' + name + '"';
const own = (object, key) => Object.hasOwn(object, key);
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function invalid(ctx) { ctx.refuse('invalid_input', 'Check the fields and try again.'); }
function write(ctx, sql, params) {
  try { return ctx.db.execute(sql, params); }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/UNIQUE constraint failed/.test(message)) ctx.refuse('not_unique','A record already uses this value. Choose another value.');
    if (/FOREIGN KEY constraint failed|Unknown related record|Record is still linked/.test(message)) ctx.refuse('relation_conflict','Check the linked records before making this change.');
    throw error;
  }
}
function valid(field, value) {
  if (value === null) return !field.required;
  switch (field.type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'checkbox': return typeof value === 'boolean';
    case 'text': return typeof value === 'string';
    case 'date': { if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false; const time = new Date(value + 'T00:00:00.000Z'); return Number.isFinite(time.getTime()) && time.toISOString().slice(0,10) === value; }
    case 'url': return typeof value === 'string' && /^https?:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/i.test(value);
    case 'select': return field.options.includes(value);
    case 'multi-select': return Array.isArray(value) && value.every(item => field.options.includes(item)) && new Set(value).size === value.length;
    case 'attachment': return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
    case 'relation': {
      const table = definition.tables.find(table => table.tableId === field.relation.tableId);
      const target = table.fields.find(item => item.fieldId === field.relation.fieldId);
      const scalar = item => target.type === 'number' ? typeof item === 'number' && Number.isFinite(item) && (target.sqlColumn !== table.primaryKey || Number.isSafeInteger(item)) : typeof item === 'string';
      return field.relation.many ? Array.isArray(value) && value.length <= 100 && value.every(scalar) && new Set(value).size === value.length : scalar(value);
    }
  }
  return false;
}
function encode(field, value) {
  if (value === null) return null;
  return field.type === 'checkbox' ? Number(value) : field.type === 'multi-select' || field.relation?.many ? JSON.stringify(value) : value;
}
function decode(field, value) {
  if (value === null) return null;
  return field.type === 'checkbox' ? value === 1 : field.type === 'multi-select' || field.relation?.many ? JSON.parse(value) : value;
}
function values(ctx, table, operation, input) {
  if (!object(input) || Object.keys(input).some(id => !operation.fieldIds.includes(id))) invalid(ctx);
  return Object.entries(input).map(([id, value]) => {
    const field = table.fields.find(field => field.fieldId === id);
    if (!valid(field, value) || (field.sqlColumn === table.primaryKey && field.type === 'number' && !Number.isSafeInteger(value))) invalid(ctx);
    if (field.type === 'attachment' && value !== null) ctx.files.attach(value);
    return { field, value: encode(field, value) };
  });
}
function recordId(ctx, primary, id) {
  if (primary.type === 'number' ? !Number.isSafeInteger(id) : typeof id !== 'string' || !id.length) invalid(ctx);
  return id;
}
function projected(table, fields, row) {
  return { id: row[table.primaryKey], version: row._record_version, values: Object.fromEntries(fields.map(field => [field.fieldId, decode(field, row[field.sqlColumn])])) };
}
globalThis.operations = Object.fromEntries(definition.operations.map(operation => [operation.name, (ctx, input) => {
  if (ctx.caller.kind !== 'owner' && ctx.caller.kind !== 'automation' && operation.access !== 'link' && !(operation.kind === 'read' && operation.access === 'helper' && (ctx.caller.kind === 'link' || ctx.caller.kind === 'named') && ctx.caller.approvedRead === operation.operationId) && !(operation.access === 'helper' && ctx.caller.kind === 'named' && ctx.caller.helper === true)) ctx.refuse('forbidden', 'You do not have access to this operation.');
  if (!object(input)) invalid(ctx);
  const table = definition.tables.find(table => table.tableId === operation.tableId);
  const primary = table.fields.find(field => field.sqlColumn === table.primaryKey);
  const fields = table.fields.filter(field => operation.fieldIds.includes(field.fieldId));
  const name = q(table.sqlName), pk = q(table.primaryKey);
  if (operation.kind === 'read') {
    if (Object.keys(input).some(key => !['limit','after','search','filters','sort','range','group','groupBy','groupAfter'].includes(key))) invalid(ctx);
    const limit = input.limit === undefined ? 50 : input.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid(ctx);
    let sortField = primary, direction = 'asc';
    if (input.sort !== undefined) {
      if (!object(input.sort) || Object.keys(input.sort).some(key => !['fieldId','direction'].includes(key))) invalid(ctx);
      sortField = fields.find(field => field.fieldId === input.sort.fieldId);
      direction = input.sort.direction;
      if (!sortField || !['asc','desc'].includes(direction) || ['attachment','multi-select'].includes(sortField.type) || sortField.relation?.many) invalid(ctx);
    }
    const column = q(sortField.sqlColumn), terms = [], params = [], compare = direction === 'asc' ? '>' : '<';
    if (input.after !== undefined && input.after !== null) {
      const cursor = input.after;
      if (!object(cursor) || Object.keys(cursor).some(key => !['id','value'].includes(key)) || !own(cursor,'value') || !valid(sortField,cursor.value)) invalid(ctx);
      const id = recordId(ctx, primary, cursor.id), value = encode(sortField,cursor.value);
      if (value === null) { terms.push('(' + column + ' IS NOT NULL OR (' + column + ' IS NULL AND ' + pk + compare + '?))'); params.push(id); }
      else { terms.push('(' + column + compare + '? OR (' + column + ' = ? AND ' + pk + compare + '?))'); params.push(value,value,id); }
    }
    if (input.search !== undefined) {
      if (typeof input.search !== 'string' || input.search.length > 200) invalid(ctx);
      const searchable = fields.filter(field => ['text','url','select'].includes(field.type));
      if (!searchable.length) terms.push('0');
      else { params.push(input.search); terms.push('(' + searchable.map(field => 'instr(lower(' + q(field.sqlColumn) + '),lower(?' + params.length + ')) > 0').join(' OR ') + ')'); }
    }
    if (input.filters !== undefined) {
      if (!Array.isArray(input.filters) || input.filters.length > 20) invalid(ctx);
      for (const filter of input.filters) {
        if (!object(filter) || Object.keys(filter).some(key => !['fieldId','value'].includes(key))) invalid(ctx);
        const field = fields.find(field => field.fieldId === filter.fieldId);
        if (!field || !valid(field,filter.value)) invalid(ctx);
        terms.push(q(field.sqlColumn) + ' IS ?'); params.push(encode(field,filter.value));
      }
    }
    if (input.group !== undefined) {
      const group = input.group, field = object(group) && fields.find(field => field.fieldId === group.fieldId);
      if (!field || Object.keys(group).some(key => !['fieldId','value'].includes(key)) || !valid(field,group.value)) invalid(ctx);
      terms.push(q(field.sqlColumn) + ' IS ?'); params.push(encode(field,group.value));
    }
    if (input.range !== undefined) {
      const range = input.range, field = object(range) && fields.find(field => field.fieldId === range.fieldId);
      if (!field || field.type !== 'date' || Object.keys(range).some(key => !['fieldId','start','end'].includes(key)) || typeof range.start !== 'string' || typeof range.end !== 'string' || !valid(field,range.start) || !valid(field,range.end) || range.start >= range.end) invalid(ctx);
      terms.push(q(field.sqlColumn) + ' >= ? AND ' + q(field.sqlColumn) + ' < ?'); params.push(range.start,range.end);
    }
    if (input.groupBy !== undefined) {
      const field = fields.find(field => field.fieldId === input.groupBy);
      if (!field || ['attachment','multi-select'].includes(field.type) || field.relation?.many || input.after !== undefined || input.sort !== undefined || limit > 8) invalid(ctx);
      const group = q(field.sqlColumn);
      if (input.groupAfter !== undefined) {
        const cursor = input.groupAfter;
        if (!object(cursor) || Object.keys(cursor).length !== 1 || !own(cursor,'value') || !valid(field,cursor.value)) invalid(ctx);
        if (cursor.value === null) terms.push(group + ' IS NOT NULL');
        else { terms.push(group + ' > ?'); params.push(encode(field,cursor.value)); }
      }
      params.push(limit + 1);
      const rows = ctx.db.query('SELECT DISTINCT ' + group + ' AS value FROM ' + name + (terms.length ? ' WHERE ' + terms.join(' AND ') : '') + ' ORDER BY ' + group + ' ASC NULLS FIRST LIMIT ?',params);
      const more = rows.length > limit; if (more) rows.pop();
      return { groupBy: field.fieldId, groups: rows.map(row => decode(field,row.value)), nextGroupCursor: more ? {value:decode(field,rows[rows.length-1].value)} : null };
    }
    if (input.groupAfter !== undefined) invalid(ctx);
    const selected = [...new Set([table.primaryKey,'_record_version',sortField.sqlColumn,...fields.map(field => field.sqlColumn)])].map(q).join(',');
    params.push(limit + 1);
    const rows = ctx.db.query('SELECT ' + selected + ' FROM ' + name + (terms.length ? ' WHERE ' + terms.join(' AND ') : '') + ' ORDER BY ' + column + ' ' + direction + ' NULLS FIRST,' + pk + ' ' + direction + ' LIMIT ?',params);
    const more = rows.length > limit; if (more) rows.pop();
    const last = rows[rows.length - 1];
    return {rows:rows.map(row => projected(table,fields,row)),nextCursor:more ? {id:last[table.primaryKey],value:decode(sortField,last[sortField.sqlColumn])} : null,...(input.range ? {range:input.range} : {}),...(input.group ? {group:input.group} : {})};
  }
  if (operation.kind === 'create') {
    if (Object.keys(input).some(key => key !== 'values')) invalid(ctx);
    const supplied = values(ctx,table,operation,input.values);
    let id = supplied.find(entry => entry.field.sqlColumn === table.primaryKey)?.value;
    if (id === undefined) { if (primary.type !== 'text') invalid(ctx); id = ctx.requestId; supplied.push({field:primary,value:id}); }
    recordId(ctx,primary,id);
    for (const field of table.fields) if (field.required && !own(field,'default') && !supplied.some(entry => entry.field.fieldId === field.fieldId)) invalid(ctx);
    write(ctx,'INSERT INTO ' + name + ' (' + supplied.map(entry => q(entry.field.sqlColumn)).join(',') + ') VALUES (' + supplied.map(() => '?').join(',') + ')',supplied.map(entry => entry.value));
    return {id,version:1};
  }
  if (Object.keys(input).some(key => !['id','expectedVersion',...(operation.kind === 'edit' ? ['values'] : [])].includes(key))) invalid(ctx);
  const id = recordId(ctx,primary,input.id);
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || input.expectedVersion >= Number.MAX_SAFE_INTEGER) invalid(ctx);
  const current = ctx.db.query('SELECT ' + [...new Set([table.primaryKey,'_record_version',...fields.map(field => field.sqlColumn)])].map(q).join(',') + ' FROM ' + name + ' WHERE ' + pk + '=?',[id])[0];
  if (!current) ctx.refuse('not_found','This record no longer exists. Refresh the table.');
  if (current._record_version !== input.expectedVersion) ctx.refuse('stale_record','This record changed. Refresh the table before editing it.');
  if (operation.kind === 'delete') {
    write(ctx,'DELETE FROM ' + name + ' WHERE ' + pk + '=? AND "_record_version"=?',[id,input.expectedVersion]);
    return {id,version:input.expectedVersion,deleted:true};
  }
  const supplied = values(ctx,table,operation,input.values);
  if (!supplied.length) invalid(ctx);
  write(ctx,'UPDATE ' + name + ' SET ' + supplied.map(entry => q(entry.field.sqlColumn) + '=?').join(',') + ',"_record_version"="_record_version"+1 WHERE ' + pk + '=? AND "_record_version"=' + input.expectedVersion,[...supplied.map(entry => entry.value),id]);
  return {id,version:input.expectedVersion+1,priorValues:Object.fromEntries(supplied.map(entry => [entry.field.fieldId,decode(entry.field,current[entry.field.sqlColumn])]))};
}]));
`;
