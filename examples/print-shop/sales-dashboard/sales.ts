/** Shows cents only when there are some. */
export const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  trailingZeroDisplay: "stripIfInteger",
});

export interface Print {
  id: string;
  version: number;
  name: string;
  left: number;
  reorderAt: number;
}

/** Totals the orders, and the copies sold of each print, best seller first. */
export function salesByPrint(
  prints: readonly Pick<Print, "name">[],
  orders: readonly { print: string; copies: number; total: number }[],
): { total: number; copies: number; prints: { name: string; copies: number }[] } {
  const sold = new Map(prints.map(({ name }) => [name, 0]));
  let total = 0;
  let copies = 0;
  for (const order of orders) {
    if (order.print) sold.set(order.print, (sold.get(order.print) ?? 0) + order.copies);
    copies += order.copies;
    total += order.total;
  }
  return {
    total,
    copies,
    prints: [...sold]
      .map(([name, count]) => ({ name, copies: count }))
      .sort((a, b) => b.copies - a.copies),
  };
}

/** The prints that have reached the number you set for reordering. */
export const runningLow = (prints: readonly Print[]) =>
  prints.filter(({ left, reorderAt }) => left <= reorderAt).sort((a, b) => a.left - b.left);
