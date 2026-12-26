/// <reference types="node" />

import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { validateUserWritePath } from "@dohc/workspace-core/paths";

import { exactRecord, parseLiveUpdateIdentifier } from "./liveFields.js";
export { LIVE_UPDATE_IDENTIFIER_MAX_BYTES as LIVE_OBJECT_BINDING_IDENTIFIER_MAX_BYTES } from "./liveFields.js";
export const LIVE_OBJECT_BINDING_PATH_MAX_BYTES = 1_024;
export const LIVE_OBJECT_BINDING_SELECTOR_PATH_MAX_COUNT = 100;

export const LIVE_OBJECT_BINDING_FIELDS = Object.freeze([
  "workspaceId",
  "mainVersionId",
  "objectId",
  "lineageClaimId",
  "currentPath",
  "selectorPaths",
  "restoreFenceGeneration",
] as const);

export interface LiveObjectBinding {
  readonly workspaceId: string;
  readonly mainVersionId: string;
  readonly objectId: string;
  readonly lineageClaimId: string;
  readonly currentPath: string;
  readonly selectorPaths: readonly string[];
  readonly restoreFenceGeneration: number;
}

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function hasAsciiControlByte(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function normalizedPath(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string.`);
  }
  if (/[\ud800-\udfff]/u.test(value)) {
    throw new TypeError(`${field} is not a tracked workspace path.`);
  }
  const validated = validateUserWritePath(value);
  if (!validated.ok) {
    throw new TypeError(`${field} is not a tracked workspace path.`);
  }
  const normalized = validated.normalized;
  if (
    normalized.length === 0 ||
    utf8Bytes(normalized).byteLength > LIVE_OBJECT_BINDING_PATH_MAX_BYTES ||
    hasAsciiControlByte(normalized) ||
    classifyEngineFilePath(normalized).kind !== "tracked"
  ) {
    throw new TypeError(`${field} is not a tracked workspace path.`);
  }
  return normalized;
}

function compareUtf8(left: string, right: string): number {
  const leftBytes = utf8Bytes(left);
  const rightBytes = utf8Bytes(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

export function parseLiveObjectBinding(value: unknown): LiveObjectBinding {
  const candidate = exactRecord(value, "LiveObjectBinding", LIVE_OBJECT_BINDING_FIELDS);
  const rawSelectorPaths = candidate.selectorPaths;
  if (
    !Array.isArray(rawSelectorPaths) ||
    rawSelectorPaths.length === 0 ||
    rawSelectorPaths.length > LIVE_OBJECT_BINDING_SELECTOR_PATH_MAX_COUNT
  ) {
    throw new TypeError("selectorPaths must contain from 1 through 100 paths.");
  }
  for (let index = 0; index < rawSelectorPaths.length; index += 1) {
    if (!Object.hasOwn(rawSelectorPaths, index)) {
      throw new TypeError("selectorPaths must contain from 1 through 100 paths.");
    }
  }

  const selectorPaths = [
    ...new Set(Array.from(rawSelectorPaths, (path) => normalizedPath(path, "selectorPaths"))),
  ].sort(compareUtf8);

  const restoreFenceGeneration = candidate.restoreFenceGeneration;
  if (
    typeof restoreFenceGeneration !== "number" ||
    !Number.isSafeInteger(restoreFenceGeneration) ||
    restoreFenceGeneration < 0
  ) {
    throw new TypeError("restoreFenceGeneration must be a non-negative safe integer.");
  }

  return {
    workspaceId: parseLiveUpdateIdentifier(candidate.workspaceId, "workspaceId"),
    mainVersionId: parseLiveUpdateIdentifier(candidate.mainVersionId, "mainVersionId"),
    objectId: parseLiveUpdateIdentifier(candidate.objectId, "objectId"),
    lineageClaimId: parseLiveUpdateIdentifier(candidate.lineageClaimId, "lineageClaimId"),
    currentPath: normalizedPath(candidate.currentPath, "currentPath"),
    selectorPaths,
    restoreFenceGeneration,
  };
}
