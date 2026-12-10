import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { fetchWithFallback, getFullApiUrl } from '../lib/apiConfig';

const INSTALLED_SEQ_KEY = 'alkarrar_installed_build_sequence';
const PENDING_SEQ_KEY = 'alkarrar_pending_build_sequence';

export interface UpdateInfo {
  hasUpdate: boolean;
  forceUpdate: boolean;
  buildSequence: number;
  downloadUrl: string;
  notes?: string;
  version?: string;
  fileSize?: number;
  checksum?: string;
}

export interface ApkUpdaterUiState {
  status:
    | 'idle'
    | 'downloading'
    | 'ready'
    | 'needs_permission'
    | 'error'
    | 'update_success';
  buildSequence?: number;
  forceUpdate?: boolean;
  notes?: string;
  progress?: number;
  errorMessage?: string;
  successTitle?: string;
  successMessage?: string;
}

type StateListener = (state: ApkUpdaterUiState) => void;

function getNativeBridge(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).AndroidInterface || (window as any).AndroidPrinter || null;
}

function parseSequence(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

async function readStoredSequence(key: string): Promise<number | null> {
  try {
    const localVal = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    const parsedLocal = parseSequence(localVal);
    if (parsedLocal !== null) {
      return parsedLocal;
    }
  } catch {}

  try {
    const prefRes = await Preferences.get({ key });
    const parsedPref = parseSequence(prefRes?.value);
    if (parsedPref !== null) {
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(key, String(parsedPref));
        }
      } catch {}
      return parsedPref;
    }
  } catch {}

  return null;
}

function writeLocalSequenceSync(key: string, value: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, String(value));
    }
  } catch {}
}

async function writeStoredSequence(key: string, value: number): Promise<void> {
  writeLocalSequenceSync(key, value);
  try {
    await Preferences.set({ key, value: String(value) });
  } catch {}
}

async function removeStoredSequence(key: string): Promise<void> {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {}
  try {
    await Preferences.remove({ key });
  } catch {}
}

export class AppUpdaterService {
  private static isInitialized = false;
  private static isCheckingOrDownloading = false;
  private static waitingForInstallPermission = false;
  private static hasStartedInstallInSession = false;
  private static pendingNotes = '';
  private static lastCheckUrl = '/api/app-update';
  private static lastCheckAt = 0;
  private static activeUpdateInfo: UpdateInfo | null = null;
  private static activeBuildSequence: number | null = null;
  private static listeners = new Set<StateListener>();
  private static uiState: ApkUpdaterUiState = { status: 'idle' };

  private static setUiState(next: ApkUpdaterUiState) {
    this.uiState = next;
    try {
      if (typeof window !== 'undefined') {
        (window as any).__alkarrarMandatoryUpdateActive = this.isMandatoryBlockingActive();
      }
    } catch {}
    for (const listener of this.listeners) {
      try {
        listener(this.uiState);
      } catch {}
    }
  }

  static getUiState(): ApkUpdaterUiState {
    return this.uiState;
  }

  static isMandatoryBlockingActive(): boolean {
    const s = this.uiState.status;
    return s === 'downloading' || s === 'ready' || s === 'needs_permission' || s === 'error';
  }

