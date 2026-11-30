type DemoAppBundle = { script: string; style: string };

// Its own module, so a test without the site's Vite plugin can stand in for it.
/** An app's compiled script and style, built with the site. */
export function loadDemoAppBundle(root: string): Promise<DemoAppBundle> {
  switch (root) {
    case "trip-planner":
      // @ts-expect-error -- demoAppsPlugin.ts makes this module when the site builds.
      return import("virtual:demo-app/trip-planner") as Promise<DemoAppBundle>;
    case "settle-up":
      // @ts-expect-error -- demoAppsPlugin.ts makes this module when the site builds.
      return import("virtual:demo-app/settle-up") as Promise<DemoAppBundle>;
    default:
      return Promise.reject(new Error(`No app is at ${root}.`));
  }
}
