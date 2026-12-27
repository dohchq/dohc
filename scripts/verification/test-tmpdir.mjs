import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep paths created under os.tmpdir() consistent with paths resolved by the engine.
export function configureTestTmpdir() {
  if (process.platform === "darwin") process.env.TMPDIR = privateShortTmpdir();
  else if (process.platform !== "win32") process.env.TMPDIR = realpathSync(tmpdir());
}

// macOS gives test sockets only 104 bytes for sun_path. Use a short, private
// directory under the real path of /tmp instead of the long /var/folders path.
function privateShortTmpdir() {
  const uid = process.getuid();
  const dir = join(realpathSync("/tmp"), `dohc-${uid}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stats = lstatSync(dir);
  if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0) {
    throw new Error(
      `${dir} must be a directory that only user ${uid} can enter. Remove it as its owner, then run the tests again.`,
    );
  }
  return dir;
}
