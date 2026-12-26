import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopUserSettingsResult } from "../../ipc/bridgeContract";
import type { NoticeTarget } from "../../notices/noticeTarget";
import type { PrivacySettings } from "../../settings/userSettings";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import type { useConnectionNotices } from "./connectionNotices";
import { reportInstallationFailure } from "./installationNotices";
import { useStandaloneReportsNotice } from "./useReportsNotice";

function reportCutOffPrivacySave(
  change: {
    settings: DesktopUserSettingsResult["settings"];
    base: DesktopUserSettingsResult["settings"];
  },
  cause: unknown,
): void {
  reportInstallationFailure({
    message: ipcErrorMessage(cause, "dohc could not save your settings."),
    cause,
    serverUrl: null,
    retry: () => {
      void bridge()
        .setUserSettings(change)
        .catch((next: unknown) => reportCutOffPrivacySave(change, next));
      return true;
    },
  });
}

export function useStandalonePrivacy(
  props: {
    userSettings?: DesktopUserSettingsResult | null;
    onUserSettingsChange?: (result: DesktopUserSettingsResult) => void;
  },
  connectionNotices: ReturnType<typeof useConnectionNotices>,
) {
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [pendingPrivacy, setPendingPrivacy] = useState<Partial<PrivacySettings>>({});
  const committedSettingsRef = useRef(props.userSettings ?? null);
  const broadcastSettingsRef = useRef<DesktopUserSettingsResult | null>(null);
  const inFlightPrivacyRef = useRef<Partial<PrivacySettings>>({});
  const queuedPrivacyRef = useRef<Partial<PrivacySettings>>({});
  const savingPrivacyRef = useRef(false);
  const mountedRef = useRef(true);
  const onUserSettingsChangeRef = useRef(props.onUserSettingsChange);
  onUserSettingsChangeRef.current = props.onUserSettingsChange;

  useEffect(() => {
    if (!savingPrivacyRef.current) {
      committedSettingsRef.current = props.userSettings ?? null;
      broadcastSettingsRef.current = null;
    } else if (props.userSettings && props.userSettings !== committedSettingsRef.current) {
      broadcastSettingsRef.current = props.userSettings;
    }
  }, [props.userSettings]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const committedPrivacy = props.userSettings?.settings.privacy ?? null;
  const committedUsage = committedPrivacy?.usageReports;
  const committedErrors = committedPrivacy?.errorReports;
  const pendingUsage = pendingPrivacy.usageReports;
  const pendingErrors = pendingPrivacy.errorReports;
  const effectivePrivacy = useMemo<PrivacySettings | null>(
    () =>
      committedUsage === undefined || committedErrors === undefined
        ? null
        : {
            usageReports: pendingUsage ?? committedUsage,
            errorReports: pendingErrors ?? committedErrors,
          },
    [committedUsage, committedErrors, pendingUsage, pendingErrors],
  );

  const { showReportsNotice: pushReportsNotice, reportsNotice } = connectionNotices;
  const reportsNoticeShown = useStandaloneReportsNotice({
    privacy: committedPrivacy,
    notice: reportsNotice,
    show: (reports) => pushReportsNotice(reports, () => setPrivacyOpen(true)),
  });

  const enqueuePrivacyPatch = useCallback(
    (patch: Partial<PrivacySettings>) => {
      const keys = Object.keys(patch) as Array<keyof PrivacySettings>;
      if (keys.length === 0) return;
      queuedPrivacyRef.current = { ...queuedPrivacyRef.current, ...patch };
      if (mountedRef.current) {
        setPendingPrivacy({ ...inFlightPrivacyRef.current, ...queuedPrivacyRef.current });
      }
      if (savingPrivacyRef.current) return;
      savingPrivacyRef.current = true;
      void (async () => {
        try {
          while (Object.keys(queuedPrivacyRef.current).length > 0) {
            const current = committedSettingsRef.current;
            if (!current) {
              queuedPrivacyRef.current = {};
              inFlightPrivacyRef.current = {};
              if (mountedRef.current) setPendingPrivacy({});
              return;
            }
            const batch = queuedPrivacyRef.current;
            queuedPrivacyRef.current = {};
            inFlightPrivacyRef.current = batch;
            const batchKeys = Object.keys(batch) as Array<keyof PrivacySettings>;
            const nextPrivacy: PrivacySettings = { ...current.settings.privacy, ...batch };
            const change = {
              settings: { ...current.settings, privacy: nextPrivacy },
              base: current.settings,
            };
            try {
              const saved = await bridge().setUserSettings(change);
              committedSettingsRef.current = saved;
              broadcastSettingsRef.current = null;
              inFlightPrivacyRef.current = {};
              const nextPending = { ...queuedPrivacyRef.current };
              if (mountedRef.current) {
                onUserSettingsChangeRef.current?.(saved);
                for (const key of batchKeys) {
                  connectionNotices.clearIdentity(`first-run-privacy:${key}`);
                }
                setPendingPrivacy(nextPending);
              }
            } catch (cause) {
              if (broadcastSettingsRef.current) {
                committedSettingsRef.current = broadcastSettingsRef.current;
                broadcastSettingsRef.current = null;
              }
              inFlightPrivacyRef.current = {};
              const nextPending = { ...queuedPrivacyRef.current };
              if (mountedRef.current) {
                setPendingPrivacy(nextPending);
                for (const key of batchKeys) {
                  const value = batch[key];
                  if (value === undefined) continue;
                  const retryPatch: Partial<PrivacySettings> = { [key]: value };
                  connectionNotices.reportError(
                    "dohc could not save your settings.",
                    cause,
                    () => enqueuePrivacyPatch(retryPatch),
                    undefined,
                    `first-run-privacy:${key}`,
                  );
                }
              } else {
                reportCutOffPrivacySave(change, cause);
              }
            }
          }
        } finally {
          if (broadcastSettingsRef.current) {
            committedSettingsRef.current = broadcastSettingsRef.current;
            broadcastSettingsRef.current = null;
          }
          inFlightPrivacyRef.current = {};
          savingPrivacyRef.current = false;
        }
      })();
    },
    [connectionNotices.clearIdentity, connectionNotices.reportError],
  );

  const savePrivacy = useCallback(
    (nextPrivacy: PrivacySettings) => {
      if (!effectivePrivacy) return;
      const patch: Partial<PrivacySettings> = {};
      if (nextPrivacy.usageReports !== effectivePrivacy.usageReports) {
        patch.usageReports = nextPrivacy.usageReports;
      }
      if (nextPrivacy.errorReports !== effectivePrivacy.errorReports) {
        patch.errorReports = nextPrivacy.errorReports;
      }
      enqueuePrivacyPatch(patch);
    },
    [effectivePrivacy, enqueuePrivacyPatch],
  );

  const openNoticeTarget = useCallback((target: NoticeTarget) => {
    if (target.to === "privacy-settings") setPrivacyOpen(true);
    return Promise.resolve(null);
  }, []);

  return {
    privacyOpen,
    setPrivacyOpen,
    savePrivacy,
    effectivePrivacy,
    reportsNoticeShown,
    openNoticeTarget,
  };
}
