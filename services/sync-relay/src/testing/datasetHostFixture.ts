import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayDatasetHost } from "../datasetHost";
import { fixture, limits } from "../datasetTestFixture";

export async function datasetHostFixture(prefix: string) {
  const base = fixture();
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const host = await createRelayDatasetHost({
    publicEditRelease: undefined,
    storage: base.storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    onShutdownError: (error) => {
      throw error;
    },
  });
  async function close(retry?: { maxRetries: number; retryDelay: number }) {
    await host.close();
    await rm(directory, { recursive: true, force: true, ...retry });
  }
  return { base, host, directory, close };
}
