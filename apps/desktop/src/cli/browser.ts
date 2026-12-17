import type { BrowserRequest, BrowserResult } from "@dohc/cli/browser";
import type { BrowserAutomation } from "../window/browserAutomation";
import { withRoomLayout } from "./canvas";
import type { CliServerOptions, CliWorkspaceContext } from "./cliServer";
import { CliCommandError } from "./socketAdmission";

export type CliBrowser = Pick<
  BrowserAutomation,
  "open" | "status" | "navigate" | "snapshot" | "act" | "wait" | "close"
>;

// How often an action checks that its Room run is still the live one.
const RUN_CHECK_MS = 250;

/**
 * The browser verb, for the agent of a private Room run alone. dohc takes the agent from the run and the canvas from
 * the Room, so a caller can reach only the pages on the canvas a person asked it in. An action stops when the run
 * ends, the workspace closes or the caller hangs up.
 */
export function roomBrowser(
  request: BrowserRequest,
  context: CliWorkspaceContext,
  options: CliServerOptions,
  hangUp?: AbortSignal,
): Promise<BrowserResult> {
  return withRoomLayout(context, options, async (layout, _folder, check) => {
    const driver = options.browser?.();
    if (!driver) throw new CliCommandError("Open this home in dohc to use its canvas web pages.");
    const ended = new AbortController();
    const watch = setInterval(() => {
      try {
        check();
      } catch (error) {
        clearInterval(watch);
        ended.abort(error);
      }
    }, RUN_CHECK_MS);
    watch.unref?.();
    const signal = AbortSignal.any(
      [ended.signal, hangUp, context.signal].filter((s): s is AbortSignal => !!s),
    );
    const where = {
      workspaceId: context.workspaceId,
      canvasId: layout.id,
      agentId: context.run!.agentId,
      signal,
    };
    try {
      signal.throwIfAborted();
      const result = await run(driver, request, where);
      check();
      return { result };
    } catch (error) {
      // A page that stopped because the run ended says so, not what the page was doing.
      if (ended.signal.aborted) throw ended.signal.reason;
      if (hangUp?.aborted || context.signal?.aborted)
        throw new CliCommandError("Browser action cancelled.");
      throw error instanceof Error ? new CliCommandError(error.message) : error;
    } finally {
      clearInterval(watch);
    }
  });
}

async function run(
  driver: CliBrowser,
  request: BrowserRequest,
  where: { workspaceId: string; canvasId: string; agentId: string; signal: AbortSignal },
): Promise<BrowserResult> {
  switch (request.action) {
    case "open": {
      const { action, ...input } = request;
      return { action, ...(await driver.open({ ...where, ...input })) };
    }
    case "status": {
      const { signal: _signal, ...at } = where;
      const pages = driver.status({
        ...at,
        ...(request.placementId && { placementId: request.placementId }),
      });
      return { action: "status", pages };
    }
    case "navigate": {
      const { action, ...input } = request;
      return { action, ...(await driver.navigate({ ...where, ...input })) };
    }
    case "snapshot": {
      const { action, ...input } = request;
      return { action, ...(await driver.snapshot({ ...where, ...input })) };
    }
    case "act": {
      const { action, act, ...input } = request;
      return { action, ...(await driver.act({ ...where, ...input, ...act })) };
    }
    case "wait": {
      const { action, until, ...input } = request;
      return { action, ...(await driver.wait({ ...where, ...input, ...until })) };
    }
    case "close": {
      const { action, ...input } = request;
      return { action, ...(await driver.close({ ...where, ...input })) };
    }
  }
}
