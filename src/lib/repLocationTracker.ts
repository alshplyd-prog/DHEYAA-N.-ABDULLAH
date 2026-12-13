import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { Network } from '@capacitor/network';
import { fetchWithFallback, getFullApiUrl, isNetworkConnected } from './apiConfig';
import { captureDeviceLocation, checkGeolocationPermission } from './geolocationHelper';
import { SalesRepresentative } from '../types';

export interface RepLiveLocation {
  repId: string;
  repName: string;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  speed: number | null;
  battery: number | null;
  address: string | null;
  updatedAt: string;
  secondsAgo: number;
  isOnline: boolean;
  phone?: string | null;
  avatarUrl?: string | null;
  role?: string | null;
}

const ONLINE_TTL_SECONDS = 2400; // 40 minutes (> 30 min check-in interval)
const REP_LOCATION_INTERVAL_MS = 30 * 60 * 1000; // Every 30 minutes (half hour)

export function escapeHtml(input: string | null | undefined): string {
  const str = String(input ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function normalizeRepName(name?: string | null): string {
  return String(name ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function isExcludedAdminOrSelfRep(
  candidate: { repId?: string | null; repName?: string | null; role?: string | null },
  currentRep?: Pick<SalesRepresentative, 'id' | 'name' | 'role'> | null,
  allReps?: SalesRepresentative[]
): boolean {
  const cleanId = String(candidate?.repId ?? '').trim();
  const normName = normalizeRepName(candidate?.repName);

  if (candidate?.role === 'admin') return true;
  if (cleanId === 'rep-1') return true;
  if (normName && (normName === 'ضياء المحاسب' || normName.includes('ضياء المحاسب'))) {
    return true;
  }

  if (currentRep) {
    if (currentRep.id && cleanId && String(currentRep.id).trim() === cleanId) return true;
    const currNorm = normalizeRepName(currentRep.name);
    if (currNorm && normName && currNorm === normName) return true;
  }

  if (Array.isArray(allReps)) {
    for (const r of allReps) {
      if (!r || r.role !== 'admin') continue;
      if (r.id && cleanId && String(r.id).trim() === cleanId) return true;
      const rNorm = normalizeRepName(r.name);
      if (rNorm && normName && rNorm === normName) return true;
    }
  }

  return false;
}

export function normalizeRepLiveLocation(raw: any): RepLiveLocation | null {
  if (!raw || typeof raw !== 'object') return null;
  const repId = String(raw.repId || raw.rep_id || raw.id || '').trim();
  if (!repId) return null;

  const lat = Number(raw.latitude);
  const lng = Number(raw.longitude);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return null;
  }

  const updatedAt = String(raw.updatedAt || raw.updated_at || '');
  const parsedMs = Date.parse(updatedAt);
  const secondsAgo =
    typeof raw.secondsAgo === 'number' && Number.isFinite(raw.secondsAgo)
      ? Math.max(0, Math.round(raw.secondsAgo))
      : Number.isFinite(parsedMs)
      ? Math.max(0, Math.round((Date.now() - parsedMs) / 1000))
      : 999999;

  const explicitOnline = raw.is_online !== false && raw.isOnline !== false;
  const isOnline =
    typeof raw.isOnline === 'boolean'
      ? raw.isOnline
      : explicitOnline && secondsAgo <= ONLINE_TTL_SECONDS;

  const repName = String(raw.current_rep_name || raw.repName || raw.rep_name || 'مندوب').trim();

  return {
    repId,
    repName,
    latitude: lat,
    longitude: lng,
    accuracy: raw.accuracy != null && Number.isFinite(Number(raw.accuracy)) ? Number(raw.accuracy) : null,
    speed: raw.speed != null && Number.isFinite(Number(raw.speed)) ? Number(raw.speed) : null,
    battery: raw.battery != null && Number.isFinite(Number(raw.battery)) ? Number(raw.battery) : null,
    address: raw.address || null,
    updatedAt,
    secondsAgo,
    isOnline,
    phone: raw.rep_phone || raw.phone || null,
    avatarUrl: raw.avatar_url || raw.avatarUrl || null,
    role: raw.rep_role || raw.role || null,
  };
}

export function formatLastSeen(secondsAgo: number, isAr: boolean): string {
  if (!Number.isFinite(secondsAgo) || secondsAgo > 900000) {
    return isAr ? 'غير معروف' : 'Unknown';
  }
  if (secondsAgo <= 25) {
    return isAr ? 'الآن' : 'Just now';
  }
  if (secondsAgo < 60) {
    return isAr ? `منذ ${secondsAgo} ث` : `${secondsAgo}s ago`;
  }
  const mins = Math.floor(secondsAgo / 60);
  if (mins < 60) {
    return isAr ? `منذ ${mins} د` : `${mins}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return isAr ? `منذ ${hours} س` : `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return isAr ? `منذ ${days} ي` : `${days}d ago`;
}

export async function fetchRepLiveLocations(
  onlineOnly: boolean = false,
  requesterRepId?: string,
  options?: {
    currentRep?: Pick<SalesRepresentative, 'id' | 'name' | 'role'> | null;
    reps?: SalesRepresentative[];
  }
): Promise<RepLiveLocation[]> {
  try {
    const connected = await isNetworkConnected();
    if (!connected) return [];

    const params = new URLSearchParams();
    if (onlineOnly) params.set('onlineOnly', 'true');
    if (requesterRepId) params.set('requesterRepId', requesterRepId);
    const queryStr = params.toString();
    const query = queryStr ? `?${queryStr}` : '';
    const headers: Record<string, string> = {};
    if (requesterRepId) {
      headers['x-rep-id'] = requesterRepId;
    }

    const res = await fetchWithFallback(
      `/api/reps/locations${query}`,
      { method: 'GET', cache: 'no-store', headers },
      9000
    );
    if (!res.ok) return [];
    const data = await res.json().catch(() => []);
    if (!Array.isArray(data)) return [];

    return data
      .map(normalizeRepLiveLocation)
      .filter((item): item is RepLiveLocation => item !== null)
      .filter((item) => !requesterRepId || item.repId !== requesterRepId)
      .filter((item) => !isExcludedAdminOrSelfRep(item, options?.currentRep, options?.reps))
      .filter((item) => !onlineOnly || item.isOnline)
      .sort((a, b) => {
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return a.secondsAgo - b.secondsAgo;
      });
  } catch {
    return [];
  }
}

async function readDeviceBatteryPercent(): Promise<number | null> {
  try {
    if (typeof navigator !== 'undefined' && typeof (navigator as any).getBattery === 'function') {
      const bat = await (navigator as any).getBattery();
      if (bat && typeof bat.level === 'number' && Number.isFinite(bat.level)) {
        return Math.max(0, Math.min(100, Math.round(bat.level * 100)));
      }
    }
  } catch {
    // Battery API unavailable on some browsers/WebViews
  }
  return null;
}

export async function sendRepLiveLocation(
  rep: Pick<SalesRepresentative, 'id' | 'name' | 'role'>,
  coords: {
    latitude: number;
    longitude: number;
    accuracy?: number | null;
    speed?: number | null;
  }
): Promise<boolean> {
  if (!rep?.id || isExcludedAdminOrSelfRep({ repId: rep.id, repName: rep.name, role: rep.role })) {
    return false;
  }
  const lat = Number(coords.latitude);
  const lng = Number(coords.longitude);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return false;
  }

  try {
    const connected = await isNetworkConnected();
    if (!connected) return false;

    const battery = await readDeviceBatteryPercent();
    const res = await fetchWithFallback(
      '/api/reps/location',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repId: rep.id,
          repName: rep.name || 'مندوب',
          latitude: lat,
          longitude: lng,
          accuracy: coords.accuracy != null && Number.isFinite(coords.accuracy) ? Math.round(coords.accuracy) : null,
          speed: coords.speed != null && Number.isFinite(coords.speed) && coords.speed >= 0 ? coords.speed : null,
          battery,
        }),
      },
      8000
    );
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

export async function markRepOffline(repId: string, useBeacon = false): Promise<void> {
  if (!repId) return;
  try {
    if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const url = getFullApiUrl('/api/reps/location/offline');
      const blob = new Blob([JSON.stringify({ repId })], { type: 'application/json' });
      navigator.sendBeacon(url, blob);
      return;
    }
    const connected = await isNetworkConnected();
    if (!connected) return;
    await fetchWithFallback(
      '/api/reps/location/offline',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repId }),
        keepalive: true,
      },
      5000
    ).catch(() => {});
  } catch {
    // ignore offline beacon failures
  }
}

