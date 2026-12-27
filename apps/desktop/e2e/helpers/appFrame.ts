import type { ElectronApplication, Locator } from "@playwright/test";

export async function runInApp(
  app: ElectronApplication,
  view: Locator,
  script: string,
): Promise<unknown> {
  const guestId = await view.evaluate((element) =>
    (element as HTMLElement & { getWebContentsId(): number }).getWebContentsId(),
  );
  return app.evaluate(
    async ({ webContents }, input) => {
      const frame = webContents
        .fromId(input.guestId)
        ?.mainFrame.framesInSubtree.find((child) => child.url === "about:srcdoc");
      // A click counts as the person's own, as the app's sign-in and sign-out need.
      return frame ? frame.executeJavaScript(input.script, true) : null;
    },
    { guestId, script },
  );
}

export function appFrame(view: Locator, app: ElectronApplication) {
  const run = (script: string) => runInApp(app, view, script) as Promise<string | null>;
  return {
    text: (selector: string) =>
      run(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`).catch(
        () => null,
      ),
    fill: (selector: string, value: string) =>
      run(`document.querySelector(${JSON.stringify(selector)}).value = ${JSON.stringify(value)}`),
    click: (selector: string) => run(`document.querySelector(${JSON.stringify(selector)}).click()`),
  };
}
