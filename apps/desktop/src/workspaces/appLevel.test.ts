// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";
import kitPackage from "../../../../packages/app-kit/package.json";

// The app kit's exports at each app level. An older dohc refuses an app whose level is above its own, so an app
// that imports a new export must ask for a level that has it.
const kitExportsAtLevel: Record<number, string> = {
  2: "e8b572c3f565056238402e7266d3b24cfacf26ffd2e5bf5f8de9fe2c7263955c",
  // Level 3 adds Tailwind CSS and layered kit components; the exports are the same.
  3: "e8b572c3f565056238402e7266d3b24cfacf26ffd2e5bf5f8de9fe2c7263955c",
  // Level 4 adds useAppUser, for a share-link visitor's sign-in.
  4: "7b7710446aec714b8b101d4a7319c953bdda4791bc74b7e5e34354201f096652",
  // Level 5 adds ctx.sha256 in Collection operations; the exports are the same.
  5: "7b7710446aec714b8b101d4a7319c953bdda4791bc74b7e5e34354201f096652",
  // Level 6 adds playEffect, and what marks a change or refusal in the kit's hooks and controls.
  6: "946c669d43e127f90d2a2221af9140b49c38a8b411df7a73ed4604395bcfaa18",
  // Level 7 adds the fieldNames key on a Collection binding; the exports are the same.
  7: "946c669d43e127f90d2a2221af9140b49c38a8b411df7a73ed4604395bcfaa18",
  // Level 8 adds checked contracts on a Collection's actions; the exports are the same.
  8: "946c669d43e127f90d2a2221af9140b49c38a8b411df7a73ed4604395bcfaa18",
};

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
    digest,
    `The app kit's exports changed. Raise APP_PUBLISH_VERSION in packages/workspace-contracts/src/fileVersion.ts to ${APP_PUBLISH_VERSION + 1}, add ${APP_PUBLISH_VERSION + 1}: "${digest}" here, and follow docs/engineering/app-compiler.md.`,
  ).toBe(kitExportsAtLevel[APP_PUBLISH_VERSION]);
});
