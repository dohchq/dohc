import { expect, test } from "@playwright/test";
import { withReceivedCanvas } from "./helpers/receivedCanvas";
import { canvasWidget } from "./helpers/workspace";

// A long Page, so a section near its end starts well below the fold.
const NOTES = [
  "# Notes",
  ...Array.from({ length: 80 }, (_, i) => `Row ${i + 1} of the stall is set out.`),
  "## Steps",
  "Water the beans.",
].join("\n\n");

test("a section link in a Page on a received canvas opens the linked Page at that section", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ page }) => {
      const link = canvasWidget(page, "Plan").locator("[data-wikilink-target]");
      await expect(link).toBeVisible({ timeout: 60_000 });
      await link.click();
      const view = page.getByTestId("shared-workspace-view");
      await expect(view.getByText("Row 1 of the stall is set out.")).toBeAttached({
        timeout: 30_000,
      });
      await expect(view.getByText("Water the beans.")).toBeInViewport();
    },
    {
      plan: "Start with [[Notes#Steps]].",
      files: [{ name: "Notes.md", contents: NOTES + "\n" }],
      // A real share edits Pages live, which is when a link shows as a pill.
      live: true,
    },
  );
});
