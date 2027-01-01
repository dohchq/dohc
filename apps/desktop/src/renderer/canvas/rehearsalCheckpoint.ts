import { newCanvas, type Card, type WorkCard } from "@dohc/workspace-contracts/canvas";
import type { Round } from "./nextRound";
import type { Piece } from "./rehearsal";
import { rehearsalKey, type Rehearsal } from "./rehearsalLink";

export function placement(
  { bounds, z, sticky }: WorkCard,
  reference: string,
  view?: WorkCard["view"],
): Card {
  return { id: crypto.randomUUID(), reference, bounds, z, sticky, ...(view && { view }) };
}

function storageError(units: number, cause: unknown) {
  let usage = "";
  const quota =
    cause && typeof cause === "object" && "quota" in cause && typeof cause.quota === "number"
      ? ` The device reports a limit of ${cause.quota} bytes.`
      : "";
  try {
    let used = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      used += key.length + (localStorage.getItem(key)?.length ?? 0);
    }
    usage = ` Local storage currently uses ${used} UTF-16 units.`;
  } catch {
    // Access itself may be disabled.
  }
  return Error(
    `Can’t reserve ${units} UTF-16 units on this device for draft recovery.` +
      usage +
      quota +
      " Check local storage or select fewer widgets.",
    { cause },
  );
}

export function planRehearsalStorage(
  workspaceId: string,
  origin: string,
  title: string,
  chosen: Piece[],
) {
  // CanvasShell saves { plan, remaining } while copying and just plan at
  // completion. Budget for the wrapper even with every card present. UUIDs
  // and work references have fixed widths. Never persist placeholder cards.
  const plan = newCanvas(title);
  const pairs = chosen.map(({ item, digest, material }) => {
    // Remapped field UUIDs occupy exactly as much room as the originals.
    for (const card of item.cards) plan.cards.push(placement(card, item.key, card.view));
    const rowCount = material.kind === "list" ? material.sheet.rows.length : undefined;
    return { from: item.key, to: item.key, base: digest, rowCount };
  });
  const pendingKey = "dohc:canvas:" + workspaceId + ":pending";
  const peak =
    JSON.stringify({ plan, remaining: chosen.length }).length +
    JSON.stringify({ origin, pairs }).length;
  // Probe before createCanvas makes even a folder or an empty marker.
  const probe = rehearsalKey(workspaceId, plan.id);
  const units = peak + pendingKey.length + probe.length;
  try {
    localStorage.setItem(probe, " ".repeat(units - probe.length));
    localStorage.removeItem(probe);
  } catch (cause) {
    throw storageError(units, cause);
  }

  return (draftId: string, checkpoint: Parameters<Round["prepare"]>[1]) => {
    const key = rehearsalKey(workspaceId, draftId);
    const book: Rehearsal = { origin, pairs: [] };
    let reserved = false;
    function release() {
      if (!reserved) return;
      try {
        localStorage.setItem(key, JSON.stringify(book));
        reserved = false;
      } catch {
        // Preserve the first failure. The last padded bookmark is valid JSON.
      }
    }
    function remember(cards: Card[], remaining: number, pair?: Rehearsal["pairs"][number]) {
      // The live plan and its durable checkpoint take precedence over
      // comparison. A retry only rewrites the same plan, never a second copy.
      try {
        try {
          checkpoint(cards, remaining);
        } catch (cause) {
          if (!reserved) throw cause;
          release();
          checkpoint(cards, remaining);
        }
        if (pair) book.pairs.push(pair);
        // Hold space for future checkpoints as trailing JSON whitespace.
        // A restart at any point sees only the already confirmed pairs.
        const pending = localStorage.getItem(pendingKey)?.length ?? 0;
        const size = remaining ? peak - pending : 0;
        localStorage.setItem(key, JSON.stringify(book).padEnd(size));
        reserved = remaining > 0;
      } catch (cause) {
        throw storageError(units, cause);
      }
    }
    return { remember, release };
  };
}
