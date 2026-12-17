import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function accountUser(value: unknown): { id: string; name: string } | null {
  if (!record(value) || Object.keys(value).join() !== "user") throw Error("Invalid account");
  if (value.user === null) return null;
  if (
    !record(value.user) ||
    Object.keys(value.user).sort().join() !== "id,name" ||
    typeof value.user.name !== "string"
  )
    throw Error("Invalid account");
  return { id: parseLiveUpdateIdentifier(value.user.id), name: value.user.name };
}