  static subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    try {
      listener(this.uiState);
    } catch {}
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Initializes native Android APK updater bridge listeners without interrupting UI startup.
   */
  static async init() {
    if (!Capacitor.isNativePlatform() || this.isInitialized) {
      return;
    }

    try {
      this.isInitialized = true;
      const win = window as any;

      win.alkarrarOnApkUpdateProgress = (payload: { version?: string; progress?: number }) => {
        if (this.uiState.status === 'downloading') {
          this.setUiState({
            ...this.uiState,
            progress: typeof payload?.progress === 'number' ? payload.progress : this.uiState.progress,
          });
        }
      };

      win.alkarrarOnApkUpdateReady = (payload: {
        version?: string;
        canInstall?: boolean;
      }) => {
        const canInstall = Boolean(payload?.canInstall);
        if (!canInstall) {
          this.waitingForInstallPermission = true;
        }
        this.setUiState({
          status: canInstall ? 'ready' : 'needs_permission',
          buildSequence: this.activeBuildSequence ?? this.uiState.buildSequence,
          forceUpdate: true,
          notes: this.pendingNotes,
          progress: 100,
        });
      };

      win.alkarrarOnApkUpdateError = (payload?: { error?: string }) => {
        if (this.uiState.status === 'downloading' || this.activeUpdateInfo) {
          this.setUiState({
            status: 'error',
            buildSequence: this.activeBuildSequence ?? this.uiState.buildSequence,
            forceUpdate: true,
            notes: this.pendingNotes,
            errorMessage:
              payload?.error ||
              'تعذر تحميل ملف التحديث، تأكد من اتصال الإنترنت ثم أعد المحاولة.',
          });
        }
      };

      win.alkarrarOnApkResumeCheck = () => {
        this.handleResumeAfterPermission().catch(() => {});
      };

      CapApp.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) return;
        if (this.hasStartedInstallInSession || this.isMandatoryBlockingActive()) return;
        if (this.uiState.status === 'update_success') return;
        if (Date.now() - this.lastCheckAt < 30000) return;
        void this.silentCheckAndPrepareUpdate(this.lastCheckUrl);
      }).catch(() => {});
    } catch (error) {
      console.error('Error initializing APK updater:', error);
    }
  }

  private static async handleResumeAfterPermission(): Promise<void> {
    if (!Capacitor.isNativePlatform() || !this.waitingForInstallPermission) return;

    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.getDownloadedApkStatus !== 'function') return;

    try {
      const raw = bridge.getDownloadedApkStatus();
      const status = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (status?.ready && status?.canInstall) {
        this.waitingForInstallPermission = false;
        this.setUiState({
          status: 'ready',
          buildSequence: this.activeBuildSequence ?? this.uiState.buildSequence,
          forceUpdate: true,
          notes: this.pendingNotes || this.uiState.notes,
          progress: 100,
        });
      }
    } catch {}
  }

  /**
   * Checks /api/app-update exclusively using integer buildSequence vs local installedSequence/pendingSequence.
   */
  static async checkForUpdates(
    customUpdateUrl?: string
  ): Promise<{ available: boolean; updateInfo?: UpdateInfo }> {
    if (!Capacitor.isNativePlatform() || !customUpdateUrl) {
      return { available: false };
    }

    try {
      const isAbsoluteUrl =
        customUpdateUrl.startsWith('http://') || customUpdateUrl.startsWith('https://');
      const response = isAbsoluteUrl
        ? await fetch(customUpdateUrl, { method: 'GET', cache: 'no-store' })
        : await fetchWithFallback(customUpdateUrl, { method: 'GET', cache: 'no-store' }, 8000);

      if (!response || !response.ok) {
        return { available: false };
      }

      const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') {
        return { available: false };
      }

      const serverBuildSequence =
        parseSequence(data.buildSequence) ??
        parseSequence(data.build_sequence) ??
        parseSequence(data.sequence);

      if (serverBuildSequence === null) {
        return { available: false };
      }

      const pendingSequence = await readStoredSequence(PENDING_SEQ_KEY);

      // Promote pendingSequence -> installedSequence ONLY on fresh app reopen matching server.buildSequence
      if (
        !this.hasStartedInstallInSession &&
        pendingSequence !== null &&
        pendingSequence > 0 &&
        pendingSequence === serverBuildSequence
      ) {
        await writeStoredSequence(INSTALLED_SEQ_KEY, serverBuildSequence);
        await removeStoredSequence(PENDING_SEQ_KEY);
        try {
          getNativeBridge()?.clearDownloadedApk?.();
        } catch {}

        try {
          getNativeBridge()?.showNotificationWithTag?.(
            'تحديث جديد',
            'تم تحديث التطبيق بنجاح',
            `apk_update_done_${serverBuildSequence}`
          );
        } catch {}

        this.setUiState({
          status: 'update_success',
          buildSequence: serverBuildSequence,
          successTitle: 'تحديث جديد',
          successMessage: 'تم تحديث التطبيق بنجاح',
        });

        return { available: false };
      }

      const installedSequence = await readStoredSequence(INSTALLED_SEQ_KEY);

      // First run after fresh installation: persist server.buildSequence as initial baseline
      if (installedSequence === null) {
        await writeStoredSequence(INSTALLED_SEQ_KEY, serverBuildSequence);
        if (pendingSequence !== null) {
          await removeStoredSequence(PENDING_SEQ_KEY);
        }
        return { available: false };
      }

      // Trigger update strictly when server.buildSequence > installedSequence
      if (serverBuildSequence <= installedSequence) {
        if (pendingSequence !== null && pendingSequence <= installedSequence) {
          await removeStoredSequence(PENDING_SEQ_KEY);
        }
        return { available: false };
      }

      if (data.hasUpdate === false) {
        return { available: false };
      }

      const rawDownloadUrl = typeof data.downloadUrl === 'string' ? data.downloadUrl.trim() : '';
      if (!rawDownloadUrl) {
        return { available: false };
      }

      const resolvedDownloadUrl =
        rawDownloadUrl.startsWith('http://') || rawDownloadUrl.startsWith('https://')
          ? rawDownloadUrl
          : getFullApiUrl(rawDownloadUrl);

      const updateInfo: UpdateInfo = {
        hasUpdate: true,
        forceUpdate: typeof data.forceUpdate === 'boolean' ? data.forceUpdate : true,
        buildSequence: serverBuildSequence,
        downloadUrl: resolvedDownloadUrl,
        ...(typeof data.notes === 'string' && data.notes.trim() ? { notes: data.notes.trim() } : {}),
        ...(typeof data.version === 'string' && data.version.trim()
          ? { version: data.version.trim() }
          : {}),
        ...(typeof data.fileSize === 'number' && data.fileSize > 0
          ? { fileSize: data.fileSize }
          : {}),
        ...(typeof data.checksum === 'string' && data.checksum.trim()
          ? { checksum: data.checksum.trim() }
          : {}),
      };

      return { available: true, updateInfo };
    } catch (error) {
      console.error('Error checking for APK updates:', error);
      return { available: false };
    }
  }

  /**
   * Checks for a newer APK buildSequence on startup; if found, forces a full-screen update lock
   * and downloads the APK package for installation.
   */
  static async silentCheckAndPrepareUpdate(updateUrl: string): Promise<void> {
    if (!Capacitor.isNativePlatform() || !updateUrl || this.isCheckingOrDownloading) {
      return;
    }

    this.lastCheckUrl = updateUrl;
    this.lastCheckAt = Date.now();
    this.isCheckingOrDownloading = true;
    try {
      const { available, updateInfo } = await this.checkForUpdates(updateUrl);
      if (available && updateInfo?.buildSequence && updateInfo?.downloadUrl) {
        await this.downloadAndApplyUpdate(updateInfo);
      }
    } catch {
      // Silent catch if offline or unreachable
    } finally {
      this.isCheckingOrDownloading = false;
    }
  }

  /**
   * Downloads the APK natively using the buildSequence cache key while locking the UI.
   */
  static async downloadAndApplyUpdate(updateInfo: UpdateInfo): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return false;

    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.downloadAndInstallApkUpdate !== 'function') {
      return false;
    }

    try {
      this.activeUpdateInfo = updateInfo;
      this.activeBuildSequence = updateInfo.buildSequence;
      this.pendingNotes = updateInfo.notes || '';

      this.setUiState({
        status: 'downloading',
        buildSequence: updateInfo.buildSequence,
        forceUpdate: true,
        notes: updateInfo.notes,
        progress: 0,
      });

      const cacheTag = `seq-${updateInfo.buildSequence}`;
      const started = Boolean(
        bridge.downloadAndInstallApkUpdate(updateInfo.downloadUrl, cacheTag)
      );

      if (!started) {
        // Check if downloader failed or APK is already downloading
        const raw = bridge.getDownloadedApkStatus?.();
        const status = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (status?.ready && status?.version === cacheTag) {
          this.setUiState({
            status: status.canInstall ? 'ready' : 'needs_permission',
            buildSequence: updateInfo.buildSequence,
            forceUpdate: true,
            notes: updateInfo.notes,
            progress: 100,
          });
          return true;
        }

        if (!status?.downloading) {
          this.setUiState({
            status: 'error',
            buildSequence: updateInfo.buildSequence,
            forceUpdate: true,
            notes: updateInfo.notes,
            errorMessage: 'تعذر بدء تحميل التحديث، يرجى المحاولة مرة أخرى.',
          });
        }
      }

      return started;
    } catch (error) {
      console.error('Failed to start native APK update download:', error);
      this.setUiState({
        status: 'error',
        buildSequence: updateInfo.buildSequence,
        forceUpdate: true,
        notes: updateInfo.notes,
        errorMessage: 'حدث خطأ أثناء تحميل التحديث، يرجى المحاولة مرة أخرى.',
      });
      return false;
    }
  }

  static retryDownload(): void {
    if (this.activeUpdateInfo) {
      void this.downloadAndApplyUpdate(this.activeUpdateInfo);
    }
  }

  static async installReadyApk(): Promise<void> {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.installDownloadedApk !== 'function') return;

    const seq = this.activeBuildSequence ?? this.uiState.buildSequence;
    if (seq && seq > 0) {
      this.hasStartedInstallInSession = true;
      await writeStoredSequence(PENDING_SEQ_KEY, seq);
    }

    const res = String(bridge.installDownloadedApk() || '');
    if (res === 'NEEDS_PERMISSION') {
      this.hasStartedInstallInSession = false;
      this.waitingForInstallPermission = true;
      await removeStoredSequence(PENDING_SEQ_KEY);
      this.setUiState({
        ...this.uiState,
        status: 'needs_permission',
        forceUpdate: true,
      });
      return;
    }

    if (res === 'MISSING_FILE' || res === 'INVALID_FILE' || res.startsWith('ERROR:')) {
      this.hasStartedInstallInSession = false;
      await removeStoredSequence(PENDING_SEQ_KEY);
      this.setUiState({
        ...this.uiState,
        status: 'error',
        forceUpdate: true,
        errorMessage: 'ملف التحديث غير صالح أو غير مكتمل، اضغط لإعادة التحميل.',
      });
    }
  }

  static openInstallPermissionSettings(): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.requestInstallPackagesPermission !== 'function') return;
    this.waitingForInstallPermission = true;
    bridge.requestInstallPackagesPermission();
  }

  static dismissSuccessNotice(): void {
    if (this.uiState.status === 'update_success') {
      this.setUiState({ status: 'idle' });
    }
  }
}
