import { afterEach, expect, it, vi } from "vitest";
import { liveBrowserActor } from "../liveBrowserContext.js";
import { binding, DatabaseSync, fixture, scope } from "../liveTickets.test-helper.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("reads an editor's access again without compiling its statements again", async () => {
  const f = await fixture();
  try {
    const read = () =>
      f.storage.resolveCurrentLiveDocumentBinding({
        document: {
          workspaceId: binding.workspaceId,
          mainVersionId: binding.mainVersionId,
          objectId: binding.objectId,
          lineageClaimId: binding.lineageClaimId,
        },
        actor: liveBrowserActor(scope),
      });
    expect(read()).toMatchObject({ kind: "current" });
    const compiled = vi.spyOn(DatabaseSync.prototype, "prepare");
    expect(read()).toMatchObject({ kind: "current" });
    expect(compiled).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});
