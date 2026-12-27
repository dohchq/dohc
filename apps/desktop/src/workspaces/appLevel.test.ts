// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import kitPackage from "../../../../packages/app-kit/package.json";

it("raises the app level when the app kit's exports change", async () => {
  const kit = {
    app: await import("@dohc/app-kit/app"),
    ui: await import("@dohc/app-kit/ui"),
    charts: await import("@dohc/app-kit/charts"),
    icons: await import("@dohc/app-kit/icons"),
    money: await import("@dohc/app-kit/money"),
    csv: await import("@dohc/app-kit/csv"),
  };
  expect(Object.keys(kit).map((entry) => `./${entry}`)).toEqual(Object.keys(kitPackage.exports));
  const names = Object.entries(kit).flatMap(([entry, module]) =>
    Object.keys(module).map((name) => `dohc/${entry}:${name}`),
  );
  const digest = createHash("sha256").update(names.sort().join("\n")).digest("hex");
  expect(
    { level: APP_PUBLISH_VERSION, digest },
    "If the app kit's exports changed, raise APP_PUBLISH_VERSION in packages/workspace-contracts/src/fileVersion.ts. Update the expected level and digest here and follow docs/engineering/app-compiler.md.",
  ).toEqual({
    level: 8,
    digest: "946c669d43e127f90d2a2221af9140b49c38a8b411df7a73ed4604395bcfaa18",
  });
});
