import { expect, it } from "vitest";
import { advertisedRemoteTools, REMOTE_MCP_INVENTORY_CASES } from "./remoteMcpInventory.fixture";

it("never offers the owner's update tools on a share link", async () => {
  for (const condition of REMOTE_MCP_INVENTORY_CASES) {
    const names = (await advertisedRemoteTools(condition)).map((tool) => tool.name);
    for (const tool of [
      "dohc_check_for_update",
      "dohc_download_update",
      "dohc_restart_to_update",
    ]) {
      expect(names, condition.key).not.toContain(tool);
    }
  }
});
