// A real engine daemon for package tests that check an engine rule. Each
// workspace it opens is a copy of one empty workspace: a new store takes
// seconds to set up in a debug build, and reopening a copy takes milliseconds.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineDaemonLifecycle } from "../daemon/engineDaemonLifecycle";
import { EngineWorkspaceSessions } from "../daemon/engineWorkspaceSessions";
import type { MinimalDaemonClient } from "../live/daemonLiveAdapter";
import type { WorkspaceHandle } from "../protocol";

// Test load delays a debug daemon well past the product's deadlines.
export const REAL_ENGINE_DEADLINE_MS = 20_000;
// Several deadline-bounded steps, each able to fail on its own deadline first.
export const REAL_ENGINE_TEST_TIMEOUT_MS = 3 * REAL_ENGINE_DEADLINE_MS;

export interface RealEngineWorkspace {
  readonly client: MinimalDaemonClient;
  readonly workspace: WorkspaceHandle;
  readonly workspaceId: string;
  close(): Promise<void>;
}

export class RealEngine {
  private opened = 0;

  private constructor(
    private readonly lifecycle: EngineDaemonLifecycle,
    private readonly scratch: string,
    private readonly template: string,
  ) {}

  static async start(command: string): Promise<RealEngine> {
    const scratch = await mkdtemp(join(tmpdir(), "dohc-real-engine-"));
    const lifecycle = new EngineDaemonLifecycle({
      command,
      requestTimeoutMs: REAL_ENGINE_DEADLINE_MS,
    });
    try {
      await lifecycle.start();
      const engine = new RealEngine(lifecycle, scratch, join(scratch, "template"));
      await mkdir(engine.template);
      await (await engine.openAt(engine.template)).close();
      return engine;
    } catch (error) {
      await lifecycle.stop();
      await rm(scratch, { recursive: true, force: true });
      throw error;
    }
  }

  /** A fresh, empty workspace with the id `workspace`. */
  async open(): Promise<RealEngineWorkspace> {
    const rootPath = join(this.scratch, `workspace-${++this.opened}`);
    await cp(this.template, rootPath, { recursive: true });
    return await this.openAt(rootPath);
  }

  async stop(): Promise<void> {
    await this.lifecycle.stop();
    await rm(this.scratch, { recursive: true, force: true });
  }

  private async openAt(rootPath: string): Promise<RealEngineWorkspace> {
    const workspaceId = "workspace";
    const sessions = new EngineWorkspaceSessions(this.lifecycle, {
      workspaceOpenDeadlineMs: REAL_ENGINE_DEADLINE_MS,
    });
    const binding = await sessions.run({ workspaceId, rootPath }, async (bound) => bound);
    const client = binding.client;
    return {
      client: {
        sendRequest: (request, ...rest) =>
          client.sendRequest({ deadlineMs: REAL_ENGINE_DEADLINE_MS, ...request }, ...rest),
        close: () => undefined,
      },
      workspace: binding.workspace,
      workspaceId,
      close: () => sessions.closeAll(),
    };
  }
}
