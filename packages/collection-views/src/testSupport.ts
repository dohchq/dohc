import { beforeEach, afterEach } from "vitest";
import { act, cleanup } from "@testing-library/react";
import type {
  CollectionIndexedValue,
  CollectionQueryResult,
  CollectionRecord,
  CollectionRecordGroup,
  CollectionSchema,
  CollectionSummary,
  CollectionValue,
} from "@dohc/workspace-contracts";
import type { TableCellStatus, TableCellStatuses } from "./table/TableView";

/** One field of every v1 type, for tests. */
export const V1_FIELDS: CollectionSchema["fields"] = [
  { name: "title", type: "text" },
  { name: "estimate", type: "number" },
  { name: "done", type: "checkbox" },
  { name: "due", type: "date" },
  { name: "status", type: "select", options: ["todo", "doing", "shipped"] },
  { name: "tags", type: "multi-select", options: ["alpha", "beta", "gamma"] },
  { name: "owner", type: "person" },
  { name: "blocks", type: "relation", collection: "tasks", many: true },
  { name: "link", type: "url" },
];

export function makeSchema(fields: CollectionSchema["fields"] = V1_FIELDS): CollectionSchema {
  return { name: "Tasks", description: null, fields, views: [] };
}

export function indexedValue(
  field: string,
  value: CollectionValue,
  extra?: Partial<CollectionIndexedValue>,
): CollectionIndexedValue {
  return {
    field,
    value,
    validation: { status: "valid" },
    resolvedRelations: [],
    ...extra,
  };
}

export function makeGroup(
  value: CollectionValue,
  records: CollectionRecord[],
): CollectionRecordGroup {
  return { value, records };
}

export function makeRecord(id: string, values: CollectionIndexedValue[] = []): CollectionRecord {
  return { id, path: `tasks/${id}.md`, conflicted: false, values };
}

export function makeSummary(): CollectionSummary {
  return { path: "tasks", objectId: "collection-tasks", status: "valid", reasons: [] };
}

export function makeQueryResult(
  records: CollectionRecord[],
  extra?: Partial<CollectionQueryResult>,
): CollectionQueryResult {
  return {
    collection: makeSummary(),
    records,
    groups: null,
    nextCursor: null,
    ...extra,
  };
}

/** Cell statuses keyed `recordId:field`; `set` replaces them all and draws the subscribers. */
export function statusStore(initial: Record<string, TableCellStatus> = {}) {
  let statuses = new Map(Object.entries(initial));
  const listeners = new Set<() => void>();
  const store: TableCellStatuses = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: (recordId, field) => statuses.get(`${recordId}:${field}`),
  };
  const set = (next: Record<string, TableCellStatus>) =>
    act(() => {
      statuses = new Map(Object.entries(next));
      for (const listener of listeners) listener();
    });
  return { store, set };
}

let recorded: Element[] = [];

/**
 * Collects what shakes, as jsdom has no animations. A shake runs on until the next call, so an element
 * can shake only once in each.
 */
export function recordShakes(): Element[] {
  const shaken: Element[] = [];
  recorded = shaken;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    if (frames.some((frame) => frame.translate === "-3px")) shaken.push(this);
    return {
      get playState() {
        return recorded === shaken ? "running" : "finished";
      },
      cancel() {},
      finished: Promise.resolve(),
    } as never;
  } as never;
  return shaken;
}

// Give the virtualizer a viewport in jsdom and restore it after unmounting.
export function virtualViewport() {
  const prototype = HTMLElement.prototype;
  const descriptors = ["offsetHeight", "offsetWidth"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(prototype, name)] as const,
  );
  beforeEach(() => {
    Object.defineProperty(prototype, "offsetHeight", { configurable: true, value: 600 });
    Object.defineProperty(prototype, "offsetWidth", { configurable: true, value: 900 });
  });
  afterEach(() => {
    cleanup();
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(prototype, name, descriptor);
      else Reflect.deleteProperty(prototype, name);
    }
  });
}
