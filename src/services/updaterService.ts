import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { fetchWithFallback, getFullApiUrl } from '../lib/apiConfig';

export interface UpdateInfo {
  hasUpdate?: boolean;
  version: string;
  downloadUrl: string;
  notes?: string;
  fileSize?: number;
  checksum?: string;
}

export interface ApkUpdaterUiState {
  status: 'idle' | 'downloading' | 'ready' | 'needs_permission';
  version?: string;
  notes?: string;
  progress?: number;
  dismissed?: boolean;
}

type StateListener = (state: ApkUpdaterUiState) => void;

function getNativeBridge(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).AndroidInterface || (window as any).AndroidPrinter || null;
}

export class AppUpdaterService {
  private static isInitialized = false;
  private static isCheckingOrDownloading = false;
  private static waitingForInstallPermission = false;
  private static pendingNotes = '';
  private static listeners = new Set<StateListener>();
  private static uiState: ApkUpdaterUiState = { status: 'idle' };

  private static setUiState(next: ApkUpdaterUiState) {
    this.uiState = next;
    for (const listener of this.listeners) {
      try {
        listener(this.uiState);
      } catch {}
    }
  }

  static getUiState(): ApkUpdaterUiState {
    return this.uiState;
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
        const version = String(payload?.version || this.uiState.version || '').trim();
        const canInstall = Boolean(payload?.canInstall);
        if (!canInstall) {
          this.waitingForInstallPermission = true;
        }
        this.setUiState({
          status: canInstall ? 'ready' : 'needs_permission',
          version,
          notes: this.pendingNotes,
          progress: 100,
          dismissed: false,
        });
      };

      win.alkarrarOnApkUpdateError = () => {
        if (this.uiState.status === 'downloading') {
          this.setUiState({ status: 'idle' });
        }
      };

