import {
  canonicalTimeZoneName,
  DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
  isPushAlertMuted,
  type PushNotificationPreferences,
  type PushNotificationPreferencesPatch,
} from "@dohc/workspace-contracts/push-subscriptions";
import {
  isOwnAgentMessage,
  readPushMessage,
  type ChatMessageReason,
  type PushMessage,
} from "../chatMessageInterest";
import { badRequest, notFound } from "../errors";
import { accountIsFenced, workspaceIsDeleted } from "./accountDeletion";
import type { StorageContext } from "./context";
import { PUSH_REVOKED_SESSIONS } from "./pushSchema";
import type { SqliteDb } from "./types";

export const PUSH_ALERT_PREFERENCES = "sync_relay_phone_alert_preferences";
export const PUSH_MUTED_WORKSPACES = "sync_relay_phone_muted_workspaces";
const MARKER = "push-device-preferences-v1";

const PREFERENCES_SCHEMA = {
  [PUSH_ALERT_PREFERENCES]: `CREATE TABLE sync_relay_phone_alert_preferences (
  account_user_id TEXT NOT NULL PRIMARY KEY
    CHECK (length(CAST(account_user_id AS BLOB)) BETWEEN 1 AND 1024),
  allow_mention INTEGER NOT NULL DEFAULT 1 CHECK (allow_mention IN (0, 1)),
  allow_dm INTEGER NOT NULL DEFAULT 1 CHECK (allow_dm IN (0, 1)),
  allow_reply INTEGER NOT NULL DEFAULT 1 CHECK (allow_reply IN (0, 1)),
  allow_agent INTEGER NOT NULL DEFAULT 1 CHECK (allow_agent IN (0, 1)),
  show_previews INTEGER NOT NULL DEFAULT 1 CHECK (show_previews IN (0, 1)),
  sound INTEGER NOT NULL DEFAULT 1 CHECK (sound IN (0, 1)),
  paused_until_ms INTEGER
    CHECK (paused_until_ms IS NULL OR paused_until_ms BETWEEN 0 AND 9007199254740991),
  quiet_start_minute INTEGER
    CHECK (quiet_start_minute IS NULL OR quiet_start_minute BETWEEN 0 AND 1439),
  quiet_end_minute INTEGER
    CHECK (quiet_end_minute IS NULL OR quiet_end_minute BETWEEN 0 AND 1439),
  quiet_timezone TEXT
    CHECK (quiet_timezone IS NULL OR (length(quiet_timezone) BETWEEN 1 AND 64
      AND substr(quiet_timezone, 1, 1) GLOB '[A-Za-z]'
      AND quiet_timezone NOT GLOB '*[^A-Za-z0-9/_+-]*')),
  CHECK ((quiet_start_minute IS NULL AND quiet_end_minute IS NULL AND quiet_timezone IS NULL)
    OR (quiet_start_minute IS NOT NULL AND quiet_end_minute IS NOT NULL
      AND quiet_timezone IS NOT NULL AND quiet_start_minute <> quiet_end_minute))
) STRICT`,
  [PUSH_MUTED_WORKSPACES]: `CREATE TABLE sync_relay_phone_muted_workspaces (
  account_user_id TEXT NOT NULL CHECK (length(CAST(account_user_id AS BLOB)) BETWEEN 1 AND 1024),
  workspace_id TEXT NOT NULL REFERENCES sync_relay_workspaces(workspace_id) ON DELETE CASCADE,
  PRIMARY KEY (account_user_id, workspace_id)
) STRICT`,
  idx_sync_relay_phone_muted_workspaces_workspace: `CREATE INDEX idx_sync_relay_phone_muted_workspaces_workspace
  ON sync_relay_phone_muted_workspaces(workspace_id)`,
} as const;

const normalize = (sql: string) => sql.trim().replace(/;$/u, "").replace(/\s+/gu, " ");
const marked = (db: SqliteDb) =>
  db.prepare("SELECT 1 FROM sync_relay_migrations WHERE migration_id = ?").get(MARKER) !==
  undefined;

function assertSchema(db: SqliteDb): void {
  for (const [name, sql] of Object.entries(PREFERENCES_SCHEMA)) {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name);
    if (typeof row?.sql !== "string" || normalize(row.sql) !== normalize(sql))
      throw new Error("push preferences schema is missing or damaged");
  }
}

