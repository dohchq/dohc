/** Splits the total evenly, then lists the fewest payments that settle it. */
export function settleUp(
  people: readonly string[],
  spent: readonly { by: string; amount: number }[],
): { total: number; each: number; payments: { from: string; to: string; amount: number }[] } {
  const total = spent.reduce((sum, { amount }) => sum + amount, 0);
  const names = [...new Set([...people, ...spent.map(({ by }) => by).filter(Boolean)])];
  const each = people.length ? total / people.length : 0;
  const balance = new Map(names.map((name) => [name, people.includes(name) ? -each : 0]));
  for (const { by, amount } of spent) if (by) balance.set(by, balance.get(by)! + amount);

  const payments: { from: string; to: string; amount: number }[] = [];
  for (;;) {
    const sorted = [...balance].sort(([, a], [, b]) => a - b);
    const [from, owes] = sorted[0] ?? ["", 0];
    const [to, due] = sorted.at(-1) ?? ["", 0];
    const amount = Math.min(-owes, due);
    if (amount < 0.005) return { total, each, payments };
    payments.push({ from, to, amount });
    balance.set(from, owes + amount);
    balance.set(to, due - amount);
  }
}
