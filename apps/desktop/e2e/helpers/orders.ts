import { parseDatasetDefinition } from "@dohc/security-contract/dataset";
export function ordersFixture(descriptorPath: string, datasetId: string, includeOwnerRead = false) {
  const descriptor = {
    formatVersion: 2,
    datasetId,
    name: "Orders",
    tables: [
      {
        name: "Orders",
        sqlName: "orders",
        primaryKey: "id",
        fields: [
          { name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
          { name: "Item", sqlColumn: "item", type: "text", required: true },
          { name: "Placed by", sqlColumn: "placed_by", type: "text" },
        ],
      },
    ],
    operations: [
      {
        name: "place",
        label: "Place",
        table: "orders",
        kind: "create",
        access: "link",
        readOnly: false,
        fields: ["item"],
        rowStamp: { field: "placed_by", value: "caller.id" },
      },
      {
        name: "mine",
        label: "Mine",
        table: "orders",
        kind: "read",
        access: "link",
        readOnly: true,
        fields: ["id", "item"],
        rowFilter: { field: "placed_by", equals: "caller.id" },
      },
      ...(includeOwnerRead
        ? [
            {
              name: "all",
              label: "All",
              table: "orders",
              kind: "read",
              access: "owner",
              readOnly: true,
              fields: ["id", "item", "placed_by"],
            },
          ]
        : []),
    ],
  };
  const definition = parseDatasetDefinition(descriptor, { descriptorPath });
  const ITEM = definition.tables[0]!.fields.find(
    (field) => "sqlColumn" in field && field.sqlColumn === "item",
  )!.fieldId;
  return { descriptor, definition, ITEM };
}