export function initializePushPreferencesSchema(db: SqliteDb): void {
  if (marked(db)) {
    assertSchema(db);
    return;
  }
  for (const name of Object.keys(PREFERENCES_SCHEMA)) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name))
      throw new Error("unmarked push preferences schema already exists");
  }
  for (const sql of Object.values(PREFERENCES_SCHEMA)) db.exec(sql);
  assertSchema(db);
  db.prepare("INSERT INTO sync_relay_migrations (migration_id, completed_at_ms) VALUES (?, ?)").run(
    MARKER,
    Date.now(),
  );
}

/** Stable APNs alert category independent of whether message or agent-run Notice arrives first. */
export function phoneAlertCategory(
  message: PushMessage,
  userId: string,
  reason: ChatMessageReason,
): ChatMessageReason {
  return reason === "agent" || isOwnAgentMessage(message, userId) ? "agent" : reason;
}

export function phoneDirectAlertAllowed(
  preferences: PushNotificationPreferences,
  nowMs: number,
): boolean {
  return preferences.categories.dm && !isPushAlertMuted(preferences, nowMs);
}

export function phoneAlertAllowed(
  preferences: PushNotificationPreferences,
  input: { workspaceId: string; category: ChatMessageReason; nowMs: number },
): boolean {
  return (
    preferences.categories[input.category] &&
    !preferences.mutedWorkspaceIds.includes(input.workspaceId) &&
    !isPushAlertMuted(preferences, input.nowMs)
  );
}

export function readPushNotificationPreferences(
  storage: StorageContext,
  userId: string,
  nowMs: number,
): PushNotificationPreferences {
  const row = storage.db
    .prepare(
      `SELECT allow_mention, allow_dm, allow_reply, allow_agent, show_previews, sound,
        paused_until_ms, quiet_start_minute, quiet_end_minute, quiet_timezone
      FROM ${PUSH_ALERT_PREFERENCES} WHERE account_user_id = ?`,
    )
    .get(userId);
  const mutedWorkspaceIds = storage.db
    .prepare(
      `SELECT m.workspace_id FROM ${PUSH_MUTED_WORKSPACES} m
      JOIN sync_relay_workspaces w ON w.workspace_id = m.workspace_id
      WHERE m.account_user_id = ? AND w.owner_user_id = ?
      ORDER BY m.workspace_id`,
    )
    .all(userId, userId)
    .map((entry) => String(entry.workspace_id))
    .filter((workspaceId) => !workspaceIsDeleted(storage, workspaceId));

  if (!row) return { ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES, mutedWorkspaceIds };
  return {
    categories: {
      mention: row.allow_mention === 1,
      dm: row.allow_dm === 1,
      reply: row.allow_reply === 1,
      agent: row.allow_agent === 1,
    },
    showPreviews: row.show_previews === 1,
    sound: row.sound === 1,
    pausedUntilMs:
      row.paused_until_ms !== null && Number(row.paused_until_ms) > nowMs
        ? Number(row.paused_until_ms)
        : null,
    quietHours:
      row.quiet_start_minute !== null &&
      row.quiet_end_minute !== null &&
      typeof row.quiet_timezone === "string"
        ? {
            startMinute: Number(row.quiet_start_minute),
            endMinute: Number(row.quiet_end_minute),
            timeZone: row.quiet_timezone,
          }
        : null,
    mutedWorkspaceIds,
  };
}

export interface UpdatePushPreferencesInput {
  userId: string;
  sessionId: string;
  patch: PushNotificationPreferencesPatch;
  nowMs: number;
}

function invalidateSuppressedPhoneDeliveries(
  storage: StorageContext,
  userId: string,
  preferences: PushNotificationPreferences,
  nowMs: number,
): void {
  if (!phoneDirectAlertAllowed(preferences, nowMs)) {
    storage.db
      .prepare(
        `UPDATE sync_relay_direct_push_deliveries
        SET state = 'dropped', lease_token = NULL, lease_until_ms = NULL
        WHERE account_user_id = ? AND state = 'pending'`,
      )
      .run(userId);
  }
  if (isPushAlertMuted(preferences, nowMs)) {
    storage.db
      .prepare(
        `UPDATE sync_relay_push_deliveries
        SET state = 'dropped', lease_token = NULL, lease_until_ms = NULL
        WHERE account_user_id = ? AND installation_id IS NULL AND state = 'pending'`,
      )
      .run(userId);
    return;
  }
  const pending = storage.db
    .prepare(
      `SELECT delivery_id, workspace_id, relay_seq, reason, notice_id
      FROM sync_relay_push_deliveries
      WHERE account_user_id = ? AND installation_id IS NULL AND state = 'pending'`,
    )
    .all(userId);
  const dropOne = storage.db.prepare(
    `UPDATE sync_relay_push_deliveries
    SET state = 'dropped', lease_token = NULL, lease_until_ms = NULL
    WHERE delivery_id = ?`,
  );
  for (const row of pending) {
    const workspaceId = String(row.workspace_id);
    const reason = String(row.reason) as ChatMessageReason;
    let category: ChatMessageReason =
      row.relay_seq === null || reason === "agent" || row.notice_id !== null ? "agent" : reason;
    if (category !== "agent") {
      const message = readPushMessage(storage, Number(row.relay_seq));
      if (!message) {
        dropOne.run(String(row.delivery_id));
        continue;
      }
      category = phoneAlertCategory(message, userId, reason);
    }
    if (!phoneAlertAllowed(preferences, { workspaceId, category, nowMs }))
      dropOne.run(String(row.delivery_id));
  }
}

