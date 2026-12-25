import type { LargeFileSync } from "../../ipc/bridgeContract";
import { formatStorage } from "../settings/CloudUsageRow";

/** Above a file that other computers don't have yet. */
export function largeFileNote(sync: LargeFileSync): string {
  switch (sync.state) {
    case "moving":
      return `Syncing… ${sync.percent}%`;
    case "unsupported":
      return "Only on this computer. This server doesn’t take files over 10 MB.";
    case "no-room": {
      const { usage } = sync;
      const size = `Not synced. This file is ${formatStorage(sync.byteLength)}`;
      if (!usage) return `${size}, and the server has no room for it.`;
      const left = formatStorage(Math.max(0, usage.limitBytes - usage.usedBytes));
      return `${size}, and ${left} of ${formatStorage(usage.limitBytes)} is free on the server.`;
    }
    case "refused":
      return "Not synced. The server didn’t take this file. dohc will try again.";
    default:
      return "Waiting to sync";
  }
}

/** In place of a file that another computer added. */
export function missingFileNote(sync: LargeFileSync): string {
  switch (sync.state) {
    case "sent":
      return "This file is on its way to this computer.";
    case "moving":
      return `This file is on its way. The other computer has sent ${sync.percent}%.`;
    case "unsupported":
      return "This file isn’t on this computer. This server doesn’t take files over 10 MB, so they stay on the computer they were added on.";
    default:
      return "This file isn’t on this computer yet. The computer it was added on hasn’t sent it.";
  }
}