/**
 * Starts automatic periodic GPS location reporting for the logged-in representative
 * once every 30 minutes without keeping a continuous high-accuracy GPS stream open.
 */
export function startRepLiveLocationBroadcast(rep: SalesRepresentative): () => void {
  if (!rep?.id || isExcludedAdminOrSelfRep({ repId: rep.id, repName: rep.name, role: rep.role })) {
    return () => {};
  }

  const storageKey = `alkarrar_rep_last_loc_upload_${rep.id}`;
  const readPersistedLastUploadAt = (): number => {
    try {
      if (typeof localStorage !== 'undefined') {
        const val = Number(localStorage.getItem(storageKey) || '0');
        return Number.isFinite(val) ? val : 0;
      }
    } catch {}
    return 0;
  };
  const writePersistedLastUploadAt = (ts: number) => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(storageKey, String(ts));
      }
    } catch {}
  };

  let stopped = false;
  let lastUploadedAt = readPersistedLastUploadAt();
  let isUploading = false;
  let networkListenerHandle: any = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let initialDelayTimer: ReturnType<typeof setTimeout> | null = null;

  const captureAndUploadIfDue = async () => {
    if (stopped || isUploading) return;
    const now = Date.now();
    const lastTs = Math.max(lastUploadedAt, readPersistedLastUploadAt());
    if (lastTs > 0 && now - lastTs < REP_LOCATION_INTERVAL_MS) {
      return;
    }

    const connected = await isNetworkConnected();
    if (!connected || stopped) return;

    const perm = await checkGeolocationPermission().catch(() => 'prompt' as const);
    if (perm === 'denied' || stopped) return;

    isUploading = true;
    try {
      const res = await captureDeviceLocation();
      if (res.location && !stopped) {
        const ok = await sendRepLiveLocation(rep, {
          latitude: res.location.latitude,
          longitude: res.location.longitude,
          accuracy: res.location.accuracy ?? null,
          speed: null,
        });
        if (ok && !stopped) {
          const uploadedNow = Date.now();
          lastUploadedAt = uploadedNow;
          writePersistedLastUploadAt(uploadedNow);
        }
      }
    } finally {
      isUploading = false;
    }
  };

  // Defer startup capture slightly so initial UI render stays 100% smooth
  initialDelayTimer = setTimeout(() => {
    void captureAndUploadIfDue();
  }, 4000);

  // Check and broadcast once every 30 minutes
  heartbeatTimer = setInterval(() => {
    if (stopped) return;
    void captureAndUploadIfDue();
  }, REP_LOCATION_INTERVAL_MS);

  const handleOnline = () => {
    if (stopped) return;
    void captureAndUploadIfDue();
  };

  const handleVisibility = () => {
    if (stopped) return;
    if (document.visibilityState === 'visible') {
      void captureAndUploadIfDue();
    }
  };

  const handlePageHide = () => {
    if (!stopped) {
      void markRepOffline(rep.id, true);
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('pagehide', handlePageHide);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }

  try {
    if (Network && typeof Network.addListener === 'function') {
      Network.addListener('networkStatusChange', (status) => {
        if (!stopped && status.connected) {
          void captureAndUploadIfDue();
        }
      })
        .then((handle) => {
          if (stopped && handle && typeof handle.remove === 'function') {
            handle.remove();
          } else {
            networkListenerHandle = handle;
          }
        })
        .catch(() => {});
    }
  } catch {
    // ignore
  }

  return () => {
    stopped = true;
    if (initialDelayTimer) {
      clearTimeout(initialDelayTimer);
      initialDelayTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (networkListenerHandle && typeof networkListenerHandle.remove === 'function') {
      try {
        networkListenerHandle.remove();
      } catch {}
      networkListenerHandle = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pagehide', handlePageHide);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  };
}
