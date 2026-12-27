import type { AppBackendJson, AppBackendRefusal } from "./appBackend";
import type { DatasetContractType, DatasetOperation } from "./dataset";

/** A string as TypeScript writes it. */
export const literalText = (value: string) =>
  JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/** A member that can be left out. Every object has a `toString`, so typing one as text would refuse those without it. */
export const optionalMember = (key: string, type: string) =>
  `${literalText(key)}?: ${key in Object.prototype ? "unknown" : type}`;

/** The list type a caller can pass, `as const` or not, or the one it gets back and can change. */
export type ContractList = "ReadonlyArray" | "Array";

/** A contract as TypeScript writes it. */
export function contractText(
  type: DatasetContractType | undefined,
  list: ContractList = "Array",
): string {
  if (type === undefined) return "unknown";
  if (typeof type === "string") return type;
  if ("enum" in type)
    return type.enum
      .map((value) => (typeof value === "string" ? literalText(value) : String(value)))
      .join(" | ");
  if ("array" in type) return `${list}<${contractText(type.array, list)}>`;
  if ("nullable" in type) return `${contractText(type.nullable, list)} | null`;
  const members = Object.entries(type.object).map(([key, value]) => {
    const member = contractText(value, list);
    return type.optional?.includes(key)
      ? optionalMember(key, member)
      : `${literalText(key)}: ${member}`;
  });
  return `{ ${members.map((member) => `${member};`).join(" ")} }`;
}

/**
 * The first place a value does not fit, in words, or undefined. `closed` refuses keys the type does not name.
 * `whole` is the type as the contract writes it, with its `null`.
 */
function misfit(
  type: DatasetContractType,
  value: AppBackendJson,
  closed: boolean,
  path: string,
  whole = type,
): string | undefined {
  const wrong = () => (path ? `${literalText(path)} must be ${contractText(whole)}. ` : "");
  if (type === "unknown") return undefined;
  if (typeof type === "string") return typeof value === type ? undefined : wrong();
  if ("nullable" in type)
    return value === null ? undefined : misfit(type.nullable, value, closed, path, whole);
  if ("enum" in type) return type.enum.some((entry) => entry === value) ? undefined : wrong();
  if ("array" in type) {
    if (!Array.isArray(value)) return wrong();
    for (const [index, item] of value.entries()) {
      const problem = misfit(type.array, item, closed, `${path}[${index}]`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return wrong();
  const at = (key: string) => (path ? `${path}.${key}` : key);
  // The missing key is often the misspelled one, so the one that is there comes first.
  const extra = closed && Object.keys(value).find((key) => !Object.hasOwn(type.object, key));
  if (typeof extra === "string") return `It has no ${literalText(at(extra))}. `;
  for (const [key, member] of Object.entries(type.object)) {
    if (!Object.hasOwn(value, key)) {
      if (type.optional?.includes(key)) continue;
      return `${literalText(at(key))} is missing. `;
    }
    const problem = misfit(member, value[key]!, closed, at(key));
    if (problem !== undefined) return problem;
  }
  return undefined;
}

// The host refuses a longer refusal, measured in UTF-8.
const REFUSAL_BYTES = 1024;
function bounded(message: string): string {
  const bytes = new TextEncoder().encode(message);
  if (bytes.byteLength <= REFUSAL_BYTES) return message;
  const kept = new TextDecoder().decode(bytes.subarray(0, REFUSAL_BYTES - 8));
  return `${kept.replace(/\uFFFD$/, "")}…`;
}

/**
 * Why a checked contract refuses what an action was given or returned, or null. Only the owner is told what
 * the contract says: a visitor may not know its other keys and options.
 */
export function contractRefusal(
  operation: Pick<DatasetOperation, "name" | "label" | "contract">,
  side: "input" | "output",
  value: AppBackendJson,
  callerKind: string,
): AppBackendRefusal | null {
  const type = operation.contract?.checked ? operation.contract[side] : undefined;
  const problem = type === undefined ? undefined : misfit(type, value, side === "input", "");
  if (problem === undefined) return null;
  const { name, label } = operation;
  const allowed = contractText(type);
  if (side === "input")
    return {
      code: "invalid_input",
      message: bounded(
        callerKind === "owner"
          ? `${problem}${name} takes ${allowed}.`
          : `${label} can't take that input.`,
      ),
    };
  return {
    code: "invalid_result",
    message: bounded(
      callerKind === "owner"
        ? `${name} returned something its contract does not allow. ${problem}It must return ${allowed}.`
        : `${label} did not work. Tell the app's owner.`,
    ),
  };
}
