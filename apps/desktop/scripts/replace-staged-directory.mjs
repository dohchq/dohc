import {rename,rm,stat} from "node:fs/promises";

export async function replaceStagedDirectory(staging,destination){
    const exists = await stat(destination).then(
      () => true,
      (error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    const previous = `${staging}.previous`;
    if (exists) await rename(destination, previous);
    try {
      await rename(staging, destination);
    } catch (error) {
      if (exists) await rename(previous, destination);
      throw error;
    }
    // Executing files can keep a replaced tree open on Windows. Preserve its
    // location for the build owner instead of failing the successful staging.
    return exists
      ? await rm(previous, { recursive: true, force: true }).then(
          () => null,
          () => previous,
        )
      : null;
}
