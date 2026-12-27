import { describeDatasetRevision } from "./datasetArtifacts";
import { describe, expect, it } from "vitest";
import { type AppDatasetBinding, type DatasetDefinition, type DatasetRevision } from "./dataset";
import { assessAppDatasetDrift, resolveAppDatasetCapability } from "./datasetAuthorization";
import { generateDatasetOperations } from "./datasetOperations";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function makeRevision(
  definition: DatasetDefinition,
  revision: number,
  options: { operationSource?: string; schemaSql?: string } = {},
): DatasetRevision {
  const schemaSql = options.schemaSql ?? `schema-v${revision}`;
  const operationSource = options.operationSource ?? generateDatasetOperations(definition);
  return describeDatasetRevision({ definition, revision, operationSource, schemaSql });
}

function capabilityFor(
  rev: DatasetRevision,
  operations: Pick<AppDatasetBinding, "operationIds" | "createFields">,
) {
  const { datasetId, revision, revisionSha256 } = rev;
  return resolveAppDatasetCapability(
    { kind: "dataset", datasetId, revision, revisionSha256, ...operations },
    rev,
  );
}

function baseDefinition(): DatasetDefinition {
  return {
    formatVersion: 1,
    datasetId: id(1),
    name: "Clients",
    schemaPath: "clients/schema.sql",
    operationsPath: "clients/operations.js",
    tables: [
      {
        tableId: id(2),
        name: "Clients",
        sqlName: "clients",
        primaryKey: "id",
        fields: [
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: id(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
          {
            fieldId: id(5),
            name: "Email",
            sqlColumn: "email",
            type: "text",
            required: false,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(10),
        name: "listClients",
        label: "List clients",
        tableId: id(2),
        kind: "read",
        access: "link",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(11),
        name: "createClient",
        label: "Create client",
        tableId: id(2),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(4), id(5)],
      },
      {
        operationId: id(12),
        name: "listHelper",
        label: "Helper list",
        tableId: id(2),
        kind: "read",
        access: "helper",
        readOnly: true,
        fieldIds: [id(3), id(4)],
      },
      {
        operationId: id(13),
        name: "ownerAudit",
        label: "Owner audit",
        tableId: id(2),
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: [id(3), id(4), id(5)],
      },
    ],
  };
}

describe("assessAppDatasetDrift", () => {
  it("asks for approval again when an action changes whose records it reaches, in every scope", () => {
    const before = baseDefinition();
    before.operations[1]!.fieldIds = [id(4)];
    const rev1 = makeRevision(before, 1);
    const cap = capabilityFor(rev1, {
      operationIds: [id(10), id(11)],
    });
    const after = structuredClone(before);
    after.operations[0]!.rowFilter = { fieldId: id(5), equals: "caller.id" };
    const rev2 = makeRevision(after, 2, { schemaSql: "schema-v1" });
    for (const scope of ["local", "link", "workspace", "owner"] as const)
      expect(
        assessAppDatasetDrift(cap, rev2, { scope, bindingCurrent: true, pinnedRevision: rev1 }),
      ).toEqual({
        status: "incompatible",
        reasons: ['Action "List clients" changed whose records it reaches.'],
      });
  });

  it("marks local apps and create-only share-link forms needs-refresh when an optional field is added", () => {
    const rev1 = makeRevision(baseDefinition(), 1);
    const nextDef = structuredClone(rev1.definition);
    nextDef.tables[0]!.fields.push({
      fieldId: id(6),
      name: "Notes",
      sqlColumn: "notes",
      type: "text",
      required: false,
      unique: false,
    });
    nextDef.operations[1]!.fieldIds.push(id(6));
    const rev2 = makeRevision(nextDef, 2);

    const localCap = capabilityFor(rev1, {
      operationIds: [id(13)],
    });
    expect(
      assessAppDatasetDrift(localCap, rev2, {
        scope: "local",
        bindingCurrent: true,
        preservesAccess: false,
        pinnedRevision: rev1,
      }),
    ).toEqual({ status: "needs-refresh", reasons: [] });

    const formCap = capabilityFor(rev1, {
      operationIds: [id(11)],
      createFields: [{ operationId: id(11), fieldIds: [id(4), id(5)] }],
    });
    expect(
      assessAppDatasetDrift(formCap, rev2, {
        scope: "link",
        bindingCurrent: true,
        preservesAccess: false,
        pinnedRevision: rev1,
      }),
    ).toEqual({ status: "needs-refresh", reasons: [] });

    const typeChangedDef = structuredClone(rev1.definition);
    const emailField = typeChangedDef.tables[0]!.fields.find((f) => f.fieldId === id(5))!;
    if (emailField.type !== "button") emailField.type = "number";
    const typeChangedDrift = assessAppDatasetDrift(formCap, makeRevision(typeChangedDef, 2), {
      scope: "link",
      bindingCurrent: true,
      preservesAccess: false,
      pinnedRevision: rev1,
    });
    expect(typeChangedDrift.status).toBe("incompatible");
    expect(typeChangedDrift.reasons[0]).toContain("changed the input format for Email");

    const plainCreateCap = capabilityFor(rev1, {
      operationIds: [id(11)],
    });
    const plainTypeChanged = assessAppDatasetDrift(
      plainCreateCap,
      makeRevision(typeChangedDef, 2),
      {
        scope: "local",
        bindingCurrent: true,
        preservesAccess: false,
        pinnedRevision: rev1,
      },
    );
    expect(plainTypeChanged.status).toBe("incompatible");
    expect(plainTypeChanged.reasons[0]).toContain("changed the input format for Email");

    const requiredDef = structuredClone(rev1.definition);
    const reqEmail = requiredDef.tables[0]!.fields.find((f) => f.fieldId === id(5))!;
    if (reqEmail.type !== "button") reqEmail.required = true;
    const requiredDrift = assessAppDatasetDrift(formCap, makeRevision(requiredDef, 2), {
      scope: "link",
      bindingCurrent: true,
      preservesAccess: false,
      pinnedRevision: rev1,
    });
    expect(requiredDrift.status).toBe("incompatible");
    expect(requiredDrift.reasons).toContain('Action "Create client" now requires Email.');
  });

  it("marks share-link reads incompatible when a migration adds exposed fields, widens access, or changes custom code", () => {
    const rev1 = makeRevision(baseDefinition(), 1);
    const linkReadCap = capabilityFor(rev1, {
      operationIds: [id(10)],
    });

    const widenedDef = structuredClone(rev1.definition);
    widenedDef.tables[0]!.fields.push({
      fieldId: id(6),
      name: "Private Notes",
      sqlColumn: "private_notes",
      type: "text",
      required: false,
      unique: false,
    });
    widenedDef.operations[0]!.fieldIds.push(id(6));
    const rev2 = makeRevision(widenedDef, 2);

    const addedFieldDrift = assessAppDatasetDrift(linkReadCap, rev2, {
      scope: "link",
      bindingCurrent: true,
      preservesAccess: false,
      pinnedRevision: rev1,
    });
    expect(addedFieldDrift.status).toBe("incompatible");
    expect(addedFieldDrift.reasons[0]).toContain("Private Notes");
    expect(addedFieldDrift.reasons[0]).not.toContain(id(6));

    const missingHistoryDrift = assessAppDatasetDrift(linkReadCap, rev2, {
      scope: "link",
      bindingCurrent: false,
    });
    expect(missingHistoryDrift.status).toBe("incompatible");
    expect(missingHistoryDrift.reasons[0]).toMatch(/Previous Collection rules are unavailable/);

    const ownerToHelperDef = structuredClone(rev1.definition);
    ownerToHelperDef.operations[3]!.access = "helper";
    const ownerCap = capabilityFor(rev1, {
      operationIds: [id(13)],
    });
    const widenedAccess = assessAppDatasetDrift(ownerCap, makeRevision(ownerToHelperDef, 2), {
      scope: "link",
      bindingCurrent: false,
      pinnedRevision: rev1,
    });
    expect(widenedAccess.status).toBe("incompatible");
    expect(widenedAccess.reasons[0]).toContain("changed who can run it");

    // Anyone with a webhook's address runs a webhook action.
    const helperToWebhookDef = structuredClone(rev1.definition);
    Object.assign(helperToWebhookDef.operations[2]!, {
      kind: "action",
      readOnly: false,
      access: "webhook",
    });
    const helperCap = capabilityFor(rev1, {
      operationIds: [id(12)],
    });
    const toWebhook = assessAppDatasetDrift(helperCap, makeRevision(helperToWebhookDef, 2), {
      scope: "link",
      bindingCurrent: false,
      pinnedRevision: rev1,
    });
    expect(toWebhook.reasons).toContainEqual(expect.stringContaining("changed who can run it"));
    const localToWebhook = assessAppDatasetDrift(helperCap, makeRevision(helperToWebhookDef, 2), {
      scope: "local",
      bindingCurrent: false,
      pinnedRevision: rev1,
    });
    expect(localToWebhook.status).toBe("incompatible");
    expect(localToWebhook.reasons).toContainEqual(
      expect.stringContaining("changed who can run it"),
    );

    const customRev1 = makeRevision(baseDefinition(), 1, {
      operationSource: "v1",
    });
    const customRev2 = makeRevision(baseDefinition(), 2, {
      operationSource: "v2",
    });
    const customCap = capabilityFor(customRev1, {
      operationIds: [id(11)],
    });
    const customDrift = assessAppDatasetDrift(customCap, customRev2, {
      scope: "link",
      bindingCurrent: false,
      pinnedRevision: customRev1,
    });
    expect(customDrift.status).toBe("incompatible");
    expect(customDrift.reasons[0]).toMatch(/Custom action code changed/);

    const customToGenerated = assessAppDatasetDrift(customCap, makeRevision(baseDefinition(), 2), {
      scope: "link",
      bindingCurrent: false,
      pinnedRevision: customRev1,
    });
    expect(customToGenerated.status).toBe("incompatible");
    expect(customToGenerated.reasons[0]).toMatch(/Custom action code changed/);
  });
});
