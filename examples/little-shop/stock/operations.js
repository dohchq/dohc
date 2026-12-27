// dohc supplies the two owner table reads. Each action below runs in one transaction.
globalThis.operations = {
  listItems(ctx) {
    return ctx.db.query(
      "SELECT id,name,price_cents AS priceCents,remaining FROM items ORDER BY id",
    );
  },

  // The conditional decrement from stock-orders, for one print handed over at the counter.
  sellOne(ctx, input) {
    if (typeof input?.itemId !== "string") ctx.refuse("invalid_input", "Choose a print.");
    const item = ctx.db.query("SELECT name,price_cents FROM items WHERE id=?", [input.itemId])[0];
    if (!item) ctx.refuse("not_found", "This print is no longer on the shelf.");
    const sale = ctx.db.execute(
      "UPDATE items SET remaining=remaining-1,_record_version=_record_version+1 WHERE id=? AND remaining>=1",
      [input.itemId],
    );
    if (!sale.changes) ctx.refuse("stock_unavailable", item.name + " is sold out.");
    ctx.db.execute(
      "INSERT INTO sales(id,item_id,status,price_cents,sold_at) VALUES(?,?,'Sold',?,?)",
      [ctx.requestId, input.itemId, item.price_cents, new Date(ctx.nowMs).toISOString()],
    );
    return { id: ctx.requestId, name: item.name, priceCents: item.price_cents };
  },

  cancelSale(ctx, input) {
    if (typeof input?.id !== "string") ctx.refuse("invalid_input", "Choose a sale.");
    const sale = ctx.db.query("SELECT item_id FROM sales WHERE id=?", [input.id])[0];
    if (!sale) ctx.refuse("not_found", "Sale not found.");
    const cancelled = ctx.db.execute(
      "UPDATE sales SET status='Cancelled',_record_version=_record_version+1 WHERE id=? AND status='Sold'",
      [input.id],
    );
    if (!cancelled.changes) ctx.refuse("already_cancelled", "This sale was already cancelled.");
    ctx.db.execute(
      "UPDATE items SET remaining=remaining+1,_record_version=_record_version+1 WHERE id=?",
      [sale.item_id],
    );
    return { id: input.id };
  },
};
