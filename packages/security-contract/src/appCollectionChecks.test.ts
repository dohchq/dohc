import { describe, expect, it } from "vitest";
import {
  parseAppCollectionCapability,
  APP_COLLECTION_CURSOR_BYTES,
  APP_COLLECTION_FIELDS_BYTES,
  APP_COLLECTION_PAGE_BYTES,
  APP_COLLECTION_SERVER_FIELDS,
  type AppCollectionCapability,
} from "./appCollection";
import {
  exposesAppCollectionSubmittedFields,
  isAppCollectionPageRequest,
  isAppCollectionRecordPath,
  narrowsAppCollectionCapability,
  pageAppCollectionRecords,
  projectAppCollectionRecord,
  validateAppCollectionCreateFields,
  validateAppCollectionSchema,
} from "./appCollectionChecks";
import { parseCollectionSchema } from "@dohc/workspace-contracts/collection-values";

const capability: AppCollectionCapability = {
  kind: "collection-create",
  collectionPath: "responses",
  schemaSha256: "a".repeat(64),
  allowedFields: ["name", "count", "tags"],
  requiredFields: ["name"],
  readFields: ["name", "count", "tags"],
};
const schemaText =
  "fields:\n  name:\n    type: text\n  count:\n    type: number\n  tags:\n    type: multi-select\n    options: [Tokyo, Manila]\n  secret:\n    type: text\n";
const schema = parseCollectionSchema(schemaText).schema;
const encode = (text: string) => new TextEncoder().encode(text);
const document = (fields: unknown, body = "") =>
  encode(`---\n${JSON.stringify(fields)}\n---\n${body}`);
const record = (path: string, name: string) => ({ path, recordId: null, fields: { name } });

describe("approval checks", () => {
  it.each([
    { collectionPath: "other" },
    { schemaSha256: "b".repeat(64) },
    { allowedFields: ["secret"] },
    { readFields: ["secret"] },
    { requiredFields: [] },
  ])("refuses authority expansion %j", (patch) => {
    expect(narrowsAppCollectionCapability(capability, { ...capability, ...patch })).toBe(false);
  });
  it("keeps shared-file disclosure separate from narrowing", () => {
    const narrowed = { ...capability, readFields: ["name"] };
    expect(narrowsAppCollectionCapability(capability, narrowed)).toBe(true);
    expect(exposesAppCollectionSubmittedFields(narrowed)).toBe(false);
    expect(exposesAppCollectionSubmittedFields(capability)).toBe(true);
  });
  it("rejects every reserved field in every capability field set", () => {
    for (const name of [...APP_COLLECTION_SERVER_FIELDS, "ID", "__proto__", "constructor"]) {
      for (const key of ["allowedFields", "requiredFields", "readFields"]) {
        expect(() => parseAppCollectionCapability({ ...capability, [key]: [name] }), name).toThrow(
          "Invalid collection fields.",
        );
      }
    }
  });
});

describe("schema checks", () => {
  it("accepts the declared schema and checks both write and read fields", () => {
    expect(validateAppCollectionSchema(schemaText, capability, "sync service")).toEqual({
      ok: true,
      value: schema,
    });
    for (const key of ["allowedFields", "readFields"]) {
      expect(
        validateAppCollectionSchema(
          schemaText,
          { ...capability, [key]: ["missing"] },
          "sync service",
        ),
      ).toEqual({ ok: false, message: "Collection schema does not match approval." });
    }
  });
});

