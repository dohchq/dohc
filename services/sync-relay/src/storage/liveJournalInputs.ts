import { types as nodeTypes } from "node:util";
import {
  parseLiveUpdateStructRange,
  type LiveUpdateStructRange,
} from "@dohc/live-session-contract/live-update-admission";

export function baselineRecord(
  value: unknown,
  fields: readonly string[],
  allowExtra = false,
): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    nodeTypes.isProxy(value) ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new TypeError("Invalid baseline record.");
  }
  if (!allowExtra) {
    const keys = Reflect.ownKeys(value);
    if (
      keys.length !== fields.length ||
      keys.some((key) => typeof key !== "string" || !fields.includes(key))
    ) {
      throw new TypeError("Invalid baseline fields.");
    }
  }
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
      throw new TypeError("Invalid baseline field.");
    result[field] = descriptor.value;
  }
  return result;
}

const baselineBytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;

const baselineByteBuffer = Object.getOwnPropertyDescriptor(baselineBytePrototype, "buffer")!.get!;

const baselineByteOffset = Object.getOwnPropertyDescriptor(
  baselineBytePrototype,
  "byteOffset",
)!.get!;

const baselineByteLength = Object.getOwnPropertyDescriptor(
  baselineBytePrototype,
  "byteLength",
)!.get!;

const baselineBufferLength = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "byteLength",
)!.get!;

const baselineBufferResizable = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "resizable",
)?.get;

export function journalBytes(value: unknown): Uint8Array {
  if (!nodeTypes.isUint8Array(value)) throw new TypeError("Invalid journal bytes.");
  const buffer = Reflect.apply(baselineByteBuffer, value, []) as ArrayBuffer;
  const offset = Reflect.apply(baselineByteOffset, value, []) as number;
  const length = Reflect.apply(baselineByteLength, value, []) as number;
  const backingLength = Reflect.apply(baselineBufferLength, buffer, []) as number;
  if (
    length < 1 ||
    length > 20_971_520 ||
    offset > backingLength ||
    length > backingLength - offset ||
    (baselineBufferResizable && Reflect.apply(baselineBufferResizable, buffer, []))
  )
    throw new TypeError("Invalid journal bytes.");
  return new Uint8Array(new Uint8Array(buffer, offset, length));
}

export function journalArray<T>(
  value: unknown,
  maximum: number,
  capture: (value: unknown) => T,
): T[] {
  if (
    !Array.isArray(value) ||
    nodeTypes.isProxy(value) ||
    Object.getPrototypeOf(value) !== Array.prototype
  )
    throw new TypeError("Invalid journal array.");
  const count = Object.getOwnPropertyDescriptor(value, "length")!.value as number;
  if (count > maximum || Reflect.ownKeys(value).length !== count + 1)
    throw new TypeError("Invalid journal array.");
  return Array.from({ length: count }, (_, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
      throw new TypeError("Invalid journal array entry.");
    return capture(descriptor.value);
  });
}

export function journalRanges(value: unknown): LiveUpdateStructRange[] {
  let previous: LiveUpdateStructRange | undefined;
  return journalArray(value, Number.MAX_SAFE_INTEGER, (row) => {
    const range = parseLiveUpdateStructRange(
      baselineRecord(row, ["clientId", "startClock", "endClock"]),
    );
    if (
      previous &&
      (previous.clientId > range.clientId ||
        (previous.clientId === range.clientId && previous.endClock >= range.startClock))
    )
      throw new TypeError("Noncanonical journal ranges.");
    previous = range;
    return range;
  });
}
