import * as Result from "effect/Result";
import * as SchemaIssue from "effect/SchemaIssue";
import type { JsonValue } from "./protocol";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

export class ProtocolShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolShapeError";
  }
}

export function mutableStruct<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.Struct(fields).mapFields(Struct.map(Schema.mutableKey));
}

export function decodeWireSchema<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: JsonValue,
  label: string,
  onExcessProperty: "error" | "ignore" = "error",
): S["Type"] {
  const decoded = Schema.decodeUnknownResult(schema, {
    onExcessProperty,
  })(value);
  if (Result.isFailure(decoded)) {
    const issue = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues[0];
    const path =
      issue?.path
        ?.map((part) => (typeof part === "number" ? `[${part}]` : `.${String(part)}`))
        .join("") ?? "";
    throw new ProtocolShapeError(`${label}${path}: ${issue?.message ?? decoded.failure.message}`);
  }
  return decoded.success;
}
