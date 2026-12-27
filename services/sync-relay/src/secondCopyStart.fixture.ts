import { DatabaseSync } from "node:sqlite";
import { startRelayDeployment } from "./relayDeployment";

// Starts a relay with a second copy, and stops the process at the chosen point, as a crash would.
const [configPath, point] = process.argv.slice(2);
const claim = (storage: { workspaces: { claim(input: object): unknown } }, id: string) =>
  storage.workspaces.claim({ workspaceId: id, ownerUserId: "owner", createdAtMs: 1 });

const { storage, saved } = await startRelayDeployment(configPath!);
process.send!("started");
claim(storage as never, "stored");
await saved();
// The parent now stops the storage, so nothing after this reaches it.
await new Promise<void>((resolve) => {
  process.once("message", () => resolve());
  process.send!("stored");
});
for (let n = 0; n < 3; n += 1) claim(storage as never, `not-sent-${n}`);
if (point === "clean-stop") {
  storage.close();
  process.exit(80);
}
if (point === "after-commit") {
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT") process.exit(80);
  };
  claim(storage as never, "not-recorded");
}
process.exit(80);
