import { useTranslation } from 'react-i18next';
import { useState, useRef, useEffect, useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import { resolveRequestUrl, http } from '@/lib/http';
import { isCloudBrowserWanOffline } from '@/lib/runtime-environment';
import { useAuthStore } from '@/stores/auth-store';
import { useOfflineUpdateCheck } from '@/shared/hooks/use-offline-update-check';
import { SystemUpdatesFileInput } from './system-updates-section/system-updates-file-input';
import { SystemUpdatesHero } from './system-updates-section/system-updates-hero';
import { SystemUpdatesMetrics } from './system-updates-section/system-updates-metrics';
import { SystemUpdatesAvailableBanner } from './system-updates-section/system-updates-available-banner';
import { SystemUpdatesDiagnosticsBanner } from './system-updates-section/system-updates-diagnostics-banner';
import { SystemUpdatesReleases } from './system-updates-section/system-updates-releases';
import { SystemUpdatesPasscodeModal } from './system-updates-section/system-updates-passcode-modal';
import { SystemUpdatesReleaseDetailsModal } from './system-updates-section/system-updates-release-details-modal';
import { SystemUpdatesCheckResultModal } from './system-updates-section/system-updates-check-result-modal';
import {
  SystemUpdatesLocalZipModal,
  type LocalUpdateModalState,
  type UpdateProgressInfo,
} from './system-updates-section/system-updates-local-zip-modal';
import {
  UPDATE_STAGES_META,
  dismissElectronUpdaterStatus,
  isUpdateStage,
  parseUpdateApiError,
  readElectronUpdaterStatus,
  type UpdateStage,
  type UpdaterStatusPayload,
} from './system-updates-section/system-updates-shared';

function buildStageProgress(stage: UpdateStage, overrideDesc?: string): UpdateProgressInfo {
  const meta = UPDATE_STAGES_META[stage];
  return {
    percent: meta.percent,
    stage,
    stepTitle: meta.titleAr,
    stepDesc: overrideDesc || meta.descriptionAr,
  };
}

export function SystemUpdatesSection({ deploymentMode }: { deploymentMode?: string; isSuperAdmin?: boolean }) {
  const { t } = useTranslation();
  const authDeploymentMode = useAuthStore((state) => state.activationStatus?.deploymentMode);
  const effectiveDeploymentMode = deploymentMode ?? authDeploymentMode;
  // Apply is desktop-only: the backend 400s both apply endpoints on cloud
  // (OfflineReleasesService.applyLocalUpdate / applyLocalZipUpdate), so the
  // apply affordances are hidden for server tenants instead of dead buttons.
  const canApplyUpdates = effectiveDeploymentMode === 'desktop';

  // Direct releases history query from backend
  const { data: directHistory = [], isLoading: isHistoryLoading } = useQuery<any[]>({
    queryKey: ['system-releases-history'],
    queryFn: async () => {
      try {
        const res = await http<any[]>('/api/updates/history');
        if (Array.isArray(res) && res.length > 0) return res;
      } catch (err) {
        console.warn('Failed to load direct history:', err);
      }
      return [];
    },
    staleTime: 0,
    refetchOnMount: 'always',
  });

  // Update checker hooks
  const { data: updateInfo, refetch: checkUpdates, isFetching: isCheckingUpdates, dataUpdatedAt } = useOfflineUpdateCheck(effectiveDeploymentMode);

  const [updateCheckResult, setUpdateCheckResult] = useState<{ open: boolean; type: 'checking' | 'up-to-date' | 'error' | 'available'; data?: any } | null>(null);
  const [selectedReleaseIndex, setSelectedReleaseIndex] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Local ZIP & Online Update States
  const [localUpdateState, setLocalUpdateState] = useState<LocalUpdateModalState>({
    open: false,
    file: null,
    passcode: '',
    status: 'idle',
  });
  const [onlineUpdatePasscode, setOnlineUpdatePasscode] = useState<string>('');
  const [lastUpdateStatus, setLastUpdateStatus] = useState<UpdaterStatusPayload | null>(null);

  // Admin Passcode Reveal State
  const [revealedPasscode, setRevealedPasscode] = useState<{ version: string; passcode: string } | null>(null);
  const [copiedPasscode, setCopiedPasscode] = useState<boolean>(false);

  const [copiedReleaseVersion, setCopiedReleaseVersion] = useState<string | null>(null);
  const [showArchive, setShowArchive] = useState<boolean>(false);

  const staticVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.1.14';
  const [currentVersion, setCurrentVersion] = useState<string>(staticVersion);

  const [progressInfo, setProgressInfo] = useState<UpdateProgressInfo>(() => buildStageProgress('checking'));

  const syncUpdaterStatus = useCallback(async () => {
    const ipcStatus = await readElectronUpdaterStatus();
    if (ipcStatus) {
      setLastUpdateStatus(ipcStatus);
      return ipcStatus;
    }
    try {
      const res = await fetch(resolveRequestUrl('/api/updates/version'));
      const data = (await res.json()) as { version?: string; lastUpdateStatus?: UpdaterStatusPayload | null };
      if (data?.version) setCurrentVersion(data.version);
      if (data?.lastUpdateStatus) {
        setLastUpdateStatus(data.lastUpdateStatus);
        return data.lastUpdateStatus;
      }
    } catch {
      // Backend may be intentionally restarting during an active update.
    }
    return null;
  }, []);

  useEffect(() => {
    fetch(resolveRequestUrl('/api/updates/version'))
      .then((res) => res.json())
      .then((data: { version?: string; lastUpdateStatus?: UpdaterStatusPayload | null }) => {
        if (data && data.version) {
          setCurrentVersion(data.version);
        }
        if (data && data.lastUpdateStatus) {
          setLastUpdateStatus(data.lastUpdateStatus);
        }
      })
      .catch((err) => console.error('Failed to fetch runtime version:', err));

    void readElectronUpdaterStatus().then((ipcStatus) => {
      if (ipcStatus) setLastUpdateStatus(ipcStatus);
    });
  }, []);

  // Poll real updater-status.json while an update is actively in progress (never fake 100%).
  useEffect(() => {
    if (!localUpdateState.open || localUpdateState.status !== 'uploading') return;
    let active = true;
    const poll = async () => {
      const live = await syncUpdaterStatus();
      if (!active || !live) return;
      if (live.status === 'failed' || live.status === 'rolled_back') {
        const stage = isUpdateStage(live.stage) ? live.stage : 'applying';
        setLocalUpdateState((s) => ({
          ...s,
          status: 'error',
          error: live.errorMessageAr || 'تعذر تطبيق التحديث.',
          failureDetails: {
            stage,
            stageLabelAr: live.stageLabelAr || UPDATE_STAGES_META[stage].shortLabelAr,
            errorCode: live.errorCode,
            errorMessageAr: live.errorMessageAr || 'تعذر تطبيق التحديث.',
            technicalError: live.technicalError,
            requiresElevation: live.requiresElevation,
            rolledBack: live.rolledBack,
            logPath: live.logPath,
            recentLog: live.recentLog,
            fromVersion: live.fromVersion || currentVersion,
            targetVersion: live.targetVersion,
            updatedAt: live.updatedAt,
          },
        }));
      } else if (live.status === 'succeeded') {
        setProgressInfo({
          percent: 100,
          stage: 'restarting',
          stepTitle: 'اكتملت الترقية بنجاح',
          stepDesc: 'تم التحقق من سلامة المنظومة وجارٍ إعادة التشغيل بالإصدار الجديد.',
        });
        setLocalUpdateState((s) => ({ ...s, status: 'success' }));
      } else if (isUpdateStage(live.stage)) {
        setProgressInfo(buildStageProgress(live.stage));
      }
    };
    const timer = setInterval(() => {
      void poll();
    }, 700);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [localUpdateState.open, localUpdateState.status, syncUpdaterStatus, currentVersion]);

  const handleDismissDiagnostics = async () => {
    setLastUpdateStatus((prev) => (prev ? { ...prev, dismissed: true } : null));
    await dismissElectronUpdaterStatus();
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setLocalUpdateState({ open: true, file: e.target.files[0], passcode: '', status: 'idle' });
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleApplyLocalUpdate = async () => {
    if (!localUpdateState.file) return;
    setLocalUpdateState((s) => ({ ...s, status: 'uploading', error: undefined, failureDetails: undefined }));
    setProgressInfo(buildStageProgress('verifying_sha', 'جاري رفع الحزمة والتحقق من بصمة SHA-256 وسلامة المسارات...'));

    const formData = new FormData();
    formData.append('file', localUpdateState.file);
    if (localUpdateState.passcode) {
      formData.append('passcode', localUpdateState.passcode);
    }

    try {
      try {
        await http('/api/local-updates/apply-local-zip', {
          method: 'POST',
          body: formData,
          timeoutMs: 5 * 60 * 1000,
        });
      } catch (err: unknown) {
        const statusErr = err as { status?: number };
        if (statusErr?.status === 404) {
          await http('/api/updates/apply-local-zip', {
            method: 'POST',
            body: formData,
            timeoutMs: 5 * 60 * 1000,
          });
        } else {
          throw err;
        }
      }
      setProgressInfo(
        buildStageProgress(
          'stopping_services',
          'تم قبول الحزمة — جاري إغلاق التطبيق وتطبيق التحديث ذرياً وإعادة التشغيل تلقائياً...',
        ),
      );
    } catch (e: unknown) {
      const failureDetails = parseUpdateApiError(e, 'verifying_sha', { fromVersion: currentVersion, targetVersion: 'manual' });
      setLocalUpdateState((s) => ({ ...s, status: 'error', error: failureDetails.errorMessageAr, failureDetails }));
    }
  };

  const handleCheckUpdates = () => {
    setUpdateCheckResult({ open: true, type: 'checking' });
    checkUpdates().then((res) => {
      if (res.data?.updateAvailable) {
        setUpdateCheckResult({ open: true, type: 'available', data: res.data });
      } else if (res.isError || isCloudBrowserWanOffline()) {
        setUpdateCheckResult({ open: true, type: 'error' });
      } else {
        setUpdateCheckResult({ open: true, type: 'up-to-date' });
      }
    });
  };

  const handleApplyOnlineUpdate = async (version: string, patchUrl: string, changelog?: string, passcode?: string) => {
    setUpdateCheckResult(null);
    setSelectedReleaseIndex(null);
    setLocalUpdateState({ open: true, file: null, passcode: '', status: 'uploading', error: undefined, failureDetails: undefined });
    setProgressInfo(buildStageProgress('checking', `التحقق من الإصدار v${version} وسجل التحديثات وصلاحيات المجلد...`));

    try {
      await http('/api/local-updates/apply', {
        method: 'POST',
        body: JSON.stringify({
          version,
          patchUrl,
          changelog,
          passcode: passcode !== undefined ? passcode : onlineUpdatePasscode,
        }),
        timeoutMs: 5 * 60 * 1000,
      });
      setProgressInfo(
        buildStageProgress(
          'stopping_services',
          `تم اعتماد الترقية إلى v${version} — جاري إغلاق الخدمات وتنزيل الحزمة والتحقق من SHA-256 ثم إعادة التشغيل تلقائياً...`,
        ),
      );
    } catch (e: unknown) {
      const failureDetails = parseUpdateApiError(e, 'checking', { fromVersion: currentVersion, targetVersion: version });
      setLocalUpdateState((s) => ({ ...s, status: 'error', error: failureDetails.errorMessageAr, failureDetails }));
    }
  };

  const updateHistory = directHistory && directHistory.length > 0 ? directHistory : updateInfo?.releases || [];
  const selectedRelease = selectedReleaseIndex !== null && updateHistory ? updateHistory[selectedReleaseIndex] : null;

  return (
    <div className="system-updates-hub">
      <SystemUpdatesFileInput fileInputRef={fileInputRef} handleFileChange={handleFileChange} />

      <SystemUpdatesHero
        t={t}
        currentVersion={currentVersion}
        dataUpdatedAt={dataUpdatedAt}
        canApplyUpdates={canApplyUpdates}
        fileInputRef={fileInputRef}
        handleCheckUpdates={handleCheckUpdates}
        isCheckingUpdates={isCheckingUpdates}
      />

      <SystemUpdatesDiagnosticsBanner
        status={lastUpdateStatus}
        currentVersion={currentVersion}
        onDismiss={() => {
          void handleDismissDiagnostics();
        }}
      />

      <SystemUpdatesMetrics t={t} effectiveDeploymentMode={effectiveDeploymentMode} />

      <SystemUpdatesAvailableBanner
        updateInfo={updateInfo}
        t={t}
        canApplyUpdates={canApplyUpdates}
        setUpdateCheckResult={setUpdateCheckResult}
      />

      <SystemUpdatesReleases
        t={t}
        updateHistory={updateHistory}
        isHistoryLoading={isHistoryLoading}
        currentVersion={currentVersion}
        setRevealedPasscode={setRevealedPasscode}
        setSelectedReleaseIndex={setSelectedReleaseIndex}
        setShowArchive={setShowArchive}
        showArchive={showArchive}
      />

      <SystemUpdatesPasscodeModal
        revealedPasscode={revealedPasscode}
        setRevealedPasscode={setRevealedPasscode}
        setCopiedPasscode={setCopiedPasscode}
        t={t}
        copiedPasscode={copiedPasscode}
      />

      <SystemUpdatesReleaseDetailsModal
        selectedRelease={selectedRelease}
        setSelectedReleaseIndex={setSelectedReleaseIndex}
        t={t}
        setCopiedReleaseVersion={setCopiedReleaseVersion}
        copiedReleaseVersion={copiedReleaseVersion}
        currentVersion={currentVersion}
        canApplyUpdates={canApplyUpdates}
        onlineUpdatePasscode={onlineUpdatePasscode}
        setOnlineUpdatePasscode={setOnlineUpdatePasscode}
        handleApplyOnlineUpdate={handleApplyOnlineUpdate}
      />

      <SystemUpdatesCheckResultModal
        updateCheckResult={updateCheckResult}
        setUpdateCheckResult={setUpdateCheckResult}
        t={t}
        currentVersion={currentVersion}
        onlineUpdatePasscode={onlineUpdatePasscode}
        setOnlineUpdatePasscode={setOnlineUpdatePasscode}
        canApplyUpdates={canApplyUpdates}
        handleApplyOnlineUpdate={handleApplyOnlineUpdate}
      />

      <SystemUpdatesLocalZipModal
        localUpdateState={localUpdateState}
        setLocalUpdateState={setLocalUpdateState}
        t={t}
        handleApplyLocalUpdate={handleApplyLocalUpdate}
        progressInfo={progressInfo}
      />
    </div>
  );
}
