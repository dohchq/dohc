import type {
  TransactionalDatasetDescription,
  TransactionalInvoke,
} from "../../desktop/src/renderer/TransactionalCollectionPage";
import {
  initialValue,
  inputProblem,
  isGeneratedRecordIdField,
  type TransactionalField,
} from "../../desktop/src/renderer/transactionalCollectionModel";

type AppBackendJson = TransactionalInvoke["input"];
type DatasetOperation = TransactionalDatasetDescription["operations"][number];

const id = (n: number) => `0d0c0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const PEOPLE = ["You", "Sam", "Priya", "Jonas", "Mei"];

type FieldSpec = Omit<TransactionalField, "fieldId" | "unique" | "required"> & {
  required?: boolean;
};

export type DemoCollection = {
  path: string;
  tableId: string;
  description: TransactionalDatasetDescription;
  seed: readonly DemoRecord[];
};

/**
 * A Collection with the four operations dohc generates for a table. Ids are
 * fixed by its number, so an app's source can name its fields.
 */
function demoCollection(
  n: number,
  name: string,
  path: string,
  specs: readonly FieldSpec[],
  rows: ReadonlyArray<Record<string, AppBackendJson>>,
): DemoCollection {
  const base = n * 1000;
  const tableId = id(base + 2);
  const recordId = id(base + 10);
  const fieldList: TransactionalField[] = specs.map((spec, index) => ({
    unique: false,
    required: false,
    ...spec,
    fieldId: id(base + 11 + index),
  }));
  const writable = fieldList.map((field) => field.fieldId);
  const operation = (
    offset: number,
    kind: DatasetOperation["kind"],
    label: string,
  ): DatasetOperation => ({
    operationId: id(base + 20 + offset),
    name: kind === "read" ? "list" : kind,
    label,
    kind,
    access: "owner" as const,
    readOnly: kind === "read",
    ...(kind === "edit" ? { reversible: true as const } : {}),
    tableId,
    fieldIds: kind === "read" ? [recordId, ...writable] : kind === "delete" ? [] : writable,
  });
  const byName = new Map(fieldList.map((field) => [field.name, field.fieldId]));
  return {
    path,
    tableId,
    description: {
      datasetId: id(base + 1),
      name,
      revision: 1,
      revisionSha256: String(n).repeat(64).slice(0, 64),
      tables: [
        {
          tableId,
          name,
          primaryKeyFieldId: recordId,
          fields: [
            {
              fieldId: recordId,
              name: "Record ID",
              type: "text",
              required: true,
              unique: true,
              generated: "record-id",
            },
            ...fieldList,
          ],
        },
      ],
      operations: [
        operation(0, "read", "Read"),
        operation(1, "create", "Create"),
        operation(2, "edit", "Edit"),
        operation(3, "delete", "Delete"),
      ],
    },
    seed: rows.map((row, index) => {
      const key = id(base + 101 + index);
      const values: Record<string, AppBackendJson> = { [recordId]: key };
      for (const field of fieldList) values[field.fieldId] = initialValue(field);
      for (const [field, value] of Object.entries(row)) values[byName.get(field)!] = value;
      return { id: key, version: 1, values };
    }),
  };
}

export const GUESTS = demoCollection(
  0,
  "Guests",
  "guests/dataset.json",
  [
    { name: "Name", type: "text", required: true },
    { name: "Arrives", type: "date" },
    {
      name: "Room",
      type: "select",
      options: ["Alfama flat", "Sintra cottage", "Not booked"],
      required: true,
      default: "Not booked",
    },
    { name: "Paid", type: "checkbox", default: false },
    { name: "Note", type: "text" },
  ],
  [
    {
      Name: "You",
      Arrives: "2027-05-14",
      Room: "Alfama flat",
      Paid: true,
      Note: "Booking the flat",
    },
    {
      Name: "Sam",
      Arrives: "2027-05-14",
      Room: "Alfama flat",
      Paid: true,
      Note: "Same flight as you",
    },
    { Name: "Priya", Arrives: "2027-05-15", Room: "Sintra cottage", Note: "Lands at 9:40" },
    {
      Name: "Jonas",
      Arrives: "2027-05-15",
      Room: "Sintra cottage",
      Paid: true,
      Note: "Vegetarian",
    },
    { Name: "Mei", Arrives: "2027-05-16", Note: "Joins for the weekend" },
  ],
);

export const BOOKINGS = demoCollection(
  1,
  "Bookings",
  "bookings/dataset.json",
  [
    { name: "What", type: "text", required: true },
    { name: "Day", type: "date" },
    { name: "Cost", type: "number" },
    { name: "Booked by", type: "select", options: PEOPLE },
    {
      name: "Status",
      type: "select",
      options: ["Idea", "Booked", "Paid"],
      required: true,
      default: "Idea",
    },
  ],
  [
    {
      What: "Alfama flat, 3 nights",
      Day: "2027-05-14",
      Cost: 540,
      "Booked by": "You",
      Status: "Paid",
    },
    { What: "Dinner at Tasca do Chico", Day: "2027-05-14", "Booked by": "Sam", Status: "Booked" },
    {
      What: "Pena Palace, 10:00 entry",
      Day: "2027-05-15",
      Cost: 100,
      "Booked by": "Jonas",
      Status: "Booked",
    },
    { What: "Sintra cottage, 1 night", Day: "2027-05-15", Cost: 180, "Booked by": "Priya" },
    { What: "Quinta da Regaleira", Day: "2027-05-15", Cost: 75 },
    { What: "Sunset boat on the Tagus", Day: "2027-05-16", Cost: 90 },
  ],
);

export const EXPENSES = demoCollection(
  2,
  "Expenses",
  "expenses/dataset.json",
  [
    { name: "What", type: "text", required: true },
    { name: "Amount", type: "number", required: true },
    { name: "Paid by", type: "select", options: PEOPLE, required: true },
    { name: "Split between", type: "multi-select", options: PEOPLE },
  ],
  [
    { What: "Alfama flat deposit", Amount: 540, "Paid by": "You", "Split between": PEOPLE },
    { What: "Pena Palace tickets", Amount: 100, "Paid by": "Jonas", "Split between": PEOPLE },
    {
      What: "Groceries for the flat",
      Amount: 46,
      "Paid by": "Sam",
      "Split between": ["You", "Sam"],
    },
  ],
);

export const DEMO_COLLECTIONS: readonly DemoCollection[] = [GUESTS, BOOKINGS, EXPENSES];

export const GUESTS_DATASET_PATH = GUESTS.path;
export const GUESTS_DATASET = GUESTS.description;
export const DEMO_GUESTS = GUESTS.seed;

export type DemoRecord = {
  id: string;
  version: number;
  values: Record<string, AppBackendJson>;
};

/** A field's id in a Collection, by its name. */
export function demoFieldId(collection: DemoCollection, name: string): string {
  const field = collection.description.tables[0]!.fields.find((each) => each.name === name);
  if (!field) throw new Error(`${collection.description.name} has no ${name} field.`);
  return field.fieldId;
}

/** An operation's id in a Collection, by its kind. */
export function demoOperationId(
  collection: DemoCollection,
  kind: DatasetOperation["kind"],
): string {
  return collection.description.operations.find((each) => each.kind === kind)!.operationId;
}

function text(value: AppBackendJson | undefined): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function compare(left: AppBackendJson | undefined, right: AppBackendJson | undefined): number {
  if (typeof left === "number" && typeof right === "number") return left - right;
  if (typeof left === "boolean" && typeof right === "boolean") return Number(left) - Number(right);
  return text(left).localeCompare(text(right));
}

function matches(value: AppBackendJson | undefined, wanted: AppBackendJson): boolean {
  if (Array.isArray(wanted)) return wanted.some((one) => matches(value, one));
  if (Array.isArray(value)) return value.some((one) => one === wanted);
  return value === wanted;
}

function fields(value: AppBackendJson | undefined): Record<string, AppBackendJson> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

const same = (left: AppBackendJson | undefined, right: AppBackendJson | undefined) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

function readPage(
  records: readonly DemoRecord[],
  body: Record<string, AppBackendJson>,
  searchable: readonly string[],
): AppBackendJson {
  let rows = records;
  const search = typeof body.search === "string" ? body.search.trim().toLowerCase() : "";
  if (search) {
    rows = rows.filter((record) =>
      searchable.some((field) => text(record.values[field]).toLowerCase().includes(search)),
    );
  }
  for (const filter of Array.isArray(body.filters) ? body.filters : []) {
    const wanted = fields(filter);
    if (wanted)
      rows = rows.filter((record) =>
        matches(record.values[String(wanted.fieldId)], wanted.value ?? null),
      );
  }
  const limit = Math.min(typeof body.limit === "number" ? body.limit : 50, 50);

  const groupBy = typeof body.groupBy === "string" ? body.groupBy : null;
  if (groupBy) {
    let groups = [...new Set(rows.map((record) => JSON.stringify(record.values[groupBy] ?? null)))]
      .map((value) => JSON.parse(value) as AppBackendJson)
      .sort(compare);
    const after = fields(body.groupAfter);
    if (after) groups = groups.slice(groups.findIndex((value) => same(value, after.value)) + 1);
    const page = groups.slice(0, limit);
    return {
      groupBy,
      groups: page,
      nextGroupCursor: groups.length > limit ? { value: page.at(-1) ?? null } : null,
    };
  }

  const group = fields(body.group);
  if (group)
    rows = rows.filter((record) => same(record.values[String(group.fieldId)], group.value));
  const range = fields(body.range);
  if (range) {
    rows = rows.filter((record) => {
      const date = record.values[String(range.fieldId)];
      return typeof date === "string" && date >= String(range.start) && date < String(range.end);
    });
  }
  const sort = fields(body.sort);
  if (sort) {
    const field = String(sort.fieldId);
    const direction = sort.direction === "desc" ? -1 : 1;
    rows = [...rows].sort(
      (left, right) => compare(left.values[field], right.values[field]) * direction,
    );
  }
  const after = fields(body.after);
  if (after) rows = rows.slice(rows.findIndex((record) => record.id === after.id) + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    rows: page.map((record) => ({
      id: record.id,
      version: record.version,
      values: { ...record.values },
    })),
    nextCursor:
      rows.length > limit && last
        ? { id: last.id, value: sort ? (last.values[String(sort.fieldId)] ?? null) : last.id }
        : null,
    ...(group ? { group } : {}),
    ...(range ? { range } : {}),
  };
}

export type DemoRecordChange = {
  operation: DatasetOperation;
  before: DemoRecord | null;
  after: DemoRecord | null;
};

export type DemoOperationOutcome = {
  records: readonly DemoRecord[];
  result: AppBackendJson;
  change: DemoRecordChange | null;
};

// Blank text counts as empty, as the table's own input does.
function problem(field: TransactionalField, value: AppBackendJson): string | null {
  return inputProblem(field, typeof value === "string" && !value.trim() ? "" : value);
}

/**
 * Runs one of a Collection's generated operations over its records, the way
 * the engine does for the table and for apps. It changes nothing itself: the
 * caller saves the records it returns.
 */
export function runCollectionOperation(
  description: TransactionalDatasetDescription,
  records: readonly DemoRecord[],
  operationId: string,
  input: AppBackendJson,
): DemoOperationOutcome {
  const operation = description.operations.find((each) => each.operationId === operationId);
  const table = description.tables.find((each) => each.tableId === operation?.tableId);
  const body = fields(input);
  if (!operation || !table || !body) throw new Error("This Collection doesn't take that request.");
  const writable = table.fields.filter(
    (field) => !isGeneratedRecordIdField(field) && operation.fieldIds.includes(field.fieldId),
  );
  const take = (values: AppBackendJson | undefined) => {
    const given = fields(values) ?? {};
    const taken: Record<string, AppBackendJson> = {};
    for (const field of writable) {
      if (!Object.hasOwn(given, field.fieldId)) continue;
      const value = given[field.fieldId] ?? null;
      const wrong = problem(field, value);
      if (wrong) throw new Error(wrong);
      taken[field.fieldId] = value;
    }
    return taken;
  };
  const find = () => {
    const found = records.find((record) => record.id === body.id);
    if (!found) throw new Error("This record is no longer in this Collection.");
    if (body.expectedVersion !== found.version)
      throw new Error("Someone changed this record first. Refresh to see it.");
    return found;
  };
  switch (operation.kind) {
    case "read":
      return {
        records,
        result: readPage(
          records,
          body,
          table.fields.filter((field) => !isGeneratedRecordIdField(field)).map((f) => f.fieldId),
        ),
        change: null,
      };
    case "create": {
      const key = crypto.randomUUID();
      const values: Record<string, AppBackendJson> = Object.fromEntries(
        writable.map((field) => [field.fieldId, initialValue(field)]),
      );
      Object.assign(values, take(body.values));
      for (const field of writable) {
        const wrong = problem(field, values[field.fieldId] ?? null);
        if (wrong) throw new Error(wrong);
      }
      if (table.primaryKeyFieldId) values[table.primaryKeyFieldId] = key;
      const after = { id: key, version: 1, values };
      return {
        records: [...records, after],
        result: { id: key, version: 1 },
        change: { operation, before: null, after },
      };
    }
    case "edit": {
      const before = find();
      const changes = take(body.values);
      const priorValues = Object.fromEntries(
        Object.keys(changes).map((field) => [field, before.values[field] ?? null]),
      );
      const after = {
        id: before.id,
        version: before.version + 1,
        values: { ...before.values, ...changes },
      };
      return {
        records: records.map((each) => (each.id === before.id ? after : each)),
        result: { id: after.id, version: after.version, priorValues },
        change: { operation, before, after },
      };
    }
    case "delete": {
      const before = find();
      return {
        records: records.filter((each) => each.id !== before.id),
        result: { id: before.id },
        change: { operation, before, after: null },
      };
    }
    default:
      throw new Error("This Collection doesn't take that request.");
  }
}

export function demoCollectionAt(path: string): DemoCollection {
  const collection = DEMO_COLLECTIONS.find((each) => each.path === path);
  if (!collection) throw new Error(`No Collection is at ${path}.`);
  return collection;
}
