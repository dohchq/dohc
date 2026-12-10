// The island's Collection rules. Everything down to "Written for the island" is dohc's generated
// code for dataset.json, so the Things table pages, searches, sorts, and records History the usual way.
(function () {
  const definition = {
    formatVersion: 1,
    datasetId: "07c62c17-fa62-436d-bb17-77ef8a2f8324",
    name: "07c62c17-fa62-436d-bb17-77ef8a2f8324",
    schemaPath: "schema.sql",
    operationsPath: "operations.js",
    tables: [
      {
        tableId: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        name: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        sqlName: "things",
        primaryKey: "line",
        fields: [
          {
            fieldId: "3efef425-d0ae-511e-b382-a959a657eb9d",
            name: "3efef425-d0ae-511e-b382-a959a657eb9d",
            sqlColumn: "line",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: "2257a409-09a6-54f4-88a0-74069dae9a13",
            name: "2257a409-09a6-54f4-88a0-74069dae9a13",
            sqlColumn: "word",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: "02aada63-86da-54f3-ada1-6934a4b25c2b",
            name: "02aada63-86da-54f3-ada1-6934a4b25c2b",
            sqlColumn: "place",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
      {
        tableId: "e1f582ec-49d5-5a66-a4e6-38b011307c47",
        name: "e1f582ec-49d5-5a66-a4e6-38b011307c47",
        sqlName: "bottles",
        primaryKey: "bottle",
        fields: [
          {
            fieldId: "197c62a9-7b80-58cf-893e-a254619964fe",
            name: "197c62a9-7b80-58cf-893e-a254619964fe",
            sqlColumn: "bottle",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: "82a98c6a-f2fc-5be4-9c09-963e5c89f746",
            name: "82a98c6a-f2fc-5be4-9c09-963e5c89f746",
            sqlColumn: "line",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: "01e9ac04-bc5e-5b76-9118-b0bd8c9774cd",
            name: "01e9ac04-bc5e-5b76-9118-b0bd8c9774cd",
            sqlColumn: "since",
            type: "number",
            required: true,
            unique: false,
          },
          {
            fieldId: "a8f3620e-b8d5-5800-b46f-8de80fac645e",
            name: "a8f3620e-b8d5-5800-b46f-8de80fac645e",
            sqlColumn: "stood",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: "c495d56a-a573-5333-9f47-95923ab0c268",
            name: "c495d56a-a573-5333-9f47-95923ab0c268",
            sqlColumn: "lines",
            type: "number",
            required: false,
            unique: false,
          },
        ],
      },
      {
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        name: "495d3070-4604-50f9-9db6-d9359e3708d8",
        sqlName: "crates",
        primaryKey: "crate",
        fields: [
          {
            fieldId: "c63b07af-5095-5dd3-ba7d-5aea3dbd85b6",
            name: "c63b07af-5095-5dd3-ba7d-5aea3dbd85b6",
            sqlColumn: "crate",
            type: "number",
            required: true,
            unique: true,
          },
          {
            fieldId: "48650626-3699-5f17-9c5a-07e2fc6dfc3a",
            name: "48650626-3699-5f17-9c5a-07e2fc6dfc3a",
            sqlColumn: "line",
            type: "number",
            required: true,
            unique: false,
          },
          {
            fieldId: "1d855f9c-1fe2-5a97-88f7-647ceaf0de0d",
            name: "1d855f9c-1fe2-5a97-88f7-647ceaf0de0d",
            sqlColumn: "since",
            type: "number",
            required: false,
            unique: false,
          },
          {
            fieldId: "3c86cb45-5fe8-5271-a14c-a25550d287fc",
            name: "3c86cb45-5fe8-5271-a14c-a25550d287fc",
            sqlColumn: "pieces",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: "23272e2e-b031-5eb6-8dc7-1ac88faa2951",
            name: "23272e2e-b031-5eb6-8dc7-1ac88faa2951",
            sqlColumn: "lines",
            type: "number",
            required: false,
            unique: false,
          },
          {
            fieldId: "e9471087-12d7-5cca-bfb2-b2056fe804a1",
            name: "e9471087-12d7-5cca-bfb2-b2056fe804a1",
            sqlColumn: "fair",
            type: "checkbox",
            required: true,
            unique: false,
          },
          {
            fieldId: "d5fd2a11-c48b-55c3-bf2c-2c308c223670",
            name: "d5fd2a11-c48b-55c3-bf2c-2c308c223670",
            sqlColumn: "world",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: "c5a4955e-94c4-5f1c-9b51-afa75abf7b64",
            name: "c5a4955e-94c4-5f1c-9b51-afa75abf7b64",
            sqlColumn: "helped",
            type: "checkbox",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: "3fae3148-cfe2-540a-9cbb-647fb5a4ec33",
        name: "things",
        label: "Read things",
        tableId: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [
          "3efef425-d0ae-511e-b382-a959a657eb9d",
          "2257a409-09a6-54f4-88a0-74069dae9a13",
          "02aada63-86da-54f3-ada1-6934a4b25c2b",
        ],
      },
      {
        operationId: "d3625f5d-0d6c-51a2-b3e8-d36be561d341",
        name: "write",
        label: "Write a thing",
        tableId: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        kind: "create",
        access: "owner",
        readOnly: false,
        fieldIds: ["2257a409-09a6-54f4-88a0-74069dae9a13"],
      },
      {
        operationId: "fb575856-5805-5d87-a216-5664198f0909",
        name: "rewrite",
        label: "Rewrite a thing's word",
        tableId: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        kind: "edit",
        access: "owner",
        readOnly: false,
        fieldIds: ["2257a409-09a6-54f4-88a0-74069dae9a13"],
        reversible: true,
      },
      {
        operationId: "1b08472b-e41c-564f-acdd-9517dd2a4375",
        name: "move",
        label: "Move a thing",
        tableId: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { from: "string", line: "number", to: "string", version: "number" } },
          output: { object: { line: "number", to: "string" } },
        },
      },
      {
        operationId: "a8db8bad-94b9-5054-8441-ff9a206cbbe0",
        name: "bottles",
        label: "Read bottles",
        tableId: "e1f582ec-49d5-5a66-a4e6-38b011307c47",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [
          "197c62a9-7b80-58cf-893e-a254619964fe",
          "82a98c6a-f2fc-5be4-9c09-963e5c89f746",
          "01e9ac04-bc5e-5b76-9118-b0bd8c9774cd",
          "a8f3620e-b8d5-5800-b46f-8de80fac645e",
          "c495d56a-a573-5333-9f47-95923ab0c268",
        ],
      },
      {
        operationId: "27d89b1d-e186-5ffc-ae93-2bfe1fd026b8",
        name: "open",
        label: "Open a bottle",
        tableId: "e1f582ec-49d5-5a66-a4e6-38b011307c47",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { line: "number" } },
          output: { object: { bottle: "number", line: "number" } },
        },
      },
      {
        operationId: "fcbda8be-3eaf-5c0d-86e0-925278c82af5",
        name: "empty",
        label: "Empty a bottle",
        tableId: "e1f582ec-49d5-5a66-a4e6-38b011307c47",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { bottle: "number", line: "number", version: "number" } },
          output: { object: { bottle: "number", lines: "number" } },
        },
      },
      {
        operationId: "241f549f-0a93-595a-aba2-85447217f892",
        name: "crates",
        label: "Read crates",
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [
          "c63b07af-5095-5dd3-ba7d-5aea3dbd85b6",
          "48650626-3699-5f17-9c5a-07e2fc6dfc3a",
          "1d855f9c-1fe2-5a97-88f7-647ceaf0de0d",
          "3c86cb45-5fe8-5271-a14c-a25550d287fc",
          "23272e2e-b031-5eb6-8dc7-1ac88faa2951",
          "e9471087-12d7-5cca-bfb2-b2056fe804a1",
          "d5fd2a11-c48b-55c3-bf2c-2c308c223670",
          "c5a4955e-94c4-5f1c-9b51-afa75abf7b64",
        ],
      },
      {
        operationId: "c249e890-400c-5109-aa2b-8051082c234d",
        name: "tide",
        label: "Bring in a crate",
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { crate: "number" } },
          output: { object: { crate: "number", line: "number" } },
        },
      },
      {
        operationId: "d2328336-3b84-5c28-ade9-83a11fd14ee1",
        name: "unpack",
        label: "Open a crate",
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { crate: "number", line: "number", world: "string" } },
          output: { object: { crate: "number", pieces: "string" } },
        },
      },
      {
        operationId: "98a42c88-7b33-57b3-b46a-c5ecdd6ad010",
        name: "keep",
        label: "Clear a crate",
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { crate: "number" } },
          output: { object: { crate: "number", lines: "number" } },
        },
      },
      {
        operationId: "55de5b84-78ed-586b-ad5e-6beac780b9a3",
        name: "forfeit",
        label: "Turn off a crate's par",
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { crate: "number" } },
          output: { object: { crate: "number" } },
        },
      },
      {
        operationId: "060e8d8c-6c5c-58ab-8c77-e87ce0cc6df6",
        name: "stow",
        label: "Put a crate's pieces away",
        tableId: "495d3070-4604-50f9-9db6-d9359e3708d8",
        kind: "action",
        access: "owner",
        readOnly: false,
        fieldIds: [],
        contract: {
          input: { object: { crate: "number" } },
          output: { object: { crate: "number" } },
        },
      },
      // A Word cell edit in the table takes the first edit operation that lists Word, so rewrite stays ahead of pack,
      // here and in dataset.json.
      {
        operationId: "accad81b-ed9a-5ea4-a1de-dabb8d084537",
        name: "pack",
        label: "Repack a crate's piece",
        tableId: "6f11c623-23f3-56f0-a2fa-9ec7f9c83a1c",
        kind: "edit",
        access: "owner",
        readOnly: false,
        fieldIds: ["2257a409-09a6-54f4-88a0-74069dae9a13"],
        reversible: true,
      },
    ],
  };

  const q = (name) => '"' + name + '"';
  const own = (object, key) => Object.hasOwn(object, key);
  function object(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }
  function invalid(ctx) {
    ctx.refuse("invalid_input", "Check the fields and try again.");
  }
  function write(ctx, sql, params) {
    try {
      return ctx.db.execute(sql, params);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/UNIQUE constraint failed/.test(message))
        ctx.refuse("not_unique", "A record already uses this value. Choose another value.");
      if (
        /FOREIGN KEY constraint failed|Unknown related record|Record is still linked/.test(message)
      )
        ctx.refuse("relation_conflict", "Check the linked records before making this change.");
      throw error;
    }
  }
  function valid(field, value) {
    if (value === null) return !field.required;
    switch (field.type) {
      case "number":
        return typeof value === "number" && Number.isFinite(value);
      case "checkbox":
        return typeof value === "boolean";
      case "text":
        return typeof value === "string";
      case "date": {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const time = new Date(value + "T00:00:00.000Z");
        return Number.isFinite(time.getTime()) && time.toISOString().slice(0, 10) === value;
      }
      case "url":
        return typeof value === "string" && /^https?:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/i.test(value);
      case "select":
        return field.options.includes(value);
      case "multi-select":
        return (
          Array.isArray(value) &&
          value.every((item) => field.options.includes(item)) &&
          new Set(value).size === value.length
        );
      case "attachment":
        return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
      case "relation": {
        const table = definition.tables.find((table) => table.tableId === field.relation.tableId);
        const target = table.fields.find((item) => item.fieldId === field.relation.fieldId);
        const scalar = (item) =>
          target.type === "number"
            ? typeof item === "number" &&
              Number.isFinite(item) &&
              (target.sqlColumn !== table.primaryKey || Number.isSafeInteger(item))
            : typeof item === "string";
        return field.relation.many
          ? Array.isArray(value) &&
              value.length <= 100 &&
              value.every(scalar) &&
              new Set(value).size === value.length
          : scalar(value);
      }
    }
    return false;
  }
  function encode(field, value) {
    if (value === null) return null;
    return field.type === "checkbox"
      ? Number(value)
      : field.type === "multi-select" || field.relation?.many
        ? JSON.stringify(value)
        : value;
  }
  function decode(field, value) {
    if (value === null) return null;
    return field.type === "checkbox"
      ? value === 1
      : field.type === "multi-select" || field.relation?.many
        ? JSON.parse(value)
        : value;
  }
  function values(ctx, table, operation, input) {
    if (!object(input) || Object.keys(input).some((id) => !operation.fieldIds.includes(id)))
      invalid(ctx);
    return Object.entries(input).map(([id, value]) => {
      const field = table.fields.find((field) => field.fieldId === id);
      if (
        !valid(field, value) ||
        (field.sqlColumn === table.primaryKey &&
          field.type === "number" &&
          !Number.isSafeInteger(value))
      )
        invalid(ctx);
      if (field.type === "attachment" && value !== null) ctx.files.attach(value);
      return { field, value: encode(field, value) };
    });
  }
  function recordId(ctx, primary, id) {
    if (
      primary.type === "number" ? !Number.isSafeInteger(id) : typeof id !== "string" || !id.length
    )
      invalid(ctx);
    return id;
  }
  function projected(table, fields, row) {
    return {
      id: row[table.primaryKey],
      version: row._record_version,
      values: Object.fromEntries(
        fields.map((field) => [field.fieldId, decode(field, row[field.sqlColumn])]),
      ),
    };
  }
  globalThis.operations = Object.fromEntries(
    definition.operations.map((operation) => [
      operation.name,
      (ctx, input) => {
        if (
          ctx.caller.kind !== "owner" &&
          ctx.caller.kind !== "automation" &&
          operation.access !== "link" &&
          !(
            operation.kind === "read" &&
            operation.access === "helper" &&
            (ctx.caller.kind === "link" || ctx.caller.kind === "named") &&
            ctx.caller.approvedRead === operation.operationId
          ) &&
          !(
            operation.access === "helper" &&
            ctx.caller.kind === "named" &&
            ctx.caller.helper === true
          )
        )
          ctx.refuse("forbidden", "You do not have access to this operation.");
        if (!object(input)) invalid(ctx);
        const table = definition.tables.find((table) => table.tableId === operation.tableId);
        const primary = table.fields.find((field) => field.sqlColumn === table.primaryKey);
        const fields = table.fields.filter((field) => operation.fieldIds.includes(field.fieldId));
        const name = q(table.sqlName),
          pk = q(table.primaryKey);
        if (operation.kind === "read") {
          if (
            Object.keys(input).some(
              (key) =>
                ![
                  "limit",
                  "after",
                  "search",
                  "filters",
                  "sort",
                  "range",
                  "group",
                  "groupBy",
                  "groupAfter",
                ].includes(key),
            )
          )
            invalid(ctx);
          const limit = input.limit === undefined ? 50 : input.limit;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid(ctx);
          let sortField = primary,
            direction = "asc";
          if (input.sort !== undefined) {
            if (
              !object(input.sort) ||
              Object.keys(input.sort).some((key) => !["fieldId", "direction"].includes(key))
            )
              invalid(ctx);
            sortField = fields.find((field) => field.fieldId === input.sort.fieldId);
            direction = input.sort.direction;
            if (
              !sortField ||
              !["asc", "desc"].includes(direction) ||
              ["attachment", "multi-select"].includes(sortField.type) ||
              sortField.relation?.many
            )
              invalid(ctx);
          }
          const column = q(sortField.sqlColumn),
            terms = [],
            params = [],
            compare = direction === "asc" ? ">" : "<";
          if (input.after !== undefined && input.after !== null) {
            const cursor = input.after;
            if (
              !object(cursor) ||
              Object.keys(cursor).some((key) => !["id", "value"].includes(key)) ||
              !own(cursor, "value") ||
              !valid(sortField, cursor.value)
            )
              invalid(ctx);
            const id = recordId(ctx, primary, cursor.id),
              value = encode(sortField, cursor.value);
            if (value === null) {
              terms.push(
                "(" +
                  column +
                  " IS NOT NULL OR (" +
                  column +
                  " IS NULL AND " +
                  pk +
                  compare +
                  "?))",
              );
              params.push(id);
            } else {
              terms.push(
                "(" + column + compare + "? OR (" + column + " = ? AND " + pk + compare + "?))",
              );
              params.push(value, value, id);
            }
          }
          if (input.search !== undefined) {
            if (typeof input.search !== "string" || input.search.length > 200) invalid(ctx);
            const searchable = fields.filter((field) =>
              ["text", "url", "select"].includes(field.type),
            );
            if (!searchable.length) terms.push("0");
            else {
              params.push(input.search);
              terms.push(
                "(" +
                  searchable
                    .map(
                      (field) =>
                        "instr(lower(" +
                        q(field.sqlColumn) +
                        "),lower(?" +
                        params.length +
                        ")) > 0",
                    )
                    .join(" OR ") +
                  ")",
              );
            }
          }
          if (input.filters !== undefined) {
            if (!Array.isArray(input.filters) || input.filters.length > 20) invalid(ctx);
            for (const filter of input.filters) {
              if (
                !object(filter) ||
                Object.keys(filter).some((key) => !["fieldId", "value"].includes(key))
              )
                invalid(ctx);
              const field = fields.find((field) => field.fieldId === filter.fieldId);
              if (!field || !valid(field, filter.value)) invalid(ctx);
              terms.push(q(field.sqlColumn) + " IS ?");
              params.push(encode(field, filter.value));
            }
          }
          if (input.group !== undefined) {
            const group = input.group,
              field = object(group) && fields.find((field) => field.fieldId === group.fieldId);
            if (
              !field ||
              Object.keys(group).some((key) => !["fieldId", "value"].includes(key)) ||
              !valid(field, group.value)
            )
              invalid(ctx);
            terms.push(q(field.sqlColumn) + " IS ?");
            params.push(encode(field, group.value));
          }
          if (input.range !== undefined) {
            const range = input.range,
              field = object(range) && fields.find((field) => field.fieldId === range.fieldId);
            if (
              !field ||
              field.type !== "date" ||
              Object.keys(range).some((key) => !["fieldId", "start", "end"].includes(key)) ||
              typeof range.start !== "string" ||
              typeof range.end !== "string" ||
              !valid(field, range.start) ||
              !valid(field, range.end) ||
              range.start >= range.end
            )
              invalid(ctx);
            terms.push(q(field.sqlColumn) + " >= ? AND " + q(field.sqlColumn) + " < ?");
            params.push(range.start, range.end);
          }
          if (input.groupBy !== undefined) {
            const field = fields.find((field) => field.fieldId === input.groupBy);
            if (
              !field ||
              ["attachment", "multi-select"].includes(field.type) ||
              field.relation?.many ||
              input.after !== undefined ||
              input.sort !== undefined ||
              limit > 8
            )
              invalid(ctx);
            const group = q(field.sqlColumn);
            if (input.groupAfter !== undefined) {
              const cursor = input.groupAfter;
              if (
                !object(cursor) ||
                Object.keys(cursor).length !== 1 ||
                !own(cursor, "value") ||
                !valid(field, cursor.value)
              )
                invalid(ctx);
              if (cursor.value === null) terms.push(group + " IS NOT NULL");
              else {
                terms.push(group + " > ?");
                params.push(encode(field, cursor.value));
              }
            }
            params.push(limit + 1);
            const rows = ctx.db.query(
              "SELECT DISTINCT " +
                group +
                " AS value FROM " +
                name +
                (terms.length ? " WHERE " + terms.join(" AND ") : "") +
                " ORDER BY " +
                group +
                " ASC NULLS FIRST LIMIT ?",
              params,
            );
            const more = rows.length > limit;
            if (more) rows.pop();
            return {
              groupBy: field.fieldId,
              groups: rows.map((row) => decode(field, row.value)),
              nextGroupCursor: more ? { value: decode(field, rows[rows.length - 1].value) } : null,
            };
          }
          if (input.groupAfter !== undefined) invalid(ctx);
          const selected = [
            ...new Set([
              table.primaryKey,
              "_record_version",
              sortField.sqlColumn,
              ...fields.map((field) => field.sqlColumn),
            ]),
          ]
            .map(q)
            .join(",");
          params.push(limit + 1);
          const rows = ctx.db.query(
            "SELECT " +
              selected +
              " FROM " +
              name +
              (terms.length ? " WHERE " + terms.join(" AND ") : "") +
              " ORDER BY " +
              column +
              " " +
              direction +
              " NULLS FIRST," +
              pk +
              " " +
              direction +
              " LIMIT ?",
            params,
          );
          const more = rows.length > limit;
          if (more) rows.pop();
          const last = rows[rows.length - 1];
          return {
            rows: rows.map((row) => projected(table, fields, row)),
            nextCursor: more
              ? { id: last[table.primaryKey], value: decode(sortField, last[sortField.sqlColumn]) }
              : null,
            ...(input.range ? { range: input.range } : {}),
            ...(input.group ? { group: input.group } : {}),
          };
        }
        if (operation.kind === "create") {
          if (Object.keys(input).some((key) => key !== "values")) invalid(ctx);
          const supplied = values(ctx, table, operation, input.values);
          let id = supplied.find((entry) => entry.field.sqlColumn === table.primaryKey)?.value;
          if (id === undefined) {
            if (primary.type !== "text") invalid(ctx);
            id = ctx.requestId;
            supplied.push({ field: primary, value: id });
          }
          recordId(ctx, primary, id);
          for (const field of table.fields)
            if (
              field.required &&
              !own(field, "default") &&
              !supplied.some((entry) => entry.field.fieldId === field.fieldId)
            )
              invalid(ctx);
          write(
            ctx,
            "INSERT INTO " +
              name +
              " (" +
              supplied.map((entry) => q(entry.field.sqlColumn)).join(",") +
              ") VALUES (" +
              supplied.map(() => "?").join(",") +
              ")",
            supplied.map((entry) => entry.value),
          );
          return { id, version: 1 };
        }
        if (
          Object.keys(input).some(
            (key) =>
              !["id", "expectedVersion", ...(operation.kind === "edit" ? ["values"] : [])].includes(
                key,
              ),
          )
        )
          invalid(ctx);
        const id = recordId(ctx, primary, input.id);
        if (
          !Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion < 1 ||
          input.expectedVersion >= Number.MAX_SAFE_INTEGER
        )
          invalid(ctx);
        const current = ctx.db.query(
          "SELECT " +
            [
              ...new Set([
                table.primaryKey,
                "_record_version",
                ...fields.map((field) => field.sqlColumn),
              ]),
            ]
              .map(q)
              .join(",") +
            " FROM " +
            name +
            " WHERE " +
            pk +
            "=?",
          [id],
        )[0];
        if (!current) ctx.refuse("not_found", "This record no longer exists. Refresh the table.");
        if (current._record_version !== input.expectedVersion)
          ctx.refuse("stale_record", "This record changed. Refresh the table before editing it.");
        if (operation.kind === "delete") {
          write(ctx, "DELETE FROM " + name + " WHERE " + pk + '=? AND "_record_version"=?', [
            id,
            input.expectedVersion,
          ]);
          return { id, version: input.expectedVersion, deleted: true };
        }
        const supplied = values(ctx, table, operation, input.values);
        if (!supplied.length) invalid(ctx);
        write(
          ctx,
          "UPDATE " +
            name +
            " SET " +
            supplied.map((entry) => q(entry.field.sqlColumn) + "=?").join(",") +
            ',"_record_version"="_record_version"+1 WHERE ' +
            pk +
            '=? AND "_record_version"=' +
            input.expectedVersion,
          [...supplied.map((entry) => entry.value), id],
        );
        return {
          id,
          version: input.expectedVersion + 1,
          priorValues: Object.fromEntries(
            supplied.map((entry) => [
              entry.field.fieldId,
              decode(entry.field, current[entry.field.sqlColumn]),
            ]),
          ),
        };
      },
    ]),
  );

  // Written for the island.
  const WORD = "2257a409-09a6-54f4-88a0-74069dae9a13";
  const VISITOR = 1;
  const MOST_LINES = 50;
  // The visitor line's Where is a region; a new thing washes up on that region's shore.
  const SHORE_OF = { south: "beach", yard: "north-shore", islet: "islet-shore" };
  // Keep in step with SPOTS in game/world.ts; the example's test checks both lists.
  const SPOTS = new Set([
    "beach",
    "cove",
    "north-shore",
    "islet-shore",
    "barrel",
    "lamp",
    "bank",
    "gate",
    "shelf",
    "hearth",
    "board",
    "beacon",
    "stream",
    "bay",
    "strait-1",
    "strait-2",
    "strait-3",
    "bay-floor",
    "strait-floor-1",
    "strait-floor-2",
    "strait-floor-3",
    "nest",
    "ledge",
    "pack",
  ]);
  // The sky's line decides day and night. It never moves, and nothing moves into the sky.
  const SKY = 6;
  // The gate's key, which opens the gate only on its own line.
  const KEY = 4;
  // Things reach Gull Rock only from open water or the visitor's hands, and a sea floor only from the water above
  // it, the way the laws move them. Nothing is put in the nest, and hands can't reach Gull Rock or a sea floor.
  // Keep in step with game/laws.ts and Game.reach.
  const FLOOR_UNDER = {
    bay: "bay-floor",
    "strait-1": "strait-floor-1",
    "strait-2": "strait-floor-2",
    "strait-3": "strait-floor-3",
  };
  const FLOORS = Object.values(FLOOR_UNDER);
  function reaches(from, to) {
    if (to === "nest") return false;
    if (to === "pack") return from !== "nest" && from !== "ledge" && !FLOORS.includes(from);
    if (to === "ledge") return own(FLOOR_UNDER, from) || from === "pack";
    if (!FLOORS.includes(to)) return true;
    return own(FLOOR_UNDER, from) && FLOOR_UNDER[from] === to;
  }
  const generatedRewrite = globalThis.operations.rewrite;

  function ownerOnly(ctx) {
    if (ctx.caller.kind !== "owner" && ctx.caller.kind !== "automation")
      ctx.refuse("forbidden", "You do not have access to this operation.");
  }

  function cleanWord(ctx, value) {
    if (typeof value !== "string") invalid(ctx);
    const word = value.trim().replace(/\s+/g, " ");
    if (!word) ctx.refuse("invalid_input", "Write a word.");
    if (/[\u0000-\u001f\u007f]/.test(word))
      ctx.refuse("invalid_input", "Write the word without control characters.");
    if (word.length > 24) ctx.refuse("invalid_input", "Keep the word to 24 characters or fewer.");
    return word;
  }

  // Write takes only a Word. It numbers the line and puts the thing on the visitor's shore.
  globalThis.operations.write = (ctx, input) => {
    ownerOnly(ctx);
    if (
      !object(input) ||
      Object.keys(input).some((key) => key !== "values") ||
      !object(input.values)
    )
      invalid(ctx);
    const keys = Object.keys(input.values);
    if (keys.length !== 1 || keys[0] !== WORD) invalid(ctx);
    const word = cleanWord(ctx, input.values[WORD]);
    const { count, last } = ctx.db.query(
      'SELECT COUNT(*) AS count, MAX("line") AS last FROM "things"',
      [],
    )[0];
    if (count >= MOST_LINES)
      ctx.refuse("ledger_full", "The beach is full. Rewrite something instead.");
    const visitor = ctx.db.query('SELECT "place" FROM "things" WHERE "line"=?', [VISITOR])[0];
    const id = (last ?? 0) + 1;
    const place = (visitor && own(SHORE_OF, visitor.place) && SHORE_OF[visitor.place]) || "beach";
    write(ctx, 'INSERT INTO "things" ("line","word","place") VALUES (?,?,?)', [id, word, place]);
    return { id, version: 1 };
  };

  // What a word is, read the way game/world.ts reads it with the shipped world.json, which this can't read: each name
  // the island knows, with the flags the laws below look at (h heavy, b burns, t hot, r brief, f tasty), then the
  // aliases. The example's test checks both against world.ts.
  const KINDS = {
    plank: "b",
    stone: "h",
    shell: "h",
    key: "",
    nest: "b",
    compass: "b",
    map: "b",
    embers: "tr",
    fire: "t",
    lantern: "",
    feather: "b",
    kite: "b",
    fish: "f",
    bread: "bf",
    coin: "",
    bell: "h",
    anchor: "h",
    lens: "h",
    cat: "",
    crab: "h",
    bottle: "",
    moon: "",
    sun: "",
    visitor: "",
    ash: "",
    sticks: "b",
    tree: "",
    crate: "",
    "empty bottle": "h",
  };
  const ALIASES = Object.fromEntries(
    [
      "fire torch flame candle campfire bonfire blaze match inferno fireball",
      "embers ember coal coals cinder",
      "lantern lamp light lightbulb flashlight bulb firefly glowworm star",
      "stone rock brick boulder pebble rocks block weight statue",
      "anchor anvil",
      "plank log driftwood wood board stick branch door box barrel",
      "coin gem ring spoon jewel diamond gold treasure crown necklace mirror fork knife",
      "bread apple cake cheese sandwich pie food biscuit cookie",
      "fish worm sardine shrimp squid minnow",
      "feather bird leaf",
      "map paper letter book note scroll chart",
      "kite balloon umbrella",
      "lens glass magnifier spyglass telescope",
      "crab lobster",
      "cat kitten kitty",
      "shell clam oyster conch seashell",
      "sun sunshine sunlight daylight day morning dawn sunrise",
      "moon night moonlight",
      "boat canoe ship raft kayak dinghy bridge",
      "bell gong chime",
      "sticks twig twigs kindling",
      "ash dust soot ashes",
    ].flatMap((line) => {
      const [name, ...aliases] = line.split(" ");
      return aliases.map((alias) => [alias, name]);
    }),
  );
  function singular(name) {
    if (name.endsWith("ies") && name.length > 4) return `${name.slice(0, -3)}y`;
    if (/(ches|shes|xes|sses)$/.test(name)) return name.slice(0, -2);
    if (name.endsWith("s") && !name.endsWith("ss") && name.length > 3) return name.slice(0, -1);
    return name;
  }
  function lookup(name) {
    for (const candidate of [name, singular(name)]) {
      if (own(KINDS, candidate)) return candidate;
      if (own(ALIASES, candidate) && own(KINDS, ALIASES[candidate])) return ALIASES[candidate];
    }
    return null;
  }
  function named(word) {
    const words = word
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .split(/\s+/)
      .filter(Boolean);
    while (words.length > 1 && ARTICLES.includes(words[0])) words.shift();
    const name = words.join(" ");
    return lookup(name) ?? lookup(words.at(-1) ?? "") ?? name;
  }
  const flags = (word) => (own(KINDS, named(word)) ? KINDS[named(word)] : "");

  // What each law writes, and where it acts. Keep in step with game/laws.ts.
  const LAW_WORD = { fire: "ash", out: "ash", doused: "ash", high: "sticks" };
  const BURNS_AT = [
    "barrel",
    "lamp",
    "bank",
    "gate",
    "shelf",
    "hearth",
    "board",
    "beacon",
    "nest",
    "ledge",
  ];
  const WET = ["stream", ...Object.keys(FLOOR_UNDER), ...FLOORS];
  // Whether the law would make this rewrite on the table as it is now. Fire needs something hot beside what burns, out
  // needs nothing left to burn, doused needs water, and high needs something heavy in the nest.
  function lawMakes(ctx, law, line, word) {
    if (!own(LAW_WORD, law) || LAW_WORD[law] !== word) return false;
    const thing = ctx.db.query('SELECT "word","place" FROM "things" WHERE "line"=?', [line])[0];
    if (!thing) return false;
    const is = flags(thing.word);
    const at = thing.place;
    const others = ctx.db
      .query('SELECT "word" FROM "things" WHERE "place"=? AND "line"<>?', [at, line])
      .map((other) => flags(other.word));
    const beside = (flag) => others.some((other) => other.includes(flag));
    // Fire waits while the nest law has something to drop, then takes the lowest-numbered thing that burns beside
    // something hot, wherever that is.
    if (law === "fire") {
      const placed = ctx.db.query('SELECT "line","word","place" FROM "things" ORDER BY "line"', []);
      const atNest = placed.filter((other) => other.place === "nest");
      if (atNest.length && !atNest.some((other) => named(other.word) === "nest")) return false;
      const first = placed.find(
        (other) =>
          BURNS_AT.includes(other.place) &&
          flags(other.word).includes("b") &&
          placed.some(
            (hot) =>
              hot.line !== other.line && hot.place === other.place && flags(hot.word).includes("t"),
          ),
      );
      return first?.line === line;
    }
    if (law === "out")
      return (
        is.includes("t") &&
        is.includes("r") &&
        at !== "hearth" &&
        !(BURNS_AT.includes(at) && beside("b"))
      );
    if (law === "doused") return is.includes("t") && WET.includes(at);
    return named(thing.word) === "nest" && at === "nest" && beside("h");
  }

  // The island's laws rewrite through here too, and name their law. A law's rewrite isn't the person's change, so the
  // open bottle or crate doesn't count it. This operation decides that from the table, whatever the caller names: a
  // rewrite the named law wouldn't make here counts like any other, and so does "ash" typed in Things.
  globalThis.operations.rewrite = (ctx, input) => {
    ownerOnly(ctx);
    let law = object(input) && own(input, "law") ? input.law : null;
    if (law !== null) {
      const { law: _law, ...rest } = input;
      input = rest;
    }
    if (object(input) && object(input.values) && own(input.values, WORD))
      input = { ...input, values: { ...input.values, [WORD]: cleanWord(ctx, input.values[WORD]) } };
    if (law !== null) {
      if (typeof law !== "string" || !object(input.values)) invalid(ctx);
      if (!lawMakes(ctx, law, input.id, input.values[WORD])) law = null;
    }
    const result = generatedRewrite(ctx, input);
    if (law !== null) {
      ctx.db.execute(
        'UPDATE "bottles" SET "since"="since"+1,"_record_version"="_record_version"+1 WHERE "lines" IS NULL',
        [],
      );
      ctx.db.execute(
        `UPDATE "crates" SET "since"="since"+1,"_record_version"="_record_version"+1
          WHERE "since" IS NOT NULL AND "lines" IS NULL`,
        [],
      );
    }
    return result;
  };

  // The moves the laws and the boat make: anything else goes through the visitor's hands. Keep in step with
  // game/laws.ts and Game.board.
  const CURRENT_TO = {
    stream: "cove",
    bay: "beach",
    "strait-1": "islet-shore",
    "strait-2": "islet-shore",
    "strait-3": "islet-shore",
  };
  const LAW_MOVES = [
    "nest bay",
    "hearth shelf",
    "ledge beach",
    "ledge bay",
    "north-shore islet-shore",
    "islet-shore north-shore",
  ];
  function natural(from, to) {
    if (from === "pack" || to === "pack" || LAW_MOVES.includes(`${from} ${to}`)) return true;
    if (own(CURRENT_TO, from) && CURRENT_TO[from] === to) return true;
    if (own(FLOOR_UNDER, from) && (FLOOR_UNDER[from] === to || to === "ledge")) return true;
    return own(FLOOR_UNDER, to) && FLOOR_UNDER[to] === from;
  }
  function forfeitOpen(ctx) {
    ctx.db.execute(
      `UPDATE "crates" SET "fair"=0,"_record_version"="_record_version"+1
        WHERE "since" IS NOT NULL AND "lines" IS NULL AND "fair"=1`,
      [],
    );
  }

  // Move changes only Where, so it leaves the record version alone: a move never makes a Word edit or an
  // Undo stale. It refuses when the thing has moved or been rewritten since the caller looked.
  globalThis.operations.move = (ctx, input) => {
    ownerOnly(ctx);
    if (
      !object(input) ||
      Object.keys(input).some((key) => !["line", "version", "from", "to"].includes(key)) ||
      !Number.isSafeInteger(input.line) ||
      !Number.isSafeInteger(input.version) ||
      typeof input.from !== "string" ||
      typeof input.to !== "string"
    )
      invalid(ctx);
    const allowed =
      input.line === VISITOR ? own(SHORE_OF, input.to) : input.line !== SKY && SPOTS.has(input.to);
    if (!allowed || input.to === input.from)
      ctx.refuse("invalid_input", "That isn't a place on the island.");
    if (!reaches(input.from, input.to))
      ctx.refuse(
        "invalid_input",
        input.to === "pack"
          ? "Hands can't reach that from here."
          : "Only the sea or the gull puts things there.",
      );
    const current = ctx.db.query('SELECT "place","_record_version" FROM "things" WHERE "line"=?', [
      input.line,
    ])[0];
    if (!current) ctx.refuse("not_found", "This record no longer exists. Refresh the table.");
    if (current.place !== input.from || current._record_version !== input.version)
      ctx.refuse("stale_record", "This thing changed before the island could move it.");
    if (
      input.to === "pack" &&
      ctx.db.query('SELECT 1 AS held FROM "things" WHERE "place"=?', ["pack"]).length
    )
      ctx.refuse("hands_full", "The visitor is already carrying something.");
    ctx.db.execute('UPDATE "things" SET "place"=? WHERE "line"=?', [input.to, input.line]);
    // This can't tell the app from a table edit or an agent, so it judges the move: one that neither hands nor a law
    // could make, while a crate is open, costs its mark.
    if (input.line !== VISITOR && !natural(input.from, input.to)) forfeitOpen(ctx);
    // Moved, it's been brought: the open bottle stops counting it as already there.
    const mark = ` ${input.line} `;
    ctx.db.execute(
      `UPDATE "bottles" SET "stood"=TRIM(REPLACE(' '||"stood"||' ',?,' ')),"_record_version"="_record_version"+1
        WHERE "lines" IS NULL AND INSTR(' '||"stood"||' ',?)>0`,
      [mark, mark],
    );
    return { line: input.line, to: input.to };
  };

  // The bottles the island has opened, one row each, so a read bottle and its count outlast a reload or a rewrite.
  // Keep in step with MESSAGES in game/bottles.ts.
  const BOTTLES = 5;
  const EMPTY = "empty bottle";
  // The game skips these leading words (ARTICLES in game/world.ts), then reads "A Bottle!" or "half empty bottle" by
  // its last word, so either opens here too. Only "empty bottle" itself, such as "an empty bottle", is the empty, so
  // Open is no stricter than the game and no looser.
  const ARTICLES = [
    "a",
    "an",
    "the",
    "some",
    "my",
    "your",
    "one",
    "another",
    "big",
    "small",
    "little",
  ];
  function sealed(word) {
    const words = word
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, " ")
      .trim()
      .split(/\s+/);
    while (words.length > 1 && ARTICLES.includes(words[0])) words.shift();
    const name = words.join(" ");
    return /^bottles?$/.test(words.at(-1)) && name !== EMPTY && name !== `${EMPTY}s`;
  }
  // An empty fills and sinks just off the shore it washed up on, so read bottles don't bury what's written next.
  const SINKS_TO = {
    beach: "bay-floor",
    "north-shore": "strait-floor-1",
    "islet-shore": "strait-floor-3",
  };
  // Where a bottle's answer has to be brought to. Keep in step with game/bottles.ts.
  const ANSWERED = [
    "ledge",
    "nest",
    "bay-floor",
    "strait-floor-1",
    "strait-floor-2",
    "strait-floor-3",
  ];

  // Open makes a line the next bottle, whatever it reads later. One is open at a time. Since is the ledger's change
  // count then: a written line starts at version 1 and each rewrite or Undo adds one, while a move adds none. Stood
  // lists what's already on Gull Rock and the sea floors, which the bottle doesn't count until it moves.
  globalThis.operations.open = (ctx, input) => {
    ownerOnly(ctx);
    if (
      !object(input) ||
      Object.keys(input).some((key) => key !== "line") ||
      !Number.isSafeInteger(input.line)
    )
      invalid(ctx);
    const { opened, unread } = ctx.db.query(
      'SELECT COUNT(*) AS opened, COUNT(*) - COUNT("lines") AS unread FROM "bottles"',
      [],
    )[0];
    if (unread) ctx.refuse("bottle_open", "A bottle is already open.");
    if (opened >= BOTTLES) ctx.refuse("bottles_read", "Every bottle has been read.");
    const opening = ctx.db.query('SELECT "word" FROM "things" WHERE "line"=?', [input.line])[0];
    if (!opening) ctx.refuse("not_found", "This record no longer exists. Refresh the table.");
    if (!sealed(opening.word)) ctx.refuse("invalid_input", "Only a bottle opens.");
    const { changes } = ctx.db.query(
      'SELECT SUM("_record_version") AS changes FROM "things"',
      [],
    )[0];
    const stood = ctx.db
      .query(
        `SELECT "line" FROM "things" WHERE "place" IN (${ANSWERED.map(() => "?").join(",")}) ORDER BY "line"`,
        ANSWERED,
      )
      .map((row) => row.line)
      .join(" ");
    const bottle = opened + 1;
    write(ctx, 'INSERT INTO "bottles" ("bottle","line","since","stood") VALUES (?,?,?,?)', [
      bottle,
      input.line,
      changes,
      stood,
    ]);
    return { bottle, line: input.line };
  };

  // Empty reads the open bottle: its Word becomes "empty bottle" as a rewrite would, it sinks off its shore, and
  // Lines keeps the changes made since it opened. It refuses when the bottle or its line changed after the caller looked.
  globalThis.operations.empty = (ctx, input) => {
    ownerOnly(ctx);
    if (
      !object(input) ||
      Object.keys(input).some((key) => !["bottle", "line", "version"].includes(key)) ||
      ![input.bottle, input.line, input.version].every((value) => Number.isSafeInteger(value))
    )
      invalid(ctx);
    const open = ctx.db.query('SELECT "line","since","lines" FROM "bottles" WHERE "bottle"=?', [
      input.bottle,
    ])[0];
    if (!open || open.line !== input.line || open.lines !== null)
      ctx.refuse("stale_record", "This bottle changed. Refresh the table.");
    const thing = ctx.db.query('SELECT "_record_version","place" FROM "things" WHERE "line"=?', [
      input.line,
    ])[0];
    if (!thing || thing._record_version !== input.version)
      ctx.refuse("stale_record", "This thing changed before the island could read it.");
    const { lines } = ctx.db.query(
      'SELECT MAX(SUM("_record_version")-?,0) AS lines FROM "things"',
      [open.since],
    )[0];
    ctx.db.execute(
      'UPDATE "things" SET "word"=?,"place"=?,"_record_version"="_record_version"+1 WHERE "line"=?',
      [EMPTY, own(SINKS_TO, thing.place) ? SINKS_TO[thing.place] : thing.place, input.line],
    );
    ctx.db.execute(
      'UPDATE "bottles" SET "lines"=?,"_record_version"="_record_version"+1 WHERE "bottle"=?',
      [lines, input.bottle],
    );
    return { bottle: input.bottle, lines };
  };

  // After the bottles, crates. What each brings, in line order, and where. Keep in step with CRATES in game/crates.ts;
  // the example's test checks both.
  const PIECES = [
    [
      ["nest", "nest"],
      ["map", "nest"],
    ],
    [["coin", "ledge"]],
    [
      ["map", "nest"],
      ["map", "nest"],
      ["coin", "nest"],
      ["nest", "nest"],
    ],
    [["coin", "beacon"]],
    [
      ["plank", "hearth"],
      ["map", "shelf"],
    ],
    [
      ["letter", "nest"],
      ["nest", "nest"],
      ["map", "nest"],
    ],
    [
      ["letter", "nest"],
      ["nest", "nest"],
    ],
    [
      ["coin", "nest"],
      ["coin", "nest"],
      ["fish", "nest"],
      ["nest", "nest"],
    ],
    [
      ["coin", "nest"],
      ["coin", "nest"],
      ["bread", "nest"],
      ["nest", "nest"],
    ],
    [
      ["coin", "nest"],
      ["fish", "nest"],
      ["nest", "nest"],
      ["fish", "ledge"],
    ],
    [["anchor", "bay-floor"]],
    [
      ["torch", "barrel"],
      ["fish", "ledge"],
    ],
    [["anchor", "bay-floor"]],
    [
      ["map", "nest"],
      ["nest", "nest"],
    ],
    [
      ["coin", "nest"],
      ["bread", "nest"],
      ["compass", "nest"],
      ["nest", "nest"],
    ],
    [["crab", "strait-floor-1"]],
    [
      ["bottle", "nest"],
      ["nest", "nest"],
    ],
    [["map", "barrel"]],
    [
      ["crab", "strait-floor-1"],
      ["embers", "hearth"],
    ],
    [
      ["map", "nest"],
      ["nest", "nest"],
      ["anchor", "bay-floor"],
    ],
    [["crab", "strait-floor-1"]],
    [
      ["map", "nest"],
      ["nest", "nest"],
      ["bottle", "nest"],
    ],
    [
      ["lens", "bay-floor"],
      ["crab", "bay-floor"],
      ["lens", "bay-floor"],
    ],
    [
      ["bottle", "nest"],
      ["coin", "nest"],
      ["map", "nest"],
      ["nest", "nest"],
    ],
  ];
  // What each crate's goal asks of its pieces: which piece, what it must be called, and the area it must be in, if
  // any. Keep in step with CRATES and AREAS in game/crates.ts; the example's test checks both.
  const GOALS = [
    [[1, "map", "shore"]],
    [[0, "coin", "shore"]],
    [
      [0, "ash", ""],
      [1, "ash", ""],
      [2, "coin", "shore"],
    ],
    [[0, "coin", "ledge"]],
    [
      [0, "embers", "hearth"],
      [1, "map", ""],
    ],
    [
      [0, "map", "shore"],
      [2, "ash", ""],
    ],
    [
      [0, "map", "shore"],
      [1, "nest", ""],
    ],
    [
      [0, "coin", "shore"],
      [1, "coin", "ledge"],
    ],
    [
      [0, "coin", "shore"],
      [1, "coin", "ledge"],
    ],
    [[0, "coin", "ledge"]],
    [[0, "lens", "strait-floor"]],
    [[0, "fire", "ledge"]],
    [[0, "fish", "shore"]],
    [[0, "lens", "strait-floor"]],
    [
      [2, "compass", "shore"],
      [0, "coin", "ledge"],
    ],
    [[0, "lantern", "ledge"]],
    [
      [0, "map", "shelf"],
      [1, "embers", "hearth"],
    ],
    [[0, "map", "ledge"]],
    [
      [0, "fish", "hearth"],
      [1, "embers", "hearth"],
    ],
    [
      [0, "anchor", "floor"],
      [2, "map", "shore"],
      [1, "nest", ""],
    ],
    [[0, "anchor", "bay-floor"]],
    [
      [2, "lantern", ""],
      [0, "map", "shore"],
      [1, "nest", ""],
    ],
    [
      [0, "coin", "ledge"],
      [1, "fish", "ledge"],
      [2, "coin", "shore"],
    ],
    [
      [0, "fish", "ledge"],
      [1, "coin", "shore"],
      [2, "lens", "floor"],
      [3, "nest", ""],
    ],
  ];
  const SHORES = ["beach", "cove", "north-shore", "islet-shore"];
  const AREAS = {
    shore: SHORES,
    ledge: ["ledge"],
    hearth: ["hearth"],
    shelf: ["shelf"],
    "strait-floor": ["strait-floor-1", "strait-floor-2", "strait-floor-3"],
    "bay-floor": ["bay-floor"],
    floor: ["bay-floor", "strait-floor-1", "strait-floor-2", "strait-floor-3"],
  };
  // The crates that wait for a fed gull, which would take what they bring, or a hungry one, which takes what they give
  // it. Keep in step with CRATES too.
  const GULL = { fed: [2, 3, 4], hungry: [8, 9, 10, 15, 23, 24] };
  // The crates that wait for Gull Rock's fire, which their par counts on. Keep in step with CRATES too.
  const LIT = [15];
  // The pieces a crate's lid doesn't tell apart, so any of them fills another's goal entry. Keep in step with CRATES too.
  const LOOSE = { 15: [1, 2] };
  // The piece of each crate that stays on the map when the rest are stowed, until the next tide: crate 12's torch, lit
  // on Gull Rock for the west light to answer, and crate 18's map, left there for the boat.
  const STAYS = { 12: 0, 18: 0 };
  const LAND = ["barrel", "lamp", "bank", "gate", "shelf", "hearth", "board", "beacon"];
  // A kept crate's box and pieces wait here, off the map, for the next crate to reuse their lines, so a season of
  // crates fits in the ledger.
  const KEPT = "kept";
  const changeCount = (ctx) =>
    ctx.db.query('SELECT SUM("_record_version") AS changes FROM "things"', [])[0].changes;
  // Writes each thing on a kept line, lowest first, then on new lines, so they stay in the order given.
  function land(ctx, things) {
    const spare = ctx.db
      .query('SELECT "line" FROM "things" WHERE "place"=? ORDER BY "line" LIMIT ?', [
        KEPT,
        things.length,
      ])
      .map((row) => row.line);
    let next = (ctx.db.query('SELECT MAX("line") AS last FROM "things"', [])[0].last ?? 0) + 1;
    return things.map(([word, where], index) => {
      if (index < spare.length) {
        ctx.db.execute(
          'UPDATE "things" SET "word"=?,"place"=?,"_record_version"="_record_version"+1 WHERE "line"=?',
          [word, where, spare[index]],
        );
        return spare[index];
      }
      write(ctx, 'INSERT INTO "things" ("line","word","place") VALUES (?,?,?)', [
        next,
        word,
        where,
      ]);
      return next++;
    });
  }
  function crateInput(ctx, input, keys) {
    if (
      !object(input) ||
      Object.keys(input).some((key) => !keys.includes(key)) ||
      !Number.isSafeInteger(input.crate)
    )
      invalid(ctx);
  }
  // Why a crate can't open yet, the way blocked in game/crates.ts says it, or null. This reads the words by the shipped
  // world.json; the app checks the pieces against the live one, and forfeits a crate opened past that.
  function shut(ctx, crate, box) {
    if (!box || !LAND.includes(box.place))
      return [
        "invalid_input",
        "Carry the crate onto land (like the barrel, lamp, gate, or beacon) to open it.",
      ];
    if (named(box.word) !== "crate")
      return ["not_a_crate", "That's not a crate anymore! Change it back to crate to open it."];
    const things = ctx.db.query('SELECT "line","word","place" FROM "things"', []);
    const pieces = PIECES[crate - 1];
    const at = (where) => [
      ...things.filter((thing) => thing.place === where).map((thing) => flags(thing.word)),
      ...pieces.filter(([, spot]) => spot === where).map(([word]) => flags(word)),
    ];
    if (pieces.some(([, where]) => where === "nest") && things.some((t) => t.place === "nest"))
      return [
        "nest_taken",
        "This crate unpacks into the nest, so clear out whatever's in there first.",
      ];
    const fed = things.some((thing) => thing.place === "ledge" && flags(thing.word).includes("f"));
    if (GULL.fed.includes(crate) && !fed)
      return [
        "gull_hungry",
        "The gull's hungry and will snatch what's inside! Toss it some food first.",
      ];
    if (GULL.hungry.includes(crate) && fed)
      return [
        "gull_fed",
        "The gull's already full, so it won't take what's in here. Change its food on Gull Rock to something else first.",
      ];
    const lit = things.some((thing) => thing.place === "ledge" && flags(thing.word).includes("t"));
    if (LIT.includes(crate) && !lit)
      return ["fire_out", "This crate needs Gull Rock's fire lit. Light a fire up there first!"];
    // Each crate lands settled: fire, the wind off the ledge, a heavy thing in the nest, or the draught would act.
    const gateOpen = things.some(
      (thing) => thing.line === KEY && thing.place === "gate" && named(thing.word) === "key",
    );
    if (gateOpen && pieces.some(([word, where]) => where === "hearth" && flags(word).includes("r")))
      return [
        "landing_acts",
        "This crate has embers for the hearth, and the open gate creates a draft! Take the key off the gate first.",
      ];
    for (const [word, where] of pieces) {
      const is = flags(word);
      const here = at(where);
      const acts =
        (BURNS_AT.includes(where) &&
          ((is.includes("b") && here.some((other) => other.includes("t"))) ||
            (is.includes("t") && here.some((other) => other.includes("b"))))) ||
        (is.includes("h") && (where === "ledge" || where === "nest"));
      if (acts)
        return [
          "landing_acts",
          `This crate unpacks at the ${where}, and something there would react with it. Clear that spot first.`,
        ];
    }
    return null;
  }
  function openCrate(ctx, crate) {
    const row = ctx.db.query(
      'SELECT "line","since","pieces","lines" FROM "crates" WHERE "crate"=?',
      [crate],
    )[0];
    if (!row || row.since === null || row.lines !== null)
      ctx.refuse("stale_record", "This crate isn't open. Refresh the table.");
    return row;
  }

  // Tide brings the next crate in on the visitor's shore, once every bottle is read and no other crate is in. Crate
  // names the one it brings, so asking twice brings one.
  globalThis.operations.tide = (ctx, input) => {
    ownerOnly(ctx);
    crateInput(ctx, input, ["crate"]);
    const { read } = ctx.db.query('SELECT COUNT("lines") AS read FROM "bottles"', [])[0];
    if (read < BOTTLES) ctx.refuse("bottles_unread", "Crates come in after the last bottle.");
    const { count, out } = ctx.db.query(
      'SELECT COUNT(*) AS count, COUNT(*) - COUNT("lines") AS out FROM "crates"',
      [],
    )[0];
    if (out) ctx.refuse("crate_out", "A crate is already out. Clear it first.");
    if (count >= PIECES.length) ctx.refuse("crates_done", "Every crate has come in.");
    if (input.crate !== count + 1)
      ctx.refuse("stale_record", `The next crate is crate ${count + 1}. Refresh the table.`);
    stowLast(ctx, true);
    const visitor = ctx.db.query('SELECT "place" FROM "things" WHERE "line"=?', [VISITOR])[0];
    const place = (visitor && own(SHORE_OF, visitor.place) && SHORE_OF[visitor.place]) || "beach";
    const [line] = land(ctx, [["crate", place]]);
    write(ctx, 'INSERT INTO "crates" ("crate","line") VALUES (?,?)', [input.crate, line]);
    return { crate: input.crate, line };
  };

  // Unpack opens a crate carried up onto land: its pieces land, and its count starts once they have, the way a
  // bottle's starts when it opens. World is the app's fingerprint of world.json, so a later edit shows.
  globalThis.operations.unpack = (ctx, input) => {
    ownerOnly(ctx);
    crateInput(ctx, input, ["crate", "line", "world"]);
    if (typeof input.world !== "string" || input.world.length > 64) invalid(ctx);
    const row = ctx.db.query('SELECT "line","since","lines" FROM "crates" WHERE "crate"=?', [
      input.crate,
    ])[0];
    if (!row || row.line !== input.line || row.since !== null || row.lines !== null)
      ctx.refuse("stale_record", "This crate changed. Refresh the table.");
    const box = ctx.db.query('SELECT "word","place" FROM "things" WHERE "line"=?', [input.line])[0];
    const why = shut(ctx, input.crate, box);
    if (why) ctx.refuse(why[0], why[1]);
    const lines = land(ctx, PIECES[input.crate - 1]).join(" ");
    ctx.db.execute(
      'UPDATE "crates" SET "since"=?,"pieces"=?,"world"=?,"_record_version"="_record_version"+1 WHERE "crate"=?',
      [changeCount(ctx), lines, input.world, input.crate],
    );
    return { crate: input.crate, pieces: lines };
  };

  // Keep closes the open crate once its whole goal holds on the table, words and places, and Lines keeps the changes
  // made since it opened. The box goes off the map, and the pieces stay where they were solved, until it's stowed.
  globalThis.operations.keep = (ctx, input) => {
    ownerOnly(ctx);
    crateInput(ctx, input, ["crate"]);
    const row = openCrate(ctx, input.crate);
    const pieces = row.pieces.split(" ").map(Number);
    const packed = PIECES[input.crate - 1];
    const things = pieces.map(
      (line) => ctx.db.query('SELECT "word","place" FROM "things" WHERE "line"=?', [line])[0],
    );
    // Pieces packed alike, or loose, are alike: each goal entry takes a different piece alike with its own, in any order.
    const loose = LOOSE[input.crate] ?? [];
    const holds = (goal, used) =>
      !goal.length ||
      packed.some(([word], piece) => {
        const [index, name, area] = goal[0];
        const thing = things[piece];
        return (
          (word === packed[index][0] || (loose.includes(piece) && loose.includes(index))) &&
          !used.includes(piece) &&
          !!thing &&
          named(thing.word) === name &&
          (!area || AREAS[area].includes(thing.place)) &&
          holds(goal.slice(1), [...used, piece])
        );
      });
    if (!holds(GOALS[input.crate - 1], []))
      ctx.refuse("invalid_input", "This crate's goal doesn't hold yet.");
    const lines = Math.max(changeCount(ctx) - row.since, 0);
    ctx.db.execute(
      'UPDATE "crates" SET "lines"=?,"_record_version"="_record_version"+1 WHERE "crate"=?',
      [lines, input.crate],
    );
    ctx.db.execute('UPDATE "things" SET "place"=? WHERE "line"=?', ["stowing", row.line]);
    return { crate: input.crate, lines };
  };

  // Forfeit takes the best mark off the open crate: the app calls it when a thing moves from the table, or world.json
  // changed, while the crate is open. The count goes on.
  globalThis.operations.forfeit = (ctx, input) => {
    ownerOnly(ctx);
    crateInput(ctx, input, ["crate"]);
    openCrate(ctx, input.crate);
    forfeitOpen(ctx);
    return { crate: input.crate };
  };

  // The last kept crate's box and pieces wait until its keep's beat has played; then the app stows them, but for a
  // piece that stays, or the next tide stows them all. A load that finds the box waiting plays the beat it missed.
  function stowLast(ctx, all) {
    const last = ctx.db.query(
      'SELECT "crate","line","pieces" FROM "crates" WHERE "lines" IS NOT NULL ORDER BY "crate" DESC LIMIT 1',
      [],
    )[0];
    const stays = all || !last ? null : STAYS[last.crate];
    const solved = last && last.pieces ? last.pieces.split(" ").map(Number) : [];
    solved.splice(stays ?? solved.length, 1);
    if (last) solved.push(last.line);
    if (solved.length)
      ctx.db.execute(
        `UPDATE "things" SET "place"=? WHERE "line" IN (${solved.map(() => "?").join(",")})`,
        [KEPT, ...solved],
      );
  }

  globalThis.operations.stow = (ctx, input) => {
    ownerOnly(ctx);
    crateInput(ctx, input, ["crate"]);
    const { out, kept } = ctx.db.query(
      'SELECT COUNT(*) - COUNT("lines") AS out, MAX(CASE WHEN "lines" IS NOT NULL THEN "crate" END) AS kept FROM "crates"',
      [],
    )[0];
    // The next crate reuses these lines, so they wait while one is in.
    if (out) ctx.refuse("crate_out", "A crate is still open. Clear it first.");
    if (kept !== input.crate)
      ctx.refuse("stale_record", "That's not the last cleared crate. Refresh the table.");
    stowLast(ctx);
    return { crate: input.crate };
  };

  // Wren's helper repacks a crate's pieces as it opens: which piece, what it was packed as, and what it's repacked as.
  // Keep in step with packed in game/crates.ts.
  const REPACKED = {
    22: [
      [2, "bottle", "lantern"],
      [0, "map", "lens"],
    ],
  };
  const generatedPack = globalThis.operations.pack;
  // The island marks the helper's own pack. It writes the helper's word on a piece still where it landed, and it isn't
  // the person's change, so Since takes it. Any other pack, such as History's Undo of a Repack or the Undo of that
  // Undo, writes either word and counts.
  globalThis.operations.pack = (ctx, input) => {
    ownerOnly(ctx);
    const helper = object(input) && own(input, "helper") && input.helper === true;
    if (object(input) && own(input, "helper")) {
      const { helper: _helper, ...rest } = input;
      input = rest;
    }
    if (!object(input) || !object(input.values)) invalid(ctx);
    input = { ...input, values: { ...input.values, [WORD]: cleanWord(ctx, input.values[WORD]) } };
    const word = named(input.values[WORD]);
    const open = ctx.db.query(
      'SELECT "since","pieces","crate" FROM "crates" WHERE "since" IS NOT NULL AND "lines" IS NULL',
      [],
    )[0];
    // History's Undo of a Repack after its crate is kept finds no crate open, or one the helper never packed.
    if (!open || !own(REPACKED, open.crate))
      ctx.refuse("stale_record", "That crate is already cleared. Its pieces stay as they are.");
    const lines = open.pieces.split(" ").map(Number);
    const repack = REPACKED[open.crate].find(([piece]) => lines[piece] === input.id);
    const thing =
      repack && ctx.db.query('SELECT "word","place" FROM "things" WHERE "line"=?', [input.id])[0];
    const was = thing && named(thing.word);
    const packing = !!thing && was === repack[1] && word === repack[2];
    const landed = packing && thing.place === PIECES[open.crate - 1][repack[0]][1];
    // The helper packs only a piece still where it landed. Taken back with an Undo, the piece has left, so the helper
    // can't pack it again here; the app also stops asking (crates in game/crates.ts).
    if (!(helper ? landed : packing || (!!thing && was === repack[2] && word === repack[1])))
      ctx.refuse("invalid_input", "Only a crate's own repacked piece can be packed.");
    const result = generatedPack(ctx, input);
    if (helper)
      ctx.db.execute(
        `UPDATE "crates" SET "since"="since"+1,"helped"=1,"_record_version"="_record_version"+1
          WHERE "since" IS NOT NULL AND "lines" IS NULL`,
        [],
      );
    return result;
  };
})();
