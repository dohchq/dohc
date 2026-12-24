import type { AppPublicationCandidate } from "./appPublication";

/** A grant an app candidate can carry besides its Collection capabilities. */
export type AppGrant = keyof Pick<AppPublicationCandidate, "external" | "workSummary" | "agent">;

/**
 * Where an app goes. `approve`: approval on this computer, directly or of a staged app. `stage`: staging for Review.
 * `share`: a link or workspace publication, and reactivating one. `ownerPhone`: the owner's phones. `member`: a
 * Personal app, a Member app, or promoting a Member app.
 */
export type AppGrantDoor = "approve" | "stage" | "share" | "ownerPhone" | "member";

/**
 * `window`: only the owner approves it, in the dohc window. The relay can't see the window, so it reads this as the
 * owner's desktop session. `strip`: the sender sends the app without the grant, and a door that still finds it
 * refuses. The other rules refuse from every lane.
 */
export type AppGrantRule =
  | "allow"
  | "strip"
  | "window"
  | "ownerComputer"
  | "ownerApps"
  | "linkOnly";

export const APP_GRANTS = {
  external: {
    does: "calls outside services with a workspace secret",
    approve: "window",
    stage: "allow",
    share: "window",
    ownerPhone: "linkOnly",
    member: "ownerApps",
  },
  workSummary: {
    does: "reads the daily work summary",
    approve: "window",
    stage: "allow",
    share: "ownerComputer",
    ownerPhone: "strip",
    member: "ownerApps",
  },
  agent: {
    does: "sends messages to an agent",
    approve: "window",
    stage: "allow",
    share: "ownerComputer",
    ownerPhone: "strip",
    member: "ownerApps",
  },
} as const satisfies Record<AppGrant, { does: string } & Record<AppGrantDoor, AppGrantRule>>;

export interface AppGrantRefusal {
  rule: Exclude<AppGrantRule, "allow">;
  reason: string;
}

const GRANTS = Object.keys(APP_GRANTS) as AppGrant[];
const carried = (value: unknown) => value === true || (Array.isArray(value) && value.length > 0);

function reason(rule: AppGrantRefusal["rule"], door: AppGrantDoor, grant: AppGrant): string {
  const app = `This app ${APP_GRANTS[grant].does}`;
  const review = "Approve it in the dohc window: open the app and choose App access.";
  switch (rule) {
    case "window":
      return door === "share"
        ? `${app}. Publish it in the dohc window: open the app’s widget menu and choose Publish app.`
        : `${app}. ${review}`;
    case "strip":
      return `${app}, so it runs only on its owner's computer.`;
    case "ownerComputer":
      return `${app}, so it runs only on its owner's computer. Share a version without "${grant}" in its app.publish.json.`;
    case "ownerApps":
      return `${app}, which only the workspace owner's own apps can do. Its author can remove "${grant}" from its app.publish.json.`;
    case "linkOnly":
      return `${app}, so it opens on your phone only through a link. Share it by link in the dohc window.`;
  }
}

/**
 * The refusal this door owes the app, or null. A refusal no lane lifts comes before a `window` one, and grants go in
 * table order. A `window` grant passes only when `fromWindow`.
 */
export function appGrantRefusal(
  door: AppGrantDoor,
  app: Partial<Record<AppGrant, unknown>>,
  fromWindow: boolean,
): AppGrantRefusal | null {
  let lane: AppGrantRefusal | null = null;
  for (const grant of GRANTS) {
    const rule: AppGrantRule = APP_GRANTS[grant][door];
    if (rule === "allow" || !carried(app[grant])) continue;
    if (rule !== "window") return { rule, reason: reason(rule, door, grant) };
    if (!fromWindow) lane ??= { rule, reason: reason(rule, door, grant) };
  }
  return lane;
}

/**
 * Whether the app carries any grant in the table, or sign-in. Each door that lets an app through without its owner
 * reviewing these grants refuses it, so a grant added to the table is refused there by default. Any value counts,
 * not only what `carried` counts: a listed app shows the work summary as `{ on }`, which counts even while it is off.
 */
export function carriesAppGrant(app: Partial<Record<AppGrant | "signIn", unknown>>): boolean {
  return Boolean(app.signIn) || GRANTS.some((grant) => Boolean(app[grant]));
}

/** A copy of the app without the grants this door strips. */
export function stripAppGrants<T extends Partial<Record<AppGrant, unknown>>>(
  door: AppGrantDoor,
  app: T,
): T {
  const kept = { ...app };
  for (const grant of GRANTS) if (APP_GRANTS[grant][door] === "strip") delete kept[grant];
  return kept;
}
