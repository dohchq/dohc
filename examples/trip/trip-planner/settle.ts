/** Shows cents only when there are some. */
export const euros = new Intl.NumberFormat("en-IE", {
  style: "currency",
  currency: "EUR",
  trailingZeroDisplay: "stripIfInteger",
});

/** Splits what everyone spent evenly between the guests, then lists who owes whom. */
export function settleUp(
  guests: readonly string[],
  spent: readonly { by: string; amount: number }[],
): { total: number; each: number; payments: { from: string; to: string; amount: number }[] } {
  // Counting in cents keeps every payment exact.
  const balance = new Map<string, number>();
  const add = (name: string, cents: number) => balance.set(name, (balance.get(name) ?? 0) + cents);
  let total = 0;
  for (const { by, amount } of spent) {
    const cents = Math.round(amount * 100);
    total += cents;
    add(by, cents);
  }
  // The last guests cover the cents that don't divide evenly.
  guests.forEach((name, i) => add(name, -Math.floor((total + i) / guests.length)));

  const payments: { from: string; to: string; amount: number }[] = [];
  for (;;) {
    const sorted = [...balance].sort(([, a], [, b]) => a - b);
    const [from, owes] = sorted[0] ?? ["", 0];
    const [to, due] = sorted.at(-1) ?? ["", 0];
    const cents = Math.min(-owes, due);
    if (cents <= 0)
      return { total: total / 100, each: total / 100 / (guests.length || 1), payments };
    payments.push({ from, to, amount: cents / 100 });
    add(from, cents);
    add(to, -cents);
  }
}
