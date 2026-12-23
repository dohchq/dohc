import type { AccountLimits } from "./storage/accountPlans";
import { DEFAULT_WORKSPACE_QUOTA_BYTES } from "./storage/limits";

export interface AccountLimitConfig {
  /** Every account's limits unless billing sets a plan for it. */
  limits: AccountLimits;
  /** The most bytes one workspace stores, whatever its account's limits. */
  workspaceQuotaBytes: number;
  /** Keys /internal/account-plans/*. Null: the routes don't exist. */
  planKey: string | null;
  /** Where an account changes its plan. */
  billingUrl: string | null;
}

/** Reads the account limit settings. Throws naming the first setting that is wrong. */
export function readAccountLimitConfig(env: NodeJS.ProcessEnv): AccountLimitConfig {
  const limit = (name: string, min: number, unset = "no limit") => {
    const value = env[name]?.trim();
    if (!value) return null;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min)
      throw new Error(
        `${name} must be an integer of at least ${min}, or unset for ${unset}, got "${value}".`,
      );
    return parsed;
  };
  const limits = {
    storageQuotaBytes: limit("DOHC_RELAY_ACCOUNT_QUOTA_BYTES", 1),
    maxWorkspaces: limit("DOHC_RELAY_ACCOUNT_MAX_WORKSPACES", 1),
    maxPublications: limit("DOHC_RELAY_ACCOUNT_MAX_PUBLICATIONS", 0),
  };
  const workspaceQuotaBytes =
    limit("SYNC_RELAY_WORKSPACE_QUOTA_BYTES", 1, "2 GiB") ?? DEFAULT_WORKSPACE_QUOTA_BYTES;
  const planKey = env.DOHC_RELAY_ACCOUNT_PLAN_KEY || null;
  if (planKey !== null && planKey.length < 32)
    throw new Error("DOHC_RELAY_ACCOUNT_PLAN_KEY must be at least 32 characters.");
  const billingUrl = env.DOHC_SERVER_BILLING_URL?.trim() || null;
  if (billingUrl !== null) {
    let url: URL | undefined;
    try {
      url = new URL(billingUrl);
    } catch {}
    if (
      !url ||
      billingUrl.length > 2048 ||
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password
    )
      throw new Error(
        "DOHC_SERVER_BILLING_URL must be an http or https URL of at most 2048 characters, with no user name or password.",
      );
  }
  return { limits, workspaceQuotaBytes, planKey, billingUrl };
}
