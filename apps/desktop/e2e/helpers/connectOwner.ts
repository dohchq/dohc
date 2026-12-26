import { expect, type Page } from "@playwright/test";
import type { LaunchedDesktopApp } from "./desktopApp";
import {
  approveDesktop,
  createVerifiedAccount,
  openDesktopApproval,
  type startSelfHostOnboardingStack,
} from "./selfHostOnboarding";
import { openCanvasSyncSettings } from "./workspace";

export async function connectOwner(
  desktop: LaunchedDesktopApp,
  approvalPage: Page,
  stack: Awaited<ReturnType<typeof startSelfHostOnboardingStack>>,
  account: Parameters<typeof createVerifiedAccount>[2],
) {
  const { page } = desktop;
  await openCanvasSyncSettings(page);
  await page.getByTestId("settings-cloud-connect").click();
  await expect(page.getByTestId("cloud-sync-panel")).toBeVisible();
  const approval = await openDesktopApproval(desktop, approvalPage, stack.relayUrl);
  await createVerifiedAccount(approvalPage, stack.account, account, approval);
  await approveDesktop(approvalPage, account);
  await expect(page.getByTestId("settings-row-account")).toContainText(account.email);
  await expect(page.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
}
