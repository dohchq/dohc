const CATEGORIES = new Set(["Food", "Transport", "Housing", "Health", "Gear", "Other"]);

globalThis.operations = {
  listExpenses(ctx) {
    return ctx.db.query(
      "SELECT id, spent_on AS date, merchant, category, amount, note FROM expenses ORDER BY spent_on DESC, id DESC LIMIT 200",
    );
  },
  addExpense(ctx, input) {
    const date = typeof input?.date === "string" ? input.date.trim() : "";
    const merchant = typeof input?.merchant === "string" ? input.merchant.trim() : "";
    const category = typeof input?.category === "string" ? input.category.trim() : "";
    const rawAmount = Number(input?.amount);
    const amount = Math.round(rawAmount * 100) / 100;
    const note = typeof input?.note === "string" ? input.note.trim() : "";
    const day = Date.parse(date);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(day) ||
      !new Date(day).toISOString().startsWith(date)
    )
      ctx.refuse("invalid_date", "Enter a date as YYYY-MM-DD.");
    if (!merchant || merchant.length > 120)
      ctx.refuse("invalid_merchant", "Enter a merchant name.");
    if (!CATEGORIES.has(category)) ctx.refuse("invalid_category", "Choose a valid category.");
    if (!Number.isFinite(amount) || amount <= 0 || rawAmount > 1_000_000)
      ctx.refuse("invalid_amount", "Enter a positive amount.");
    const id = `exp_${ctx.requestId}`;
    ctx.db.execute(
      "INSERT INTO expenses (id, spent_on, merchant, category, amount, note) VALUES (?, ?, ?, ?, ?, ?)",
      [id, date, merchant, category, amount, note || null],
    );
    return {
      id,
      date,
      merchant,
      category,
      amount,
      note: note || null,
    };
  },
  deleteExpense(ctx, input) {
    const id = typeof input?.id === "string" ? input.id.trim() : "";
    if (!id) ctx.refuse("invalid_id", "Choose an expense to delete.");
    const { changes } = ctx.db.execute("DELETE FROM expenses WHERE id = ?", [id]);
    return { deleted: changes > 0, id };
  },
};
