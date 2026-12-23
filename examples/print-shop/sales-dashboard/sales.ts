export interface Print {
  id: string;
  version: number;
  name: string;
  price: number;
  left: number;
  reorderAt: number;
}

/** Totals the orders by print, best seller first. */
export function salesByPrint(
  prints: readonly Pick<Print, "name" | "price">[],
  orders: readonly { print: string; copies: number }[],
): { total: number; copies: number; prints: { name: string; copies: number }[] } {
  const sold = new Map(prints.map(({ name }) => [name, 0]));
  let total = 0;
  let copies = 0;
  for (const order of orders) {
    sold.set(order.print, (sold.get(order.print) ?? 0) + order.copies);
    copies += order.copies;
    total += order.copies * (prints.find(({ name }) => name === order.print)?.price ?? 0);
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
