// dohc adds the versioned list read and edit declared in dataset.json.
globalThis.operations = {
  openSeats(ctx) {
    return ctx.db
      .query("SELECT seat FROM places WHERE guest IS NULL ORDER BY seat")
      .map((row) => row.seat);
  },
  reserve(ctx, input) {
    if (
      !Number.isInteger(input?.seat) ||
      input.seat < 1 ||
      input.seat > 8 ||
      typeof input.name !== "string" ||
      !input.name.trim() ||
      input.name.length > 32 ||
      /[\u0000-\u001f\u007f]/.test(input.name) ||
      Object.keys(input).length !== 2
    ) {
      ctx.refuse("invalid_input", "Choose a seat and a name of 1 to 32 characters.");
    }
    const { changes } = ctx.db.execute(
      "UPDATE places SET guest = ?, _record_version = _record_version + 1 WHERE seat = ? AND guest IS NULL",
      [input.name.trim(), input.seat],
    );
    if (changes !== 1) ctx.refuse("seat_taken", "Someone just took that seat. Pick another.");
    return { seat: input.seat };
  },
};
