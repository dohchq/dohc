import type { CompletedDaemonBlob, DaemonRequesterClient } from "../live/daemonLiveAdapter";
import type { Event, Request, Response } from "../protocol";

type Engine = DaemonRequesterClient & {
  onEvent?(handler: (event: Event) => void): () => void;
};

/**
 * Wraps a test engine or the real engine, records each request and lets a test
 * fail a method. With `openWorkspaces`, it answers `workspace.open` and
 * `workspace.close` itself, as a test engine has no workspaces to open.
 */
export class ScriptedTransport {
  /** Every request asked, in order, including one it then failed. */
  readonly requests: Request[] = [];
  readonly helloAck: DaemonRequesterClient["helloAck"];
  private readonly failing = new Map<string, unknown>();

  constructor(
    private readonly engine: Engine,
    private readonly options: { openWorkspaces?: boolean } = {},
  ) {
    this.helloAck = engine.helloAck;
  }

  /** Answers every request for `method` with `error`, without reaching the engine. */
  fail(method: string, error: unknown): void {
    this.failing.set(method, error);
  }

  async sendRequest(
    request: Request,
    ...rest: Parameters<DaemonRequesterClient["sendRequest"]> extends [Request, ...infer Rest]
      ? Rest
      : never
  ): Promise<Response> {
    this.requests.push(request);
    if (this.failing.has(request.method)) throw this.failing.get(request.method);
    if (this.options.openWorkspaces && request.method === "workspace.open") {
      const { workspaceId } = request.params as { workspaceId: string };
      return { id: request.id, result: { workspace: workspaceId } };
    }
    if (this.options.openWorkspaces && request.method === "workspace.close")
      return { id: request.id, result: { closed: true } };
    return await this.engine.sendRequest(request, ...rest);
  }

  onEvent(handler: (event: Event) => void): () => void {
    return this.engine.onEvent?.(handler) ?? (() => undefined);
  }

  onBlob(handler: (blob: CompletedDaemonBlob) => void): () => void {
    return this.engine.onBlob?.(handler) ?? (() => undefined);
  }

  close(): void {}
}
