import type { LargeFileSync } from "../../ipc/bridgeContract";
import { formatStorage } from "../settings/CloudUsageRow";

/** Above a file that other computers don't have yet. */
export function largeFileNote(sync: LargeFileSync): string {
  switch (sync.state) {
    case "local":
      return "Only on this computer.";
    case "paused":
      return "Sync is paused. Changes stay on this computer.";
    case "unknown":
      return "Can’t check sync right now.";
    case "moving":
      if (sync.requiredCopy === "starting-copy")
        return `Syncing the copy this draft started with… ${sync.percent}%`;
      if (sync.requiredCopy === "other-version")
        return `Syncing a copy in another version… ${sync.percent}%`;
      return `Syncing… ${sync.percent}%`;
    case "unsupported":
      if (sync.requiredCopy === "starting-copy")
        return "This draft needs its starting copy. This server doesn’t take files over 10 MB.";
      if (sync.requiredCopy === "other-version")
        return "Waiting for a copy in another version. This server doesn’t take files over 10 MB.";
      return "Only on this computer. This server doesn’t take files over 10 MB.";
    case "no-room": {
      const { usage } = sync;
      const size = formatStorage(sync.byteLength);
      const reason =
        sync.requiredCopy === "starting-copy"
          ? `Not enough storage for the ${size} copy this draft started with.`
          : sync.requiredCopy === "other-version"
            ? `Not enough storage for a ${size} copy in another version.`
            : `Not enough storage to sync this ${size} file.`;
      return `${reason} ${formatStorage(usage.usedBytes)} of ${formatStorage(usage.limitBytes)} used.`;
    }
    case "refused":
      if (sync.requiredCopy === "starting-copy")
        return "The server didn’t take the copy this draft started with. dohc will try again.";
      if (sync.requiredCopy === "other-version")
        return "The server didn’t take a copy in another version. dohc will try again.";
      return "Not synced. The server didn’t take this file. dohc will try again.";
    default:
      return "Waiting to sync";
  }
}

/** In place of a file that another computer added. */
export function missingFileNote(sync: LargeFileSync): string {
  switch (sync.state) {
    case "paused":
      return "Sync is paused. Resume sync to check for this file.";
    case "sent":
      return "This file is on its way to this computer.";
    case "moving":
      return `This file is on its way. The other computer has sent ${sync.percent}%.`;
    case "unsupported":
      return "This file isn’t on this computer. This server doesn’t take files over 10 MB, so they stay on the computer they were added on.";
    case "waiting":
      return "This file hasn’t been sent from the computer that added it yet.";
    default:
      return "This file isn’t on this computer. Try again to check whether it’s on its way.";
  }
}
