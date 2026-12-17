// Compile-only contracts, enforced by the desktop typecheck.
import type { openRestartSafeRustYDocSession } from "./restartSafeYDocSession";

type Deps = Parameters<typeof openRestartSafeRustYDocSession>[0];
declare const deps: Deps;
declare function open(deps: Deps): void;
const { quitSignal, settleFence, ...rest } = deps;

// @ts-expect-error The typing checkpoint at quit listens on the quit signal, so a session needs it.
open({ ...rest, settleFence });
// @ts-expect-error Every settle asks the removal fence first, so a session needs it.
open({ ...rest, quitSignal });
open({ ...rest, quitSignal, settleFence });
