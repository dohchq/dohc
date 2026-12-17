import { ExternalLink } from "lucide-react";
import type { CloudAccountUsage } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { SettingRow } from "./SettingRow";

export const PLAN_LIMIT_REACHED =
  "You've reached your plan limit. Your existing work stays readable and exportable, and new uploads are paused until you change plan.";

const UNITS = ["KB", "MB", "GB", "TB"] as const;

export function formatStorage(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = value >= 10 ? Math.floor(value) : Math.floor(value * 10) / 10;
  return `${shown} ${UNITS[unit]}`;
}

function counted(used: number, limit: number | null, one: string, many: string): string {
  const noun = (limit ?? used) === 1 ? one : many;
  return limit === null ? `${used} ${noun}` : `${used} of ${limit} ${noun}`;
}

export function usageSummary(usage: CloudAccountUsage): string {
  const storage =
    usage.storageLimitBytes === null
      ? `${formatStorage(usage.storageBytes)} stored`
      : `${formatStorage(usage.storageBytes)} of ${formatStorage(usage.storageLimitBytes)}`;
  return [
    storage,
    counted(usage.workspaces, usage.workspaceLimit, "home", "homes"),
    counted(usage.publications, usage.publicationLimit, "published app", "published apps"),
  ].join(" · ");
}

// What the signed-in account stores on its server against its plan. Shows
// nothing until the server answers, and nothing when it can't say.
export function CloudUsageRow(props: { sessionKey: string | null }) {
  // Keyed by account, so another account's late answer paints nothing.
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: `account-usage:${props.sessionKey ?? ""}`,
    load: async () => {
      const result = await bridge().readServerAccountUsage({});
      return result.status === "available" ? result.usage : null;
    },
  });
  const usage = read.value;
  if (!usage) return null;
  const storageFull =
    usage.storageLimitBytes !== null && usage.storageBytes >= usage.storageLimitBytes;
  const homesFull = usage.workspaceLimit !== null && usage.workspaces >= usage.workspaceLimit;
  const appsFull =
    usage.publicationLimit !== null &&
    usage.publicationLimit > 0 &&
    usage.publications >= usage.publicationLimit;
  const limitNotice = storageFull
    ? PLAN_LIMIT_REACHED
    : homesFull
      ? "You've reached your plan's home limit. Your existing work stays readable and exportable."
      : appsFull
        ? "You've reached your plan's published app limit. Your existing work stays readable and exportable."
        : null;
  const billingUrl = usage.billingUrl;
  return (
    <SettingRow
      title={usage.planName ? `${usage.planName} plan` : "Usage"}
      description={
        <span className="flex flex-col gap-1">
          <span data-testid="cloud-usage-summary">{usageSummary(usage)}</span>
          {limitNotice ? <span data-testid="cloud-usage-limit">{limitNotice}</span> : null}
        </span>
      }
      testId="settings-row-usage"
    >
      {billingUrl ? (
        <SecondaryButton
          data-testid="cloud-manage-plan"
          onClick={() =>
            void bridge()
              .openExternalUrl({ url: billingUrl })
              .catch(() => undefined)
          }
          className="flex items-center gap-2"
        >
          <ExternalLink size={12} aria-hidden />
          Manage plan
        </SecondaryButton>
      ) : null}
    </SettingRow>
  );
}
