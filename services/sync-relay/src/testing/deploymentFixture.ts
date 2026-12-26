import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { initializeRelayDeployment } from "../relayDeployment";

export function deploymentFixture(
  prefix: string,
  layout = { config: "control", database: "relay" },
) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const input = {
    configPath: join(root, layout.config, "deployment.json"),
    relayPath: join(root, layout.database, "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  };
  initializeRelayDeployment(input);
  return { ...input, root };
}