export function updatePushNotificationPreferences(
  storage: StorageContext,
  input: UpdatePushPreferencesInput,
): PushNotificationPreferences {
  const { userId, sessionId, patch, nowMs } = input;
  let quietHours = patch.quietHours;
  if (quietHours) {
    const timeZone = canonicalTimeZoneName(quietHours.timeZone);
    if (!timeZone) throw badRequest("quietHours.timeZone is invalid");
    quietHours = { startMinute: quietHours.startMinute, endMinute: quietHours.endMinute, timeZone };
  }

  return storage.tx(() => {
    const db = storage.db;
    if (
      accountIsFenced(storage, userId) ||
      db
        .prepare(
          `SELECT 1 FROM ${PUSH_REVOKED_SESSIONS}
          WHERE session_id = ? AND account_user_id = ? AND expires_at_ms > ?`,
        )
        .get(sessionId, userId, nowMs)
    )
      throw notFound();

    if (patch.workspaceMute !== undefined) {
      const { workspaceId, muted } = patch.workspaceMute;
      if (
        !storage.workspaces.isOwnedBy(workspaceId, userId) ||
        workspaceIsDeleted(storage, workspaceId)
      )
        throw notFound();
      db.prepare(
        muted
          ? `INSERT OR IGNORE INTO ${PUSH_MUTED_WORKSPACES} (account_user_id, workspace_id) VALUES (?, ?)`
          : `DELETE FROM ${PUSH_MUTED_WORKSPACES} WHERE account_user_id = ? AND workspace_id = ?`,
      ).run(userId, workspaceId);
    }

    if (
      patch.categories !== undefined ||
      patch.showPreviews !== undefined ||
      patch.sound !== undefined ||
      patch.pauseForMs !== undefined ||
      quietHours !== undefined
    ) {
      const cur = readPushNotificationPreferences(storage, userId, nowMs);
      const cats = { ...cur.categories, ...patch.categories };
      const nextPause =
        patch.pauseForMs === undefined
          ? cur.pausedUntilMs
          : patch.pauseForMs === null
            ? null
            : nowMs + patch.pauseForMs;
      const nextQuiet = quietHours === undefined ? cur.quietHours : quietHours;
      db.prepare(
        `INSERT INTO ${PUSH_ALERT_PREFERENCES} (
          account_user_id, allow_mention, allow_dm, allow_reply, allow_agent,
          show_previews, sound, paused_until_ms, quiet_start_minute, quiet_end_minute, quiet_timezone
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_user_id) DO UPDATE SET
          allow_mention = excluded.allow_mention, allow_dm = excluded.allow_dm,
          allow_reply = excluded.allow_reply, allow_agent = excluded.allow_agent,
          show_previews = excluded.show_previews, sound = excluded.sound,
          paused_until_ms = excluded.paused_until_ms,
          quiet_start_minute = excluded.quiet_start_minute,
          quiet_end_minute = excluded.quiet_end_minute,
          quiet_timezone = excluded.quiet_timezone`,
      ).run(
        userId,
        cats.mention ? 1 : 0,
        cats.dm ? 1 : 0,
        cats.reply ? 1 : 0,
        cats.agent ? 1 : 0,
        (patch.showPreviews ?? cur.showPreviews) ? 1 : 0,
        (patch.sound ?? cur.sound) ? 1 : 0,
        nextPause,
        nextQuiet ? nextQuiet.startMinute : null,
        nextQuiet ? nextQuiet.endMinute : null,
        nextQuiet ? nextQuiet.timeZone : null,
      );
    }

    const updated = readPushNotificationPreferences(storage, userId, nowMs);
    invalidateSuppressedPhoneDeliveries(storage, userId, updated, nowMs);
    return updated;
  });
}
