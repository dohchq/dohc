import type { startAutomationReplicas } from "../automationReplicas";

type Replicas = Awaited<ReturnType<typeof startAutomationReplicas>>;

export function testReplicas(
  replica: Replicas["replica"],
  overrides: Partial<Pick<Replicas, "reconcile" | "filling" | "close">> = {},
): Replicas {
  return {
    unavailable: false,
    replica,
    reconcile: () => undefined,
    deleteWorkspaces: async () => undefined,
    failedSyncs: () => new Map(),
    filling: () => false,
    settled: async () => undefined,
    close: async () => undefined,
    ...overrides,
  };
}
