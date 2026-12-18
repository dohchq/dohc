import { expect, it } from "vitest";
import {
  inputProblem,
  isGeneratedRecordIdField,
  type TransactionalField,
} from "./transactionalCollectionModel";

it("hides only fields explicitly marked as generated record identities", () => {
  const field: TransactionalField = {
    fieldId: "primary",
    name: "Renamed identity",
    type: "text",
    required: true,
    unique: true,
    generated: "record-id",
  };
  expect(isGeneratedRecordIdField(field)).toBe(true);
  const { generated: _, ...userField } = field;
  expect(isGeneratedRecordIdField(userField)).toBe(false);
  expect(isGeneratedRecordIdField({ ...userField, name: "Record ID" })).toBe(false);
});

it("checks a web address by the rule the Collection's save uses, and no stricter", () => {
  const field: TransactionalField = {
    fieldId: "site",
    name: "Site",
    type: "url",
    required: false,
    unique: false,
  };
  expect(inputProblem(field, "https:dohc.dev")).toBe("Enter a web address.");
  expect(inputProblem(field, "https://dohc.dev/a b")).toBe("Enter a web address.");
  expect(inputProblem(field, "https://dohc.dev/notes")).toBeNull();
  // The save accepts a port its browser parse would refuse, so the table does too.
  expect(inputProblem(field, "https://dohc.dev:99999")).toBeNull();
});