describe("create fields", () => {
  it("rejects a response that is no record or has too many fields", () => {
    for (const value of [
      null,
      [],
      Object.fromEntries(Array.from({ length: 33 }, (_, i) => [String(i), null])),
    ])
      expect(validateAppCollectionCreateFields(value, capability, schema)).toEqual({
        ok: false,
        message: "Invalid collection response.",
      });
  });
  it("rejects unapproved, reserved and mistyped fields", () => {
    for (const fields of [
      { id: 1 },
      { idempotency_key: 1 },
      { secret: 1 },
      { count: NaN },
      { count: Infinity },
      { count: "1" },
      { tags: ["Tokyo", 1] },
      { tags: [["Tokyo"]] },
    ])
      expect(
        validateAppCollectionCreateFields({ name: "Sam", ...fields }, capability, schema).ok,
        JSON.stringify(fields),
      ).toBe(false);
  });
  it("counts UTF-8 JSON bytes at and above the field cap", () => {
    const overhead = encode(JSON.stringify({ name: "" })).byteLength;
    const name =
      "é".repeat(Math.floor((APP_COLLECTION_FIELDS_BYTES - overhead) / 2)) +
      "x".repeat((APP_COLLECTION_FIELDS_BYTES - overhead) % 2);
    expect(encode(JSON.stringify({ name }))).toHaveLength(APP_COLLECTION_FIELDS_BYTES);
    expect(validateAppCollectionCreateFields({ name }, capability, schema).ok).toBe(true);
    expect(validateAppCollectionCreateFields({ name: name + "x" }, capability, schema)).toEqual({
      ok: false,
      message: "Collection response is too large.",
    });
  });
});

describe("page requests and read paths", () => {
  it("checks page limits and cursor bytes without adding HTTP path validation", () => {
    for (const limit of [1, 100]) expect(isAppCollectionPageRequest(limit, undefined)).toBe(true);
    for (const limit of [0, 101, 1.5, NaN, "1"])
      expect(isAppCollectionPageRequest(limit, undefined)).toBe(false);
    expect(isAppCollectionPageRequest(1, "é".repeat(APP_COLLECTION_CURSOR_BYTES / 2))).toBe(true);
    expect(isAppCollectionPageRequest(1, "é".repeat(APP_COLLECTION_CURSOR_BYTES / 2) + "x")).toBe(
      false,
    );
    expect(isAppCollectionPageRequest(1, null)).toBe(false);
    expect(isAppCollectionPageRequest(1, "")).toBe(true);
  });
  it("accepts direct Markdown children and bounds UTF-8 path bytes", () => {
    const prefix = "responses/";
    const atCap =
      prefix + "é".repeat((APP_COLLECTION_CURSOR_BYTES - prefix.length - 3) / 2) + "x.md";
    for (const path of [
      "responses/a.md",
      "responses/a.MD",
      "responses/.md",
      "responses/\ue000.md",
      "responses/😀.md",
      atCap,
    ]) {
      expect(isAppCollectionRecordPath("responses", path), path).toBe(true);
    }
    for (const path of [
      "responses/nested/a.md",
      "responses/a.txt",
      "responses2/a.md",
      "responses/a.md\n",
      atCap.slice(0, -3) + "x.md",
    ]) {
      expect(isAppCollectionRecordPath("responses", path), path).toBe(false);
    }
    expect(encode(atCap)).toHaveLength(APP_COLLECTION_CURSOR_BYTES);
  });
  it.each(["responses/sub\\a.md"])("refuses unnormalized raw path %j", (path) => {
    expect(isAppCollectionRecordPath("responses", path)).toBe(false);
  });
});

describe("read projection", () => {
  it("projects only approved fields in approval order and preserves the record ID", () => {
    const id = "rec_" + "a".repeat(26);
    expect(
      projectAppCollectionRecord(
        "responses/a.md",
        document({ id, name: "Sam", count: 2, secret: "private", created_by: "owner" }),
        capability,
        schema,
      ),
    ).toEqual({ path: "responses/a.md", recordId: id, fields: { name: "Sam", count: 2 } });
    expect(
      projectAppCollectionRecord(
        "responses/a.md",
        document({ id: "invalid", name: "Sam" }),
        capability,
        schema,
      )?.recordId,
    ).toBeNull();
  });
});

describe("paging already ordered rows", () => {
  const row = (path: string, name: string) => ({ path, record: record(path, name) });
  it("returns the previous scanned cursor on overflow without consuming later rows", () => {
    function* rows() {
      yield row("a", "x".repeat(APP_COLLECTION_PAGE_BYTES / 2));
      yield { path: "b", record: null };
      yield row("c", "x".repeat(APP_COLLECTION_PAGE_BYTES / 2));
      throw new Error("must not inspect rows after overflow");
    }
    const page = pageAppCollectionRecords(rows(), false);
    expect(page.records).toHaveLength(1);
    expect(page.nextPath).toBe("b");
  });
});
