import { DatabaseSync } from "node:sqlite";
import { openHeldRelay } from "./secondCopyCommits.test-helper";

// Writes to a real relay and stops the process at the chosen point, as a crash would.
const [relayPath, point] = process.argv.slice(2);
const { storage, owner } = openHeldRelay(relayPath!);
const claim = (id: string) =>
  storage.workspaces.claim({ workspaceId: id, ownerUserId: "owner", createdAtMs: 1 });
for (let n = 0; n < 5; n += 1) claim(`before-${n}`);

const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql: string) {
  if (sql === "COMMIT" && point === "before-commit") process.exit(81);
  exec.call(this, sql);
  if (sql === "COMMIT" && point === "after-commit") process.exit(82);
};
if (point === "during-large-write") {
  owner.write(() => {
    // More than SQLite's page cache holds, so it writes pages to the log before the commit.
    owner.db.exec("CREATE TABLE large (content BLOB) STRICT");
    owner.db.prepare("INSERT INTO large VALUES (randomblob(?))").run(8 * 1024 * 1024);
    process.exit(83);
  });
}
claim("interrupted");
throw new Error("The chosen point was not reached.");
