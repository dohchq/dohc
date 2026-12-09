import type { AccessAnswer } from "@dohc/workspace-contracts/access";

export type AccessSummary = { label: string; tone: "neutral" | "warn" | "muted" };

// About's "Only you": a fresh, complete listing of the owner's own shares
// with no row and no further page. Nothing less claims it.
export function listsOnlyOwner(answer: AccessAnswer): boolean {
  const kind = answer.coverage.kind;
  return (
    (kind === "granted" || kind === "collection") &&
    answer.freshness === "fresh" &&
    answer.coverage.complete &&
    answer.nextCursor === null &&
    answer.rows.length === 0
  );
}

const UNKNOWN: AccessSummary = { label: "Access unknown", tone: "muted" };
const can = (access: string) =>
  access === "edit" || access === "read-write" ? "edit" : access === "comment" ? "comment" : "view";

// A page's Access in a few words, under the rules About's Access section
// keeps: an answer that covers nothing, or is not current, claims nothing.
export function summarizePageAccess(
  answer: AccessAnswer,
  opts: { online: boolean; signedIn: boolean; receivedShare?: boolean },
): AccessSummary {
  const kind = answer.coverage.kind;
  const isReceived =
    opts.receivedShare || kind === "received-own-grant" || kind === "received-account";
  if (kind === "unavailable" || answer.freshness === "unknown") return UNKNOWN;
  if (isReceived) {
    const own = answer.rows.filter((row) => row.kind === "share" && row.via === "received");
    const active = own.find((row) => row.kind === "share" && row.status === "active");
    if (active?.kind === "share" && active.access !== null) {
      return answer.freshness === "fresh"
        ? { label: `You can ${can(active.access)}`, tone: "neutral" }
        : { label: "May be out of date", tone: "warn" };
    }
    return own.some((row) => row.kind === "share" && row.status !== "damaged")
      ? { label: "Access ended", tone: "muted" }
      : UNKNOWN;
  }
  if (answer.freshness !== "fresh") return { label: "May be out of date", tone: "warn" };
  if (!opts.online || !opts.signedIn || !answer.coverage.complete) return UNKNOWN;
  if (listsOnlyOwner(answer)) return { label: "Only you", tone: "neutral" };
  // Ended and damaged grants stay listed, but give no one access.
  const active = answer.rows.filter((row) => row.kind === "collection" || row.status === "active");
  if (active.length === 0)
    return answer.nextCursor ? UNKNOWN : { label: "No one else", tone: "muted" };
  if (answer.nextCursor) return { label: `${active.length}+ have access`, tone: "neutral" };
  const links = active.filter((row) => row.kind === "share" && row.via === "link");
  const people = active.length - links.length;
  const link = links[0];
  if (people === 0 && links.length === 1 && link?.kind === "share" && link.access !== null)
    return { label: `Anyone with the link can ${can(link.access)}`, tone: "neutral" };
  const parts = [
    people > 0 ? `${people} ${people === 1 ? "person" : "people"}` : "",
    links.length > 0 ? `${links.length} ${links.length === 1 ? "link" : "links"}` : "",
  ];
  return { label: parts.filter(Boolean).join(", "), tone: "neutral" };
}
