import { describe, expect, it } from "vitest";
import {
  APP_GRANTS,
  appGrantRefusal,
  carriesAppGrant,
  stripAppGrants,
  type AppGrantDoor,
} from "./appGrants";

const external = [{ name: "count" }];
const one = {
  external: { external },
  workSummary: { workSummary: true },
  agent: { agent: true },
} as const;

describe("app grant placement", () => {
  it("pins every door's rule for every grant", () => {
    expect(APP_GRANTS).toEqual({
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
    });
  });

  it("says each refusal in one sentence per rule", () => {
    const reason = (door: AppGrantDoor, app: object, fromWindow = false) =>
      appGrantRefusal(door, app, fromWindow)?.reason;
    expect(reason("approve", one.workSummary)).toBe(
      "This app reads the daily work summary. Approve it in the dohc window: open the app and choose App access.",
    );
    expect(reason("share", one.external)).toBe(
      "This app calls outside services with a workspace secret. Publish it in the dohc window: open the app’s widget menu and choose Publish app.",
    );
    expect(appGrantRefusal("stage", one.external, false)).toBeNull();
    expect(reason("approve", one.external)).toBe(
      "This app calls outside services with a workspace secret. Approve it in the dohc window: open the app and choose App access.",
    );
    expect(reason("share", one.agent)).toBe(
      'This app sends messages to an agent, so it runs only on its owner\'s computer. Share a version without "agent" in its app.publish.json.',
    );
    expect(reason("ownerPhone", one.workSummary)).toBe(
      "This app reads the daily work summary, so it runs only on its owner's computer.",
    );
    expect(reason("member", one.external)).toBe(
      'This app calls outside services with a workspace secret, which only the workspace owner\'s own apps can do. Its author can remove "external" from its app.publish.json.',
    );
    expect(reason("ownerPhone", one.external)).toBe(
      "This app calls outside services with a workspace secret, so it opens on your phone only through a link. Share it by link in the dohc window.",
    );
  });

  it("refuses a window grant only away from the window, and every other refusal everywhere", () => {
    for (const door of ["approve", "stage", "share", "ownerPhone", "member"] as const)
      for (const grant of ["external", "workSummary", "agent"] as const) {
        const rule = APP_GRANTS[grant][door];
        const refused = (fromWindow: boolean) =>
          appGrantRefusal(door, one[grant], fromWindow)?.rule ?? "allow";
        expect(refused(false)).toBe(rule);
        expect(refused(true)).toBe(rule === "window" ? "allow" : rule);
      }
  });

  it("counts a grant only when the app carries it", () => {
    for (const door of ["approve", "share", "member"] as const) {
      expect(appGrantRefusal(door, {}, false)).toBeNull();
      expect(
        appGrantRefusal(door, { external: [], workSummary: false, agent: undefined }, false),
      ).toBeNull();
    }
  });

  it("puts a refusal no lane lifts ahead of a window one, then goes by table order", () => {
    // The relay throws a hard refusal at once and checks the desktop session only for "window".
    expect(appGrantRefusal("share", { external, workSummary: true }, false)?.rule).toBe(
      "ownerComputer",
    );
    expect(appGrantRefusal("share", { external, agent: true }, true)?.rule).toBe("ownerComputer");
    expect(appGrantRefusal("member", { agent: true, external }, false)?.reason).toContain(
      '"external"',
    );
    expect(appGrantRefusal("ownerPhone", { workSummary: true, external }, false)?.rule).toBe(
      "linkOnly",
    );
  });

  it("strips only what the door strips, and leaves the app it was given alone", () => {
    const app = { appRoot: "app", external, workSummary: true as const, agent: true as const };
    expect(stripAppGrants("ownerPhone", app)).toEqual({ appRoot: "app", external });
    expect(app).toEqual({ appRoot: "app", external, workSummary: true, agent: true });
    expect(stripAppGrants("share", app)).toEqual(app);
  });

  it("finds every table grant and sign-in, as the doors that skip review need", () => {
    expect(carriesAppGrant({})).toBe(false);
    expect(carriesAppGrant({ signIn: undefined, agent: undefined })).toBe(false);
    for (const app of [...Object.values(one), { signIn: true }])
      expect(carriesAppGrant(app)).toBe(true);
    // A listed app shows the work summary as a switch; asking for it counts even while it is off.
    expect(carriesAppGrant({ workSummary: { on: false } })).toBe(true);
    // A future grant in the table is refused by default.
    expect(Object.keys(one).sort()).toEqual(Object.keys(APP_GRANTS).sort());
  });
});
