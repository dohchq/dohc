import { HOVER_INTENT_MS } from "../reducedMotion";
import type { ReactNode } from "react";
import { recordLabel } from "@dohc/collection-views/record-label";
import type { RelationChipTarget } from "@dohc/collection-views";
import type { CollectionRecord, CollectionSchema } from "@dohc/workspace-contracts";
import { bridge } from "../bridge";
import { useReopenKey } from "../documentVersionKey";
import { PeekCard } from "../ui/PeekCard";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import {
  collectionDisplayName,
  extractMarkdownPeek,
  PeekLoading,
  PeekReadError,
  PeekRecordContent,
  PeekUnavailable,
  summarizeRecordFields,
  useTransientPeekError,
  type PeekFieldRow,
} from "../workbench/peekSummary";
import { findCollectionRecord, type RecordPlace } from "./findCollectionRecord";
import {
  readRelationPeekCache,
  relationPeekGeneration,
  useRelationPeekGeneration,
  writeRelationPeekCache,
} from "./relationPeekCache";

export interface SameCollectionPeekContext {
  schema: CollectionSchema;
  findLoaded: (recordId: string) => CollectionRecord | undefined;
  personLabel?: (userId: string) => string | null;
}

type RelationPeekState =
  | { status: "unavailable" }
  | { status: "limited"; name: string; collectionName: string }
  | {
      status: "ready";
      name: string;
      collectionName: string;
      fields: PeekFieldRow[];
      excerpt: string;
    };

function RelationPeekBody(props: {
  workspaceId: string;
  target: RelationChipTarget;
  getSameCollection?: () => SameCollectionPeekContext | null;
  includeExcerpt: boolean;
}) {
  const { workspaceId, target, getSameCollection, includeExcerpt } = props;
  const session = useWorkspaceSession();
  const versionEpoch = useReopenKey(workspaceId);
  const generation = useRelationPeekGeneration(workspaceId, target.collectionPath);
  const queryKey = JSON.stringify([
    workspaceId,
    versionEpoch,
    generation,
    target.collectionPath,
    target.recordId,
    includeExcerpt,
  ]);
  const query = useWorkspaceQuery<RelationPeekState>(session, {
    key: queryKey,
    load: async (signal) => {
      const sameCollection = getSameCollection?.() ?? null;
      const scope = {
        session,
        workspaceId,
        versionEpoch,
        collectionPath: target.collectionPath,
        recordId: target.recordId,
      };
      const readGen = sameCollection
        ? 0
        : relationPeekGeneration(workspaceId, target.collectionPath);
      let schema: CollectionSchema;
      let record: CollectionRecord | undefined;
      let place: RecordPlace;
      let cachedExcerpt: string | undefined;
      let hadCacheHit = false;
      let knownPlace: { place: RecordPlace } | null = null;
      if (sameCollection) {
        schema = sameCollection.schema;
        record = sameCollection.findLoaded(target.recordId);
      } else {
        const cached = readRelationPeekCache(scope);
        if (cached.hit) {
          hadCacheHit = true;
          if (cached.hit.status === "limit") {
            return {
              status: "limited",
              name: target.label,
              collectionName: collectionDisplayName(cached.hit.schema, target.collectionPath),
            };
          }
          ({ schema, record, place, excerpt: cachedExcerpt } = cached.hit);
        } else {
          knownPlace = cached.knownPlace;
          const details = await bridge().getCollection({
            workspaceId,
            collectionPath: target.collectionPath,
          });
          if (signal.aborted) return { status: "unavailable" };
          schema = details.schema;
        }
      }
      const collectionName = collectionDisplayName(schema, target.collectionPath);
      if (!record) {
        const found = await findCollectionRecord(
          (params) => bridge().queryCollectionRecords({ workspaceId, ...params }),
          target.collectionPath,
          target.recordId,
          { known: knownPlace, resolveRelations: false, superseded: () => signal.aborted },
        );
        if (signal.aborted || !found || found.status === "gone") return { status: "unavailable" };
        if (found.status === "limit") {
          if (!sameCollection) writeRelationPeekCache(scope, readGen, { status: "limit", schema });
          return { status: "limited", name: target.label, collectionName };
        }
        ({ record, place } = found);
      }
      const name = recordLabel(record);
      const valueMap = new Map(record.values.map((entry) => [entry.field, entry.value]));
      const fields = summarizeRecordFields(schema, valueMap, sameCollection?.personLabel);
      let excerpt = "";
      if (includeExcerpt) {
        if (cachedExcerpt !== undefined) excerpt = cachedExcerpt;
        else {
          const read = await bridge().readWorkspaceText({ workspaceId, relativePath: record.path });
          if (signal.aborted) return { status: "unavailable" };
          excerpt = extractMarkdownPeek(read.text, name).excerpt;
        }
      }
      if (!sameCollection && (!hadCacheHit || (includeExcerpt && cachedExcerpt === undefined))) {
        const nextExcerpt = includeExcerpt ? excerpt : cachedExcerpt;
        writeRelationPeekCache(
          scope,
          readGen,
          {
            status: "found",
            schema,
            record,
            place,
            ...(nextExcerpt !== undefined ? { excerpt: nextExcerpt } : {}),
          },
          hadCacheHit ? { preserveAt: true } : undefined,
        );
      }
      return { status: "ready", name, collectionName, fields, excerpt };
    },
  });

  const transientError = useTransientPeekError(queryKey, query);
  if (transientError) {
    return <PeekReadError retrying={query.pending} onRetry={() => void query.retry()} />;
  }
  if (query.pending && !query.value) return <PeekLoading />;
  const data = query.value;
  if (!data || query.error || data.status === "unavailable") {
    return <PeekUnavailable message="This record is not available in this workspace." />;
  }
  if (data.status === "limited") {
    return (
      <PeekRecordContent
        name={data.name}
        collectionName={data.collectionName}
        hint="Open to view details"
      />
    );
  }
  return (
    <PeekRecordContent
      name={data.name}
      collectionName={data.collectionName}
      fields={data.fields}
      excerpt={data.excerpt}
    />
  );
}

export function RelationPeekCard(props: {
  workspaceId: string;
  target: RelationChipTarget;
  getSameCollection?: () => SameCollectionPeekContext | null;
  includeExcerpt: boolean;
  renderChip: (aria: { "aria-describedby"?: string }) => ReactNode;
}) {
  return (
    <PeekCard
      hoverDelayMs={HOVER_INTENT_MS}
      className="max-w-full min-w-0"
      cardTestId="relation-peek-card"
      content={() => (
        <RelationPeekBody
          workspaceId={props.workspaceId}
          target={props.target}
          getSameCollection={props.getSameCollection}
          includeExcerpt={props.includeExcerpt}
        />
      )}
    >
      {({ descriptionId }) => props.renderChip({ "aria-describedby": descriptionId })}
    </PeekCard>
  );
}
