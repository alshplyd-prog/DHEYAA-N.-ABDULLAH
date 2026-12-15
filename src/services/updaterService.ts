import { App as CapApp } from '@capacitor/app';
import { Network } from '@capacitor/network';
import { Preferences } from '@capacitor/preferences';
import {
  fetchWithFallback,
  getFullApiUrl,
  HOSTINGER_DEFAULT_SERVER,
  isNativeOrApkEnvironment,
} from '../lib/apiConfig';

declare const __APP_BUILD_SEQUENCE__: number | undefined;
declare const __APP_VERSION__: string | undefined;

const INSTALLED_SEQ_KEY = 'alkarrar_installed_build_sequence';
const INSTALLED_VER_KEY = 'alkarrar_installed_version';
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

function isNativeApkRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = getNativeBridge();
  if (bridge && typeof bridge.downloadAndInstallApkUpdate === 'function') {
    return true;
  }
  return isNativeOrApkEnvironment();
}

function getCompiledAppBuildInfo(): { buildSequence: number; version: string } {
  const seq =
    typeof __APP_BUILD_SEQUENCE__ === 'number' &&
    Number.isInteger(__APP_BUILD_SEQUENCE__) &&
    __APP_BUILD_SEQUENCE__ > 0
      ? __APP_BUILD_SEQUENCE__
      : 0;
  const ver =
    typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()
      ? __APP_VERSION__.trim()
      : seq > 0
        ? `${seq}.0`
        : '1.0.0';
  return { buildSequence: seq, version: ver };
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

function parseVersionAsSequence(rawVersion: unknown): number | null {
  if (typeof rawVersion !== 'string' && typeof rawVersion !== 'number') return null;
  const trimmed = String(rawVersion).trim();
  const match = trimmed.match(/^v?(\d+)(?:\.\d+)?/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function compareDottedVersions(a: string, b: string): number {
  const partsA = a
    .replace(/^v/i, '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((n) => Number.parseInt(n, 10) || 0);
  const partsB = b
    .replace(/^v/i, '')
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((n) => Number.parseInt(n, 10) || 0);
  const maxLen = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < maxLen; i++) {
    const numA = partsA[i] ?? 0;
    const numB = partsB[i] ?? 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }
  return 0;
}

function appendCacheBuster(url: string): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_t=${Date.now()}`;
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

async function readStoredString(key: string): Promise<string> {
  try {
    const localVal = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    if (localVal && localVal.trim()) {
      return localVal.trim();
    }
  } catch {}

  try {
    const prefRes = await Preferences.get({ key });
    if (prefRes?.value && prefRes.value.trim()) {
      const clean = prefRes.value.trim();
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(key, clean);
        }
      } catch {}
      return clean;
    }
  } catch {}

  return '';
}

function writeLocalSync(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {}
}

async function writeStoredSequence(key: string, value: number): Promise<void> {
  writeLocalSync(key, String(value));
  try {
    await Preferences.set({ key, value: String(value) });
  } catch {}
}

async function writeStoredString(key: string, value: string): Promise<void> {
  writeLocalSync(key, value);
  try {
    await Preferences.set({ key, value });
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
  private static lastSuccessfulCheckAt = 0;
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
    if (!isNativeApkRuntime() || this.isInitialized) {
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
        const cooldownMs = this.lastSuccessfulCheckAt > 0 ? 30000 : 4000;
        if (Date.now() - this.lastCheckAt < cooldownMs) return;
        void this.silentCheckAndPrepareUpdate(this.lastCheckUrl);
      }).catch(() => {});

      win.addEventListener('online', () => {
        this.triggerOnlineCheck(this.lastCheckUrl);
      });

      Network.addListener('networkStatusChange', (status) => {
        if (status?.connected) {
          this.triggerOnlineCheck(this.lastCheckUrl);
        }
      }).catch(() => {});
    } catch (error) {
      console.error('Error initializing APK updater:', error);
    }
  }

  static triggerOnlineCheck(updateUrl: string = this.lastCheckUrl): void {
    if (!isNativeApkRuntime()) return;
    if (this.hasStartedInstallInSession || this.isMandatoryBlockingActive()) return;
    if (this.uiState.status === 'update_success') return;
    const cooldownMs = this.lastSuccessfulCheckAt > 0 ? 30000 : 3000;
    if (Date.now() - this.lastCheckAt < cooldownMs) return;
    void this.silentCheckAndPrepareUpdate(updateUrl);
  }

  private static async handleResumeAfterPermission(): Promise<void> {
    if (!isNativeApkRuntime()) return;
    const shouldCheck =
      this.waitingForInstallPermission ||
      this.uiState.status === 'needs_permission' ||
      this.uiState.status === 'downloading' ||
      this.uiState.status === 'ready';
    if (!shouldCheck) return;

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
      } else if (status?.ready && !status?.canInstall) {
        this.waitingForInstallPermission = true;
        this.setUiState({
          status: 'needs_permission',
          buildSequence: this.activeBuildSequence ?? this.uiState.buildSequence,
          forceUpdate: true,
          notes: this.pendingNotes || this.uiState.notes,
          progress: 100,
        });
      }
    } catch {}
  }

  private static async fetchManifestJson(
    customUpdateUrl: string
  ): Promise<Record<string, unknown> | null> {
    const isAbsoluteUrl =
      customUpdateUrl.startsWith('http://') || customUpdateUrl.startsWith('https://');
    const cleanEndpoint = customUpdateUrl.startsWith('/')
      ? customUpdateUrl
      : `/${customUpdateUrl}`;
    const bustedEndpoint = appendCacheBuster(
      isAbsoluteUrl ? customUpdateUrl : cleanEndpoint
    );

    try {
      const response = isAbsoluteUrl
        ? await fetch(bustedEndpoint, { method: 'GET', cache: 'no-store' })
        : await fetchWithFallback(
            bustedEndpoint,
            { method: 'GET', cache: 'no-store' },
            9000
          );

      if (response && response.ok) {
        const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
        if (data && typeof data === 'object') {
          this.lastSuccessfulCheckAt = Date.now();
          return data;
        }
      }
    } catch {}

    // Direct fallback to configured Hostinger VPS endpoint in case primary path/CapacitorHttp failed
    if (!isAbsoluteUrl) {
      try {
        const directUrl = appendCacheBuster(`${HOSTINGER_DEFAULT_SERVER}${cleanEndpoint}`);
        const directRes = await fetch(directUrl, { method: 'GET', cache: 'no-store' });
        if (directRes && directRes.ok) {
          const data = (await directRes.json().catch(() => null)) as Record<string, unknown> | null;
          if (data && typeof data === 'object') {
            this.lastSuccessfulCheckAt = Date.now();
            return data;
          }
        }
      } catch {}
    }

    return null;
  }

  /**
   * Checks /api/app-update using buildSequence and/or semantic version vs actual installed APK build.
   */
  static async checkForUpdates(
    customUpdateUrl?: string
  ): Promise<{ available: boolean; updateInfo?: UpdateInfo }> {
    if (!isNativeApkRuntime() || !customUpdateUrl) {
      return { available: false };
    }

    try {
      const data = await this.fetchManifestJson(customUpdateUrl);
      if (!data) {
        return { available: false };
      }

      const serverVersion =
        typeof data.version === 'string' && data.version.trim() ? data.version.trim() : '';

      const serverBuildSequence =
        parseSequence(data.buildSequence) ??
        parseSequence(data.build_sequence) ??
        parseSequence(data.sequence) ??
        parseVersionAsSequence(serverVersion);

      if (serverBuildSequence === null || serverBuildSequence <= 0) {
        return { available: false };
      }

      const bridge = getNativeBridge();
      const compiled = getCompiledAppBuildInfo();
      let nativeVersionCode = 0;
      let nativeVersionName = '';
      try {
        if (bridge && typeof bridge.getAppVersionCode === 'function') {
          const rawCode = Number(bridge.getAppVersionCode());
          if (Number.isFinite(rawCode) && rawCode > 0) {
            nativeVersionCode = rawCode;
          }
        }
        if (bridge && typeof bridge.getAppVersionName === 'function') {
          const rawName = String(bridge.getAppVersionName() || '').trim();
          if (rawName) {
            nativeVersionName = rawName;
          }
        }
      } catch {}

      const embeddedSequence = Math.max(
        compiled.buildSequence,
        nativeVersionCode > 1 ? nativeVersionCode : 0
      );
      const embeddedVersion =
        compiled.buildSequence > 0
          ? compiled.version
          : nativeVersionCode > 1 && nativeVersionName
            ? nativeVersionName
            : '';

      const pendingSequence = await readStoredSequence(PENDING_SEQ_KEY);
      const storedInstalledSeq = await readStoredSequence(INSTALLED_SEQ_KEY);
      const storedInstalledVer = await readStoredString(INSTALLED_VER_KEY);

      // Promote pendingSequence -> installedSequence only when the running APK actually matches/exceeds pendingSequence
      // (or when no binary build number is embedded locally)
      if (
        !this.hasStartedInstallInSession &&
        pendingSequence !== null &&
        pendingSequence > 0 &&
        pendingSequence === serverBuildSequence
      ) {
        const verifiedInstalled =
          embeddedSequence === 0 || embeddedSequence >= pendingSequence;

        if (verifiedInstalled) {
          await writeStoredSequence(INSTALLED_SEQ_KEY, serverBuildSequence);
          if (serverVersion) {
            await writeStoredString(INSTALLED_VER_KEY, serverVersion);
          }
          await removeStoredSequence(PENDING_SEQ_KEY);
          try {
            bridge?.clearDownloadedApk?.();
          } catch {}

          try {
            bridge?.showNotificationWithTag?.(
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
        } else {
          // User returned without completing Android installer; clear stale pending marker so update modal appears again
          await removeStoredSequence(PENDING_SEQ_KEY);
        }
      }

      if (embeddedSequence > 0) {
        if (storedInstalledSeq !== embeddedSequence) {
          await writeStoredSequence(INSTALLED_SEQ_KEY, embeddedSequence);
        }
        if (embeddedVersion && storedInstalledVer !== embeddedVersion) {
          await writeStoredString(INSTALLED_VER_KEY, embeddedVersion);
        }
      }

      // Effective current installed sequence:
      // Prefer real compiled/native APK build number; if unavailable (dev/legacy build), fall back to stored seq or 1.
      const effectiveInstalledSeq =
        embeddedSequence > 0
          ? embeddedSequence
          : storedInstalledSeq !== null
            ? storedInstalledSeq
            : 1;

      const effectiveInstalledVer =
        embeddedVersion || storedInstalledVer || `${effectiveInstalledSeq}.0`;

      const hasHigherSequence = serverBuildSequence > effectiveInstalledSeq;
      const hasHigherPatchVersion =
        serverBuildSequence === effectiveInstalledSeq &&
        Boolean(serverVersion) &&
        compareDottedVersions(serverVersion, effectiveInstalledVer) > 0;

      if (!hasHigherSequence && !hasHigherPatchVersion) {
        if (pendingSequence !== null && pendingSequence <= effectiveInstalledSeq) {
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

      let resolvedDownloadUrl =
        rawDownloadUrl.startsWith('http://') || rawDownloadUrl.startsWith('https://')
          ? rawDownloadUrl
          : getFullApiUrl(rawDownloadUrl);

      if (!resolvedDownloadUrl.startsWith('http://') && !resolvedDownloadUrl.startsWith('https://')) {
        const cleanPath = rawDownloadUrl.startsWith('/') ? rawDownloadUrl : `/${rawDownloadUrl}`;
        resolvedDownloadUrl = `${HOSTINGER_DEFAULT_SERVER}${cleanPath}`;
      }

      const updateInfo: UpdateInfo = {
        hasUpdate: true,
        forceUpdate: typeof data.forceUpdate === 'boolean' ? data.forceUpdate : true,
        buildSequence: serverBuildSequence,
        downloadUrl: resolvedDownloadUrl,
        ...(typeof data.notes === 'string' && data.notes.trim() ? { notes: data.notes.trim() } : {}),
        ...(serverVersion ? { version: serverVersion } : {}),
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
   * Checks for a newer APK build on startup/resume; if found, forces a full-screen update lock
   * and downloads the APK package for installation.
   */
  static async silentCheckAndPrepareUpdate(updateUrl: string): Promise<void> {
    if (!isNativeApkRuntime() || !updateUrl || this.isCheckingOrDownloading) {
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
    if (!isNativeApkRuntime()) return false;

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

      const checksumSuffix = updateInfo.checksum
        ? `-${updateInfo.checksum.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8)}`
        : '';
      const cacheTag = `seq-${updateInfo.buildSequence}${checksumSuffix}`;
      const started = Boolean(
        bridge.downloadAndInstallApkUpdate(updateInfo.downloadUrl, cacheTag)
      );

      if (!started) {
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