      win.alkarrarOnApkResumeCheck = () => {
        this.handleResumeAfterPermission().catch(() => {});
      };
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
          version: status.version || this.uiState.version,
          notes: this.pendingNotes || this.uiState.notes,
          progress: 100,
          dismissed: false,
        });
        bridge.installDownloadedApk?.();
      }
    } catch {}
  }

  private static async getInstalledVersionName(): Promise<string> {
    try {
      const bridge = getNativeBridge();
      if (bridge && typeof bridge.getAppVersionName === 'function') {
        const v = String(bridge.getAppVersionName() || '').trim();
        if (v) return v;
      }
    } catch {}

    try {
      const info = await CapApp.getInfo();
      if (info?.version) return String(info.version).trim();
    } catch {}

    return '';
  }

  private static isIncomingVersionNewer(incomingVersion: string, currentVersion: string): boolean {
    const cleanIncoming = incomingVersion.replace(/^v/i, '').trim();
    const cleanCurrent = currentVersion.replace(/^v/i, '').trim();

    if (!cleanIncoming) return false;
    if (!cleanCurrent) return true;
    if (cleanIncoming === cleanCurrent) return false;

    const numericVersionRegex = /^\d+(?:\.\d+)*$/;
    if (numericVersionRegex.test(cleanIncoming) && numericVersionRegex.test(cleanCurrent)) {
      const incomingParts = cleanIncoming.split('.').map(Number);
      const currentParts = cleanCurrent.split('.').map(Number);
      const maxLen = Math.max(incomingParts.length, currentParts.length);

      for (let i = 0; i < maxLen; i++) {
        const incPart = incomingParts[i] ?? 0;
        const curPart = currentParts[i] ?? 0;
        if (incPart > curPart) return true;
        if (incPart < curPart) return false;
      }
      return false;
    }

    return true;
  }

  /**
   * Checks /api/app-update for a newer Android .apk package.
   */
  static async checkForUpdates(
    customUpdateUrl?: string
  ): Promise<{ available: boolean; updateInfo?: UpdateInfo }> {
    if (!Capacitor.isNativePlatform() || !customUpdateUrl) {
      return { available: false };
    }

    try {
      const currentVersion = await this.getInstalledVersionName();

      const isAbsoluteUrl =
        customUpdateUrl.startsWith('http://') || customUpdateUrl.startsWith('https://');
      const response = isAbsoluteUrl
        ? await fetch(customUpdateUrl, { method: 'GET', cache: 'no-store' })
        : await fetchWithFallback(customUpdateUrl, { method: 'GET', cache: 'no-store' }, 8000);

      if (!response || !response.ok) {
        return { available: false };
      }

      const data = (await response.json().catch(() => null)) as Partial<UpdateInfo> | null;
      if (!data || data.hasUpdate === false) {
        return { available: false };
      }

      const incomingVersion = data.version ? String(data.version).trim() : '';
      const rawDownloadUrl = data.downloadUrl ? String(data.downloadUrl).trim() : '';

      if (!incomingVersion || !rawDownloadUrl) {
        return { available: false };
      }

      if (!this.isIncomingVersionNewer(incomingVersion, currentVersion)) {
        return { available: false };
      }

      const resolvedDownloadUrl =
        rawDownloadUrl.startsWith('http://') || rawDownloadUrl.startsWith('https://')
          ? rawDownloadUrl
          : getFullApiUrl(rawDownloadUrl);

      const updateInfo: UpdateInfo = {
        hasUpdate: true,
        version: incomingVersion,
        downloadUrl: resolvedDownloadUrl,
        ...(typeof data.notes === 'string' && data.notes.trim() ? { notes: data.notes.trim() } : {}),
        ...(typeof data.fileSize === 'number' && data.fileSize > 0 ? { fileSize: data.fileSize } : {}),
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
   * Silently checks for a newer APK on startup, downloads it in a background native thread,
   * and triggers Android's system APK installer (or prompts for REQUEST_INSTALL_PACKAGES on Android 8+).
   */
  static async silentCheckAndPrepareUpdate(updateUrl: string): Promise<void> {
    if (!Capacitor.isNativePlatform() || !updateUrl || this.isCheckingOrDownloading) {
      return;
    }

    this.isCheckingOrDownloading = true;
    try {
      const { available, updateInfo } = await this.checkForUpdates(updateUrl);
      if (available && updateInfo?.version && updateInfo?.downloadUrl) {
        await this.downloadAndApplyUpdate(updateInfo);
      }
    } catch {
      // Silent catch to avoid disrupting app boot or representative workflow
    } finally {
      this.isCheckingOrDownloading = false;
    }
  }

  /**
   * Starts native background APK download; upon completion MainActivity triggers
   * the system package installer (or emits needs_permission if unknown-source install is blocked).
   */
  static async downloadAndApplyUpdate(updateInfo: UpdateInfo): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return false;

    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.downloadAndInstallApkUpdate !== 'function') {
      return false;
    }

    try {
      this.pendingNotes = updateInfo.notes || '';
      this.setUiState({
        status: 'downloading',
        version: updateInfo.version,
        notes: updateInfo.notes,
        progress: 0,
        dismissed: false,
      });

      const started = Boolean(
        bridge.downloadAndInstallApkUpdate(updateInfo.downloadUrl, updateInfo.version)
      );
      if (!started) {
        this.setUiState({ status: 'idle' });
      }
      return started;
    } catch (error) {
      console.error('Failed to start native APK update download:', error);
      this.setUiState({ status: 'idle' });
      return false;
    }
  }

  static installReadyApk(): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.installDownloadedApk !== 'function') return;

    const res = String(bridge.installDownloadedApk() || '');
    if (res === 'NEEDS_PERMISSION') {
      this.waitingForInstallPermission = true;
      this.setUiState({
        ...this.uiState,
        status: 'needs_permission',
        dismissed: false,
      });
    }
  }

  static openInstallPermissionSettings(): void {
    const bridge = getNativeBridge();
    if (!bridge || typeof bridge.requestInstallPackagesPermission !== 'function') return;
    this.waitingForInstallPermission = true;
    bridge.requestInstallPackagesPermission();
  }

  static dismissNotice(): void {
    this.setUiState({
      ...this.uiState,
      dismissed: true,
    });
  }
}
