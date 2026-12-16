const RESERVED_ROOTS = new Set(["react", "react-dom", "scheduler", "dohc"]);

export function isReservedAppPackage(specifier: string): boolean {
  const root = specifier.split("/", 1)[0] ?? "";
  return RESERVED_ROOTS.has(root);
}
