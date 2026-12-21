import { readStoredRoster } from "@dohc/automation-executor/roster-listing";
import type { RegistryEntry } from "./registryStore";
import type { RoomWorkspace } from "./room";

type Row = Pick<RegistryEntry, "remote" | "pausedRemote" | "shareView" | "sharedChannels"> & {
  shareRoster?: unknown;
};

// A home as its Rooms are checked, for tests: its saved roster, as if just listed.
export function testRoomHome(row: Row | null): RoomWorkspace | null {
  if (!row) return null;
  const { shareRoster, ...home } = row;
  const listing = shareRoster === undefined ? null : readStoredRoster(shareRoster);
  return {
    ...home,
    roster: listing && {
      listing,
      checkedAtMs: 1,
      freshness: listing.grants === null ? "unknown" : "fresh",
    },
  };
}
