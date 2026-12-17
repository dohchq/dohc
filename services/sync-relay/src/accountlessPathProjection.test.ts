import { describe, expect, it } from "vitest";
import { createAccountlessPathProjection } from "./accountlessPathProjection";

describe("accountless path projection", () => {
  it("projects every served path field without mutating the real selector", () => {
    const selector = {
      paths: ["clients/acme/private/docs"],
      versionId: "snapshot-1",
      access: "view" as const,
    };
    const projection = createAccountlessPathProjection(selector);
    const realPath = "clients/acme/private/docs/guides/start.md";

    expect(projection.selector.paths).toEqual(["docs"]);
    expect(selector.paths).toEqual(["clients/acme/private/docs"]);
    expect(
      projection.projectPayload({
        path: realPath,
        payloadBeforePath: realPath,
        payloadAfterPath: realPath,
        beforePath: realPath,
        forkSnapshots: [{ path: realPath, blobSha256: "a".repeat(64) }],
      }),
    ).toEqual({
      path: "docs/guides/start.md",
      payloadBeforePath: "docs/guides/start.md",
      payloadAfterPath: "docs/guides/start.md",
      beforePath: "docs/guides/start.md",
      forkSnapshots: [{ path: "docs/guides/start.md", blobSha256: "a".repeat(64) }],
    });
  });

  it("uses the longest selected root and refuses paths outside every root", () => {
    const projection = createAccountlessPathProjection({
      paths: ["clients", "clients/acme/private/docs"],
      versionId: null,
      access: "view",
    });

    expect(projection.projectPath("clients/acme/private/docs/start.md")).toBe("docs/start.md");
    expect(projection.projectPath("clients/other/readme.md")).toBe("clients/other/readme.md");
    expect(projection.projectPath("teams/private/readme.md")).toBeNull();
    expect(projection.resolvePath("docs/start.md")).toBe("clients/acme/private/docs/start.md");
    expect(projection.resolvePath("clients/acme/private/docs/start.md")).toBeNull();
  });

  it("fails closed when a version snapshot names a path outside every root", () => {
    const projection = createAccountlessPathProjection({
      paths: ["clients/acme/private/docs"],
      versionId: "snapshot-1",
      access: "view",
    });

    expect(
      projection.projectPayload({
        versionId: "snapshot-1",
        forkSnapshots: [
          {
            path: "teams/private/readme.md",
            blobSha256: "a".repeat(64),
          },
        ],
      }),
    ).toBeNull();
  });
});
