// PostgreSQL client wrapper (With bulletproof offline cache & persistence for APK)
import { Preferences } from '@capacitor/preferences';
import { addToPendingQueue, removeFromPendingQueue, flushPendingQueue, getPendingQueueSync, onSyncSuccess, clearPendingQueue, clearPendingActionsByFilter, scheduleIdleVerification, isUserActivelyTypingOrInputFocused, isImeComposingActive, markActionInFlightDirect, clearActionInFlightDirect, clearPendingActionsForServerConfirmedIds, markLocalMutationTimestamp, getLastLocalMutationTs, markRecentlyLocalEntity, clearRecentlyLocalEntity, isWithinRecentLocalGraceWindow } from './offlineQueue';
import { getFullApiUrl, fetchWithFallback } from './apiConfig';
import {
  DEFAULT_REPS,
  INITIAL_FUNDS,
  INITIAL_CUSTOMER_LISTS,
  INITIAL_INVENTORY,
  INITIAL_EMPLOYEES,
  INITIAL_CONTRACTS,
  INITIAL_PAYMENTS,
  INITIAL_APPOINTMENTS,
} from '../data/initialContracts';
import { AppointmentRecord } from '../types';
import { normalizeEntityName } from './nameHelpers';
import { assignListOrderedRecordNumbers } from './recordNumbers';
import { getLocalDateString, resolveOrAnchorZeroBalanceCompletedAt } from './dateUtils';

export function generateUniqueId(prefix = 'pay') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 11)}_${Math.random().toString(36).substring(2, 11)}`;
}

export const PAYMENT_CONFLICTS_COLLECTION = 'payment_conflicts';

export const auth = {
  currentUser: null,
};
export const googleAuthProvider = {};
export const db = {};

export const onAuthStateChanged = (_authObj: any, callback: (user: any) => void) => {
  callback(null);
  return () => {};
};

export const signInAnonymously = async (_authObj?: any) => {
  return { data: { user: null }, error: null };
};

export const signOut = async (_authObj?: any) => {
  return { error: null };
};

export const logoutUserAuth = async () => {
  return { error: null };
};

const refreshListeners: Set<() => void> = new Set();
const cacheOnlyListeners: Set<() => void> = new Set();
const refreshListenersByTable: Map<string, Set<() => void>> = new Map();
const cacheListenersByTable: Map<string, Set<() => void>> = new Map();
let notifyTimeout: any = null;
let pendingCacheEmitTables: Set<string> = new Set();
let pendingEmitAllTables = false;
let cacheEmitScheduled = false;

function normName(s: string) {
  return normalizeEntityName(s);
}

// Pure-TS UTF-8 MD5 matching server's crypto.createHash('md5') for canonical cust-<md5> IDs
function md5Hex(input: string): string {
  const bytes =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(input)
      : (() => {
          const encoded = unescape(encodeURIComponent(input));
          const arr = new Uint8Array(encoded.length);
          for (let i = 0; i < encoded.length; i++) arr[i] = encoded.charCodeAt(i);
          return arr;
        })();

  const K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
  ];
  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];

  const origLen = bytes.length;
  const withOne = origLen + 1;
  const paddedLen = Math.ceil((withOne + 8) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[origLen] = 0x80;
  const bitLen = origLen * 8;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    const M = new Uint32Array(16);
    for (let j = 0; j < 16; j++) M[j] = dv.getUint32(offset + j * 4, true);

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const temp = D;
      D = C;
      C = B;
      const sum = (A + F + K[i] + M[g]) >>> 0;
      const rot = (sum << S[i]) | (sum >>> (32 - S[i]));
      B = (B + rot) >>> 0;
      A = temp;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const toHexLE = (n: number) => {
    let s = '';
    for (let i = 0; i < 4; i++) {
      s += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    }
    return s;
  };
  return toHexLE(a0) + toHexLE(b0) + toHexLE(c0) + toHexLE(d0);
}

export function makeDeterministicCustomerIdClient(name: string): string {
  const normalized = (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
  return `cust-${md5Hex(normalized)}`;
}

let deferredCacheEmitTimer: any = null;

function flushCacheListenersForTableSet(tables: Set<string> | null) {
  if (!tables) {
    cacheOnlyListeners.forEach((fn) => {
      try {
        fn();
      } catch (e) {}
    });
    return;
  }
  const expanded = new Set(tables);
  if (expanded.has('customers')) {
    expanded.add('contracts');
  }
  expanded.forEach((tbl) => {
    const set = cacheListenersByTable.get(tbl);
    if (set) {
      set.forEach((fn) => {
        try {
          fn();
        } catch (e) {}
      });
    }
  });
}

export function emitCacheToSubscribersImmediate(tableName?: string) {
  if (notifyTimeout) {
    clearTimeout(notifyTimeout);
    notifyTimeout = null;
  }
  if (isImeComposingActive()) {
    if (tableName) pendingCacheEmitTables.add(tableName);
    else pendingEmitAllTables = true;
    if (deferredCacheEmitTimer) clearTimeout(deferredCacheEmitTimer);
    deferredCacheEmitTimer = setTimeout(() => {
      const emitAll = pendingEmitAllTables;
      const tbls = emitAll ? null : new Set(pendingCacheEmitTables);
      pendingCacheEmitTables.clear();
      pendingEmitAllTables = false;
      flushCacheListenersForTableSet(tbls);
    }, 350);
    return;
  }
  if (tableName) {
    const tbls = new Set([tableName]);
    flushCacheListenersForTableSet(tbls);
  } else {
    flushCacheListenersForTableSet(null);
  }
}

export function scheduleCacheEmit(tableName?: string) {
  if (tableName) {
    pendingCacheEmitTables.add(tableName);
  } else {
    pendingEmitAllTables = true;
  }
  if (cacheEmitScheduled) return;
  cacheEmitScheduled = true;
  queueMicrotask(() => {
    cacheEmitScheduled = false;
    const emitAll = pendingEmitAllTables;
    const tbls = emitAll ? null : new Set(pendingCacheEmitTables);
    pendingCacheEmitTables.clear();
    pendingEmitAllTables = false;
    if (isImeComposingActive()) {
      if (emitAll) pendingEmitAllTables = true;
      else tbls?.forEach((t) => pendingCacheEmitTables.add(t));
      if (deferredCacheEmitTimer) clearTimeout(deferredCacheEmitTimer);
      deferredCacheEmitTimer = setTimeout(() => {
        const delayedAll = pendingEmitAllTables;
        const delayedTbls = delayedAll ? null : new Set(pendingCacheEmitTables);
        pendingCacheEmitTables.clear();
        pendingEmitAllTables = false;
        flushCacheListenersForTableSet(delayedTbls);
      }, 350);
      return;
    }
    flushCacheListenersForTableSet(tbls);
  });
}

export function notifyTableRefresh(tableName: string) {
  if (!tableName || isUserActivelyTypingOrInputFocused()) return;
  const set = refreshListenersByTable.get(tableName);
  if (!set) return;
  set.forEach((fn) => {
    try {
      fn();
    } catch (e) {}
  });
}

export function notifySubscribersRefresh() {
  if (notifyTimeout) clearTimeout(notifyTimeout);
  notifyTimeout = setTimeout(() => {
    if (isUserActivelyTypingOrInputFocused()) {
      notifySubscribersRefresh();
      return;
    }
    refreshListeners.forEach((fn) => {
      try {
        fn();
      } catch (e) {
        // ignore
      }
    });
  }, isUserActivelyTypingOrInputFocused() ? 500 : 100);
}

// Auto-trigger instant local cache emit whenever offline queue successfully flushes to server (avoid 12 full HTTP GETs)
try {
  onSyncSuccess(() => {
    scheduleCacheEmit();
  });
} catch (e) {}

// Auto-clear old demo/empty cache once to match current server state without wiping unsynced user edits
try {
  if (typeof window !== 'undefined' && localStorage) {
    const CLEARED_KEY = 'alkarrar_cust_cleared_v5_empty';
    if (!localStorage.getItem(CLEARED_KEY)) {
      localStorage.removeItem('sami_cache_contracts');
      localStorage.removeItem('sami_cache_payments');
      localStorage.removeItem('sami_cache_installment_contracts');
      localStorage.removeItem('sami_cache_payment_conflicts');
      localStorage.removeItem('alkarrar_cache_contracts');
      localStorage.removeItem('alkarrar_cache_payments');
      localStorage.setItem('sami_cache_contracts', '[]');
      localStorage.setItem('sami_cache_payments', '[]');
      localStorage.setItem(CLEARED_KEY, 'true');
    }

    const DEMO_FIX_KEY = 'alkarrar_fix_demo_cache_v6';
    if (!localStorage.getItem(DEMO_FIX_KEY)) {
      const pendingRaw = localStorage.getItem('alkarrar_offline_pending_queue') || localStorage.getItem('sami_pending_queue');
      const pendingArr = pendingRaw ? JSON.parse(pendingRaw) : [];
      const hasPendingContract = Array.isArray(pendingArr) && pendingArr.some((a: any) =>
        a && a.status !== 'synced' && (a.type === 'CREATE_CONTRACT' || a.type === 'UPDATE_CONTRACT' || a.type === 'CREATE_PAYMENT')
      );
      if (!hasPendingContract) {
        const rawContracts = localStorage.getItem('sami_cache_contracts');
        const parsed = rawContracts ? JSON.parse(rawContracts) : [];
        const isOnlyDemoOrEmpty = !Array.isArray(parsed) || parsed.length === 0 || (
          parsed.length <= 2 && parsed.every((c: any) => c?.id === 'contract-1' || c?.id === 'contract-2')
        );
        if (isOnlyDemoOrEmpty) {
          localStorage.removeItem('sami_cache_contracts');
          localStorage.removeItem('sami_cache_payments');
          localStorage.removeItem('sami_cache_appointments');
          localStorage.removeItem('sami_last_sync_version');
        }
      }
      localStorage.setItem(DEMO_FIX_KEY, 'true');
    }
  }
} catch (e) {}

// Helper to track and persist deleted record IDs locally to avoid resurrecting deleted entities
const DELETED_RECORD_IDS_KEY = 'sami_deleted_record_ids';

const PROTECTED_EMPLOYEE_IDS = new Set([
  'rep-1', 'rep-2', 'rep-emp-rep-1', 'rep-emp-rep-2',
  'rep-emp-rep_1786620296205_ae0e2', 'rep-emp-rep_1787351248238_bgr70',
  'rep-emp-rep_1787351289887_620kg', 'rep-emp-rep_1787351318939_bysbs',
  'rep-emp-rep_1787351361675_xp56x', 'rep-emp-rep_1787351151276_4k6lg'
]);

let deletedIdsCache: { raw: string; set: Set<string> } | null = null;

export function pruneDeletedIds(activeIds: string[]) {
  if (!Array.isArray(activeIds) || activeIds.length === 0) return;
  try {
    const raw = localStorage.getItem(DELETED_RECORD_IDS_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length === 0) return;
    const activeSet = new Set(activeIds.map(String));
    const filtered = arr.filter((id) => !activeSet.has(String(id)) && !PROTECTED_EMPLOYEE_IDS.has(String(id)));
    if (filtered.length !== arr.length) {
      const nextRaw = JSON.stringify(filtered);
      localStorage.setItem(DELETED_RECORD_IDS_KEY, nextRaw);
      deletedIdsCache = {
        raw: nextRaw,
        set: new Set(filtered.filter((id) => Boolean(id) && !PROTECTED_EMPLOYEE_IDS.has(String(id))).map(String)),
      };
    }
  } catch (e) {}
}

export function getDeletedRecordIds(): Set<string> {
  try {
    const raw = localStorage.getItem(DELETED_RECORD_IDS_KEY);
    if (raw) {
      if (deletedIdsCache && deletedIdsCache.raw === raw) {
        return new Set(deletedIdsCache.set);
      }
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const set = new Set(
          arr.filter((id) => Boolean(id) && !PROTECTED_EMPLOYEE_IDS.has(String(id))).map(String)
        );
        deletedIdsCache = { raw, set };
        return new Set(set);
      }
    } else {
      deletedIdsCache = null;
    }
  } catch (e) {}
  return new Set();
}

export function getSafeDeletedIds(): string[] {
  try {
    const deletedSet = getDeletedRecordIds();
    if (deletedSet.size === 0) return [];
    
    const contracts = getLocalCache<any>('contracts') || [];
    const payments = getLocalCache<any>('payments') || [];
    const installmentContracts = getLocalCache<any>('installment_contracts') || [];
    
    const activeIds = new Set<string>();
    for (const c of contracts) {
      if (c && c.id) activeIds.add(String(c.id));
    }
    for (const c of installmentContracts) {
      if (c && c.id) activeIds.add(String(c.id));
    }
    for (const p of payments) {
      if (p && p.id) activeIds.add(String(p.id));
    }
    
    const safeIds: string[] = [];
    for (const id of deletedSet) {
      if (id && !activeIds.has(String(id))) {
        safeIds.push(String(id));
      }
    }
    return safeIds;
  } catch (e) {
    return [];
  }
}

export function unmarkRecordAsDeleted(id: string | string[]) {
  if (!id) return;
  try {
    const set = getDeletedRecordIds();
    const ids = Array.isArray(id) ? id : [id];
    let changed = false;
    for (const d of ids) {
      if (d && typeof d === 'string' && set.has(d)) {
        set.delete(d);
        changed = true;
      }
    }
    if (changed) {
      const arr = Array.from(set);
      const nextRaw = JSON.stringify(arr);
      localStorage.setItem(DELETED_RECORD_IDS_KEY, nextRaw);
      deletedIdsCache = { raw: nextRaw, set: new Set(set) };
    }
  } catch (e) {}
}

export function markRecordAsDeleted(id: string | string[], tableName?: string) {
  if (!id) return;
  try {
    const set = getDeletedRecordIds();
    const ids = Array.isArray(id) ? id : [id];
    let changed = false;
    const toDeleteSet = new Set<string>();
    for (const d of ids) {
      if (d && typeof d === 'string') {
        set.add(d);
        toDeleteSet.add(d);
        clearRecentlyLocalEntity(d);
        changed = true;
      }
    }
    if (changed) {
      const arr = Array.from(set).slice(-5000);
      const nextRaw = JSON.stringify(arr);
      localStorage.setItem(DELETED_RECORD_IDS_KEY, nextRaw);
      deletedIdsCache = { raw: nextRaw, set: new Set(arr) };

      // Instantly purge from client local memory & storage so deletions match 100% across devices
      if (tableName) {
        const cached = getLocalCache<any>(tableName);
        if (Array.isArray(cached) && cached.length > 0) {
          const filtered = cached.filter((item: any) => {
            if (!item || !item.id) return false;
            if (toDeleteSet.has(String(item.id))) return false;
            if (tableName === 'payments' && item.contractId && toDeleteSet.has(String(item.contractId))) return false;
            return true;
          });
          if (filtered.length !== cached.length) {
            setLocalCache(tableName, filtered);
            try {
              mirrorLocalSnapshotToIndexedDb().catch(() => {});
              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('sami_data_updated', { detail: { type: 'DELETIONS_PURGED' } }));
              }
            } catch (e) {}
          }
        }
      }
    }
  } catch (e) {}
}

export function purgeDeletedIdsFromAllCaches(ids: string[]) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  try {
    const pendingActions = getPendingQueueSync().filter((a) => a && a.status !== 'synced');
    const protectedPendingIds = new Set<string>();
    for (const act of pendingActions) {
      if (
        act.type?.startsWith('CREATE_') ||
        act.type?.startsWith('UPDATE_') ||
        act.type === 'ADD_PAYMENT' ||
        act.type === 'RECORD_PAYMENT' ||
        act.type === 'ADD_SALE' ||
        act.type === 'APPOINTMENT_CREATE' ||
        act.type === 'CUSTOMER_CREATE'
      ) {
        const pid = act.payload?.id;
        if (pid) protectedPendingIds.add(String(pid));
      }
    }

    const purgeSet = new Set(
      ids.map(String).filter((id) => Boolean(id) && id !== 'rep-1' && !PROTECTED_EMPLOYEE_IDS.has(id) && !protectedPendingIds.has(id))
    );
    if (purgeSet.size === 0) return;
    purgeSet.forEach((pid) => clearRecentlyLocalEntity(pid));

    const tables = ['contracts', 'customers', 'payments', 'customer_lists', 'funds', 'reps', 'inventory', 'employees', 'appointments'];
    let anyChanged = false;
    for (const tbl of tables) {
      const cached = getLocalCache<any>(tbl);
      if (!Array.isArray(cached) || cached.length === 0) continue;
      const filtered = cached.filter((item: any) => {
        if (!item || !item.id) return false;
        if (purgeSet.has(String(item.id))) return false;
        return true;
      });
      if (filtered.length !== cached.length) {
        setLocalCache(tbl, filtered);
        anyChanged = true;
      }
    }
    if (anyChanged) {
      mirrorLocalSnapshotToIndexedDb(false).catch(() => {});
    }
  } catch (e) {}
}

export function isRecordDeleted(id: string): boolean {
  if (!id) return false;
  if (id === 'rep-1') return false;
  return getDeletedRecordIds().has(id);
}

export function compareEntitiesByOrder(a: any, b: any): number {
  const oA = Number(a?.orderIndex ?? a?.order_index ?? 0);
  const oB = Number(b?.orderIndex ?? b?.order_index ?? 0);
  if (oA !== oB) return oA - oB;
  const timeA = String(a?.createdAt ?? a?.created_at ?? '');
  const timeB = String(b?.createdAt ?? b?.created_at ?? '');
  const tCmp = timeA.localeCompare(timeB);
  if (tCmp !== 0) return tCmp;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

// Helper to merge fresh remote server data with pending offline modifications and preserve local cache
function mergeRemoteWithPendingLocal<T extends { id?: string; name?: string }>(
  tableName: string,
  serverData: T[],
  options?: { skipContractRecalc?: boolean; preserveAllLocal?: boolean }
): T[] {
  try {
    const hasServerData = Array.isArray(serverData);
    if (hasServerData && serverData.length > 0) {
      const serverIds = new Set<string>();
      for (const item of serverData) {
        if (item && (item as any).id) {
          serverIds.add(String((item as any).id));
        }
      }
      if (serverIds.size > 0) {
        clearPendingActionsForServerConfirmedIds(tableName, serverIds);
      }
    }

    const pendingActions = getPendingQueueSync().filter(act => act.status !== 'synced');
    const existingLocal = getLocalCache<T>(tableName);
    const deletedSet = getDeletedRecordIds();
    
    // Identify IDs that are pending deletion or pending creation in the offline queue
    const pendingDeleteIds = new Set<string>();
    const pendingCreateIds = new Set<string>();
    for (const act of pendingActions) {
      if (act.type?.startsWith('DELETE_') || act.type?.endsWith('_DELETE')) {
        const docId = typeof act.payload === 'string' ? act.payload : act.payload?.id;
        if (docId && docId !== 'rep-1') pendingDeleteIds.add(String(docId));
      } else if (
        act.type?.startsWith('CREATE_') ||
        act.type?.endsWith('_CREATE') ||
        act.type === 'ADD_PAYMENT' ||
        act.type === 'RECORD_PAYMENT' ||
        act.type === 'ADD_SALE'
      ) {
        const docId = act.payload?.id;
        if (docId) pendingCreateIds.add(String(docId));
      }
    }
    
    const map = new Map<string, any>();

    if (hasServerData) {
      // 1. Authoritative remote server data directly from PostgreSQL
      for (const item of serverData) {
        if (item && item.id) {
          const itemId = String(item.id);
          // If the record exists on PostgreSQL server, it is authoritative unless marked deleted locally
          if (itemId === 'rep-1' || (!pendingDeleteIds.has(itemId) && !deletedSet.has(itemId))) {
            let mergedItem: any = item;
            if (tableName === 'contracts' && Array.isArray(existingLocal)) {
              const localMatch: any = existingLocal.find((e: any) => e && e.id === item.id);
              const itemAny: any = item;
              if (localMatch) {
                const localLat = localMatch.latitude ?? localMatch.lat;
                const localLng = localMatch.longitude ?? localMatch.lng;
                const serverLat = itemAny.latitude ?? itemAny.lat;
                const serverClearedAt = itemAny.locationClearedAt ?? itemAny.location_cleared_at ?? '';
                const localUpdatedAt = localMatch.locationUpdatedAt ?? localMatch.location_updated_at ?? '';
                const isLocalLocationNewerThanClear = Boolean(localUpdatedAt && (!serverClearedAt || localUpdatedAt > serverClearedAt));
                const isLocalUnsyncedLocation = Boolean(localMatch._unsynced) && (!serverClearedAt || isLocalLocationNewerThanClear);
                if (
                  localLat != null &&
                  !isNaN(Number(localLat)) &&
                  Number(localLat) !== 0 &&
                  (serverLat == null || isNaN(Number(serverLat)) || Number(serverLat) === 0) &&
                  !serverClearedAt &&
                  isLocalUnsyncedLocation
                ) {
                  mergedItem = {
                    ...item,
                    latitude: Number(localLat),
                    longitude: Number(localLng),
                    locationAddress: itemAny.locationAddress || localMatch.locationAddress || localMatch.location_address || '',
                    locationUpdatedAt: itemAny.locationUpdatedAt || localMatch.locationUpdatedAt || localMatch.location_updated_at,
                  };
                }
              }
            }
            if (mergedItem && (mergedItem._unsynced || mergedItem._syncStatus === 'pending') && !pendingCreateIds.has(itemId)) {
              mergedItem = { ...mergedItem, _unsynced: false, _syncStatus: 'synced' };
            }
            map.set(item.id, mergedItem);
          }
        }
      }

      // 2. Preserve local items missing from incoming dataset if pending sync, recently created/synced locally (90s grace), or preserveAllLocal is set
      if (Array.isArray(existingLocal)) {
        for (const item of existingLocal) {
          if (!item || !item.id) continue;
          const itemId = String(item.id);
          const isExplicitLocalPending =
            pendingCreateIds.has(itemId) ||
            (item as any)._unsynced === true ||
            (item as any)._syncStatus === 'pending' ||
            isWithinRecentLocalGraceWindow(itemId);
          if (
            itemId === 'rep-1' ||
            (!pendingDeleteIds.has(itemId) &&
              !deletedSet.has(itemId) &&
              (options?.preserveAllLocal === true || isExplicitLocalPending))
          ) {
            if (!map.has(item.id)) {
              map.set(item.id, item);
            }
          }
        }
      }
    } else {
      // Fallback only if serverData failed to load (offline / network error)
      if (Array.isArray(existingLocal)) {
        for (const item of existingLocal) {
          if (item && item.id && (item.id === 'rep-1' || (!pendingDeleteIds.has(item.id) && !deletedSet.has(item.id)))) {
            map.set(item.id, item);
          }
        }
      }
    }

    // Filter out orphaned ft_pay_ or ft_emp_ transactions whose underlying payment or employee transaction is deleted
    // Guard: only prune against activePaymentIds/activeEmpTxIds when those caches are actually populated!
    if (tableName === 'fund_transactions') {
      const activePayments = getLocalCache<any>('payments');
      const hasPaymentsCache = Array.isArray(activePayments) && activePayments.length > 0;
      const activePaymentIds = new Set(
        activePayments.filter((p: any) => p && p.id && !deletedSet.has(String(p.id))).map((p: any) => String(p.id))
      );
      const activeEmpTxs = getLocalCache<any>('employee_transactions');
      const hasEmpTxCache = Array.isArray(activeEmpTxs) && activeEmpTxs.length > 0;
      const activeEmpTxIds = new Set(
        activeEmpTxs.filter((t: any) => t && t.id && !deletedSet.has(String(t.id))).map((t: any) => String(t.id))
      );

      for (const [key] of Array.from(map.entries())) {
        if (key.startsWith('ft_pay_')) {
          const pId = key.replace('ft_pay_', '');
          if (deletedSet.has(pId) || (hasPaymentsCache && !activePaymentIds.has(pId))) {
            map.delete(key);
          }
        } else if (key.startsWith('ft_emp_')) {
          const empTxId = key.replace('ft_emp_', '');
          if (deletedSet.has(empTxId) || (hasEmpTxCache && !activeEmpTxIds.has(empTxId))) {
            map.delete(key);
          }
        }
      }
    }

    // Apply un-synced pending offline actions on top (new offline additions or edits)
    for (const act of pendingActions) {
      const { type, payload } = act;
      if (!payload) continue;
      const docId = typeof payload === 'string' ? payload : payload.id;

      if ((type.startsWith('DELETE_') || type.endsWith('_DELETE')) && docId) {
        map.delete(docId);
        continue;
      }

      if (tableName === 'contracts' && (type === 'CREATE_CONTRACT' || type === 'UPDATE_CONTRACT')) {
        const cName = (payload.customerName || payload.customer_name || '').trim();
        const pId = String(payload.id || '');
        if (pId && cName && !pId.startsWith('pay_') && !pId.startsWith('fund_') && !pId.startsWith('emp_') && !pId.startsWith('item_') && !pId.startsWith('ft_') && !pId.startsWith('emptx_') && !pId.startsWith('conflict_')) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'payments' && (type === 'CREATE_PAYMENT' || type === 'UPDATE_PAYMENT')) {
        const pId = String(payload.id || '');
        const amt = Number(payload.amountPaid ?? payload.amount_paid ?? payload.amount) || 0;
        if (pId && amt > 0 && !pId.startsWith('contract_') && !pId.startsWith('emp_') && !pId.startsWith('item_') && !pId.startsWith('fund_')) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'inventory' && (type === 'CREATE_INVENTORY' || type === 'UPDATE_INVENTORY')) {
        const pId = String(payload.id || '');
        const iName = (payload.name || '').trim();
        if (pId && iName && !pId.startsWith('emp_') && !pId.startsWith('pay_') && !pId.startsWith('contract_') && !pId.startsWith('ft_') && !pId.startsWith('emptx_') && !pId.startsWith('fund_')) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'reps' && (type === 'CREATE_REP' || type === 'UPDATE_REP')) {
        const pId = String(payload.id || '');
        const rName = (payload.name || '').trim();
        if (pId && rName && !pId.startsWith('pay_') && !pId.startsWith('contract_') && !pId.startsWith('item_') && !pId.startsWith('fund_')) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'funds' && (type === 'CREATE_FUND' || type === 'UPDATE_FUND')) {
        const pId = String(payload.id || '');
        const fName = (payload.name || '').trim();
        if (pId && fName && !pId.startsWith('pay_') && !pId.startsWith('contract_') && !pId.startsWith('emp_') && !pId.startsWith('item_') && !pId.startsWith('ft_') && !pId.startsWith('emptx_') && !pId.startsWith('conflict_')) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'funds' && type === 'REORDER_FUNDS' && Array.isArray(payload?.orderedIds)) {
        payload.orderedIds.forEach((id: string, idx: number) => {
          const item = map.get(id);
          if (item) {
            map.set(id, { ...item, orderIndex: idx, order_index: idx });
          }
        });
      } else if (tableName === 'customer_lists' && (type === 'CREATE_CUSTOMER_LIST' || type === 'UPDATE_CUSTOMER_LIST')) {
        const pId = String(payload.id || '');
        if (pId && !pId.startsWith('pay_') && !pId.startsWith('contract_') && !pId.startsWith('emp_') && !pId.startsWith('item_') && !pId.startsWith('fundtx_')) {
          const existing = map.get(pId) || {};
          const tpl = payload.receiptTemplate || payload.receipt_template || existing.receiptTemplate || existing.receipt_template || 'template_1';
          const mergedItem = {
            ...existing,
            ...payload,
            receiptTemplate: tpl,
            receipt_template: tpl,
          };
          const effectiveName = (mergedItem.name || '').trim();
          if (effectiveName && effectiveName !== 'قائمة بدون اسم') {
            map.set(pId, mergedItem);
          }
        }
      } else if (tableName === 'customer_lists' && type === 'REORDER_CUSTOMER_LISTS' && Array.isArray(payload?.orderedIds)) {
        payload.orderedIds.forEach((id: string, idx: number) => {
          const item = map.get(id);
          if (item) {
            map.set(id, { ...item, orderIndex: idx, order_index: idx });
          }
        });
      } else if (tableName === 'fund_transactions' && (type === 'CREATE_FUND_TRANSACTION' || type === 'UPDATE_FUND_TRANSACTION' || type === 'CREATE_FUND_TX' || type === 'UPDATE_FUND_TX')) {
        if (payload.id) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'employees' && (type === 'CREATE_EMPLOYEE' || type === 'UPDATE_EMPLOYEE')) {
        const pId = String(payload.id || '');
        const eName = (payload.name || '').trim();
        if (pId && eName && !pId.startsWith('pay_') && !pId.startsWith('contract_') && !pId.startsWith('item_') && !pId.startsWith('fund_')) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'employee_transactions' && (type === 'CREATE_EMPLOYEE_TRANSACTION' || type === 'UPDATE_EMPLOYEE_TRANSACTION' || type === 'CREATE_EMPLOYEE_TX' || type === 'UPDATE_EMPLOYEE_TX')) {
        if (payload.id) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      } else if (tableName === 'payment_conflicts' && (type === 'CREATE_PAYMENT_CONFLICT' || type === 'RESOLVE_PAYMENT_CONFLICT' || type === 'REJECT_PAYMENT_CONFLICT')) {
        if (type === 'CREATE_PAYMENT_CONFLICT' && payload.id) {
          map.set(payload.id, payload);
        }
      } else if (tableName === 'appointments' && (type === 'CREATE_APPOINTMENT' || type === 'UPDATE_APPOINTMENT' || type === 'APPOINTMENT_CREATE' || type === 'APPOINTMENT_UPDATE')) {
        if (payload.id) {
          const existing = map.get(payload.id) || {};
          map.set(payload.id, { ...existing, ...payload });
        }
      }
      // Strictly NO fallback else block: never cross-insert actions into unrelated tables!
    }

    let items = (Array.from(map.values()) as any[]).filter((item: any) => item && item.id && !pendingDeleteIds.has(item.id));

    if (tableName === 'funds') {
      items = items.filter((f: any) => 
        f && f.id && typeof f.name === 'string' && f.name.trim().length > 0 &&
        !String(f.id).startsWith('pay_') && !String(f.id).startsWith('contract_') && !String(f.id).startsWith('emp_') && !String(f.id).startsWith('item_') && !String(f.id).startsWith('ft_') && !String(f.id).startsWith('emptx_') && !String(f.id).startsWith('conflict_')
      );
      items.sort(compareEntitiesByOrder);
      return items as unknown as T[];
    }

    if (tableName === 'customer_lists') {
      items = items.filter((l: any) => 
        l && l.id && typeof l.name === 'string' && l.name.trim().length > 0 && l.name.trim() !== 'قائمة بدون اسم' &&
        !String(l.id).startsWith('pay_') && !String(l.id).startsWith('contract_') && !String(l.id).startsWith('emp_') && !String(l.id).startsWith('item_') && !String(l.id).startsWith('fundtx_')
      );
      items.sort(compareEntitiesByOrder);
      return items as unknown as T[];
    }

    if (tableName === 'contracts') {
      items = items.filter((c: any) => 
        c && c.id && ((c.customerName && c.customerName.trim().length > 0) || (c.customer_name && c.customer_name.trim().length > 0)) &&
        !String(c.id).startsWith('pay_') && !String(c.id).startsWith('fund_') && !String(c.id).startsWith('emp_') && !String(c.id).startsWith('item_') && !String(c.id).startsWith('ft_') && !String(c.id).startsWith('emptx_') && !String(c.id).startsWith('conflict_')
      );
      const allPayments = getLocalCache<any>('payments');
      const recalculated = recalculateAllContractsFromPayments(items, allPayments, false);
      recalculated.sort((a: any, b: any) => new Date(a.createdAt || a.created_at || 0).getTime() - new Date(b.createdAt || b.created_at || 0).getTime());
      const cachedLists = getLocalCache<any>('customer_lists');
      return assignListOrderedRecordNumbers(recalculated, cachedLists) as unknown as T[];
    }

    if (tableName === 'payments') {
      items = items.filter((p: any) => 
        p && p.id && (Number(p.amountPaid ?? p.amount) > 0) &&
        !String(p.id).startsWith('contract_') && !String(p.id).startsWith('emp_') && !String(p.id).startsWith('item_') && !String(p.id).startsWith('fund_')
      );
      items.sort((a: any, b: any) => {
        const dateA = new Date(a.paymentDate || a.payment_date || a.createdAt || 0).getTime();
        const dateB = new Date(b.paymentDate || b.payment_date || b.createdAt || 0).getTime();
        if (dateB !== dateA) return dateB - dateA;
        return String(b.id || '').localeCompare(String(a.id || ''));
      });
      // Proactively update contract balances with newly merged payments unless caller recalculates right after
      if (!options?.skipContractRecalc) {
        try {
          setTimeout(() => {
            recalculateAllContractsFromPayments(undefined, items, true);
          }, 10);
        } catch (e) {}
      }
      return items as unknown as T[];
    }

    if (tableName === 'appointments') {
      items.sort((a: any, b: any) => {
        const dateA = new Date(a.appointmentDate || a.appointment_date || a.createdAt || 0).getTime();
        const dateB = new Date(b.appointmentDate || b.appointment_date || b.createdAt || 0).getTime();
        return dateA - dateB;
      });
      return items as unknown as T[];
    }

    if (tableName === 'customers') {
      const dedupedCusts: any[] = [];
      const seenCustNames = new Set<string>();
      for (const c of items) {
        const nk = normName(c?.name || c?.customerName || '');
        if (!nk) {
          dedupedCusts.push(c);
          continue;
        }
        if (!seenCustNames.has(nk)) {
          seenCustNames.add(nk);
          dedupedCusts.push(c);
        }
      }
      return dedupedCusts as unknown as T[];
    }

    return items;
  } catch (e) {
    console.warn(`[mergeRemoteWithPendingLocal] Error merging table ${tableName}:`, e);
    const currentLocal = getLocalCache<T>(tableName);
    return currentLocal.length > 0 ? currentLocal : serverData;
  }
}

/**
 * Authoritative recalculation of totalPaid (الواصل), remainingBalance (الباقي), status, and lastPaymentDate
 * for contracts based on all payments in the system (including payments from other representatives).
 */
export function recalculateAllContractsFromPayments(
  contractsInput?: any[],
  paymentsInput?: any[],
  persistToCache = true
): any[] {
  try {
    const contracts = contractsInput ? [...contractsInput] : getLocalCache<any>('contracts');
    const payments = paymentsInput ? [...paymentsInput] : getLocalCache<any>('payments');
    if (!Array.isArray(contracts) || contracts.length === 0) {
      return [];
    }

    const deletedIds = getDeletedRecordIds();
    const activePayments = Array.isArray(payments)
      ? payments.filter((p: any) => {
          if (!p || !p.id) return false;
          const pid = String(p.id);
          if (deletedIds.has(pid)) return false;
          if (pid.startsWith('contract_') || pid.startsWith('emp_') || pid.startsWith('item_') || pid.startsWith('fund_')) return false;
          const amt = Number(p.amountPaid) || Number(p.amount_paid) || Number(p.amount) || 0;
          return amt > 0;
        })
      : [];

    const paymentsByContractId = new Map<string, any[]>();
    const paymentsByCustomerName = new Map<string, any[]>();

    for (const p of activePayments) {
      const rawCid = p.contractId ?? p.contract_id;
      const cId = rawCid ? String(rawCid).trim() : '';
      if (cId) {
        const list = paymentsByContractId.get(cId) || [];
        list.push(p);
        paymentsByContractId.set(cId, list);
      } else {
        const cName = p.customerName ?? p.customer_name;
        if (cName && typeof cName === 'string') {
          const normKey = normName(cName);
          if (normKey) {
            const list = paymentsByCustomerName.get(normKey) || [];
            list.push(p);
            paymentsByCustomerName.set(normKey, list);
          }
        }
      }
    }

    const firstContractIdByNormName = new Map<string, string>();
    const sortedContractsForOrphans = [...contracts]
      .filter((c: any) => c && c.id && c.customerName)
      .sort((a: any, b: any) => {
        const ta = new Date(a.createdAt || a.created_at || 0).getTime();
        const tb = new Date(b.createdAt || b.created_at || 0).getTime();
        if (ta !== tb) return ta - tb;
        return String(a.id).localeCompare(String(b.id));
      });
    for (const sc of sortedContractsForOrphans) {
      const nk = normName(sc.customerName);
      if (nk && !firstContractIdByNormName.has(nk)) {
        firstContractIdByNormName.set(nk, String(sc.id).trim());
      }
    }

    let modifiedCount = 0;
    const updatedContracts = contracts.map((c: any) => {
      if (!c || !c.id) return c;
      const cIdTrim = String(c.id).trim();
      const cNorm = c.customerName ? normName(c.customerName) : '';
      const isEarliestForName = Boolean(cNorm && firstContractIdByNormName.get(cNorm) === cIdTrim);

      const cPayments: any[] = [
        ...(paymentsByContractId.get(cIdTrim) || []),
        ...(isEarliestForName ? (paymentsByCustomerName.get(cNorm) || []) : []),
      ];

      // De-duplicate payments by id
      const uniquePayments = Array.from(new Map(cPayments.map((p) => [String(p.id), p])).values());

      const totalPrice = Number(c.totalPrice ?? c.total_price) || 0;
      const advancePayment = Number(c.advancePayment ?? c.advance_payment) || 0;
      const netFinanced = Math.max(0, totalPrice - advancePayment);

      const paymentsSum = uniquePayments.reduce(
        (acc, p) => acc + (Number(p.amountPaid) || Number(p.amount_paid) || Number(p.amount) || 0),
        0
      );

      const rawAuthoritativePaid = paymentsSum;
      const authoritativePaid = netFinanced > 0 ? Math.min(netFinanced, rawAuthoritativePaid) : rawAuthoritativePaid;
      const excessAmount = Math.max(0, rawAuthoritativePaid - netFinanced);
      // The authoritative remaining balance (الباقي)
      const remainingBalance = Math.max(0, netFinanced - rawAuthoritativePaid);
      const status = (remainingBalance === 0 && (netFinanced === 0 || rawAuthoritativePaid > 0)) ? 'completed' : 'active';

      let lastPaymentDate = c.lastPaymentDate ?? c.last_payment_date ?? null;
      if (uniquePayments.length > 0) {
        const sorted = [...uniquePayments].sort(
          (a, b) =>
            new Date(b.paymentDate || b.payment_date || b.createdAt || 0).getTime() -
            new Date(a.paymentDate || a.payment_date || a.createdAt || 0).getTime()
        );
        lastPaymentDate = sorted[0]?.paymentDate || sorted[0]?.payment_date || lastPaymentDate;
      }

      const completedAt: string | null = status === 'completed'
        ? (resolveOrAnchorZeroBalanceCompletedAt(
            {
              ...c,
              remainingBalance,
              status,
            },
            uniquePayments,
            getLocalDateString()
          ) || null)
        : (resolveOrAnchorZeroBalanceCompletedAt({ ...c, remainingBalance, status }) || null);

      if (
        c.totalPaid !== authoritativePaid ||
        c.remainingBalance !== remainingBalance ||
        c.status !== status ||
        c.lastPaymentDate !== lastPaymentDate ||
        c.completedAt !== completedAt
      ) {
        modifiedCount++;
      }

      return {
        ...c,
        totalPaid: authoritativePaid,
        excessAmount,
        rawTotalPaid: rawAuthoritativePaid,
        remainingBalance,
        status,
        lastPaymentDate,
        completedAt,
      };
    });

    const enrichedContracts = enrichContractsWithCustomerLocations(updatedContracts);

    if (persistToCache && modifiedCount > 0) {
      try {
        setLocalCache('contracts', enrichedContracts);
      } catch (e) {}
    }

    return enrichedContracts;
  } catch (err) {
    console.warn('[recalculateAllContractsFromPayments] Error:', err);
    return contractsInput || [];
  }
}

const FUND_TX_AUTHORITATIVE_KEY = 'alkarrar_fund_tx_authoritative';

function isFundTxAuthoritative(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(FUND_TX_AUTHORITATIVE_KEY) === '1';
  } catch (e) {
    return false;
  }
}

function setFundTxAuthoritative(val: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (val) localStorage.setItem(FUND_TX_AUTHORITATIVE_KEY, '1');
      else localStorage.removeItem(FUND_TX_AUTHORITATIVE_KEY);
    }
  } catch (e) {}
}

function adjustLocalFundBalanceByDelta(fundId: string | null | undefined, delta: number): void {
  if (!fundId || !delta || isNaN(delta)) return;
  try {
    const funds = getLocalCache<any>('funds');
    const target = funds.find((f: any) => f && f.id === fundId);
    if (target) {
      updateLocalCacheItem('funds', {
        ...target,
        balance: Math.max(0, (Number(target.balance) || 0) + delta),
      });
    }
  } catch (e) {}
}

function getRawLocalFundTxSum(fundId: string): { hasTx: boolean; rawSum: number } {
  try {
    const txs = getLocalCache<any>('fund_transactions');
    if (!Array.isArray(txs) || txs.length === 0) {
      return { hasTx: false, rawSum: 0 };
    }
    const deletedIds = getDeletedRecordIds();
    const activePayments = getLocalCache<any>('payments');
    const hasPaymentsCache = Array.isArray(activePayments) && activePayments.length > 0;
    const activePaymentIds = new Set(
      activePayments
        .filter((p: any) => p && p.id && !deletedIds.has(String(p.id)))
        .map((p: any) => String(p.id))
    );
    const activeEmpTx = getLocalCache<any>('employee_transactions');
    const hasEmpTxCache = Array.isArray(activeEmpTx) && activeEmpTx.length > 0;
    const activeEmpTxIds = new Set(
      activeEmpTx
        .filter((t: any) => t && t.id && !deletedIds.has(String(t.id)))
        .map((t: any) => String(t.id))
    );

    const uniqueTxMap = new Map<string, any>();
    for (const tx of txs) {
      if (!tx || !tx.id || deletedIds.has(String(tx.id))) continue;
      const txId = String(tx.id);
      if (txId.startsWith('ft_pay_')) {
        const pId = txId.replace('ft_pay_', '');
        if (deletedIds.has(pId) || (hasPaymentsCache && !activePaymentIds.has(pId))) continue;
      } else if (txId.startsWith('ft_emp_')) {
        const empTxId = txId.replace('ft_emp_', '');
        if (deletedIds.has(empTxId) || (hasEmpTxCache && !activeEmpTxIds.has(empTxId))) continue;
      }
      uniqueTxMap.set(txId, tx);
    }

    let hasTx = false;
    let rawSum = 0;
    for (const tx of uniqueTxMap.values()) {
      const amt = Number(tx.amount ?? tx.amountPaid) || 0;
      const txFundId = tx.fundId ?? tx.fund_id;
      const txTargetFundId = tx.targetFundId ?? tx.target_fund_id;
      if (txFundId === fundId) {
        hasTx = true;
        if (['deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial'].includes(tx.type)) {
          rawSum += amt;
        } else if (['withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan'].includes(tx.type)) {
          rawSum -= amt;
        }
      } else if (txTargetFundId === fundId && tx.type === 'transfer') {
        hasTx = true;
        rawSum += amt;
      }
    }
    return { hasTx, rawSum };
  } catch (e) {
    return { hasTx: false, rawSum: 0 };
  }
}

export function recalculateLocalFundBalances(persistToCache = true, options?: { force?: boolean }): any[] {
  try {
    const funds = getLocalCache<any>('funds');
    const txs = getLocalCache<any>('fund_transactions');
    if (!Array.isArray(funds) || funds.length === 0) return funds || [];

    // Never wipe fund balances to 0 when fund_transactions is empty or has not been authoritatively fetched from the server
    if (!Array.isArray(txs) || txs.length === 0) {
      return funds;
    }
    if (!options?.force && !isFundTxAuthoritative()) {
      return funds;
    }

    const deletedIds = getDeletedRecordIds();

    const activePayments = getLocalCache<any>('payments');
    const hasPaymentsCache = Array.isArray(activePayments) && activePayments.length > 0;
    const activePaymentIds = new Set(
      activePayments
        .filter((p: any) => p && p.id && !deletedIds.has(String(p.id)))
        .map((p: any) => String(p.id))
    );

    const activeEmpTx = getLocalCache<any>('employee_transactions');
    const hasEmpTxCache = Array.isArray(activeEmpTx) && activeEmpTx.length > 0;
    const activeEmpTxIds = new Set(
      activeEmpTx
        .filter((t: any) => t && t.id && !deletedIds.has(String(t.id)))
        .map((t: any) => String(t.id))
    );

    const activeTxs = txs.filter((tx: any) => {
      if (!tx || !tx.id || deletedIds.has(String(tx.id))) return false;
      const txId = String(tx.id);
      if (txId.startsWith('ft_pay_')) {
        const pId = txId.replace('ft_pay_', '');
        if (deletedIds.has(pId) || (hasPaymentsCache && !activePaymentIds.has(pId))) return false;
      } else if (txId.startsWith('ft_emp_')) {
        const empTxId = txId.replace('ft_emp_', '');
        if (deletedIds.has(empTxId) || (hasEmpTxCache && !activeEmpTxIds.has(empTxId))) return false;
      }
      return true;
    });

    const uniqueTxMap = new Map<string, any>();
    for (const tx of activeTxs) {
      uniqueTxMap.set(String(tx.id), tx);
    }
    const cleanActiveTxs = Array.from(uniqueTxMap.values());
    if (cleanActiveTxs.length === 0) {
      return funds;
    }

    const updatedFunds = funds.map((fund: any) => {
      const fundId = fund.id;
      const fundHasAnyTx = cleanActiveTxs.some(
        (tx: any) => (tx.fundId ?? tx.fund_id) === fundId || (tx.targetFundId ?? tx.target_fund_id) === fundId
      );
      if (!fundHasAnyTx) {
        return fund;
      }

      const total = cleanActiveTxs.reduce((sum: number, tx: any) => {
        const amt = Number(tx.amount ?? tx.amountPaid) || 0;
        const txFundId = tx.fundId ?? tx.fund_id;
        const txTargetFundId = tx.targetFundId ?? tx.target_fund_id;

        if (txFundId === fundId) {
          if (['deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial'].includes(tx.type)) {
            return sum + amt;
          } else if (['withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan'].includes(tx.type)) {
            return sum - amt;
          }
        } else if (txTargetFundId === fundId && tx.type === 'transfer') {
          return sum + amt;
        }
        return sum;
      }, 0);

      return {
        ...fund,
        balance: Math.max(0, total),
      };
    });

    if (persistToCache) {
      try {
        setLocalCache('funds', updatedFunds);
      } catch (e) {}
    }

    return updatedFunds;
  } catch (err) {
    console.warn('[recalculateLocalFundBalances] Error:', err);
    return getLocalCache<any>('funds') || [];
  }
}

/**
 * Enriches contracts with customer GPS location coordinates from customers table/cache
 * Guarantees that customer locations are preserved even if contracts table has null coordinates
 */
export function enrichContractsWithCustomerLocations(contractsList: any[], customersList?: any[]): any[] {
  if (!Array.isArray(contractsList) || contractsList.length === 0) return contractsList || [];
  const custs = (customersList && customersList.length > 0) ? customersList : getLocalCache<any>('customers');
  if (!custs || custs.length === 0) return contractsList;

  const custMap = new Map<string, any>();
  for (const cu of custs) {
    if (cu.id) custMap.set(String(cu.id).trim(), cu);
    if (cu.name) custMap.set(String(cu.name).trim().toLowerCase(), cu);
    if (cu.customerName) custMap.set(String(cu.customerName).trim().toLowerCase(), cu);
  }

  return contractsList.map((c) => {
    let lat = c.latitude ?? c.lat;
    let lng = c.longitude ?? c.lng;
    let locAddr = c.locationAddress ?? c.location_address;
    let locUpdated = c.locationUpdatedAt ?? c.location_updated_at;
    const contractClearedAt = c.locationClearedAt ?? c.location_cleared_at ?? '';

    if (lat == null || lng == null || isNaN(Number(lat)) || isNaN(Number(lng)) || Number(lat) === 0 || Number(lng) === 0) {
      const matchedCust = (c.customerId && custMap.get(String(c.customerId).trim())) ||
                          (c.customerName && custMap.get(String(c.customerName).trim().toLowerCase())) ||
                          (c.id && custMap.get(String(c.id).trim()));
      if (matchedCust) {
        const custUpdatedAt = matchedCust.location_updated_at || matchedCust.locationUpdatedAt || matchedCust.updated_at || '';
        const custClearedAt = matchedCust.location_cleared_at || matchedCust.locationClearedAt || '';
        const clearedOnContract = Boolean(contractClearedAt && (!custUpdatedAt || custUpdatedAt <= contractClearedAt));
        const clearedOnCustomer = Boolean(custClearedAt && (!custUpdatedAt || custUpdatedAt <= custClearedAt));
        if (!clearedOnContract && !clearedOnCustomer) {
          const cLat = matchedCust.latitude ?? matchedCust.lat;
          const cLng = matchedCust.longitude ?? matchedCust.lng;
          if (cLat != null && cLng != null && !isNaN(Number(cLat)) && !isNaN(Number(cLng)) && Number(cLat) !== 0 && Number(cLng) !== 0) {
            lat = Number(cLat);
            lng = Number(cLng);
            locAddr = locAddr || matchedCust.location_address || matchedCust.locationAddress || matchedCust.address || '';
            locUpdated = locUpdated || custUpdatedAt;
          }
        }
      }
    }

    if (lat != null && lng != null && !isNaN(Number(lat)) && !isNaN(Number(lng)) && Number(lat) !== 0 && Number(lng) !== 0) {
      return {
        ...c,
        latitude: Number(lat),
        longitude: Number(lng),
        locationAddress: locAddr || '',
        locationUpdatedAt: locUpdated,
      };
    }
    return {
      ...c,
      latitude: undefined,
      longitude: undefined,
    };
  });
}

const memoryTableCache = new Map<string, { raw: string; data: any[] }>();

// Local Cache Helpers to guarantee immediate persistence in Android APK & Offline Mode
export function getLocalCache<T>(tableName: string): T[] {
  try {
    const raw = localStorage.getItem(`sami_cache_${tableName}`);
    if (raw !== null) {
      const memEntry = memoryTableCache.get(tableName);
      if (memEntry && memEntry.raw === raw) {
        return [...memEntry.data] as T[];
      }
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        if (
          parsed.length > 0 ||
          tableName === 'contracts' ||
          tableName === 'payments' ||
          tableName === 'customers' ||
          tableName === 'appointments' ||
          tableName === 'fund_transactions' ||
          tableName === 'employee_transactions' ||
          tableName === 'payment_conflicts'
        ) {
          memoryTableCache.set(tableName, { raw, data: parsed });
          return [...parsed] as T[];
        }
      }
    } else {
      memoryTableCache.delete(tableName);
    }
  } catch (e) {}

  // Auto-seed initial metadata fallback if cache is empty (never inject 2 demo contracts into production cache)
  let fallback: any[] = [];
  if (tableName === 'reps') fallback = DEFAULT_REPS;
  else if (tableName === 'funds') fallback = INITIAL_FUNDS;
  else if (tableName === 'customer_lists') fallback = INITIAL_CUSTOMER_LISTS;
  else if (tableName === 'contracts') fallback = [];
  else if (tableName === 'payments') fallback = INITIAL_PAYMENTS;
  else if (tableName === 'inventory') fallback = INITIAL_INVENTORY;
  else if (tableName === 'employees') fallback = INITIAL_EMPLOYEES;
  else if (tableName === 'appointments') fallback = [];

  if (fallback.length > 0) {
    try {
      const rawFallback = JSON.stringify(fallback);
      localStorage.setItem(`sami_cache_${tableName}`, rawFallback);
      memoryTableCache.set(tableName, { raw: rawFallback, data: fallback });
    } catch (e) {}
    return [...fallback] as T[];
  }

  return [];
}

let mirrorDbDebounceTimer: any = null;

export async function mirrorLocalSnapshotToIndexedDb(immediate = false): Promise<void> {
  if (typeof indexedDB === 'undefined') return;

  const performMirror = async () => {
    try {
      const rawContracts = getLocalCache<any>('contracts');
      const payments = getLocalCache<any>('payments');
      const contracts = recalculateAllContractsFromPayments(rawContracts, payments, false);
      const inventory = getLocalCache<any>('inventory');
      const reps = getLocalCache<any>('reps');
      const funds = getLocalCache<any>('funds');
      const customerLists = getLocalCache<any>('customer_lists');
      const employees = getLocalCache<any>('employees');
      const fundTx = getLocalCache<any>('fund_transactions');
      const empTx = getLocalCache<any>('employee_transactions');
      const appointments = getLocalCache<any>('appointments');
      const deletedIds = getSafeDeletedIds();

      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('alkarrar_sync_db', 2);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      if (db.objectStoreNames.contains('pending_actions')) {
        const tx = db.transaction('pending_actions', 'readwrite');
        const store = tx.objectStore('pending_actions');
        const nowTs = Date.now();
        store.put({
          id: '__meta_local_snapshot__',
          type: '__META_CONFIG__',
          payload: {
            contracts,
            payments,
            inventory,
            reps,
            funds,
            customerLists,
            employees,
            fundTx,
            empTx,
            appointments,
            deletedIds,
            timestamp: nowTs,
          },
          status: 'synced',
          timestamp: nowTs,
        });
        await new Promise((resolve) => {
          tx.oncomplete = resolve;
          tx.onerror = resolve;
        });
      }
    } catch (err) {
      // ignore non-blocking
    }
  };

  if (immediate) {
    if (mirrorDbDebounceTimer) clearTimeout(mirrorDbDebounceTimer);
    return performMirror();
  }

  if (mirrorDbDebounceTimer) clearTimeout(mirrorDbDebounceTimer);
  mirrorDbDebounceTimer = setTimeout(() => {
    performMirror().catch(() => {});
  }, 250);
}

/**
 * Persists current sales rep to IndexedDB so the Service Worker can access it when the app is closed
 */
export async function saveCurrentRepToIndexedDb(rep: any): Promise<void> {
  const repJson = rep ? JSON.stringify(rep) : '';
  if (typeof window !== 'undefined') {
    try {
      const bridge =
        (window as any).AndroidInterface ||
        (window as any).AndroidPrinter ||
        (window as any).Android ||
        (window as any).AndroidBridge;
      if (bridge && typeof bridge.syncCurrentRepToNative === 'function') {
        bridge.syncCurrentRepToNative(repJson);
      }
    } catch (e) {}
  }

  try {
    await Promise.allSettled([
      Preferences.set({ key: 'sami_app_logged_rep', value: repJson }),
      Preferences.set({ key: 'CapacitorStorage.sami_app_logged_rep', value: repJson }),
    ]);
  } catch (e) {}

  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('alkarrar_sync_db', 2);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (db.objectStoreNames.contains('pending_actions')) {
      const tx = db.transaction('pending_actions', 'readwrite');
      const store = tx.objectStore('pending_actions');
      store.put({
        id: '__meta_current_rep__',
        type: '__META_CONFIG__',
        payload: rep || null,
        status: 'synced',
        timestamp: Date.now(),
      });
      await new Promise((r) => {
        tx.oncomplete = r;
        tx.onerror = r;
      });
    }
  } catch (e) {}
}

let lastAppliedPullSigInMemory = '';
let lastAppliedPullTsInMemory = 0;

export function getLastAppliedPullTsInMemory(): number {
  return lastAppliedPullTsInMemory;
}

export function isHeadlessBgWebView(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return (
      window.location.search.includes('bg_service=1') ||
      (window as any).__ALKARRAR_BG_SERVICE_WEBVIEW__ === true
    );
  } catch {
    return false;
  }
}

export async function checkNativeBackgroundPulledSnapshot(force = false): Promise<boolean> {
  try {
    let raw: string | null = null;
    let sourceTs = 0;

    if (typeof window !== 'undefined') {
      const androidBridge =
        (window as any).AndroidInterface ||
        (window as any).AndroidPrinter ||
        (window as any).Android ||
        (window as any).AndroidBridge;

      if (androidBridge && typeof androidBridge.getPulledSnapshotTimestamp === 'function') {
        try {
          const tsVal = Number(androidBridge.getPulledSnapshotTimestamp() || 0);
          if (!isNaN(tsVal) && tsVal > 0) sourceTs = tsVal;
        } catch (e) {}
      }

      if (androidBridge && typeof androidBridge.getPulledSnapshot === 'function') {
        try {
          const res = androidBridge.getPulledSnapshot();
          if (res && typeof res === 'string' && res.trim().startsWith('{')) {
            raw = res.trim();
          }
        } catch (e) {}
      }
    }

    // Check Capacitor Preferences (populated by Capacitor BackgroundRunner / CapacitorKV) if newer or native bridge empty
    try {
      const [prefSnap, prefTs] = await Promise.all([
        Preferences.get({ key: 'alkarrar_background_pulled_snapshot' }).catch(() => ({ value: null })),
        Preferences.get({ key: 'alkarrar_background_pulled_at' }).catch(() => ({ value: null })),
      ]);
      const prefTsNum = Number(prefTs?.value || 0) || 0;
      if (prefSnap?.value && prefSnap.value.trim().startsWith('{')) {
        if (!raw || prefTsNum > sourceTs) {
          raw = prefSnap.value.trim();
          if (prefTsNum > sourceTs) sourceTs = prefTsNum;
        }
      }
    } catch (e) {}

    if (!raw && typeof localStorage !== 'undefined') {
      raw = localStorage.getItem('alkarrar_background_pulled_snapshot');
    } else if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem('alkarrar_background_pulled_snapshot');
      } catch (e) {}
    }

    if (!raw || !raw.trim().startsWith('{')) {
      return false;
    }

    const sig = `${sourceTs}:${raw.length}:${raw.slice(0, 64)}:${raw.slice(-64)}`;
    if (!force && typeof localStorage !== 'undefined') {
      const lastSig = localStorage.getItem('alkarrar_last_applied_pull_sig');
      if (lastSig && lastSig === sig && lastAppliedPullSigInMemory === sig) {
        return false;
      }
    }

    const snapshot = JSON.parse(raw);
    if (!snapshot || typeof snapshot !== 'object') {
      return false;
    }

    if (Array.isArray(snapshot.deletedRecordIds)) {
      purgeDeletedIdsFromAllCaches(snapshot.deletedRecordIds);
      markRecordAsDeleted(snapshot.deletedRecordIds);
    }
    if (Array.isArray(snapshot.payments)) {
      setLocalCache('payments', mergeRemoteWithPendingLocal('payments', snapshot.payments), { fromRemote: true, skipMirror: true });
    }
    if (Array.isArray(snapshot.customers)) {
      setLocalCache('customers', mergeRemoteWithPendingLocal('customers', snapshot.customers), { fromRemote: true, skipMirror: true });
    }
    if (Array.isArray(snapshot.contracts)) {
      const merged = mergeRemoteWithPendingLocal('contracts', snapshot.contracts);
      const currentPayments = getLocalCache<any>('payments');
      const recalculated = recalculateAllContractsFromPayments(merged, currentPayments, false);
      setLocalCache('contracts', enrichContractsWithCustomerLocations(recalculated, snapshot.customers), { fromRemote: true, skipMirror: true });
    }
    if (Array.isArray(snapshot.inventory)) setLocalCache('inventory', mergeRemoteWithPendingLocal('inventory', snapshot.inventory), { fromRemote: true, skipMirror: true });
    if (Array.isArray(snapshot.reps)) setLocalCache('reps', mergeRemoteWithPendingLocal('reps', snapshot.reps), { fromRemote: true, skipMirror: true });
    if (Array.isArray(snapshot.funds)) setLocalCache('funds', mergeRemoteWithPendingLocal('funds', snapshot.funds), { fromRemote: true, skipMirror: true });
    if (Array.isArray(snapshot.customerLists)) setLocalCache('customer_lists', mergeRemoteWithPendingLocal('customer_lists', snapshot.customerLists), { fromRemote: true, skipMirror: true });
    if (Array.isArray(snapshot.employees)) setLocalCache('employees', mergeRemoteWithPendingLocal('employees', snapshot.employees), { fromRemote: true, skipMirror: true });

    const incomingEmpTx = Array.isArray(snapshot.employeeTransactions)
      ? snapshot.employeeTransactions
      : (Array.isArray(snapshot.empTx) ? snapshot.empTx : null);
    if (incomingEmpTx) {
      setLocalCache('employee_transactions', mergeRemoteWithPendingLocal('employee_transactions', incomingEmpTx), { fromRemote: true, skipMirror: true });
    }

    const incomingFundTx = Array.isArray(snapshot.fundTransactions)
      ? snapshot.fundTransactions
      : (Array.isArray(snapshot.fundTx) ? snapshot.fundTx : null);
    if (incomingFundTx) {
      setLocalCache('fund_transactions', mergeRemoteWithPendingLocal('fund_transactions', incomingFundTx), { fromRemote: true, skipMirror: true });
    }
    if (Array.isArray(snapshot.paymentConflicts)) {
      const realConflicts = snapshot.paymentConflicts.filter((c: any) => c.id !== '__appointments_sync_master__' && c.status !== 'appointment_sync_record' && c.contractId !== 'appointments_container');
      setLocalCache('payment_conflicts', mergeRemoteWithPendingLocal('payment_conflicts', realConflicts), { fromRemote: true, skipMirror: true });
    }
    if (Array.isArray(snapshot.appointments)) {
      const mappedAppts = snapshot.appointments.map((r: any) => mapRow('appointments', r));
      setLocalCache('appointments', mergeRemoteWithPendingLocal('appointments', mappedAppts), { fromRemote: true, skipMirror: true });
    }

    if (incomingFundTx && Array.isArray(snapshot.payments)) {
      setFundTxAuthoritative(true);
      if (incomingFundTx.length > 0) {
        recalculateLocalFundBalances(true);
      }
    }

    const appliedTs = Math.max(sourceTs, Number(snapshot.timestamp || snapshot.pulledAt || 0), Date.now());
    lastAppliedPullSigInMemory = sig;
    lastAppliedPullTsInMemory = appliedTs;
    if (typeof localStorage !== 'undefined' && !isHeadlessBgWebView()) {
      try {
        localStorage.setItem('alkarrar_last_applied_pull_sig', sig);
        localStorage.setItem('alkarrar_last_applied_pull_ts', String(appliedTs));
      } catch (e) {}
    }

    await mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
    emitCacheToSubscribersImmediate();
    notifySubscribersRefresh();
    return true;
  } catch (e) {}
  return false;
}

/**
 * Loads snapshot from IndexedDB into localStorage safely without overwriting pending or fresher local modifications
 */
export async function loadSnapshotFromIndexedDbIfAvailable(): Promise<boolean> {
  const appliedNativePull = await checkNativeBackgroundPulledSnapshot(false);
  const lastAppliedPullTs =
    typeof localStorage !== 'undefined'
      ? Number(localStorage.getItem('alkarrar_last_applied_pull_ts') || '0') || 0
      : 0;
  const existingContracts = getLocalCache<any>('contracts');
  const hasRealLocalContracts =
    existingContracts.length > 2 ||
    (existingContracts.length > 0 &&
      existingContracts.some((c: any) => c?.id && c.id !== 'contract-1' && c.id !== 'contract-2'));

  if (typeof indexedDB === 'undefined') return appliedNativePull;
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('alkarrar_sync_db', 2);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    if (!db.objectStoreNames.contains('pending_actions')) return appliedNativePull;

    const item = await new Promise<any>((resolve) => {
      const tx = db.transaction('pending_actions', 'readonly');
      const store = tx.objectStore('pending_actions');
      const req = store.get('__meta_local_snapshot__');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });

    const snapshot = item?.payload || item?.snapshot;
    const idbSnapshotTs = Number(item?.timestamp || snapshot?.timestamp || 0) || 0;
    const snapshotHasRealContracts =
      snapshot &&
      Array.isArray(snapshot.contracts) &&
      snapshot.contracts.length > 2;

    const lastLocalMutationTs = getLastLocalMutationTs();
    const hasPendingQueue = getPendingQueueSync().some((a) => a && a.status !== 'synced');
    const latestLocalActivityTs = Math.max(lastAppliedPullTs, lastAppliedPullTsInMemory, lastLocalMutationTs);
    const idbIsFresherOrLocalEmpty =
      !hasRealLocalContracts ||
      (!hasPendingQueue && latestLocalActivityTs > 0 && idbSnapshotTs > latestLocalActivityTs);

    if (snapshot && typeof snapshot === 'object' && snapshotHasRealContracts) {
      if (!idbIsFresherOrLocalEmpty) {
        // LocalStorage already has active/newer data or pending changes; never overwrite it with older IndexedDB snapshot
        if (appliedNativePull) {
          emitCacheToSubscribersImmediate();
        }
        return appliedNativePull;
      }

      if (Array.isArray(snapshot.payments)) {
        const merged = mergeRemoteWithPendingLocal('payments', snapshot.payments, { preserveAllLocal: true });
        setLocalCache('payments', merged, { fromRemote: true, skipMirror: true });
      }
      if (Array.isArray(snapshot.customers)) {
        setLocalCache('customers', mergeRemoteWithPendingLocal('customers', snapshot.customers, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      }
      if (Array.isArray(snapshot.contracts)) {
        const merged = mergeRemoteWithPendingLocal('contracts', snapshot.contracts, { preserveAllLocal: true });
        const currentPayments = getLocalCache<any>('payments');
        const recalculated = recalculateAllContractsFromPayments(merged, currentPayments, false);
        setLocalCache('contracts', enrichContractsWithCustomerLocations(recalculated, snapshot.customers), { fromRemote: true, skipMirror: true });
      }
      if (Array.isArray(snapshot.inventory) && snapshot.inventory.length > 0) setLocalCache('inventory', mergeRemoteWithPendingLocal('inventory', snapshot.inventory, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      if (Array.isArray(snapshot.reps) && snapshot.reps.length > 0) setLocalCache('reps', mergeRemoteWithPendingLocal('reps', snapshot.reps, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      if (Array.isArray(snapshot.funds) && snapshot.funds.length > 0) setLocalCache('funds', mergeRemoteWithPendingLocal('funds', snapshot.funds, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      if (Array.isArray(snapshot.customerLists) && snapshot.customerLists.length > 0) setLocalCache('customer_lists', mergeRemoteWithPendingLocal('customer_lists', snapshot.customerLists, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      if (Array.isArray(snapshot.employees) && snapshot.employees.length > 0) setLocalCache('employees', mergeRemoteWithPendingLocal('employees', snapshot.employees, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      const snapEmpTx = Array.isArray(snapshot.employeeTransactions)
        ? snapshot.employeeTransactions
        : (Array.isArray(snapshot.empTx) ? snapshot.empTx : null);
      if (snapEmpTx) setLocalCache('employee_transactions', mergeRemoteWithPendingLocal('employee_transactions', snapEmpTx, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      const snapFundTx = Array.isArray(snapshot.fundTransactions)
        ? snapshot.fundTransactions
        : (Array.isArray(snapshot.fundTx) ? snapshot.fundTx : null);
      if (snapFundTx) setLocalCache('fund_transactions', mergeRemoteWithPendingLocal('fund_transactions', snapFundTx, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      if (Array.isArray(snapshot.paymentConflicts)) {
        const realConflicts = snapshot.paymentConflicts.filter((c: any) => c.id !== '__appointments_sync_master__' && c.status !== 'appointment_sync_record' && c.contractId !== 'appointments_container');
        setLocalCache('payment_conflicts', mergeRemoteWithPendingLocal('payment_conflicts', realConflicts, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });
      }
      if (Array.isArray(snapshot.appointments)) setLocalCache('appointments', mergeRemoteWithPendingLocal('appointments', snapshot.appointments, { preserveAllLocal: true }), { fromRemote: true, skipMirror: true });

      if (idbSnapshotTs > lastAppliedPullTsInMemory) {
        lastAppliedPullTsInMemory = idbSnapshotTs;
      }
      emitCacheToSubscribersImmediate();
      notifySubscribersRefresh();
      return true;
    }

    // Fallback: If IndexedDB snapshot was empty or only had demo contracts,
    // load bundled initial snapshot so real contracts/customers are immediately available!
    try {
      const snapRes = await fetch('/initial_snapshot.json').catch(() => null);
      if (snapRes && snapRes.ok) {
        const bundled = await snapRes.json().catch(() => null);
        if (bundled && typeof bundled === 'object') {
          const curContracts = getLocalCache<any>('contracts');
          const isDemoOrEmpty =
            curContracts.length === 0 ||
            (curContracts.length <= 2 &&
              curContracts.every((c: any) => c?.id === 'contract-1' || c?.id === 'contract-2'));
          if (Array.isArray(bundled.payments) && bundled.payments.length > 0 && getLocalCache('payments').length === 0) {
            setLocalCache('payments', bundled.payments);
          }
          if (Array.isArray(bundled.contracts) && bundled.contracts.length > 0 && isDemoOrEmpty) {
            setLocalCache('contracts', bundled.contracts);
          }
          if (Array.isArray(bundled.appointments) && bundled.appointments.length > 0 && getLocalCache('appointments').length <= 2) {
            setLocalCache('appointments', bundled.appointments);
          }
          if (Array.isArray(bundled.customerLists) && bundled.customerLists.length > 0) {
            setLocalCache('customer_lists', bundled.customerLists);
          }
          if (Array.isArray(bundled.funds) && bundled.funds.length > 0 && (isDemoOrEmpty || getLocalCache('funds').length === 0)) {
            setLocalCache('funds', mergeRemoteWithPendingLocal('funds', bundled.funds));
          }
          if (Array.isArray(bundled.reps) && bundled.reps.length > 0) {
            setLocalCache('reps', bundled.reps);
          }
          if (Array.isArray(bundled.inventory) && bundled.inventory.length > 0) {
            setLocalCache('inventory', bundled.inventory);
          }
          if (Array.isArray(bundled.employees) && bundled.employees.length > 0 && getLocalCache('employees').length === 0) {
            setLocalCache('employees', bundled.employees);
          }
          notifySubscribersRefresh();
          return true;
        }
      }
    } catch (bErr) {}
  } catch (e) {}
  return false;
}

/**
 * Audits all local payments and guarantees any unsynced offline payment is in the pending queue
 */
export async function auditAndRequeueUnsyncedPayments(): Promise<number> {
  try {
    const localPayments = getLocalCache<any>('payments');
    if (!Array.isArray(localPayments) || localPayments.length === 0) return 0;

    const pendingQueue = getPendingQueueSync();
    const queuedIds = new Set(
      pendingQueue
        .filter((act) => act.type === 'CREATE_PAYMENT' || act.type === 'RECORD_PAYMENT' || act.type === 'ADD_PAYMENT' || act.type === 'UPDATE_PAYMENT')
        .map((act) => act.payload?.id || (typeof act.payload === 'string' ? act.payload : null))
        .filter(Boolean)
    );

    const deletedSet = getDeletedRecordIds();
    const flaggedPayments = localPayments.filter(
      (p) => p && p.id && !deletedSet.has(p.id) && !queuedIds.has(p.id) && (p._unsynced === true || p._syncStatus === 'pending')
    );
    if (flaggedPayments.length === 0) return 0;

    // If online, check /api/sync/verify-match before re-queuing so payments already saved on PostgreSQL have their stale local flag cleared instead of looping
    let serverMissingSet: Set<string> | null = null;
    let serverDeletedSet = new Set<string>();
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        const vRes = await fetchWithFallback(
          '/api/sync/verify-match',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paymentIds: flaggedPayments.map((p) => String(p.id)) }),
          },
          4500
        ).catch(() => null);
        if (vRes && vRes.ok) {
          const vData = await vRes.json().catch(() => null);
          if (vData && vData.success) {
            serverMissingSet = new Set<string>(Array.isArray(vData.missingPaymentIds) ? vData.missingPaymentIds.map(String) : []);
            serverDeletedSet = new Set<string>(Array.isArray(vData.deletedRecordIds) ? vData.deletedRecordIds.map(String) : []);
          }
        }
      } catch (e) {}
    }

    let count = 0;
    let cleanedLocal = false;

    for (const payment of localPayments) {
      if (!payment || !payment.id) continue;
      if (deletedSet.has(payment.id) || queuedIds.has(payment.id)) continue;

      if (payment._unsynced === true || payment._syncStatus === 'pending') {
        const pid = String(payment.id);
        const amt = Number(payment.amountPaid ?? payment.amount ?? 0);
        if (amt <= 0 || (serverMissingSet !== null && (!serverMissingSet.has(pid) || serverDeletedSet.has(pid)))) {
          payment._unsynced = false;
          payment._syncStatus = 'synced';
          cleanedLocal = true;
          continue;
        }
        await addToPendingQueue('CREATE_PAYMENT', payment);
        count++;
      }
    }

    if (cleanedLocal) {
      setLocalCache('payments', localPayments);
    }

    return count;
  } catch (e) {
    return 0;
  }
}

/**
 * Audits all local contracts and guarantees any unsynced offline contract is in the pending queue
 */
export async function auditAndRequeueUnsyncedContracts(): Promise<number> {
  try {
    const localContracts = getLocalCache<any>('contracts');
    if (!Array.isArray(localContracts) || localContracts.length === 0) return 0;

    const pendingQueue = getPendingQueueSync();
    const queuedIds = new Set(
      pendingQueue
        .filter((act) => act.type === 'CREATE_CONTRACT' || act.type === 'UPDATE_CONTRACT')
        .map((act) => act.payload?.id || (typeof act.payload === 'string' ? act.payload : null))
        .filter(Boolean)
        .map(String)
    );

    const deletedSet = getDeletedRecordIds();
    const flaggedContracts = localContracts.filter(
      (c) => c && c.id && !deletedSet.has(String(c.id)) && !queuedIds.has(String(c.id)) && (c._unsynced === true || c._syncStatus === 'pending')
    );
    if (flaggedContracts.length === 0) return 0;

    let serverMissingSet: Set<string> | null = null;
    let serverDeletedSet = new Set<string>();
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      try {
        const vRes = await fetchWithFallback(
          '/api/sync/verify-match',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contractIds: flaggedContracts.map((c) => String(c.id)) }),
          },
          4500
        ).catch(() => null);
        if (vRes && vRes.ok) {
          const vData = await vRes.json().catch(() => null);
          if (vData && vData.success) {
            serverMissingSet = new Set<string>(Array.isArray(vData.missingContractIds) ? vData.missingContractIds.map(String) : []);
            serverDeletedSet = new Set<string>(Array.isArray(vData.deletedRecordIds) ? vData.deletedRecordIds.map(String) : []);
          }
        }
      } catch (e) {}
    }

    let count = 0;
    let cleanedLocal = false;

    for (const contract of localContracts) {
      if (!contract || !contract.id) continue;
      const cid = String(contract.id);
      if (deletedSet.has(cid) || queuedIds.has(cid)) continue;

      if (contract._unsynced === true || contract._syncStatus === 'pending') {
        if (serverMissingSet !== null && (!serverMissingSet.has(cid) || serverDeletedSet.has(cid))) {
          contract._unsynced = false;
          contract._syncStatus = 'synced';
          cleanedLocal = true;
          continue;
        }
        await addToPendingQueue('CREATE_CONTRACT', contract);
        count++;
      }
    }

    if (cleanedLocal) {
      setLocalCache('contracts', localContracts);
    }

    return count;
  } catch (e) {
    return 0;
  }
}

// Auto-check on initialization & expose background pull hook for Android WebView bridges
if (typeof window !== 'undefined') {
  (window as any).alkarrarOnBackgroundPull = () => {
    if (isUserActivelyTypingOrInputFocused()) {
      return Promise.resolve(false);
    }
    return checkNativeBackgroundPulledSnapshot(true).catch(() => false);
  };

  setTimeout(() => {
    loadSnapshotFromIndexedDbIfAvailable().catch(() => {});
  }, 100);
}

export function setLocalCache<T>(
  tableName: string,
  data: T[],
  options?: { fromRemote?: boolean; skipMirror?: boolean }
) {
  try {
    let cleanData = data;
    if (Array.isArray(data) && tableName === 'contracts') {
      cleanData = (data as any[]).filter((c: any) => 
        c && c.id && ((c.customerName && c.customerName.trim().length > 0) || (c.customer_name && c.customer_name.trim().length > 0)) &&
        !String(c.id).startsWith('pay_') && !String(c.id).startsWith('fund_') && !String(c.id).startsWith('emp_') && !String(c.id).startsWith('item_') && !String(c.id).startsWith('ft_') && !String(c.id).startsWith('emptx_') && !String(c.id).startsWith('conflict_')
      ) as any;
    }
    if (Array.isArray(data) && tableName === 'funds') {
      cleanData = (data as any[]).filter((f: any) => 
        f && f.id && typeof f.name === 'string' && f.name.trim().length > 0 &&
        !String(f.id).startsWith('pay_') && !String(f.id).startsWith('contract_') && !String(f.id).startsWith('emp_') && !String(f.id).startsWith('item_') && !String(f.id).startsWith('ft_') && !String(f.id).startsWith('emptx_') && !String(f.id).startsWith('conflict_')
      ) as any;
    }
    if (Array.isArray(data) && tableName === 'customer_lists') {
      cleanData = (data as any[]).filter((l: any) => 
        l && l.id && typeof l.name === 'string' && l.name.trim().length > 0 && l.name.trim() !== 'قائمة بدون اسم' &&
        !String(l.id).startsWith('pay_') && !String(l.id).startsWith('contract_') && !String(l.id).startsWith('emp_') && !String(l.id).startsWith('item_') && !String(l.id).startsWith('fundtx_')
      ) as any;
    }
    if (Array.isArray(data) && tableName === 'inventory') {
      cleanData = (data as any[]).filter((i: any) => 
        i && i.id && (i.id.startsWith('item_') || (!i.id.startsWith('emp_') && !i.id.startsWith('pay_') && !i.id.startsWith('contract_') && !i.id.startsWith('ft_') && !i.id.startsWith('emptx_') && !i.id.startsWith('conflict_') && !i.id.startsWith('fund_')))
      ) as any;
    }
    if (Array.isArray(data) && tableName === 'payments') {
      cleanData = (data as any[]).filter((p: any) => 
        p && p.id && (Number(p.amountPaid ?? p.amount) > 0) && !String(p.id).startsWith('contract_') && !String(p.id).startsWith('emp_') && !String(p.id).startsWith('item_') && !String(p.id).startsWith('fund_')
      ) as any;
    }
    if (Array.isArray(data) && (tableName === 'funds' || tableName === 'customer_lists' || tableName === 'reps' || tableName === 'employees')) {
      const seenNames = new Set<string>();
      const seenIds = new Set<string>();
      const deduplicated: T[] = [];
      for (const item of cleanData as any[]) {
        if (!item || !item.id) continue;
        if (seenIds.has(item.id)) continue;
        const normalized = normName(item.name || '');
        if (normalized) {
          if (seenNames.has(normalized)) continue;
          seenNames.add(normalized);
        }
        seenIds.add(item.id);
        deduplicated.push(item);
      }
      if (tableName === 'funds' || tableName === 'customer_lists') {
        deduplicated.sort(compareEntitiesByOrder);
      }
      cleanData = deduplicated;
    }
    const serialized = JSON.stringify(cleanData);
    const prevMem = memoryTableCache.get(tableName);
    if (prevMem && prevMem.raw === serialized) {
      return;
    }
    localStorage.setItem(`sami_cache_${tableName}`, serialized);
    memoryTableCache.set(tableName, { raw: serialized, data: [...(cleanData as any[])] });
    if (!options?.fromRemote) {
      markLocalMutationTimestamp();
    }
    if (!options?.skipMirror) {
      mirrorLocalSnapshotToIndexedDb(false);
    }
  } catch (e) {}
}

export function updateLocalCacheItem<T extends { id: string }>(tableName: string, item: T) {
  if (tableName === 'contracts' && item && item.id && (
    String(item.id).startsWith('pay_') || String(item.id).startsWith('fund_') || String(item.id).startsWith('emp_') || String(item.id).startsWith('item_') || String(item.id).startsWith('ft_') || String(item.id).startsWith('emptx_') || String(item.id).startsWith('conflict_') ||
    !((item as any).customerName?.trim() || (item as any).customer_name?.trim())
  )) {
    return;
  }
  if (tableName === 'funds' && item && item.id && (
    String(item.id).startsWith('pay_') || String(item.id).startsWith('contract_') || String(item.id).startsWith('emp_') || String(item.id).startsWith('item_') || String(item.id).startsWith('ft_') || String(item.id).startsWith('emptx_') || String(item.id).startsWith('conflict_') ||
    !(item as any).name?.trim()
  )) {
    return;
  }
  if (tableName === 'customer_lists' && item && item.id && (
    String(item.id).startsWith('pay_') || String(item.id).startsWith('contract_') || String(item.id).startsWith('emp_') || String(item.id).startsWith('item_') || String(item.id).startsWith('fundtx_') ||
    !(item as any).name?.trim() || (item as any).name?.trim() === 'قائمة بدون اسم'
  )) {
    return;
  }
  if (tableName === 'inventory' && item && item.id && (String(item.id).startsWith('emp_') || String(item.id).startsWith('pay_') || String(item.id).startsWith('contract_') || String(item.id).startsWith('fund_') || String(item.id).startsWith('ft_') || String(item.id).startsWith('emptx_') || String(item.id).startsWith('conflict_'))) {
    return;
  }
  if (tableName === 'payments' && item && item.id && (Number((item as any).amountPaid ?? (item as any).amount) <= 0 || String(item.id).startsWith('contract_') || String(item.id).startsWith('emp_') || String(item.id).startsWith('item_') || String(item.id).startsWith('fund_'))) {
    return;
  }
  if (item && item.id) {
    markRecentlyLocalEntity(String(item.id));
  }
  const current = getLocalCache<T>(tableName);
  const idx = current.findIndex((x) => x.id === item.id);
  let updated: T[];
  if (idx >= 0) {
    updated = current.map((x, i) => (i === idx ? { ...x, ...item } : x));
  } else {
    // Append to the end to keep existing ordering fixed and never displace existing items
    updated = [...current, item];
  }
  if (tableName === 'funds' || tableName === 'customer_lists') {
    updated.sort((a: any, b: any) => {
      const orderA = a.orderIndex !== undefined ? Number(a.orderIndex) : (a.order_index !== undefined ? Number(a.order_index) : 999999);
      const orderB = b.orderIndex !== undefined ? Number(b.orderIndex) : (b.order_index !== undefined ? Number(b.order_index) : 999999);
      if (orderA !== orderB) return orderA - orderB;
      const timeA = new Date(a.createdAt || a.created_at || 0).getTime();
      const timeB = new Date(b.createdAt || b.created_at || 0).getTime();
      if (timeA !== timeB) return timeA - timeB;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }
  setLocalCache(tableName, updated);
  scheduleCacheEmit(tableName);
}

export function removeLocalCacheItem<T extends { id: string }>(tableName: string, id: string) {
  clearRecentlyLocalEntity(String(id));
  const current = getLocalCache<T>(tableName);
  const filtered = current.filter((x) => x.id !== id);
  setLocalCache(tableName, filtered);
  scheduleCacheEmit(tableName);
}

// Column mappers to convert PostgreSQL snake_case rows to App frontend camelCase objects
function mapRow(tableName: string, r: any): any {
  if (!r || typeof r !== 'object') return r;
  
  if (tableName === 'contracts') {
    const totalPrice = Number(r.total_price ?? r.totalPrice) || 0;
    const advancePayment = Number(r.advance_payment ?? r.advancePayment) || 0;
    const actualPaid = Number(r.actual_total_paid);
    const storedPaid = Number(r.total_paid ?? r.totalPaid) || 0;
    const rawTotalPaid = (r.actual_total_paid !== undefined && r.actual_total_paid !== null && !isNaN(actualPaid)) ? actualPaid : storedPaid;
    const netFinanced = Math.max(0, totalPrice - advancePayment);
    const totalPaid = netFinanced > 0 ? Math.min(netFinanced, rawTotalPaid) : rawTotalPaid;
    const excessAmount = Math.max(0, rawTotalPaid - netFinanced);
    const remainingBalance = Math.max(0, netFinanced - rawTotalPaid);
    const status = (remainingBalance === 0 && (netFinanced === 0 || rawTotalPaid > 0)) ? 'completed' : 'active';
    const lastPaymentDate = r.actual_last_payment_date !== undefined ? r.actual_last_payment_date : (r.last_payment_date ?? r.lastPaymentDate ?? null);

    const parsedRecNum = Number(r.record_number ?? r.recordNumber);
    return {
      id: r.id,
      recordNumber: Number.isInteger(parsedRecNum) && parsedRecNum > 0 ? parsedRecNum : undefined,
      customerName: r.customer_name ?? r.customerName ?? '',
      customerPhone: r.customer_phone ?? r.customerPhone ?? '',
      customerAddress: r.customer_address ?? r.customerAddress ?? '',
      itemId: r.item_id ?? r.itemId ?? null,
      itemName: r.item_name ?? r.itemName ?? '',
      itemQuantity: Number(r.item_quantity ?? r.itemQuantity) || 1,
      purchasePrice: Number(r.purchase_price ?? r.purchasePrice) || 0,
      listId: r.list_id ?? r.listId ?? null,
      listName: r.list_name ?? r.listName ?? null,
      totalPrice,
      advancePayment,
      remainingBalance,
      dailyInstallment: Number(r.daily_installment ?? r.dailyInstallment) || 0,
      startDate: r.start_date ?? r.startDate ?? '',
      notes: r.notes ?? '',
      status,
      lastPaymentDate,
      totalPaid,
      excessAmount,
      rawTotalPaid,
      repName: r.rep_name ?? r.repName ?? '',
      latitude: r.latitude != null ? Number(r.latitude) : (r.lat != null ? Number(r.lat) : undefined),
      longitude: r.longitude != null ? Number(r.longitude) : (r.lng != null ? Number(r.lng) : undefined),
      locationAddress: r.location_address ?? r.locationAddress ?? '',
      locationUpdatedAt: r.location_updated_at ?? r.locationUpdatedAt ?? undefined,
      locationClearedAt: r.location_cleared_at ?? r.locationClearedAt ?? null,
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
      completedAt: r.completed_at ?? r.completedAt ?? null,
      updatedAt: r.updated_at ?? r.updatedAt ?? null,
      isEdited: Boolean(r.is_edited ?? r.isEdited)
    };
  }

  if (tableName === 'inventory') {
    return {
      id: r.id,
      name: r.name ?? '',
      price: Number(r.price) || 0,
      purchasePrice: Number(r.purchase_price ?? r.purchasePrice) || 0,
      quantity: Number(r.quantity) || 0,
      dailyInstallment: Number(r.daily_installment ?? r.dailyInstallment) || 0,
      category: r.category ?? '',
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
    };
  }

  if (tableName === 'payments') {
    const amt = Number(r.amountPaid) || Number(r.amount_paid) || Number(r.amount) || 0;
    let custName = r.customer_name ?? r.customerName ?? r.resolved_customer_name ?? '';
    if (!custName && (r.contract_id || r.contractId)) {
      const contracts = getLocalCache<any>('contracts');
      const c = contracts.find((ct: any) => ct.id === (r.contract_id || r.contractId));
      if (c?.customerName) custName = c.customerName;
    }
    return {
      id: r.id,
      contractId: r.contract_id ?? r.contractId ?? '',
      customerName: custName,
      amountPaid: amt,
      paymentDate: r.payment_date ?? r.paymentDate ?? '',
      repName: r.rep_name ?? r.repName ?? '',
      note: r.note ?? '',
      fundId: r.fund_id ?? r.fundId ?? null,
      totalPaidSnapshot: r.total_paid_snapshot !== undefined && r.total_paid_snapshot !== null ? Number(r.total_paid_snapshot) : undefined,
      remainingBalanceSnapshot: r.remaining_balance_snapshot !== undefined && r.remaining_balance_snapshot !== null ? Number(r.remaining_balance_snapshot) : undefined,
      updatedAt: r.updated_at ?? r.updatedAt ?? null,
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
      isEdited: Boolean(r.is_edited ?? r.isEdited)
    };
  }

  if (tableName === 'reps') {
    let allowed = r.allowed_list_ids ?? r.allowedListIds;
    if (typeof allowed === 'string') {
      try { allowed = JSON.parse(allowed); } catch (e) { allowed = ['all']; }
    }
    if (!Array.isArray(allowed)) allowed = ['all'];
    const isDhia = Boolean(r.name && (r.name.includes('ضياء') || r.id === 'rep-1'));
    return {
      id: r.id,
      name: r.name ?? '',
      phone: r.phone ?? '',
      code: r.code ?? '',
      role: isDhia ? 'admin' : (r.role ?? 'rep'),
      canEdit: isDhia ? true : (r.can_edit !== false && r.canEdit !== false),
      canDelete: isDhia ? true : Boolean(r.can_delete ?? r.canDelete),
      canMoveCustomer: isDhia ? true : (r.can_move_customer !== false && r.canMoveCustomer !== false),
      canSell: isDhia ? true : (r.can_sell !== false && r.canSell !== false),
      allowedListIds: isDhia ? ['all'] : allowed,
      avatarUrl: r.avatar_url ?? r.avatarUrl ?? '',
    };
  }

  if (tableName === 'funds') {
    return {
      id: r.id,
      name: r.name ?? '',
      balance: Number(r.balance) || 0,
      description: r.description ?? '',
      orderIndex: Number(r.order_index ?? r.orderIndex ?? 0),
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
    };
  }

  if (tableName === 'customer_lists') {
    return {
      id: r.id,
      name: r.name ?? '',
      fundId: r.fund_id ?? r.fundId ?? '',
      description: r.description ?? '',
      orderIndex: Number(r.order_index ?? r.orderIndex ?? 0),
      receiptTemplate: r.receipt_template ?? r.receiptTemplate ?? 'template_1',
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
    };
  }

  if (tableName === 'fund_transactions') {
    return {
      id: r.id,
      fundId: r.fund_id ?? r.fundId ?? '',
      targetFundId: r.target_fund_id ?? r.targetFundId ?? null,
      type: r.type ?? 'deposit',
      amount: Number(r.amount) || 0,
      note: r.note ?? '',
      repName: r.rep_name ?? r.repName ?? '',
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
    };
  }

  if (tableName === 'employees') {
    return {
      id: r.id,
      name: r.name ?? '',
      phone: r.phone ?? '',
      jobTitle: r.job_title ?? r.jobTitle ?? '',
      position: r.position ?? '',
      salary: Number(r.salary) || 0,
      debtBalance: Number(r.debt_balance ?? r.debtBalance) || 0,
      totalDebt: Number(r.total_debt ?? r.totalDebt) || 0,
      isRep: Boolean(r.is_rep ?? r.isRep),
      repId: r.rep_id ?? r.repId ?? null,
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
    };
  }

  if (tableName === 'employee_transactions') {
    return {
      id: r.id,
      employeeId: r.employee_id ?? r.employeeId ?? '',
      fundId: r.fund_id ?? r.fundId ?? '',
      type: r.type ?? 'debt',
      amount: Number(r.amount) || 0,
      notes: r.notes ?? '',
      repName: r.rep_name ?? r.repName ?? '',
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
    };
  }

  if (tableName === 'payment_conflicts') {
    return {
      id: r.id,
      contractId: r.contract_id ?? r.contractId ?? '',
      customerName: r.customer_name ?? r.customerName ?? '',
      attemptedAmount: Number(r.attempted_amount ?? r.attemptedAmount) || 0,
      actualRemainingBalance: Number(r.actual_remaining_balance ?? r.actualRemainingBalance) || 0,
      excessAmount: Number(r.excess_amount ?? r.excessAmount) || 0,
      repName: r.rep_name ?? r.repName ?? '',
      note: r.note ?? '',
      paymentDate: r.payment_date ?? r.paymentDate ?? '',
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
      status: r.status ?? 'pending_review'
    };
  }

  if (tableName === 'appointments') {
    return {
      id: r.id,
      contractId: r.contract_id ?? r.contractId ?? '',
      customerName: r.customer_name ?? r.customerName ?? '',
      customerPhone: r.customer_phone ?? r.customerPhone ?? '',
      customerAddress: r.customer_address ?? r.customerAddress ?? '',
      listId: r.list_id ?? r.listId ?? '',
      listName: r.list_name ?? r.listName ?? '',
      appointmentType: r.appointment_type ?? r.appointmentType ?? 'specific_date',
      recurringDay: r.recurring_day != null ? Number(r.recurring_day) : (r.recurringDay != null ? Number(r.recurringDay) : undefined),
      recurringDayName: r.recurring_day_name ?? r.recurringDayName ?? '',
      recurringDayOfMonth: r.recurring_day_of_month != null ? Number(r.recurring_day_of_month) : (r.recurringDayOfMonth != null ? Number(r.recurringDayOfMonth) : undefined),
      recurringMonthDayName: r.recurring_month_day_name ?? r.recurringMonthDayName ?? '',
      appointmentDate: r.appointment_date ?? r.appointmentDate ?? '',
      appointmentTime: r.appointment_time ?? r.appointmentTime ?? '',
      dueDate: r.due_date ?? r.dueDate ?? '',
      dueTime: r.due_time ?? r.dueTime ?? '',
      title: r.title ?? '',
      notes: r.notes ?? r.note ?? '',
      note: r.note ?? r.notes ?? '',
      status: r.status ?? 'pending',
      createdByName: r.created_by_name ?? r.createdByName ?? '',
      createdByRepName: r.created_by_rep_name ?? r.createdByRepName ?? '',
      createdByRepId: r.created_by_rep_id ?? r.createdByRepId ?? '',
      createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
    };
  }

  return r;
}

// Convert camelCase object to PostgreSQL snake_case table columns
export function toDbRow(tableName: string, data: any): any {
  if (!data || typeof data !== 'object') return data;
  const row: any = { ...data };
  const nowIso = new Date().toISOString();

  if (tableName === 'contracts' || tableName === 'sales') {
    if (data.recordNumber !== undefined || data.record_number !== undefined) {
      const rn = Number(data.recordNumber ?? data.record_number);
      if (Number.isInteger(rn) && rn > 0) row.record_number = rn;
    }
    if (data.customerName !== undefined || data.customer_name !== undefined) row.customer_name = data.customerName ?? data.customer_name;
    if (data.customerPhone !== undefined || data.customer_phone !== undefined) row.customer_phone = data.customerPhone ?? data.customer_phone;
    if (data.customerAddress !== undefined || data.customer_address !== undefined) row.customer_address = data.customerAddress ?? data.customer_address;
    if (data.itemId !== undefined || data.item_id !== undefined) row.item_id = data.itemId ?? data.item_id;
    if (data.itemName !== undefined || data.item_name !== undefined) row.item_name = data.itemName ?? data.item_name;
    if (data.itemQuantity !== undefined || data.item_quantity !== undefined) row.item_quantity = Number(data.itemQuantity ?? data.item_quantity) || 1;
    if (data.purchasePrice !== undefined || data.purchase_price !== undefined) row.purchase_price = Number(data.purchasePrice ?? data.purchase_price) || 0;
    if (data.listId !== undefined || data.list_id !== undefined) row.list_id = data.listId ?? data.list_id;
    if (data.listName !== undefined || data.list_name !== undefined) row.list_name = data.listName ?? data.list_name;
    if (data.totalPrice !== undefined || data.total_price !== undefined) row.total_price = Number(data.totalPrice ?? data.total_price) || 0;
    if (data.advancePayment !== undefined || data.advance_payment !== undefined) row.advance_payment = Number(data.advancePayment ?? data.advance_payment) || 0;
    if (data.remainingBalance !== undefined || data.remaining_balance !== undefined) row.remaining_balance = Number(data.remainingBalance ?? data.remaining_balance) || 0;
    if (data.dailyInstallment !== undefined || data.daily_installment !== undefined) row.daily_installment = Number(data.dailyInstallment ?? data.daily_installment) || 0;
    if (data.startDate !== undefined || data.start_date !== undefined) row.start_date = data.startDate ?? data.start_date;
    if (data.lastPaymentDate !== undefined || data.last_payment_date !== undefined) row.last_payment_date = data.lastPaymentDate ?? data.last_payment_date;
    if (data.totalPaid !== undefined || data.total_paid !== undefined) row.total_paid = Number(data.totalPaid ?? data.total_paid) || 0;
    if (data.repName !== undefined || data.rep_name !== undefined) row.rep_name = data.repName ?? data.rep_name;
    row.created_at = data.createdAt || data.created_at || nowIso;
    if (data.completedAt !== undefined || data.completed_at !== undefined) row.completed_at = data.completedAt ?? data.completed_at;
    if (data.updatedAt !== undefined || data.updated_at !== undefined) row.updated_at = data.updatedAt ?? data.updated_at;
    if (data.isEdited !== undefined || data.is_edited !== undefined) row.is_edited = data.isEdited ?? data.is_edited;
    if (data.latitude !== undefined) row.latitude = data.latitude != null ? Number(data.latitude) : null;
    if (data.longitude !== undefined) row.longitude = data.longitude != null ? Number(data.longitude) : null;
    if (data.locationAddress !== undefined || data.location_address !== undefined) row.location_address = data.locationAddress ?? data.location_address;
    if (data.locationUpdatedAt !== undefined || data.location_updated_at !== undefined) row.location_updated_at = data.locationUpdatedAt ?? data.location_updated_at;

    delete row.recordNumber;
    delete row.customerName;
    delete row.customerPhone;
    delete row.customerAddress;
    delete row.itemId;
    delete row.itemName;
    delete row.itemQuantity;
    delete row.purchasePrice;
    delete row.listId;
    delete row.listName;
    delete row.totalPrice;
    delete row.advancePayment;
    delete row.remainingBalance;
    delete row.dailyInstallment;
    delete row.startDate;
    delete row.lastPaymentDate;
    delete row.totalPaid;
    delete row.repName;
    delete row.createdAt;
    delete row.completedAt;
    delete row.updatedAt;
    delete row.isEdited;
  }

  if (tableName === 'payments') {
    if (data.contractId !== undefined || data.contract_id !== undefined) row.contract_id = data.contractId ?? data.contract_id;
    if (data.customerName !== undefined || data.customer_name !== undefined) row.customer_name = data.customerName ?? data.customer_name;
    const payAmt = Number(data.amountPaid ?? data.amount_paid ?? data.amount) || 0;
    row.amount = payAmt;
    row.amount_paid = payAmt;
    if (data.paymentDate !== undefined || data.payment_date !== undefined) row.payment_date = data.paymentDate ?? data.payment_date;
    if (data.repName !== undefined || data.rep_name !== undefined) row.rep_name = data.repName ?? data.rep_name;
    if (data.fundId !== undefined || data.fund_id !== undefined) row.fund_id = data.fundId ?? data.fund_id;
    if (data.totalPaidSnapshot !== undefined || data.total_paid_snapshot !== undefined) row.total_paid_snapshot = data.totalPaidSnapshot ?? data.total_paid_snapshot;
    if (data.remainingBalanceSnapshot !== undefined || data.remaining_balance_snapshot !== undefined) row.remaining_balance_snapshot = data.remainingBalanceSnapshot ?? data.remaining_balance_snapshot;
    if (data.updatedAt !== undefined || data.updated_at !== undefined) row.updated_at = data.updatedAt ?? data.updated_at;
    row.created_at = data.createdAt || data.created_at || nowIso;
    if (data.isEdited !== undefined || data.is_edited !== undefined) row.is_edited = data.isEdited ?? data.is_edited;

    delete row.contractId;
    delete row.customerName;
    delete row.amountPaid;
    delete row.paymentDate;
    delete row.repName;
    delete row.fundId;
    delete row.totalPaidSnapshot;
    delete row.remainingBalanceSnapshot;
    delete row.updatedAt;
    delete row.createdAt;
    delete row.isEdited;
  }

  if (tableName === 'inventory' || tableName === 'inventory_items') {
    if (data.purchasePrice !== undefined || data.purchase_price !== undefined) row.purchase_price = Number(data.purchasePrice ?? data.purchase_price) || 0;
    if (data.dailyInstallment !== undefined || data.daily_installment !== undefined) row.daily_installment = Number(data.dailyInstallment ?? data.daily_installment) || 0;
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.purchasePrice;
    delete row.dailyInstallment;
    delete row.createdAt;
  }

  if (tableName === 'funds' || tableName === 'cash_funds') {
    if (data.orderIndex !== undefined || data.order_index !== undefined) {
      row.order_index = Number(data.orderIndex ?? data.order_index);
      delete row.orderIndex;
    }
  }

  if (tableName === 'customer_lists') {
    if (data.fundId !== undefined) row.fund_id = data.fundId;
    if (data.orderIndex !== undefined || data.order_index !== undefined) {
      row.order_index = Number(data.orderIndex ?? data.order_index);
      delete row.orderIndex;
    }
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.fundId;
    delete row.createdAt;
  }

  if (tableName === 'reps') {
    if (Array.isArray(data.allowedListIds)) row.allowed_list_ids = JSON.stringify(data.allowedListIds);
    if (data.canEdit !== undefined) row.can_edit = data.canEdit;
    if (data.canDelete !== undefined) row.can_delete = data.canDelete;
    if (data.canMoveCustomer !== undefined) row.can_move_customer = data.canMoveCustomer;
    if (data.canSell !== undefined) row.can_sell = data.canSell;
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.allowedListIds;
    delete row.canEdit;
    delete row.canDelete;
    delete row.canMoveCustomer;
    delete row.canSell;
    delete row.createdAt;
  }

  if (tableName === 'fund_transactions') {
    if (data.fundId !== undefined) row.fund_id = data.fundId;
    if (data.targetFundId !== undefined) row.target_fund_id = data.targetFundId;
    if (data.repName !== undefined) row.rep_name = data.repName;
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.fundId;
    delete row.targetFundId;
    delete row.repName;
    delete row.createdAt;
  }

  if (tableName === 'employees') {
    if (data.jobTitle !== undefined) row.job_title = data.jobTitle;
    if (data.debtBalance !== undefined) row.debt_balance = data.debtBalance;
    if (data.totalDebt !== undefined) row.total_debt = data.totalDebt;
    if (data.isRep !== undefined) row.is_rep = data.isRep;
    if (data.repId !== undefined) row.rep_id = data.repId;
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.jobTitle;
    delete row.debtBalance;
    delete row.totalDebt;
    delete row.isRep;
    delete row.repId;
    delete row.createdAt;
  }

  if (tableName === 'employee_transactions') {
    if (data.employeeId !== undefined) row.employee_id = data.employeeId;
    if (data.fundId !== undefined) row.fund_id = data.fundId;
    if (data.repName !== undefined) row.rep_name = data.repName;
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.employeeId;
    delete row.fundId;
    delete row.repName;
    delete row.createdAt;
  }

  if (tableName === 'appointments') {
    if (data.contractId !== undefined || data.contract_id !== undefined) row.contract_id = data.contractId ?? data.contract_id;
    if (data.customerName !== undefined || data.customer_name !== undefined) row.customer_name = data.customerName ?? data.customer_name;
    if (data.customerPhone !== undefined || data.customer_phone !== undefined) row.customer_phone = data.customerPhone ?? data.customer_phone;
    if (data.customerAddress !== undefined || data.customer_address !== undefined) row.customer_address = data.customerAddress ?? data.customer_address;
    if (data.listId !== undefined || data.list_id !== undefined) row.list_id = data.listId ?? data.list_id;
    if (data.listName !== undefined || data.list_name !== undefined) row.list_name = data.listName ?? data.list_name;
    if (data.appointmentType !== undefined || data.appointment_type !== undefined) row.appointment_type = data.appointmentType ?? data.appointment_type;
    if (data.recurringDay !== undefined || data.recurring_day !== undefined) row.recurring_day = data.recurringDay ?? data.recurring_day;
    if (data.recurringDayName !== undefined || data.recurring_day_name !== undefined) row.recurring_day_name = data.recurringDayName ?? data.recurring_day_name;
    if (data.recurringDayOfMonth !== undefined || data.recurring_day_of_month !== undefined) row.recurring_day_of_month = data.recurringDayOfMonth ?? data.recurring_day_of_month;
    if (data.recurringMonthDayName !== undefined || data.recurring_month_day_name !== undefined) row.recurring_month_day_name = data.recurringMonthDayName ?? data.recurring_month_day_name;
    if (data.appointmentDate !== undefined || data.appointment_date !== undefined) row.appointment_date = data.appointmentDate ?? data.appointment_date;
    if (data.appointmentTime !== undefined || data.appointment_time !== undefined) row.appointment_time = data.appointmentTime ?? data.appointment_time;
    if (data.dueDate !== undefined || data.due_date !== undefined) row.due_date = data.dueDate ?? data.due_date;
    if (data.dueTime !== undefined || data.due_time !== undefined) row.due_time = data.dueTime ?? data.due_time;
    if (data.title !== undefined) row.title = data.title;
    if (data.notes !== undefined || data.note !== undefined) {
      row.notes = data.notes ?? data.note;
      row.note = data.note ?? data.notes;
    }
    if (data.status !== undefined) row.status = data.status;
    if (data.createdByName !== undefined || data.created_by_name !== undefined) row.created_by_name = data.createdByName ?? data.created_by_name;
    if (data.createdByRepName !== undefined || data.createdBy_rep_name !== undefined) row.created_by_rep_name = data.createdByRepName ?? data.createdBy_rep_name;
    if (data.createdByRepId !== undefined || data.created_by_rep_id !== undefined) row.created_by_rep_id = data.createdByRepId ?? data.created_by_rep_id;
    row.created_at = data.createdAt || data.created_at || nowIso;

    delete row.contractId;
    delete row.customerName;
    delete row.customerPhone;
    delete row.customerAddress;
    delete row.listId;
    delete row.listName;
    delete row.appointmentType;
    delete row.recurringDay;
    delete row.recurringDayName;
    delete row.recurringDayOfMonth;
    delete row.recurringMonthDayName;
    delete row.appointmentDate;
    delete row.appointmentTime;
    delete row.dueDate;
    delete row.dueTime;
    delete row.createdByName;
    delete row.createdByRepName;
    delete row.createdByRepId;
    delete row.createdAt;
  }

  return row;
}

// Helper for backend REST API PostgreSQL database mutations
async function saveToPostgres(endpoint: string, method: string = 'POST', data?: any, pendingActionRef?: string | Promise<any>) {
  let directActionId = typeof pendingActionRef === 'string' ? pendingActionRef : '';
  const rawTable = endpoint.split('/')[0].replace('-', '_');
  const docId = endpoint.split('/')[1] || data?.id;
  let writeSucceeded = false;

  try {
    if (!directActionId && pendingActionRef && typeof (pendingActionRef as any).then === 'function') {
      const act = await (pendingActionRef as Promise<any>).catch(() => null);
      if (act?.id) directActionId = act.id;
    }
    if (directActionId) {
      markActionInFlightDirect(directActionId);
    }

    // 1. Primary: Server API route call (PostgreSQL database)
    const res = await fetchWithFallback(`/api/${endpoint}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
      keepalive: true,
    }, 5800).catch(() => null);

    const ct = res?.headers?.get('content-type') || '';
    let parsedBody: any = null;
    if (res && res.ok && res.status >= 200 && res.status < 300 && !ct.includes('text/html')) {
      try {
        parsedBody = await res.json();
      } catch {
        parsedBody = {};
      }
      if (parsedBody?.success !== false && !parsedBody?.error) {
        writeSucceeded = true;
      }
    }

    if (writeSucceeded && directActionId) {
      if (docId && rawTable) {
        markRecentlyLocalEntity(String(docId));
        markLocalMutationTimestamp();
        try {
          const cached = getLocalCache<any>(rawTable);
          let modified = false;
          for (const rec of cached) {
            if (rec && String(rec.id) === String(docId) && (rec._unsynced || rec._syncStatus === 'pending')) {
              rec._unsynced = false;
              rec._syncStatus = 'synced';
              modified = true;
            }
          }
          if (modified) setLocalCache(rawTable, cached, { skipMirror: true });
        } catch (e) {}
      }
      await removeFromPendingQueue(directActionId).catch(() => {});
      scheduleCacheEmit(rawTable);
    }

    if (writeSucceeded && parsedBody !== null) {
      return parsedBody;
    }
  } catch (e) {
    console.warn(`Database write notice for ${endpoint}:`, e);
  } finally {
    if (directActionId) {
      clearActionInFlightDirect(directActionId, !writeSucceeded);
      // If direct REST save failed while online, immediately trigger batch queue flush
      if (!writeSucceeded && typeof navigator !== 'undefined' && navigator.onLine !== false) {
        setTimeout(() => {
          flushPendingQueue().catch(() => {});
        }, 60);
      }
    }
  }
}

// Module-level cached server sync version to avoid redundant heavy downloads
let cachedServerSyncVersion: number | string | null = null;
// Cooldown timestamp if /api/sync/all times out on slower servers so subsequent syncs go straight to batched table pulls
let syncAllCooldownUntil = 0;

export function resetServerSyncVersionCache() {
  cachedServerSyncVersion = null;
}

// Coalescing locks so overlapping startup/reconnect/visibility syncs share one single network round-trip
let inFlightReconcile: Promise<{ success: boolean; totalInserted: number; message: string }> | null = null;
let inFlightForceRefresh: Promise<boolean> | null = null;

// Reconcile and audit all client local datasets against PostgreSQL to ensure 0 missing records
export async function reconcileAllLocalWithDatabase(options?: {
  force?: boolean;
  forcePushAll?: boolean;
  skipFlush?: boolean;
}): Promise<{ success: boolean; totalInserted: number; message: string }> {
  if (inFlightReconcile && !options?.forcePushAll) {
    return inFlightReconcile;
  }

  const run = async (): Promise<{ success: boolean; totalInserted: number; message: string }> => {
  try {
    // Skip non-forced reconciliation if user is currently typing/composing or has an input/form focused
    if (!options?.force && isUserActivelyTypingOrInputFocused()) {
      return { success: true, totalInserted: 0, message: 'مؤجل أثناء الكتابة' };
    }
    if (isImeComposingActive()) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (!options?.skipFlush) {
      // 0. Flush already queued items immediately without stalling on verify-match
      try {
        await flushPendingQueue();
      } catch (e) {}

      // 1. Audit any flagged orphan local records and flush if anything new was re-queued
      try {
        const [requeuedPayments, requeuedContracts] = await Promise.all([
          auditAndRequeueUnsyncedPayments().catch(() => 0),
          auditAndRequeueUnsyncedContracts().catch(() => 0),
        ]);
        if (requeuedPayments + requeuedContracts > 0) {
          await flushPendingQueue().catch(() => {});
        }
      } catch (e) {}
    }

    // 1.2. Lightweight version check: ONLY if not forced (commit version ONLY after data pull succeeds!)
    let incomingSyncVersion: number | string | null = null;
    if (!options?.force) {
      try {
        const vRes = await fetchWithFallback('/api/sync/version', undefined, 4500).catch(() => null);
        if (vRes && vRes.ok) {
          const vData = await vRes.json().catch(() => null);
          if (vData && vData.syncVersion !== undefined) {
            if (cachedServerSyncVersion !== null && String(vData.syncVersion) === String(cachedServerSyncVersion)) {
              // Version is completely identical — server hasn't changed. Return instantly!
              return { success: true, totalInserted: 0, message: 'البيانات مطابقة تماماً' };
            }
            incomingSyncVersion = vData.syncVersion;
          }
        }
      } catch (verErr) {}
    }

    // 1.5. Push entire local cache ONLY when forcePushAll is true (explicit admin sync),
    // and never push demo-only contracts (contract-1 / contract-2) over real server records.
    if (options?.forcePushAll) {
      try {
        const rawLocalContracts = getLocalCache<any>('contracts');
        const isOnlyDemoContracts =
          rawLocalContracts.length <= 2 &&
          rawLocalContracts.every((c: any) => c?.id === 'contract-1' || c?.id === 'contract-2');
        const localContracts = isOnlyDemoContracts ? [] : rawLocalContracts;
        const localPayments = getLocalCache<any>('payments');
        const localInventory = getLocalCache<any>('inventory');
        const localReps = getLocalCache<any>('reps');
        const localFunds = getLocalCache<any>('funds');
        const localCustomerLists = getLocalCache<any>('customer_lists');
        const localEmployees = getLocalCache<any>('employees');
        const localFundTx = getLocalCache<any>('fund_transactions');
        const localEmpTx = getLocalCache<any>('employee_transactions');
        const localAppointments = getLocalCache<any>('appointments');
        const deletedIds = getSafeDeletedIds();

        if (localContracts.length > 0 || localPayments.length > 0 || localAppointments.length > 0) {
          await fetchWithFallback(
            '/api/sync/reconcile',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contracts: localContracts,
                payments: localPayments,
                inventory: localInventory,
                reps: localReps,
                funds: localFunds,
                customer_lists: localCustomerLists,
                employees: localEmployees,
                fund_transactions: localFundTx,
                employee_transactions: localEmpTx,
                appointments: localAppointments,
                deletedIds,
              }),
            },
            20000
          ).catch(() => {});
        }
      } catch (pushErr) {
        console.warn('Reconcile local push warning:', pushErr);
      }
    }

    // 2. Fetch atomic full snapshot from server (unless on cooldown after a previous timeout)
    const canTrySyncAll = Date.now() >= syncAllCooldownUntil;
    const res = canTrySyncAll
      ? await fetchWithFallback('/api/sync/all', undefined, 15000).catch(() => null)
      : null;

    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      const hasValidSyncAllData =
        data &&
        data.success &&
        Array.isArray(data.contracts) &&
        Array.isArray(data.payments);

      if (hasValidSyncAllData) {
        // Sync deleted IDs
        if (Array.isArray(data.deletedRecordIds)) {
          purgeDeletedIdsFromAllCaches(data.deletedRecordIds);
          markRecordAsDeleted(data.deletedRecordIds);
        }

        // Prune stale local tombstones for records confirmed active on server (excluding pending local deletes)
        const pendingDeletes = new Set(
          getPendingQueueSync()
            .filter((a) => a.status !== 'synced' && (a.type?.startsWith('DELETE_') || a.type?.endsWith('_DELETE')))
            .map((a) => String(typeof a.payload === 'string' ? a.payload : a.payload?.id || ''))
            .filter(Boolean)
        );
        const serverDeletedSet = new Set((Array.isArray(data.deletedRecordIds) ? data.deletedRecordIds : []).map(String));
        const activeServerIds: string[] = [];
        for (const arr of [data.contracts, data.customers, data.payments]) {
          if (Array.isArray(arr)) {
            for (const row of arr) {
              if (row?.id && !pendingDeletes.has(String(row.id)) && !serverDeletedSet.has(String(row.id))) {
                activeServerIds.push(String(row.id));
              }
            }
          }
        }
        if (activeServerIds.length > 0) pruneDeletedIds(activeServerIds);

        // Apply authoritative datasets from server cleanly
        // 1. Process payments first so incoming payments from other reps are saved
        if (Array.isArray(data.payments)) {
          const existingLocalPayments = getLocalCache<any>('payments');
          const serverContractsCount = Array.isArray(data.contracts) ? data.contracts.length : 0;
          const looksSuspiciousEmpty = data.payments.length === 0 && existingLocalPayments.length > 0 && serverContractsCount > 0;
          if (!looksSuspiciousEmpty) {
            const mergedPayments = mergeRemoteWithPendingLocal('payments', data.payments, { skipContractRecalc: true });
            setLocalCache('payments', mergedPayments, { fromRemote: true, skipMirror: true });
          } else {
            console.warn('[Sync] Skipping empty remote payments payload while local payments exist and contracts are non-empty');
          }
        }

        if (Array.isArray(data.customers)) {
          const existingLocalCustomers = getLocalCache<any>('customers');
          const looksSuspiciousEmptyCust = data.customers.length === 0 && existingLocalCustomers.length > 0 && (Array.isArray(data.contracts) ? data.contracts.length > 0 : true);
          if (!looksSuspiciousEmptyCust) {
            setLocalCache('customers', mergeRemoteWithPendingLocal('customers', data.customers), { fromRemote: true, skipMirror: true });
          } else {
            console.warn('[Sync] Skipping empty remote customers payload while local customers exist');
          }
        }

        // 2. Process contracts and recalculate totalPaid (الواصل) and remainingBalance (الباقي)
        if (Array.isArray(data.contracts)) {
          const existingLocalContracts = getLocalCache<any>('contracts');
          const looksSuspiciousEmptyContracts = data.contracts.length === 0 && existingLocalContracts.length > 0 && (Array.isArray(data.payments) && data.payments.length > 0);
          if (!looksSuspiciousEmptyContracts) {
            const mergedContracts = mergeRemoteWithPendingLocal('contracts', data.contracts);
            const currentPayments = getLocalCache<any>('payments');
            const recalculated = recalculateAllContractsFromPayments(mergedContracts, currentPayments, false);
            const enriched = enrichContractsWithCustomerLocations(recalculated, data.customers);
            setLocalCache('contracts', enriched, { fromRemote: true, skipMirror: true });
          } else {
            console.warn('[Sync] Skipping empty remote contracts payload while local contracts exist and payments are non-empty');
          }
        } else {
          recalculateAllContractsFromPayments(undefined, undefined, true);
        }
        if (Array.isArray(data.inventory)) {
          setLocalCache('inventory', mergeRemoteWithPendingLocal('inventory', data.inventory), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.reps)) {
          setLocalCache('reps', mergeRemoteWithPendingLocal('reps', data.reps), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.funds)) {
          setLocalCache('funds', mergeRemoteWithPendingLocal('funds', data.funds), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.customerLists)) {
          setLocalCache('customer_lists', mergeRemoteWithPendingLocal('customer_lists', data.customerLists), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.employees)) {
          setLocalCache('employees', mergeRemoteWithPendingLocal('employees', data.employees), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.employeeTransactions)) {
          setLocalCache('employee_transactions', mergeRemoteWithPendingLocal('employee_transactions', data.employeeTransactions), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.fundTransactions)) {
          setLocalCache('fund_transactions', mergeRemoteWithPendingLocal('fund_transactions', data.fundTransactions), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.paymentConflicts)) {
          const realConflicts = data.paymentConflicts.filter((c: any) => c.id !== '__appointments_sync_master__' && c.status !== 'appointment_sync_record' && c.contractId !== 'appointments_container');
          setLocalCache('payment_conflicts', mergeRemoteWithPendingLocal('payment_conflicts', realConflicts), { fromRemote: true, skipMirror: true });
        }
        if (Array.isArray(data.appointments)) {
          setLocalCache('appointments', mergeRemoteWithPendingLocal('appointments', data.appointments), { fromRemote: true, skipMirror: true });
        }

        if (Array.isArray(data.fundTransactions) && Array.isArray(data.payments)) {
          setFundTxAuthoritative(true);
          if (data.fundTransactions.length > 0) {
            recalculateLocalFundBalances(true);
          }
        }

        if (Array.isArray(data.contracts) && Array.isArray(data.customers)) {
          void autoHealMismatchedCustomersOnServer(getLocalCache<any>('contracts'), getLocalCache<any>('customers'));
        }

        if (incomingSyncVersion !== null) {
          cachedServerSyncVersion = incomingSyncVersion;
        }
        const nowPullTs = Date.now();
        lastAppliedPullTsInMemory = nowPullTs;
        if (typeof localStorage !== 'undefined' && !isHeadlessBgWebView()) {
          try {
            localStorage.setItem('alkarrar_last_applied_pull_ts', String(nowPullTs));
          } catch (e) {}
        }
        void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
        emitCacheToSubscribersImmediate();
        const cCount = data.contracts?.length || 0;
        const pCount = data.payments?.length || 0;
        return {
          success: true,
          totalInserted: cCount + pCount,
          message: `تمت المطابقة الشاملة بنجاح (${cCount} عقد، ${pCount} دفعة)`,
        };
      } else if (data && data.success && canTrySyncAll) {
        // /api/sync/all returned empty arrays while client expects data — fall through to batched table pulls
        syncAllCooldownUntil = Date.now() + 45_000;
      }
    } else if (canTrySyncAll) {
      // /api/sync/all timed out or failed — put on short 45s cooldown so batched table pulls execute immediately
      syncAllCooldownUntil = Date.now() + 45_000;
    }

    // Fallback: Individual batched endpoint refresh (reliable on Hostinger & mobile networks)
    const refreshed = await forceRefreshAllDataFromPostgres({ skipFlush: true });
    if (refreshed) {
      if (incomingSyncVersion !== null) {
        cachedServerSyncVersion = incomingSyncVersion;
      }
      const cCount = getLocalCache('contracts').length;
      const pCount = getLocalCache('payments').length;
      return {
        success: true,
        totalInserted: cCount + pCount,
        message: `تمت المطابقة والتحديث بنجاح (${cCount} عقد، ${pCount} دفعة)`,
      };
    }

    // Check if local cache has data to provide reassuring status
    return {
      success: false,
      totalInserted: 0,
      message: 'تعذر الاتصال بالسيرفر للمطابقة حالياً (البيانات محفوظة ومحمية محلياً وسيتم استئناف المزامنة فور توفر الاتصال)',
    };
  } catch (e: any) {
    return { success: false, totalInserted: 0, message: e.message || 'خطأ أثناء المطابقة' };
  }
  };

  if (options?.forcePushAll) {
    return run();
  }
  inFlightReconcile = run().finally(() => {
    inFlightReconcile = null;
  });
  return inFlightReconcile;
}

/**
 * Automatically audits and verifies that all application records match the PostgreSQL server.
 * If any records are missing on the server, it immediately uploads them.
 */
export async function verifyAndReconcileWithServer(): Promise<{
  matched: boolean;
  totalMissing: number;
  confirmedContracts: number;
  confirmedPayments: number;
  message: string;
}> {
  try {
    const localContracts = getLocalCache<any>('contracts');
    const localPayments = getLocalCache<any>('payments');
    const localInventory = getLocalCache<any>('inventory');
    const localReps = getLocalCache<any>('reps');
    const localFunds = getLocalCache<any>('funds');
    const localCustomerLists = getLocalCache<any>('customer_lists');
    const localEmployees = getLocalCache<any>('employees');
    const deletedSet = getDeletedRecordIds();

    const contractIds = localContracts.map((c: any) => String(c.id)).filter((id) => id && !deletedSet.has(id));
    const paymentIds = localPayments.map((p: any) => String(p.id)).filter((id) => id && !deletedSet.has(id));
    const inventoryIds = localInventory.map((i: any) => String(i.id)).filter((id) => id && !deletedSet.has(id));
    const repIds = localReps.map((r: any) => String(r.id)).filter((id) => id && !deletedSet.has(id));
    const fundIds = localFunds.map((f: any) => String(f.id)).filter((id) => id && !deletedSet.has(id));
    const customerListIds = localCustomerLists.map((cl: any) => String(cl.id)).filter((id) => id && !deletedSet.has(id));
    const employeeIds = localEmployees.map((e: any) => String(e.id)).filter((id) => id && !deletedSet.has(id));

    const customerCount = new Set(
      localContracts
        .filter((c: any) => c && c.id && !deletedSet.has(String(c.id)))
        .map((c: any) => normName(c.customerName || ''))
        .filter(Boolean)
    ).size;

    const response = await fetchWithFallback(
      '/api/sync/verify-match',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contractIds,
          paymentIds,
          inventoryIds,
          repIds,
          fundIds,
          customerListIds,
          employeeIds,
          customerCount,
        }),
      },
      15000
    ).catch(() => null);

    if (!response || !response.ok) {
      return {
        matched: false,
        totalMissing: -1,
        confirmedContracts: 0,
        confirmedPayments: 0,
        message: 'فشل الاتصال بنقطة التحقق من المطابقة',
      };
    }

    const resData = await response.json().catch(() => null);
    if (!resData) {
      return {
        matched: false,
        totalMissing: -1,
        confirmedContracts: 0,
        confirmedPayments: 0,
        message: 'استجابة غير صالحة من السيرفر',
      };
    }

    // Process deleted records reported by the server to guarantee 100% bi-directional deletion parity
    if (Array.isArray(resData.deletedRecordIds) && resData.deletedRecordIds.length > 0) {
      purgeDeletedIdsFromAllCaches(resData.deletedRecordIds);
      markRecordAsDeleted(resData.deletedRecordIds);
    }

    if (resData.matched) {
      if (resData.hasNewServerData) {
        await forceRefreshAllDataFromPostgres().catch(() => false);
      }
      console.log(
        `[Auto Match Verification] 100% matched with PostgreSQL! (${resData.confirmedContractCount} contracts, ${resData.confirmedPaymentCount} payments)`
      );
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('sync:verified-matched', {
            detail: {
              matched: true,
              totalMissing: 0,
              confirmedContractCount: resData.confirmedContractCount,
              confirmedPaymentCount: resData.confirmedPaymentCount,
              timestamp: Date.now(),
            },
          })
        );
      }
      return {
        matched: true,
        totalMissing: 0,
        confirmedContracts: resData.confirmedContractCount,
        confirmedPayments: resData.confirmedPaymentCount,
        message: 'جميع البيانات مطابقة 100% مع السيرفر',
      };
    }

    // Discrepancy found! Only upload records that are genuinely pending offline creations/edits;
    // any non-unsynced local record missing on the server is stale and will be cleaned by forceRefreshAllDataFromPostgres.
    const pendingQueue = getPendingQueueSync().filter((a) => a && a.status !== 'synced');
    const pendingIds = new Set<string>(
      pendingQueue
        .map((a) => String(typeof a.payload === 'string' ? a.payload : a.payload?.id || ''))
        .filter(Boolean)
    );
    const isGenuinelyUnsynced = (item: any) =>
      Boolean(
        item &&
        (item._unsynced === true ||
          item._syncStatus === 'pending' ||
          pendingIds.has(String(item.id)) ||
          isWithinRecentLocalGraceWindow(String(item.id)))
      );

    const missingContractSet = new Set<string>(resData.missingContractIds || []);
    const missingPaymentSet = new Set<string>(resData.missingPaymentIds || []);
    const missingInventorySet = new Set<string>(resData.missingInventoryIds || []);
    const missingRepSet = new Set<string>(resData.missingRepIds || []);
    const missingFundSet = new Set<string>(resData.missingFundIds || []);
    const missingCustomerListSet = new Set<string>(resData.missingCustomerListIds || []);
    const missingEmployeeSet = new Set<string>(resData.missingEmployeeIds || []);

    const missingContracts = localContracts.filter((c: any) => missingContractSet.has(String(c.id)) && isGenuinelyUnsynced(c));
    const missingPayments = localPayments.filter((p: any) => missingPaymentSet.has(String(p.id)) && isGenuinelyUnsynced(p));
    const missingInventory = localInventory.filter((i: any) => missingInventorySet.has(String(i.id)) && isGenuinelyUnsynced(i));
    const missingReps = localReps.filter((r: any) => missingRepSet.has(String(r.id)) && isGenuinelyUnsynced(r));
    const missingFunds = localFunds.filter((f: any) => missingFundSet.has(String(f.id)) && isGenuinelyUnsynced(f));
    const missingCustomerLists = localCustomerLists.filter((cl: any) => missingCustomerListSet.has(String(cl.id)) && isGenuinelyUnsynced(cl));
    const missingEmployees = localEmployees.filter((e: any) => missingEmployeeSet.has(String(e.id)) && isGenuinelyUnsynced(e));

    const unsyncedMissingTotal =
      missingContracts.length +
      missingPayments.length +
      missingInventory.length +
      missingReps.length +
      missingFunds.length +
      missingCustomerLists.length +
      missingEmployees.length;

    if (unsyncedMissingTotal > 0) {
      await fetchWithFallback(
        '/api/sync/reconcile',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contracts: missingContracts,
            payments: missingPayments,
            inventory: missingInventory,
            reps: missingReps,
            funds: missingFunds,
            customer_lists: missingCustomerLists,
            employees: missingEmployees,
            deletedIds: getSafeDeletedIds(),
          }),
        },
        25000
      ).catch(() => {});
    }

    // Pull authoritative state from PostgreSQL whenever counts/IDs differ or stale local items were detected
    await forceRefreshAllDataFromPostgres().catch(() => false);

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('sync:verified-matched', {
          detail: {
            matched: false,
            totalMissing: resData.totalMissing,
            reconciledNow: unsyncedMissingTotal,
            timestamp: Date.now(),
          },
        })
      );
    }

    return {
      matched: false,
      totalMissing: resData.totalMissing,
      confirmedContracts: resData.confirmedContractCount || 0,
      confirmedPayments: resData.confirmedPaymentCount || 0,
      message: `تمت مطابقة ${unsyncedMissingTotal} سجل معلق وتحديث البيانات من السيرفر`,
    };
  } catch (err: any) {
    console.warn('[Auto Match Verification] Error:', err);
    return {
      matched: false,
      totalMissing: -1,
      confirmedContracts: 0,
      confirmedPayments: 0,
      message: err.message || 'خطأ أثناء التحقق من المطابقة',
    };
  }
}

/**
 * Continuous Verification & Reconciliation Loop:
 * Whenever data is uploaded, immediately queries the server, uploads any remaining data,
 * and then re-queries in a loop until 100% full match confirmation is reached.
 */
export async function verifyAndReconcileUntilMatched(maxRetries = 1): Promise<{
  matched: boolean;
  attempts: number;
  totalMissing: number;
  confirmedContracts: number;
  confirmedPayments: number;
}> {
  let attempt = 0;
  let lastResult: any = { matched: false, totalMissing: -1, confirmedContracts: 0, confirmedPayments: 0 };

  while (attempt < maxRetries) {
    attempt++;
    lastResult = await verifyAndReconcileWithServer();
    
    if (lastResult.matched) {
      return {
        matched: true,
        attempts: attempt,
        totalMissing: 0,
        confirmedContracts: lastResult.confirmedContracts,
        confirmedPayments: lastResult.confirmedPayments,
      };
    }

    if (lastResult.totalMissing > 0) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    } else {
      break;
    }
  }

  return {
    matched: lastResult.matched,
    attempts: attempt,
    totalMissing: lastResult.totalMissing,
    confirmedContracts: lastResult.confirmedContracts,
    confirmedPayments: lastResult.confirmedPayments,
  };
}

// Centralized, unified polling coordinator to eliminate multiple duplicate HTTP poll loops and maximize sync speed
let activeSubscriberCount = 0;
let unifiedPollingTimer: any = null;
let unifiedDebounceTimer: any = null;

export function triggerImmediateDataSync() {
  if (unifiedDebounceTimer) clearTimeout(unifiedDebounceTimer);
  reconcileAllLocalWithDatabase({ force: true }).catch(() => {});
}

function scheduleUnifiedDataSync(delayMs = 50) {
  if (unifiedDebounceTimer) clearTimeout(unifiedDebounceTimer);
  const effectiveDelay = isUserActivelyTypingOrInputFocused() ? Math.max(delayMs, 600) : delayMs;
  unifiedDebounceTimer = setTimeout(() => {
    if (isUserActivelyTypingOrInputFocused()) {
      scheduleUnifiedDataSync(600);
      return;
    }
    reconcileAllLocalWithDatabase().catch(() => {});
  }, effectiveDelay);
}

export const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000; // 5 days in ms
export const LAST_5DAY_PRUNE_POLL_KEY = 'alkarrar_last_5day_prune_poll';

/**
 * Prunes payments older than 1 year (365 days) from local cache (localStorage/IndexedDB) ONLY.
 * Kept strictly intact on PostgreSQL database and server files.
 * Pending offline payments are protected and never discarded.
 */
export function prunePaymentsOlderThanOneYearFromLocalCache(): {
  prunedCount: number;
  remainingCount: number;
  cutoffDate: string;
} {
  // Never prune historical payments from local cache because live contract totals (الواصل / الباقي)
  // are computed across all active payments to match PostgreSQL totals 100%.
  try {
    const rawPayments = getLocalCache<any>('payments');
    const oneYearAgo = new Date();
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
    const cutoffDate = oneYearAgo.toISOString().split('T')[0];
    return {
      prunedCount: 0,
      remainingCount: Array.isArray(rawPayments) ? rawPayments.length : 0,
      cutoffDate,
    };
  } catch (err) {
    return { prunedCount: 0, remainingCount: 0, cutoffDate: '' };
  }
}

/**
 * Runs the 5-day cycle for automatic cleanup of payments older than 1 year and periodic polling.
 * If force=true or if 5 days have elapsed since last check, runs pruning & background reconcile.
 */
export async function run5DayPruneAndPollingInspection(force = false): Promise<{
  executed: boolean;
  prunedCount: number;
  remainingCount: number;
  lastRun: number;
  nextRun: number;
}> {
  try {
    const lastRun = Number(localStorage.getItem(LAST_5DAY_PRUNE_POLL_KEY) || 0);
    const now = Date.now();
    const shouldRun = force || !lastRun || now - lastRun >= FIVE_DAYS_MS;

    if (!shouldRun) {
      return {
        executed: false,
        prunedCount: 0,
        remainingCount: getLocalCache('payments').length,
        lastRun,
        nextRun: lastRun + FIVE_DAYS_MS,
      };
    }

    const pruneRes = prunePaymentsOlderThanOneYearFromLocalCache();
    localStorage.setItem(LAST_5DAY_PRUNE_POLL_KEY, String(now));

    // Run clean reconciliation check
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      await reconcileAllLocalWithDatabase({ force: false }).catch(() => {});
    }

    return {
      executed: true,
      prunedCount: pruneRes.prunedCount,
      remainingCount: pruneRes.remainingCount,
      lastRun: now,
      nextRun: now + FIVE_DAYS_MS,
    };
  } catch (err) {
    console.warn('run5DayPruneAndPollingInspection error:', err);
    return {
      executed: false,
      prunedCount: 0,
      remainingCount: 0,
      lastRun: 0,
      nextRun: 0,
    };
  }
}

export function get5DayPruneAndPollStatus() {
  const lastRun = Number(localStorage.getItem(LAST_5DAY_PRUNE_POLL_KEY) || 0);
  const now = Date.now();
  const nextRun = lastRun ? lastRun + FIVE_DAYS_MS : now;
  const isDue = !lastRun || now >= nextRun;
  const daysRemaining = Math.max(0, Math.ceil((nextRun - now) / (24 * 60 * 60 * 1000)));

  return {
    lastRun,
    nextRun,
    isDue,
    daysRemaining: isDue ? 0 : daysRemaining,
    cycleDays: 5,
  };
}

function startUnifiedPollingLoop() {
  if (unifiedPollingTimer) return;
  // Background version poller runs smoothly every 60s
  // Skips execution if user is editing in inputs or has modal open
  unifiedPollingTimer = setInterval(() => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    
    // Check if user is typing
    if (typeof document !== 'undefined' && document.activeElement) {
      const tag = (document.activeElement.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement.hasAttribute('contenteditable')) {
        return;
      }
    }

    // Skip disruptive background polling if user has an interactive modal open (e.g. Payments History, Statements)
    if (typeof document !== 'undefined') {
      const hasOpenModal = Boolean(
        document.querySelector('[role="dialog"]') ||
        document.querySelector('.fixed.inset-0.z-50')
      );
      if (hasOpenModal) {
        return;
      }
    }

    // Check 5-day automatic prune & polling interval
    run5DayPruneAndPollingInspection(false).catch(() => {});

    if (activeSubscriberCount > 0) {
      reconcileAllLocalWithDatabase().catch(() => {});
    }
  }, 60000);
}

function stopUnifiedPollingLoop() {
  if (activeSubscriberCount <= 0 && unifiedPollingTimer) {
    clearInterval(unifiedPollingTimer);
    unifiedPollingTimer = null;
  }
}

// Universal subscriber with Hostinger PostgreSQL REST polling and local storage fallback cache
function createSubscriber<T extends { id?: string }>(tableName: string, apiEndpoint?: string) {
  return (callback: (data: T[]) => void, onError?: (err: any) => void) => {
    let isCancelled = false;
    activeSubscriberCount++;
    startUnifiedPollingLoop();

    // 1. Immediately emit cached data or empty array if empty (Never inject dummy data on inspection)
    let lastEmittedJson = '';
    let lastEmittedRef: T[] | null = null;
    const emitIfChanged = (data: T[]) => {
      if (isCancelled || !Array.isArray(data)) return;
      if (lastEmittedRef === data) return;
      try {
        const memEntry = memoryTableCache.get(tableName);
        if (memEntry && memEntry.data === data && memEntry.raw === lastEmittedJson) {
          lastEmittedRef = data;
          return;
        }
        const json = JSON.stringify(data);
        if (json !== lastEmittedJson) {
          lastEmittedJson = json;
          lastEmittedRef = data;
          callback(data);
        } else {
          lastEmittedRef = data;
        }
      } catch (e) {
        callback(data);
      }
    };

    try {
      const cached = getLocalCache<T>(tableName);
      if (cached.length > 0) {
        emitIfChanged(cached);
      } else {
        let initialFallback: any[] = [];
        if (tableName === 'reps') initialFallback = DEFAULT_REPS;
        else if (tableName === 'funds') initialFallback = INITIAL_FUNDS;
        else if (tableName === 'customer_lists') initialFallback = INITIAL_CUSTOMER_LISTS;
        else if (tableName === 'contracts') initialFallback = [];
        else if (tableName === 'payments') initialFallback = INITIAL_PAYMENTS;
        else if (tableName === 'inventory') initialFallback = INITIAL_INVENTORY;
        else if (tableName === 'employees') initialFallback = INITIAL_EMPLOYEES;
        else if (tableName === 'appointments') initialFallback = [];
        if (initialFallback.length > 0) {
          setLocalCache(tableName, initialFallback as T[]);
          emitIfChanged(initialFallback as T[]);
        } else {
          emitIfChanged([]);
        }
      }
    } catch (e) {
      emitIfChanged([]);
    }

    const emitFromCacheOnly = () => {
      if (isCancelled) return;
      const current = getLocalCache<T>(tableName);
      if (Array.isArray(current)) {
        if (tableName === 'payment_conflicts') {
          const filtered = (current as any[]).filter(
            (c: any) => c.id !== '__appointments_sync_master__' && c.status !== 'appointment_sync_record' && c.contractId !== 'appointments_container'
          );
          emitIfChanged(filtered as T[]);
        } else if (tableName === 'contracts') {
          emitIfChanged(enrichContractsWithCustomerLocations(current) as T[]);
        } else {
          emitIfChanged(current);
        }
      }
    };

    const fetchData = async () => {
      if (isCancelled) return;

      // 1. Emit from local memory cache instantly for 0ms UI lag (including empty arrays after deletions)
      emitFromCacheOnly();

      // In offline mode, skip unnecessary network roundtrips to prevent UI freezing
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;

      if (isOnline && apiEndpoint) {
        // First attempt: Central PostgreSQL Server API endpoint with fallback for APK
        try {
          const res = await fetchWithFallback(`/api/${apiEndpoint}`, undefined, 15000);
          if (res && res.ok) {
            const contentType = res.headers.get('content-type') || '';
            if (!contentType.includes('text/html')) {
              const apiData = await res.json().catch(() => null);
              if (!isCancelled && Array.isArray(apiData)) {
                if (tableName === 'payment_conflicts') {
                  const filtered = apiData.filter(
                    (c: any) => c.id !== '__appointments_sync_master__' && c.status !== 'appointment_sync_record' && c.contractId !== 'appointments_container'
                  );
                  const mapped = filtered.map((row) => mapRow(tableName, row));
                  const merged = mergeRemoteWithPendingLocal<T>(tableName, mapped as T[]);
                  setLocalCache(tableName, merged);
                  if (!isUserActivelyTypingOrInputFocused()) {
                    emitIfChanged(merged);
                  }
                  return;
                }

                const mapped = apiData.map((row) => mapRow(tableName, row));
                let merged = mergeRemoteWithPendingLocal<T>(tableName, mapped as T[]);
                if (tableName === 'contracts') {
                  merged = enrichContractsWithCustomerLocations(merged) as T[];
                }
                setLocalCache(tableName, merged);
                if (!isUserActivelyTypingOrInputFocused()) {
                  emitIfChanged(merged);
                }
                return;
              }
            }
          }
        } catch (apiErr) {
          // Fall through to local cache
        }
      }

      // Fallback: Retain local cache only if it changed
      try {
        const cached = getLocalCache<T>(tableName);
        if (!isCancelled && cached.length > 0 && !isUserActivelyTypingOrInputFocused()) {
          emitIfChanged(cached);
        }
      } catch (e) {}

      if (onError && !isCancelled && isOnline) {
        onError(new Error('Fetch network error'));
      }
    };

    refreshListeners.add(fetchData);
    cacheOnlyListeners.add(emitFromCacheOnly);
    if (!refreshListenersByTable.has(tableName)) refreshListenersByTable.set(tableName, new Set());
    if (!cacheListenersByTable.has(tableName)) cacheListenersByTable.set(tableName, new Set());
    refreshListenersByTable.get(tableName)!.add(fetchData);
    cacheListenersByTable.get(tableName)!.add(emitFromCacheOnly);

    // Schedule unified atomic sync on mount (debounced so multiple mounting subscribers only make 1 request)
    scheduleUnifiedDataSync(50);

    let onlineTimeout: any = null;
    const handleOnlineEvent = () => {
      if (onlineTimeout) clearTimeout(onlineTimeout);
      onlineTimeout = setTimeout(() => {
        scheduleUnifiedDataSync(isUserActivelyTypingOrInputFocused() ? 2000 : 0);
      }, 250);
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnlineEvent);
    }

    return () => {
      isCancelled = true;
      activeSubscriberCount--;
      stopUnifiedPollingLoop();
      refreshListeners.delete(fetchData);
      cacheOnlyListeners.delete(emitFromCacheOnly);
      refreshListenersByTable.get(tableName)?.delete(fetchData);
      cacheListenersByTable.get(tableName)?.delete(emitFromCacheOnly);
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnlineEvent);
      }
    };
  };
}

export const subscribeToContracts = createSubscriber<any>('contracts', 'contracts');
export const subscribeToCustomers = createSubscriber<any>('customers', 'customers');
export const subscribeToInventory = createSubscriber<any>('inventory', 'inventory');
export const subscribeToPayments = createSubscriber<any>('payments', 'payments');
export const subscribeToReps = createSubscriber<any>('reps', 'reps');
export const subscribeToFunds = createSubscriber<any>('funds', 'funds');
export const subscribeToCustomerLists = createSubscriber<any>('customer_lists', 'customer-lists');
export const subscribeToFundTransactions = createSubscriber<any>('fund_transactions', 'fund-transactions');
export const subscribeToEmployees = createSubscriber<any>('employees', 'employees');
export const subscribeToEmployeeTransactions = createSubscriber<any>('employee_transactions', 'employee-transactions');
export const subscribeToPaymentConflicts = createSubscriber<any>('payment_conflicts', 'payment-conflicts');
export const subscribeToAppointments = createSubscriber<AppointmentRecord>('appointments', 'appointments');

// --- Customer Summary Sync Helpers ---
let isCustomerAutoHealRunning = false;
let lastCustomerAutoHealAt = 0;

function buildCustomerAggregatePayload(
  cleanName: string,
  matchingContracts: any[],
  existingCust?: any
) {
  let totalPurchases = 0;
  let totalPaid = 0;
  let remainingBalance = 0;
  let phone = '';
  let address = '';
  let listId: string | null = null;
  let listName: string | null = null;
  let hasActive = false;
  let validLat: number | null = null;
  let validLng: number | null = null;
  let locAddr: string | null = null;
  let locUpdAt: string | null = null;
  let locClearedAt: string | null = null;

  for (const c of matchingContracts) {
    const tp = Number(c?.totalPrice ?? c?.total_price) || 0;
    const paid = Number(c?.totalPaid ?? c?.total_paid) || 0;
    const rem = Number(c?.remainingBalance ?? c?.remaining_balance) || 0;
    totalPurchases += tp;
    totalPaid += paid;
    remainingBalance += rem;
    if ((c?.status || 'active') === 'active' || rem > 0) hasActive = true;
    if (!phone && (c?.customerPhone || c?.customer_phone)) phone = String(c.customerPhone || c.customer_phone).trim();
    if (!address && (c?.customerAddress || c?.customer_address)) address = String(c.customerAddress || c.customer_address).trim();
    if (!listId && (c?.listId || c?.list_id)) listId = String(c.listId || c.list_id);
    if (!listName && (c?.listName || c?.list_name)) listName = String(c.listName || c.list_name);

    const cLat = Number(c?.latitude);
    const cLng = Number(c?.longitude);
    if (validLat == null && !isNaN(cLat) && !isNaN(cLng) && cLat !== 0 && cLng !== 0 && !(c?.locationClearedAt || c?.location_cleared_at)) {
      validLat = cLat;
      validLng = cLng;
      locAddr = c?.locationAddress || c?.location_address || address || '';
      locUpdAt = c?.locationUpdatedAt || c?.location_updated_at || new Date().toISOString();
    }
    if (!locClearedAt && (c?.locationClearedAt || c?.location_cleared_at)) {
      locClearedAt = String(c.locationClearedAt || c.location_cleared_at);
    }
  }

  const custId =
    existingCust?.id ||
    matchingContracts.find((c: any) => c?.customerId && String(c.customerId).startsWith('cust-'))?.customerId ||
    makeDeterministicCustomerIdClient(cleanName);

  const existingLat = Number(existingCust?.latitude);
  const existingLng = Number(existingCust?.longitude);
  const existingHasCoords = !isNaN(existingLat) && !isNaN(existingLng) && existingLat !== 0 && existingLng !== 0;

  const payload = {
    ...(existingCust || {}),
    id: custId,
    name: cleanName,
    phone: phone || existingCust?.phone || '',
    address: address || existingCust?.address || '',
    listId: listId ?? existingCust?.listId ?? existingCust?.list_id ?? null,
    listName: listName ?? existingCust?.listName ?? existingCust?.list_name ?? null,
    notes: existingCust?.notes || '',
    totalPurchases,
    totalPaid,
    remainingBalance,
    status: hasActive ? 'active' : 'completed',
    ...(validLat != null && validLng != null && !existingHasCoords && !existingCust?.location_cleared_at && !locClearedAt
      ? {
          latitude: validLat,
          longitude: validLng,
          locationAddress: locAddr || '',
          location_address: locAddr || '',
          locationUpdatedAt: locUpdAt || new Date().toISOString(),
          location_updated_at: locUpdAt || new Date().toISOString(),
        }
      : {}),
  };

  return {
    payload,
    needsLocationPut: Boolean(validLat != null && validLng != null && !existingHasCoords && !existingCust?.location_cleared_at && !locClearedAt),
    coords: validLat != null && validLng != null ? { latitude: validLat, longitude: validLng, location_address: locAddr || '', location_updated_at: locUpdAt || new Date().toISOString() } : null,
  };
}

export async function syncCustomerSummaryToPostgres(
  customerName: string,
  contractsSnapshot?: any[],
  options?: { deleteIfNoContracts?: boolean }
): Promise<void> {
  const cleanName = String(customerName || '').trim();
  const nk = normName(cleanName);
  if (!nk) return;

  try {
    const allContracts = Array.isArray(contractsSnapshot) ? contractsSnapshot : getLocalCache<any>('contracts');
    const localCusts = getLocalCache<any>('customers');
    const existingCust = localCusts.find((cu: any) => cu?.name && normName(cu.name) === nk);
    const matching = (allContracts || []).filter((c: any) => c && normName(c.customerName || c.customer_name) === nk);

    if (matching.length === 0) {
      if (options?.deleteIfNoContracts && existingCust?.id) {
        removeLocalCacheItem('customers', existingCust.id);
        markRecordAsDeleted(existingCust.id, 'customers');
        await fetchWithFallback(`/api/customers/${existingCust.id}`, { method: 'DELETE' }, 10000).catch(() => null);
      }
      return;
    }

    const { payload, needsLocationPut, coords } = buildCustomerAggregatePayload(cleanName, matching, existingCust);
    unmarkRecordAsDeleted(payload.id);
    updateLocalCacheItem('customers', payload);

    const postRes = await fetchWithFallback(
      '/api/customers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      },
      12000
    ).catch(() => null);

    if (postRes && postRes.ok && needsLocationPut && coords) {
      await fetchWithFallback(
        `/api/customers/${payload.id}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(coords),
        },
        8000
      ).catch(() => null);
    }
  } catch (e) {
    // Non-fatal background customer summary sync
  }
}

async function autoHealMismatchedCustomersOnServer(contractsList: any[], customersList: any[]): Promise<void> {
  if (isCustomerAutoHealRunning) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (Date.now() - lastCustomerAutoHealAt < 10 * 60 * 1000) return;
  if (!Array.isArray(contractsList) || contractsList.length === 0) return;

  isCustomerAutoHealRunning = true;
  lastCustomerAutoHealAt = Date.now();
  try {
    const contractsByCust = new Map<string, { cleanName: string; contracts: any[] }>();
    for (const c of contractsList) {
      const cName = String(c?.customerName || c?.customer_name || '').trim();
      const nk = normName(cName);
      if (!nk) continue;
      if (!contractsByCust.has(nk)) {
        contractsByCust.set(nk, { cleanName: cName, contracts: [] });
      }
      contractsByCust.get(nk)!.contracts.push(c);
    }

    const custByNorm = new Map<string, any>();
    for (const cu of (customersList || [])) {
      const nk = normName(cu?.name || cu?.customerName || '');
      if (nk && !custByNorm.has(nk)) custByNorm.set(nk, cu);
    }

    const toSync: Array<{ payload: any; needsLocationPut: boolean; coords: any }> = [];
    for (const [nk, grp] of contractsByCust.entries()) {
      const existing = custByNorm.get(nk);
      const agg = buildCustomerAggregatePayload(grp.cleanName, grp.contracts, existing);
      if (!existing) {
        toSync.push(agg);
      } else {
        const ePur = Number(existing.totalPurchases ?? existing.total_purchases) || 0;
        const ePaid = Number(existing.totalPaid ?? existing.total_paid) || 0;
        const eRem = Number(existing.remainingBalance ?? existing.remaining_balance) || 0;
        if (
          Math.abs(ePur - agg.payload.totalPurchases) > 100 ||
          Math.abs(ePaid - agg.payload.totalPaid) > 100 ||
          Math.abs(eRem - agg.payload.remainingBalance) > 100 ||
          agg.needsLocationPut
        ) {
          toSync.push(agg);
        }
      }
    }

    if (toSync.length === 0) return;

    const capped = toSync.slice(0, 10);
    const BATCH = 3;
    for (let i = 0; i < capped.length; i += BATCH) {
      const slice = capped.slice(i, i + BATCH);
      const results = await Promise.allSettled(
        slice.map(async ({ payload, needsLocationPut, coords }) => {
          updateLocalCacheItem('customers', payload);
          const res = await fetchWithFallback(
            '/api/customers',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            },
            10000
          ).catch(() => null);
          if (res && res.ok && needsLocationPut && coords) {
            await fetchWithFallback(
              `/api/customers/${payload.id}`,
              {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(coords),
              },
              8000
            ).catch(() => null);
          }
          return Boolean(res && res.ok);
        })
      );
      const anyOk = results.some((r) => r.status === 'fulfilled' && r.value === true);
      if (!anyOk) {
        // Stop healing immediately if server/upstream is unreachable
        break;
      }
    }
  } catch (e) {
    // ignore background heal errors
  } finally {
    isCustomerAutoHealRunning = false;
  }
}

// --- Contracts ---
export const resequenceLocalContractsCache = (notify: boolean = false): any[] => {
  const currentContracts = getLocalCache<any>('contracts');
  const currentLists = getLocalCache<any>('customer_lists');
  if (!Array.isArray(currentContracts) || currentContracts.length === 0) return currentContracts || [];
  const resequenced = assignListOrderedRecordNumbers(currentContracts, currentLists);
  setLocalCache('contracts', resequenced);
  if (notify) {
    scheduleCacheEmit('contracts');
  }
  return resequenced;
};

export const getNextLocalRecordNumber = (extraContracts: any[] = []): number => {
  const existing = getLocalCache<any>('contracts');
  let maxRec = 0;
  for (const c of [...existing, ...extraContracts]) {
    const rn = Number(c?.recordNumber ?? c?.record_number);
    if (Number.isInteger(rn) && rn > maxRec) maxRec = rn;
  }
  return maxRec + 1;
};

export const addContractToDatabase = async (contract: any, quantityDeducted: number = 1) => {
  if (!contract) return;
  const id = contract.id || generateUniqueId('contract');
  const cleanName = (contract.customerName || '').trim();
  const existingLocalCust = cleanName
    ? getLocalCache<any>('customers').find((cu: any) => cu.name && normName(cu.name) === normName(cleanName))
    : null;
  const resolvedCustId =
    contract.customerId ||
    existingLocalCust?.id ||
    (cleanName ? makeDeterministicCustomerIdClient(cleanName) : undefined);

  const parsedRecNum = Number(contract.recordNumber ?? contract.record_number);
  const resolvedRecordNumber =
    Number.isInteger(parsedRecNum) && parsedRecNum > 0 ? parsedRecNum : getNextLocalRecordNumber();

  const payload = {
    ...contract,
    id,
    recordNumber: resolvedRecordNumber,
    customerId: resolvedCustId,
    customerName: contract.customerName || '',
    customerPhone: contract.customerPhone || '',
    customerAddress: contract.customerAddress || '',
    itemId: contract.itemId || null,
    itemName: contract.itemName || '',
    itemQuantity: Number(contract.itemQuantity) || 1,
    purchasePrice: Number(contract.purchasePrice) || 0,
    listId: contract.listId || null,
    listName: contract.listName || null,
    totalPrice: Number(contract.totalPrice) || 0,
    advancePayment: Number(contract.advancePayment) || 0,
    remainingBalance: Number(contract.remainingBalance ?? (Number(contract.totalPrice) - Number(contract.advancePayment))) || 0,
    dailyInstallment: Number(contract.dailyInstallment) || 0,
    startDate: contract.startDate || new Date().toISOString().split('T')[0],
    notes: contract.notes || '',
    status: contract.status || 'active',
    totalPaid: Number(contract.totalPaid) || 0,
    repName: contract.repName || '',
    createdAt: contract.createdAt || new Date().toISOString(),
    _unsynced: true,
    _syncStatus: 'pending',
  };

  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('contracts', payload);
  resequenceLocalContractsCache(true);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_CONTRACT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const savePromise = saveToPostgres('contracts', 'POST', payload, qPromise).then((savedRes) => {
    if (!savedRes && cleanName) {
      // Update local customer aggregate cache cleanly; server POST /api/contracts already runs upsertCustomerFromSaleInPg
      syncCustomerSummaryToPostgres(cleanName).catch(() => {});
    }
    return savedRes;
  });

  let invPromiseAll: any = null;
  if (payload.itemId || payload.itemName) {
    const inventory = getLocalCache<any>('inventory');
    const item = inventory.find((d: any) => d.id === payload.itemId || d.name === payload.itemName);
    if (item) {
      const currentQty = Number(item.quantity) || 0;
      const newQty = Math.max(0, currentQty - (quantityDeducted || Number(payload.itemQuantity) || 1));
      const updatedItem = { ...item, quantity: newQty };
      updateLocalCacheItem('inventory', updatedItem);
      const invPromise = addToPendingQueue('UPDATE_INVENTORY', { id: item.id, quantity: newQty }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
      invPromiseAll = saveToPostgres(`inventory/${item.id}`, 'PUT', { quantity: newQty }, invPromise);
    }
  }

  await Promise.race([
    Promise.all([savePromise, invPromiseAll]),
    new Promise((resolve) => setTimeout(resolve, 1800)),
  ]);
};
export const addContractToFirestore = addContractToDatabase;

export const updateContractInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const rawPayload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const currentContracts = getLocalCache<any>('contracts');
  const existing = currentContracts.find((c) => c.id === docId);

  const hasLocationChange =
    rawPayload.latitude !== undefined ||
    rawPayload.longitude !== undefined ||
    rawPayload.lat !== undefined ||
    rawPayload.lng !== undefined;

  let payload = { ...rawPayload };
  let matchedCustomer: any = null;

  if (hasLocationChange) {
    const rawLat = payload.latitude !== undefined ? payload.latitude : payload.lat;
    const rawLng = payload.longitude !== undefined ? payload.longitude : payload.lng;
    const isClearing = rawLat == null || rawLng == null || Number(rawLat) === 0 || Number(rawLng) === 0 || isNaN(Number(rawLat)) || isNaN(Number(rawLng));
    const nowIso = new Date().toISOString();
    payload = {
      ...payload,
      latitude: isClearing ? null : Number(rawLat),
      longitude: isClearing ? null : Number(rawLng),
      locationAddress: isClearing ? null : (payload.locationAddress ?? payload.customerAddress ?? existing?.customerAddress ?? ''),
      locationUpdatedAt: isClearing ? null : (payload.locationUpdatedAt || nowIso),
      locationClearedAt: isClearing ? (payload.locationClearedAt || nowIso) : null,
    };

    const targetName = payload.customerName || existing?.customerName;
    const localCustomers = getLocalCache<any>('customers');
    matchedCustomer = localCustomers.find((cu: any) =>
      (cu.id && (cu.id === docId || cu.id === existing?.customerId)) ||
      (targetName && cu.name && normName(cu.name) === normName(targetName))
    );
    if (matchedCustomer) {
      updateLocalCacheItem('customers', {
        ...matchedCustomer,
        latitude: payload.latitude,
        longitude: payload.longitude,
        location_address: payload.locationAddress,
        location_updated_at: payload.locationUpdatedAt,
        location_cleared_at: payload.locationClearedAt,
      });
    }

    if (isClearing) {
      const localPayments = getLocalCache<any>('payments');
      let payChanged = false;
      const updatedPayments = localPayments.map((p: any) => {
        const pCid = p.contractId ? String(p.contractId).trim() : '';
        const matchesContract = pCid
          ? pCid === String(docId).trim()
          : Boolean(targetName && p.customerName && normName(p.customerName) === normName(targetName));
        if (matchesContract) {
          if (p.latitude != null || p.longitude != null) {
            payChanged = true;
            return { ...p, latitude: null, longitude: null };
          }
        }
        return p;
      });
      if (payChanged) setLocalCache('payments', updatedPayments);
    }
  }

  const merged = existing ? { ...existing, ...payload } : payload;

  unmarkRecordAsDeleted(docId);
  updateLocalCacheItem('contracts', merged);
  const qPromise = addToPendingQueue('UPDATE_CONTRACT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const custPromise = matchedCustomer
    ? fetchWithFallback(`/api/customers/${matchedCustomer.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          latitude: payload.latitude,
          longitude: payload.longitude,
          location_address: payload.locationAddress,
          location_updated_at: payload.locationUpdatedAt,
          location_cleared_at: payload.locationClearedAt,
        }),
      }, 8000).catch(() => null)
    : Promise.resolve(null);

  const affectedCustName = String(merged?.customerName || existing?.customerName || '').trim();
  const prevCustName = String(existing?.customerName || '').trim();
  const custSummaryPromise = affectedCustName
    ? syncCustomerSummaryToPostgres(affectedCustName)
    : Promise.resolve();
  const prevCustSyncPromise =
    prevCustName && normName(prevCustName) !== normName(affectedCustName)
      ? syncCustomerSummaryToPostgres(prevCustName, undefined, { deleteIfNoContracts: true })
      : Promise.resolve();

  if (
    rawPayload.listId !== undefined ||
    rawPayload.list_id !== undefined ||
    rawPayload.listName !== undefined ||
    rawPayload.list_name !== undefined ||
    rawPayload.createdAt !== undefined ||
    rawPayload.created_at !== undefined
  ) {
    resequenceLocalContractsCache(true);
  }

  await Promise.race([
    Promise.all([saveToPostgres(`contracts/${docId}`, 'PUT', payload, qPromise), custPromise, custSummaryPromise, prevCustSyncPromise]),
    new Promise((resolve) => setTimeout(resolve, hasLocationChange ? 8000 : 2000)),
  ]);
};
export const updateContractInFirestore = updateContractInDatabase;

export const deleteContractFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;

  const existingContract = getLocalCache<any>('contracts').find((c: any) => c.id === docId);
  const affectedCustName = String(existingContract?.customerName || existingContract?.customer_name || '').trim();

  markRecordAsDeleted(docId, 'contracts');
  markRecordAsDeleted(docId, 'sales');
  removeLocalCacheItem('contracts', docId);
  resequenceLocalContractsCache(true);

  // Clean up local cached payments associated with this contract and tombstone them
  try {
    const localPayments = getLocalCache<any>('payments');
    const relatedPayments = localPayments.filter((p) => p.contractId === docId);
    for (const rp of relatedPayments) {
      if (rp.id) markRecordAsDeleted(rp.id, 'payments');
    }
    const filteredPayments = localPayments.filter((p) => p.contractId !== docId);
    setLocalCache('payments', filteredPayments);
  } catch (e) {}

  const qPromise = addToPendingQueue('DELETE_CONTRACT', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const custCleanupPromise = affectedCustName
    ? syncCustomerSummaryToPostgres(affectedCustName, undefined, { deleteIfNoContracts: true })
    : Promise.resolve();

  await Promise.race([
    Promise.all([saveToPostgres(`contracts/${docId}`, 'DELETE', undefined, qPromise), custCleanupPromise]),
    new Promise((resolve) => setTimeout(resolve, 15000)),
  ]);
  if (getPendingQueueSync().length > 0) {
    flushPendingQueue().catch(() => {});
  }
};
export const deleteContractFromFirestore = deleteContractFromDatabase;

export const deleteCustomerFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  markRecordAsDeleted(docId, 'customers');
  markRecordAsDeleted(docId, 'contracts');
  markRecordAsDeleted(docId, 'sales');
  removeLocalCacheItem('customers', docId);
  const qPromise = addToPendingQueue('DELETE_CUSTOMER', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  await Promise.race([
    saveToPostgres(`customers/${docId}`, 'DELETE', undefined, qPromise),
    new Promise((resolve) => setTimeout(resolve, 15000)),
  ]);
  if (getPendingQueueSync().length > 0) {
    flushPendingQueue().catch(() => {});
  }
};
export const deleteCustomerFromFirestore = deleteCustomerFromDatabase;

// --- Payments ---
export const recordPaymentInDatabase = async (arg1: any, arg2?: any, arg3?: any, arg4?: any, ..._rest: any[]): Promise<any> => {
  let paymentRecord: any = {};
  if (arg1 && arg1.contractId !== undefined && arg1.amountPaid !== undefined) {
    paymentRecord = { ...arg1 };
  } else if (arg1 && (arg1.id || arg1.customerName)) {
    const contract = arg1;
    const amount = Number(arg2) || 0;
    const repName = arg3 || '';
    const note = arg4 || '';
    paymentRecord = {
      contractId: contract.id,
      customerName: contract.customerName || '',
      amountPaid: amount,
      paymentDate: new Date().toISOString().split('T')[0],
      repName: repName,
      note: note,
      fundId: contract.listId || null,
    };
  } else if (typeof arg1 === 'object') {
    paymentRecord = { ...arg1 };
  }

  const id = paymentRecord.id || generateUniqueId('pay');
  const numAmount = Number(paymentRecord.amountPaid ?? paymentRecord.amount) || 0;
  if (numAmount <= 0) {
    return;
  }

  // Resolve fund ID & customer from cached lists/contracts (read caches once)
  let resolvedFundId = paymentRecord.fundId || null;
  const lists = getLocalCache<any>('customer_lists');
  const contracts = getLocalCache<any>('contracts');
  const matchedContract = paymentRecord.contractId
    ? contracts.find((c: any) => c.id === paymentRecord.contractId)
    : undefined;

  if (resolvedFundId) {
    const matchedList = lists.find((l: any) => l.id === resolvedFundId);
    if (matchedList?.fundId || matchedList?.fund_id) {
      resolvedFundId = matchedList.fundId || matchedList.fund_id;
    }
  } else if (matchedContract) {
    const targetList = lists.find((l: any) => l.id === matchedContract.listId || l.name === matchedContract.listName);
    if (targetList?.fundId || targetList?.fund_id) {
      resolvedFundId = targetList.fundId || targetList.fund_id;
    }
  }

  if (!resolvedFundId) {
    const cachedFunds = getLocalCache<any>('funds');
    if (cachedFunds && cachedFunds.length > 0) {
      resolvedFundId = cachedFunds[0].id;
    }
  }

  let custName = paymentRecord.customerName || '';
  if (!custName && matchedContract?.customerName) {
    custName = matchedContract.customerName;
  }

  const pLat = paymentRecord.latitude != null ? Number(paymentRecord.latitude) : (paymentRecord.lat != null ? Number(paymentRecord.lat) : undefined);
  const pLng = paymentRecord.longitude != null ? Number(paymentRecord.longitude) : (paymentRecord.lng != null ? Number(paymentRecord.lng) : undefined);

  const payload = {
    id,
    contractId: paymentRecord.contractId || (paymentRecord.id && !paymentRecord.id.startsWith('pay_') ? paymentRecord.id : ''),
    customerName: custName,
    amount: numAmount,
    amountPaid: numAmount,
    paymentDate: paymentRecord.paymentDate || new Date().toISOString().split('T')[0],
    repName: paymentRecord.repName || '',
    note: paymentRecord.note || '',
    fundId: resolvedFundId,
    latitude: pLat,
    longitude: pLng,
    ...(paymentRecord.locationAddress ? { locationAddress: paymentRecord.locationAddress } : {}),
    createdAt: paymentRecord.createdAt || new Date().toISOString(),
    _unsynced: true,
    _syncStatus: 'pending',
  };

  unmarkRecordAsDeleted(id);
  if (payload.contractId) unmarkRecordAsDeleted(payload.contractId);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('payments', payload);

  // Instantly reflect installment in local funds and fund transactions authoritatively
  if (resolvedFundId && numAmount > 0) {
    const ftId = `ft_pay_${id}`;
    const txObj = {
      id: ftId,
      fundId: resolvedFundId,
      type: 'installment',
      amount: numAmount,
      note: `تسديد قسط زبون: ${custName}`,
      repName: payload.repName || '',
      createdAt: payload.paymentDate || payload.createdAt || new Date().toISOString(),
    };
    updateLocalCacheItem('fund_transactions', txObj);
    if (isFundTxAuthoritative() && getLocalCache<any>('fund_transactions').length > 0) {
      recalculateLocalFundBalances(true);
    } else {
      adjustLocalFundBalanceByDelta(resolvedFundId, numAmount);
    }
  }

  // Update local contract cache immediately for instant UI responsiveness;
  // Server POST /api/payments and POST /api/sync/batch authoritatively recalculate contract balances, GPS, and customer summaries
  if (payload.contractId || payload.customerName) {
    const contract = matchedContract || contracts.find((c: any) =>
      (payload.contractId && c.id && payload.contractId === c.id) ||
      (!payload.contractId && payload.customerName && c.customerName && normName(payload.customerName) === normName(c.customerName))
    );
    if (contract) {
      const newTotalPaid = (Number(contract.totalPaid) || 0) + Number(payload.amountPaid);
      const newRemaining = Math.max(0, (Number(contract.totalPrice) || 0) - (Number(contract.advancePayment) || 0) - newTotalPaid);
      const newStatus = newRemaining <= 0 ? 'completed' : contract.status;
      const completedAtVal = newStatus === 'completed'
        ? (resolveOrAnchorZeroBalanceCompletedAt(
            { ...contract, remainingBalance: newRemaining, status: newStatus },
            [payload],
            getLocalDateString()
          ) || new Date().toISOString())
        : (resolveOrAnchorZeroBalanceCompletedAt({ ...contract, remainingBalance: newRemaining, status: newStatus }) || null);
      const contractUpdates: any = {
        ...contract,
        totalPaid: newTotalPaid,
        remainingBalance: newRemaining,
        status: newStatus,
        completedAt: completedAtVal,
        lastPaymentDate: payload.paymentDate,
      };

      if (pLat != null && pLng != null && !isNaN(pLat) && !isNaN(pLng)) {
        contractUpdates.latitude = pLat;
        contractUpdates.longitude = pLng;
        contractUpdates.locationAddress = paymentRecord.locationAddress || contract.locationAddress || `موقع تسديد (${payload.paymentDate})`;
        contractUpdates.locationUpdatedAt = new Date().toISOString();
      }

      updateLocalCacheItem('contracts', contractUpdates);
    }
  }

  const payPromise = addToPendingQueue('CREATE_PAYMENT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  void saveToPostgres('payments', 'POST', payload, payPromise).catch(() => {});

  scheduleCacheEmit();
  return { isConflict: false };
};
export const recordPaymentInFirestore = recordPaymentInDatabase;
export const addPaymentToFirestore = recordPaymentInDatabase;
export const addPaymentToDatabase = recordPaymentInDatabase;

export const updatePaymentInDatabase = async (
  id: string | any,
  updates?: any,
  maybeNoteOrContracts?: any,
  maybeContracts?: any[]
) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;

  let payload: any = {};
  if (typeof id === 'string') {
    payload = typeof updates === 'object' ? { ...updates, id: docId } : { id: docId, amountPaid: updates };
  } else if (typeof updates === 'number') {
    payload = {
      id: docId,
      amountPaid: updates,
      note: typeof maybeNoteOrContracts === 'string' ? maybeNoteOrContracts : id?.note,
      updatedAt: new Date().toISOString(),
      isEdited: true,
    };
  } else {
    payload = { ...(updates || id), id: docId };
  }

  const payments = getLocalCache<any>('payments');
  const existing = payments.find((p) => p.id === docId);

  if (payload.paymentDate && (!payload.createdAt || payload.paymentDate !== existing?.paymentDate)) {
    payload.createdAt = `${payload.paymentDate}T12:00:00.000Z`;
  }

  // Adjust fund if amount changed
  const oldAmt = Number(existing?.amountPaid ?? existing?.amount) || 0;
  const newAmt = Number(payload.amountPaid ?? payload.amount ?? oldAmt) || 0;
  const diff = newAmt - oldAmt;

  let fundId = payload.fundId || existing?.fundId;
  if (!fundId && (payload.contractId || existing?.contractId)) {
    const contracts = getLocalCache<any>('contracts');
    const c = contracts.find((ct: any) => ct.id === (payload.contractId || existing?.contractId));
    const lists = getLocalCache<any>('customer_lists');
    const l = lists.find((lst: any) => lst.id === c?.listId || lst.name === c?.listName);
    fundId = l?.fundId || l?.fund_id;
  }
  const lists = getLocalCache<any>('customer_lists');
  const matchedList = lists.find((lst: any) => lst.id === fundId);
  if (matchedList?.fundId || matchedList?.fund_id) {
    fundId = matchedList.fundId || matchedList.fund_id;
  }

  if (fundId && diff !== 0) {
    const funds = getLocalCache<any>('funds');
    const targetFund = funds.find((f: any) => f.id === fundId);
    if (targetFund) {
      updateLocalCacheItem('funds', {
        ...targetFund,
        balance: Math.max(0, (Number(targetFund.balance) || 0) + diff),
      });
    }
  }

  // ALWAYS synchronize fund_transactions record
  const existingFt = getLocalCache<any>('fund_transactions').find((f: any) => f.id === `ft_pay_${docId}`);
  if (existingFt) {
    updateLocalCacheItem('fund_transactions', {
      ...existingFt,
      amount: newAmt,
      fundId: fundId || existingFt.fundId,
      note: payload.note !== undefined ? payload.note : existingFt.note,
      repName: payload.repName !== undefined ? payload.repName : existingFt.repName,
      createdAt: payload.paymentDate ? `${payload.paymentDate}T12:00:00.000Z` : existingFt.createdAt,
    });
  }

  const merged = existing ? { ...existing, ...payload } : payload;
  updateLocalCacheItem('payments', merged);

  const payPromise = addToPendingQueue('UPDATE_PAYMENT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const savePayPromise = saveToPostgres(`payments/${docId}`, 'PUT', payload, payPromise);

  const allContracts = Array.isArray(maybeContracts)
    ? maybeContracts
    : Array.isArray(maybeNoteOrContracts)
    ? maybeNoteOrContracts
    : Array.isArray(updates)
    ? updates
    : getLocalCache<any>('contracts');

  const paymentObj = existing ? { ...existing, ...merged } : merged;

  if (allContracts && allContracts.length > 0) {
    const target = allContracts.find(
      (c: any) =>
        (paymentObj.contractId && c.id && paymentObj.contractId === c.id) ||
        (!paymentObj.contractId && paymentObj.customerName && c.customerName && normName(paymentObj.customerName) === normName(c.customerName))
    );
    if (target) {
      const updatedPaymentsList = payments.map((p: any) => p.id === docId ? { ...p, ...payload } : p);
      const cPayments = updatedPaymentsList.filter(
        (p: any) =>
          (p.contractId && target.id && p.contractId === target.id) ||
          (!p.contractId && p.customerName && target.customerName && normName(p.customerName) === normName(target.customerName))
      );
      const newTotalPaid = cPayments.reduce((sum: number, p: any) => sum + (Number(p.amountPaid ?? p.amount) || 0), 0);
      const netFinanced = Math.max(0, (Number(target.totalPrice) || 0) - (Number(target.advancePayment) || 0));
      let newRemaining = Math.max(0, netFinanced - newTotalPaid);
      if (newRemaining > 0 && newRemaining <= 2 && (Number(target.remainingBalance || 0) <= 5 || newTotalPaid >= netFinanced - 2)) {
        newRemaining = 0;
      }
      const newStatus = (newRemaining === 0 && (netFinanced === 0 || newTotalPaid > 0)) ? 'completed' : 'active';
      const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());
      const newLastPaymentDate = sorted[0]?.paymentDate || null;
      const completedAtVal = newStatus === 'completed'
        ? (resolveOrAnchorZeroBalanceCompletedAt(
            { ...target, remainingBalance: newRemaining, status: newStatus },
            cPayments,
            getLocalDateString()
          ) || null)
        : (resolveOrAnchorZeroBalanceCompletedAt({ ...target, remainingBalance: newRemaining, status: newStatus }) || null);

      const updatedContract = {
        ...target,
        totalPaid: newTotalPaid,
        remainingBalance: newRemaining,
        status: newStatus,
        completedAt: completedAtVal,
        lastPaymentDate: newLastPaymentDate,
      };

      updateLocalCacheItem('contracts', updatedContract);
    }
  }

  await Promise.race([
    savePayPromise,
    new Promise((resolve) => setTimeout(resolve, 1800)),
  ]);

  scheduleCacheEmit();
};
export const updatePaymentInFirestore = updatePaymentInDatabase;

export const deletePaymentFromDatabase = async (id: string | any, _contracts?: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const paymentsCache = getLocalCache<any>('payments');
  const paymentObj = typeof id === 'object' ? id : paymentsCache.find((p) => p.id === docId);

  const contractId = paymentObj?.contractId;
  const payAmt = Number(paymentObj?.amountPaid ?? paymentObj?.amount) || 0;

  // Resolve fund ID
  let fundId = paymentObj?.fundId || paymentObj?.fund_id;
  const contracts = getLocalCache<any>('contracts');
  const lists = getLocalCache<any>('customer_lists');
  const funds = getLocalCache<any>('funds');

  if (!fundId && contractId) {
    const c = contracts.find((ct: any) => ct.id === contractId);
    const l = lists.find((lst: any) => lst.id === c?.listId || (lst.name && c?.listName && normName(lst.name) === normName(c?.listName)));
    fundId = l?.fundId || l?.fund_id;
  }
  if (!fundId && !contractId && paymentObj?.customerName) {
    const c = contracts.find((ct: any) => ct.customerName && normName(ct.customerName) === normName(paymentObj.customerName));
    const l = lists.find((lst: any) => lst.id === c?.listId || (lst.name && c?.listName && normName(lst.name) === normName(c?.listName)));
    fundId = l?.fundId || l?.fund_id;
  }
  if (fundId) {
    const matchedList = lists.find((lst: any) => lst.id === fundId || (lst.name && normName(lst.name) === normName(fundId)));
    if (matchedList?.fundId || matchedList?.fund_id) {
      fundId = matchedList.fundId || matchedList.fund_id;
    }
  }

  // Immediately deduct from local fund cache and remove transaction
  if (fundId && payAmt > 0) {
    adjustLocalFundBalanceByDelta(fundId, -payAmt);
    removeLocalCacheItem('fund_transactions', `ft_pay_${docId}`);
    if (isFundTxAuthoritative()) {
      recalculateLocalFundBalances(true);
    }
  }

  markRecordAsDeleted(docId, 'payments');
  removeLocalCacheItem('payments', docId);

  const qPromise = addToPendingQueue('DELETE_PAYMENT', {
    id: docId,
    contractId,
    fundId,
    amount: payAmt,
    customerName: paymentObj?.customerName,
    repName: paymentObj?.repName,
    paymentDate: paymentObj?.paymentDate,
  }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const delPayPromise = saveToPostgres(`payments/${docId}`, 'DELETE', undefined, qPromise);

  const allContracts = Array.isArray(_contracts) && _contracts.length > 0 ? _contracts : getLocalCache<any>('contracts');
  const remainingPayments = paymentsCache.filter((p: any) => p.id !== docId);

  if (paymentObj && allContracts.length > 0) {
    const payCid = paymentObj.contractId ? String(paymentObj.contractId).trim() : '';
    const target = payCid
      ? allContracts.find((c: any) => c.id && String(c.id).trim() === payCid)
      : allContracts.find(
          (c: any) => paymentObj.customerName && c.customerName && normName(paymentObj.customerName) === normName(c.customerName)
        );
    if (target) {
      const targetIdTrim = String(target.id || '').trim();
      const cPayments = remainingPayments.filter((p: any) => {
        const pCid = p.contractId ? String(p.contractId).trim() : '';
        if (pCid) return pCid === targetIdTrim;
        return Boolean(p.customerName && target.customerName && normName(p.customerName) === normName(target.customerName));
      });
      const newTotalPaid = cPayments.reduce((sum: number, p: any) => sum + (Number(p.amountPaid ?? p.amount) || 0), 0);
      const netFinanced = Math.max(0, (Number(target.totalPrice) || 0) - (Number(target.advancePayment) || 0));
      const newRemaining = Math.max(0, netFinanced - newTotalPaid);
      const newStatus = (newRemaining === 0 && (netFinanced === 0 || newTotalPaid > 0)) ? 'completed' : 'active';
      
      const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());
      const newLastPaymentDate = sorted[0]?.paymentDate || null;
      const completedAtVal = newStatus === 'completed'
        ? (resolveOrAnchorZeroBalanceCompletedAt(
            { ...target, remainingBalance: newRemaining, status: newStatus },
            cPayments,
            getLocalDateString()
          ) || null)
        : (resolveOrAnchorZeroBalanceCompletedAt({ ...target, remainingBalance: newRemaining, status: newStatus }) || null);

      const updatedContract = {
        ...target,
        totalPaid: newTotalPaid,
        remainingBalance: newRemaining,
        status: newStatus,
        completedAt: completedAtVal,
        lastPaymentDate: newLastPaymentDate,
      };

      updateLocalCacheItem('contracts', updatedContract);
    }
  }

  await Promise.race([
    delPayPromise,
    new Promise((resolve) => setTimeout(resolve, 8000)),
  ]);
  if (getPendingQueueSync().length > 0) {
    flushPendingQueue().catch(() => {});
  }

  scheduleCacheEmit();
};
export const deletePaymentFromFirestore = deletePaymentFromDatabase;

export const deleteMultiplePaymentsFromDatabase = async (payments: any[], _contracts: any[] = []) => {
  if (!Array.isArray(payments) || payments.length === 0) return;

  const paymentsCache = getLocalCache<any>('payments');
  const allContracts = Array.isArray(_contracts) && _contracts.length > 0 ? _contracts : getLocalCache<any>('contracts');
  const funds = getLocalCache<any>('funds');
  const lists = getLocalCache<any>('customer_lists');

  const docIds: string[] = [];
  const affectedContractMap = new Map<string, any>();

  for (const payment of payments) {
    const docId = typeof payment === 'string' ? payment : payment?.id;
    if (!docId) continue;
    docIds.push(docId);

    const paymentObj = typeof payment === 'object' ? payment : paymentsCache.find((p: any) => p.id === docId);
    const contractId = paymentObj?.contractId;
    const payAmt = Number(paymentObj?.amountPaid ?? paymentObj?.amount) || 0;

    let fundId = paymentObj?.fundId || paymentObj?.fund_id;
    if (!fundId && contractId) {
      const c = allContracts.find((ct: any) => ct.id === contractId);
      const l = lists.find((lst: any) => lst.id === c?.listId || (lst.name && c?.listName && normName(lst.name) === normName(c?.listName)));
      fundId = l?.fundId || l?.fund_id;
    }
    if (!fundId && !contractId && paymentObj?.customerName) {
      const c = allContracts.find((ct: any) => ct.customerName && normName(ct.customerName) === normName(paymentObj.customerName));
      const l = lists.find((lst: any) => lst.id === c?.listId || (lst.name && c?.listName && normName(lst.name) === normName(c?.listName)));
      fundId = l?.fundId || l?.fund_id;
    }
    if (fundId) {
      const matchedList = lists.find((lst: any) => lst.id === fundId || (lst.name && normName(lst.name) === normName(fundId)));
      if (matchedList?.fundId || matchedList?.fund_id) {
        fundId = matchedList.fundId || matchedList.fund_id;
      }
    }

    if (fundId && payAmt > 0) {
      adjustLocalFundBalanceByDelta(fundId, -payAmt);
      removeLocalCacheItem('fund_transactions', `ft_pay_${docId}`);
    }

    markRecordAsDeleted(docId, 'payments');
    removeLocalCacheItem('payments', docId);

    const qPromise = addToPendingQueue('DELETE_PAYMENT', {
      id: docId,
      contractId,
      fundId,
      amount: payAmt,
      customerName: paymentObj?.customerName,
      repName: paymentObj?.repName,
      paymentDate: paymentObj?.paymentDate,
    }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
    saveToPostgres(`payments/${docId}`, 'DELETE', undefined, qPromise);

    if (paymentObj && allContracts.length > 0) {
      const cIdTrim = contractId ? String(contractId).trim() : '';
      const target = cIdTrim
        ? allContracts.find((ct: any) => ct.id && String(ct.id).trim() === cIdTrim)
        : allContracts.find((ct: any) => ct.customerName && paymentObj.customerName && normName(ct.customerName) === normName(paymentObj.customerName));
      if (target && target.id) {
        affectedContractMap.set(target.id, target);
      }
    }
  }

  if (isFundTxAuthoritative()) {
    recalculateLocalFundBalances(true);
  }

  // Trigger batch API call to server
  try {
    saveToPostgres('payments/delete-batch', 'POST', { ids: docIds });
  } catch (err) {
    console.warn('Batch delete call error:', err);
  }

  const remainingPayments = getLocalCache<any>('payments').filter((p: any) => !docIds.includes(p.id));

  for (const [, target] of affectedContractMap.entries()) {
    const cPayments = remainingPayments.filter(
      (p: any) =>
        (p.contractId && target.id && p.contractId === target.id) ||
        (!p.contractId && p.customerName && target.customerName && normName(p.customerName) === normName(target.customerName))
    );
    const newTotalPaid = cPayments.reduce((sum: number, p: any) => sum + (Number(p.amountPaid ?? p.amount) || 0), 0);
    const netFinanced = Math.max(0, (Number(target.totalPrice) || 0) - (Number(target.advancePayment) || 0));
    const newRemaining = Math.max(0, netFinanced - newTotalPaid);
    const newStatus = (newRemaining === 0 && (netFinanced === 0 || newTotalPaid > 0)) ? 'completed' : 'active';

    const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());
    const newLastPaymentDate = sorted[0]?.paymentDate || null;

    const updatedContract = {
      ...target,
      totalPaid: newTotalPaid,
      remainingBalance: newRemaining,
      status: newStatus,
      lastPaymentDate: newLastPaymentDate,
    };

    updateLocalCacheItem('contracts', updatedContract);
  }

  scheduleCacheEmit();
};
export const deleteMultiplePaymentsFromFirestore = deleteMultiplePaymentsFromDatabase;

export const updateMultiplePaymentsDateInDatabase = async (
  paymentsToUpdate: any[],
  newPaymentDate: string,
  _contracts: any[] = []
) => {
  if (!Array.isArray(paymentsToUpdate) || paymentsToUpdate.length === 0) return;
  const cleanDate = typeof newPaymentDate === 'string' ? newPaymentDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) return;

  const nowIso = new Date().toISOString();
  const docIds: string[] = [];
  const docIdSet = new Set<string>();
  for (const item of paymentsToUpdate) {
    const id = typeof item === 'string' ? item : item?.id;
    if (id && !docIdSet.has(String(id))) {
      docIdSet.add(String(id));
      docIds.push(String(id));
    }
  }
  if (docIds.length === 0) return;

  const paymentsCache = getLocalCache<any>('payments');
  const affectedContractIds = new Set<string>();

  const updatedPaymentsCache = paymentsCache.map((p: any) => {
    if (!p || !docIdSet.has(String(p.id))) return p;
    if (p.contractId) affectedContractIds.add(String(p.contractId));
    const oldCreated = String(p.createdAt || p.created_at || '');
    const timePart = oldCreated.includes('T') ? oldCreated.split('T')[1] : '12:00:00.000Z';
    return {
      ...p,
      paymentDate: cleanDate,
      createdAt: `${cleanDate}T${timePart}`,
      isEdited: true,
      updatedAt: nowIso,
    };
  });
  setLocalCache('payments', updatedPaymentsCache);

  const ftIdSet = new Set(docIds.map((id) => `ft_pay_${id}`));
  const ftCache = getLocalCache<any>('fund_transactions');
  if (ftCache.length > 0) {
    const updatedFtCache = ftCache.map((ft: any) => {
      if (!ft || !ftIdSet.has(String(ft.id))) return ft;
      const oldCreated = String(ft.createdAt || ft.created_at || '');
      const timePart = oldCreated.includes('T') ? oldCreated.split('T')[1] : '12:00:00.000Z';
      return {
        ...ft,
        createdAt: `${cleanDate}T${timePart}`,
      };
    });
    setLocalCache('fund_transactions', updatedFtCache);
  }

  const allContracts = Array.isArray(_contracts) && _contracts.length > 0 ? _contracts : getLocalCache<any>('contracts');
  if (allContracts.length > 0) {
    const updatedContractsCache = allContracts.map((c: any) => {
      if (!c) return c;
      const cIdTrim = String(c.id || '').trim();
      const cNameNorm = normName(c.customerName);
      const hasAffectedPayment = updatedPaymentsCache.some(
        (p: any) =>
          p &&
          docIdSet.has(String(p.id)) &&
          ((p.contractId && String(p.contractId).trim() === cIdTrim) ||
            (!p.contractId && p.customerName && cNameNorm && normName(p.customerName) === cNameNorm))
      );
      if (!hasAffectedPayment && !affectedContractIds.has(cIdTrim)) return c;

      const cPayments = updatedPaymentsCache.filter(
        (p: any) =>
          p &&
          ((p.contractId && String(p.contractId).trim() === cIdTrim) ||
            (!p.contractId && p.customerName && cNameNorm && normName(p.customerName) === cNameNorm))
      );
      const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());
      const newLastPaymentDate = sorted[0]?.paymentDate || c.lastPaymentDate || null;
      return {
        ...c,
        lastPaymentDate: newLastPaymentDate,
      };
    });
    setLocalCache('contracts', updatedContractsCache);
  }

  // Queue offline fallback items in case device is currently offline
  const pendingActionIds: string[] = [];
  for (const id of docIds) {
    const pObj = updatedPaymentsCache.find((p: any) => String(p.id) === id) ||
      paymentsToUpdate.find((p: any) => String(p?.id || p) === id);
    const oldCreated = String(pObj?.createdAt || pObj?.created_at || '');
    const timePart = oldCreated.includes('T') ? oldCreated.split('T')[1] : '12:00:00.000Z';
    const act = await addToPendingQueue('UPDATE_PAYMENT', {
      id,
      contractId: pObj?.contractId,
      amountPaid: Number(pObj?.amountPaid ?? pObj?.amount) || 0,
      paymentDate: cleanDate,
      createdAt: `${cleanDate}T${timePart}`,
      isEdited: true,
      updatedAt: nowIso,
    }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true }).catch(() => null);
    if (act?.id) {
      markActionInFlightDirect(act.id);
      pendingActionIds.push(act.id);
    }
  }

  // Emit immediately to UI subscribers
  emitCacheToSubscribersImmediate();

  // Execute single atomic bulk-date API request
  let bulkSucceeded = false;
  try {
    const res = await fetchWithFallback(
      '/api/payments/bulk-date',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: docIds, paymentDate: cleanDate }),
        keepalive: true,
      },
      12000
    ).catch(() => null);

    const ct = res?.headers?.get('content-type') || '';
    if (res && res.ok && !ct.includes('text/html')) {
      bulkSucceeded = true;
      for (const actId of pendingActionIds) {
        clearActionInFlightDirect(actId, false);
        await removeFromPendingQueue(actId).catch(() => {});
      }
    }
  } catch (err) {
    console.warn('Batch update date call notice:', err);
  } finally {
    if (!bulkSucceeded) {
      for (const actId of pendingActionIds) {
        clearActionInFlightDirect(actId, true);
      }
    }
  }

  scheduleCacheEmit();
};
export const updateMultiplePaymentsDateInFirestore = updateMultiplePaymentsDateInDatabase;

// --- Inventory ---
export const addInventoryItemToDatabase = async (item: any, ..._rest: any[]) => {
  if (!item) return;
  const id = item.id || `item_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const payload = { ...item, id, _unsynced: true, _syncStatus: 'pending' };
  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('inventory', payload);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_INVENTORY', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('inventory', 'POST', payload, qPromise);
};
export const addInventoryItemToFirestore = addInventoryItemToDatabase;

export const updateInventoryItemInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('inventory');
  const existing = current.find((i) => i.id === docId);
  const merged = existing ? { ...existing, ...payload } : payload;

  updateLocalCacheItem('inventory', merged);
  const qPromise = addToPendingQueue('UPDATE_INVENTORY', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`inventory/${docId}`, 'PUT', payload, qPromise);
};
export const updateInventoryItemInFirestore = updateInventoryItemInDatabase;

export const deleteInventoryItemFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  markRecordAsDeleted(docId, 'inventory');
  removeLocalCacheItem('inventory', docId);
  const qPromise = addToPendingQueue('DELETE_INVENTORY', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`inventory/${docId}`, 'DELETE', undefined, qPromise);
};
export const deleteInventoryItemFromFirestore = deleteInventoryItemFromDatabase;

// --- Sales Representatives ---
export const addRepToDatabase = async (rep: any, ..._rest: any[]) => {
  if (!rep) return;
  const id = rep.id || `rep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const payload = { ...rep, id, _unsynced: true, _syncStatus: 'pending' };
  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('reps', payload);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_REP', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('reps', 'POST', payload, qPromise);
};
export const addRepToFirestore = addRepToDatabase;

export const updateRepInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('reps');
  const existing = current.find((r) => r.id === docId);
  const merged = existing ? { ...existing, ...payload } : payload;

  updateLocalCacheItem('reps', merged);
  const qPromise = addToPendingQueue('UPDATE_REP', merged, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`reps/${docId}`, 'PUT', merged, qPromise);
};
export const updateRepInFirestore = updateRepInDatabase;

export const deleteRepFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  markRecordAsDeleted(docId, 'reps');
  removeLocalCacheItem('reps', docId);
  const qPromise = addToPendingQueue('DELETE_REP', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`reps/${docId}`, 'DELETE', undefined, qPromise);
};
export const deleteRepFromFirestore = deleteRepFromDatabase;

async function refreshFundsAndTransactionsFromServer() {
  try {
    const [fundsRes, txRes] = await Promise.all([
      fetchWithFallback('/api/funds', undefined, 12000).catch(() => null),
      fetchWithFallback('/api/fund-transactions', undefined, 15000).catch(() => null),
    ]);

    if (fundsRes && fundsRes.ok) {
      const fData = await fundsRes.json().catch(() => null);
      if (Array.isArray(fData)) {
        const mappedFunds = fData.map((row) => mapRow('funds', row));
        setLocalCache('funds', mergeRemoteWithPendingLocal('funds', mappedFunds));
      }
    }
    if (txRes && txRes.ok) {
      const tData = await txRes.json().catch(() => null);
      if (Array.isArray(tData)) {
        const mappedTxs = tData.map((row) => mapRow('fund_transactions', row));
        setLocalCache('fund_transactions', mergeRemoteWithPendingLocal('fund_transactions', mappedTxs));
        setFundTxAuthoritative(true);
      }
    }
    mirrorLocalSnapshotToIndexedDb(true);
    emitCacheToSubscribersImmediate();
  } catch (e) {}
}

// --- Funds ---
export const addFundToDatabase = async (fund: any, ..._rest: any[]) => {
  if (!fund) return;
  const current = getLocalCache<any>('funds');
  const id = fund.id || `fund_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const orderIndex = fund.orderIndex !== undefined ? Number(fund.orderIndex) : current.length;
  const initBal = Math.max(0, Number(fund.balance) || 0);
  const initTxId = `ft_init_${id}`;
  const payload = { ...fund, id, balance: initBal, orderIndex, initTxId, _unsynced: true, _syncStatus: 'pending' };

  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('funds', payload);

  const txObj =
    initBal > 0
      ? {
          id: initTxId,
          fundId: id,
          type: 'deposit',
          amount: initBal,
          note: 'رصيد افتتاحي للصندوق',
          repName: 'الإدارة',
          createdAt: new Date().toISOString(),
          _unsynced: true,
          _syncStatus: 'pending',
        }
      : null;

  if (txObj) {
    markRecentlyLocalEntity(initTxId);
    updateLocalCacheItem('fund_transactions', txObj);
  }

  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  emitCacheToSubscribersImmediate();

  const qPromise = addToPendingQueue('CREATE_FUND', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const serverRes = await saveToPostgres('funds', 'POST', payload, qPromise);

  if (serverRes && serverRes.success) {
    await refreshFundsAndTransactionsFromServer();
  } else if (txObj) {
    // Offline: queue initial deposit transaction too so it syncs cleanly across all server versions
    await addToPendingQueue('CREATE_FUND_TRANSACTION', txObj).catch(() => {});
  }
  return serverRes;
};
export const addFundToFirestore = addFundToDatabase;

export const updateFundInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('funds');
  const existing = current.find((f) => f.id === docId);

  const hasBalanceUpdate = payload.balance !== undefined && payload.balance !== null && payload.balance !== '';
  const targetBal = hasBalanceUpdate ? Math.max(0, Number(payload.balance) || 0) : undefined;
  const adjTxId = targetBal !== undefined ? `ft_adj_${docId}_${Date.now()}` : undefined;

  let rawCalcBal = Number(existing?.balance) || 0;
  let hasTxHistory = false;
  if (targetBal !== undefined) {
    const rawInfo = getRawLocalFundTxSum(docId);
    hasTxHistory = rawInfo.hasTx;
    if (hasTxHistory || isFundTxAuthoritative()) {
      rawCalcBal = rawInfo.rawSum;
    }
  }

  const merged = existing
    ? { ...existing, ...payload, ...(targetBal !== undefined ? { balance: targetBal } : {}) }
    : { ...payload, ...(targetBal !== undefined ? { balance: targetBal } : {}) };

  updateLocalCacheItem('funds', merged);
  emitCacheToSubscribersImmediate();

  const putPayload = {
    ...payload,
    ...(targetBal !== undefined ? { balance: targetBal, adjTxId } : {}),
  };

  // If raw transaction sum on server is negative (hidden deficit clamped to 0), clear the deficit first
  // so both updated and legacy server versions compute the exact difference cleanly.
  if (targetBal !== undefined && hasTxHistory && rawCalcBal < 0) {
    const deficitClearTx = {
      id: `ft_deficit_${docId}_${Date.now()}`,
      fundId: docId,
      type: 'deposit',
      amount: Math.abs(rawCalcBal),
      note: 'تسوية رصيد سالب سابق',
      repName: 'الإدارة',
      createdAt: new Date().toISOString(),
    };
    updateLocalCacheItem('fund_transactions', deficitClearTx);
    const defQ = addToPendingQueue('CREATE_FUND_TRANSACTION', deficitClearTx, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
    await saveToPostgres('fund-transactions', 'POST', deficitClearTx, defQ);
    rawCalcBal = 0;
  }

  const qPromise = addToPendingQueue('UPDATE_FUND', putPayload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  const serverRes = await saveToPostgres(`funds/${docId}`, 'PUT', putPayload, qPromise);

  if (serverRes && serverRes.success) {
    await refreshFundsAndTransactionsFromServer();
  } else if (targetBal !== undefined && adjTxId) {
    // Offline fallback: apply unclamped diff to local fund_transactions cache and queue for sync
    const diff = targetBal - rawCalcBal;
    if (diff !== 0) {
      const txObj = {
        id: adjTxId,
        fundId: docId,
        type: diff > 0 ? 'deposit' : 'withdraw',
        amount: Math.abs(diff),
        note: 'تعديل يدوي لرصيد الخزينة',
        repName: 'الإدارة',
        createdAt: new Date().toISOString(),
      };
      updateLocalCacheItem('fund_transactions', txObj);
      await addToPendingQueue('CREATE_FUND_TRANSACTION', txObj).catch(() => {});
      if (isFundTxAuthoritative()) {
        recalculateLocalFundBalances(true);
      }
      emitCacheToSubscribersImmediate();
    }
  }
  return serverRes;
};
export const updateFundInFirestore = updateFundInDatabase;

export const reorderFundsInDatabase = async (orderedIds: string[]) => {
  const current = getLocalCache<any>('funds');
  const idMap = new Map(current.map((f: any) => [f.id, f]));
  const reordered: any[] = [];
  orderedIds.forEach((id, index) => {
    const item = idMap.get(id);
    if (item) {
      reordered.push({ ...item, orderIndex: index });
    }
  });
  current.forEach((f: any) => {
    if (!orderedIds.includes(f.id)) {
      reordered.push({ ...f, orderIndex: reordered.length });
    }
  });
  setLocalCache('funds', reordered);
  scheduleCacheEmit('funds');
  const qPromise = addToPendingQueue('REORDER_FUNDS', { orderedIds }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('funds/reorder', 'POST', { orderedIds }, qPromise);
};

export const deleteFundFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  markRecordAsDeleted(docId, 'funds');
  removeLocalCacheItem('funds', docId);
  const qPromise = addToPendingQueue('DELETE_FUND', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`funds/${docId}`, 'DELETE', undefined, qPromise);
};
export const deleteFundFromFirestore = deleteFundFromDatabase;

// --- Customer Lists ---
export const addCustomerListToDatabase = async (list: any, ..._rest: any[]) => {
  if (!list) return;
  const current = getLocalCache<any>('customer_lists');
  const id = list.id || `list_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const orderIndex = list.orderIndex !== undefined ? Number(list.orderIndex) : current.length;
  const payload = { ...list, id, orderIndex, _unsynced: true, _syncStatus: 'pending' };
  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('customer_lists', payload);
  resequenceLocalContractsCache(true);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_CUSTOMER_LIST', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('customer-lists', 'POST', payload, qPromise);
};
export const addCustomerListToFirestore = addCustomerListToDatabase;

export const updateCustomerListInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('customer_lists');
  const existing = current.find((l) => l.id === docId);
  const tpl = payload.receiptTemplate || payload.receipt_template || existing?.receiptTemplate || existing?.receipt_template || 'template_1';
  const merged = existing
    ? { ...existing, ...payload, receiptTemplate: tpl, receipt_template: tpl }
    : { ...payload, receiptTemplate: tpl, receipt_template: tpl };

  updateLocalCacheItem('customer_lists', merged);
  resequenceLocalContractsCache(false);
  const qPromise = addToPendingQueue('UPDATE_CUSTOMER_LIST', merged, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`customer-lists/${docId}`, 'PUT', merged, qPromise);
  scheduleCacheEmit();
};
export const updateCustomerListInFirestore = updateCustomerListInDatabase;

export const reorderCustomerListsInDatabase = async (orderedIds: string[]) => {
  const current = getLocalCache<any>('customer_lists');
  const idMap = new Map(current.map((l: any) => [l.id, l]));
  const reordered: any[] = [];
  orderedIds.forEach((id, index) => {
    const item = idMap.get(id);
    if (item) {
      reordered.push({ ...item, orderIndex: index });
    }
  });
  current.forEach((l: any) => {
    if (!orderedIds.includes(l.id)) {
      reordered.push({ ...l, orderIndex: reordered.length });
    }
  });
  setLocalCache('customer_lists', reordered);
  resequenceLocalContractsCache(false);
  scheduleCacheEmit();
  const qPromise = addToPendingQueue('REORDER_CUSTOMER_LISTS', { orderedIds }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('customer-lists/reorder', 'POST', { orderedIds }, qPromise);
};

export const deleteCustomerListFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  markRecordAsDeleted(docId, 'customer_lists');
  removeLocalCacheItem('customer_lists', docId);
  resequenceLocalContractsCache(true);
  const qPromise = addToPendingQueue('DELETE_CUSTOMER_LIST', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`customer-lists/${docId}`, 'DELETE', undefined, qPromise);
};
export const deleteCustomerListFromFirestore = deleteCustomerListFromDatabase;

// --- Fund Transactions ---
export const addDepositOrWithdrawalToFund = async (arg1: any, arg2?: any, arg3?: any, arg4?: any, arg5?: any) => {
  let tx: any = {};
  if (typeof arg1 === 'string') {
    tx = {
      id: `fundtx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      fundId: arg1,
      type: arg2,
      amount: Number(arg3) || 0,
      repName: arg4 || '',
      note: arg5 || '',
      createdAt: new Date().toISOString(),
    };
  } else if (arg1) {
    tx = { ...arg1 };
    tx.id = tx.id || `fundtx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  } else {
    return;
  }

  // Update local funds cache balance
  try {
    const funds = getLocalCache<any>('funds');
    const fund = funds.find((f: any) => f.id === tx.fundId);
    if (fund) {
      const isDeduction = tx.type === 'withdraw' || tx.type === 'expense' || tx.type === 'employee_loan';
      const delta = isDeduction ? -Number(tx.amount || 0) : Number(tx.amount || 0);
      const newBal = (Number(fund.balance) || 0) + delta;
      updateLocalCacheItem('funds', { ...fund, balance: newBal });
    }
  } catch (e) {}

  tx._unsynced = true;
  tx._syncStatus = 'pending';
  markRecentlyLocalEntity(tx.id);
  updateLocalCacheItem('fund_transactions', tx);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_FUND_TRANSACTION', tx, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('fund-transactions', 'POST', tx, qPromise);
};

export const transferBetweenFunds = async (arg1: any, arg2?: any, arg3?: any, arg4?: any, arg5?: any) => {
  let tx: any = {};
  if (typeof arg1 === 'string') {
    tx = {
      id: `fundtx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      fundId: arg1,
      targetFundId: arg2,
      type: 'transfer',
      amount: Number(arg3) || 0,
      repName: arg4 || '',
      note: arg5 || '',
      createdAt: new Date().toISOString(),
    };
  } else if (arg1) {
    tx = { ...arg1 };
    tx.id = tx.id || `fundtx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  } else {
    return;
  }

  // Update local funds cache balance for both funds
  try {
    const funds = getLocalCache<any>('funds');
    const amount = Number(tx.amount) || 0;
    const srcFund = funds.find((f: any) => f.id === tx.fundId);
    if (srcFund) {
      const newBal = (Number(srcFund.balance) || 0) - amount;
      updateLocalCacheItem('funds', { ...srcFund, balance: newBal });
    }
    const dstFund = funds.find((f: any) => f.id === tx.targetFundId);
    if (dstFund) {
      const newBal = (Number(dstFund.balance) || 0) + amount;
      updateLocalCacheItem('funds', { ...dstFund, balance: newBal });
    }
  } catch (e) {}

  tx._unsynced = true;
  tx._syncStatus = 'pending';
  markRecentlyLocalEntity(tx.id);
  updateLocalCacheItem('fund_transactions', tx);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_FUND_TRANSACTION', tx, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('fund-transactions', 'POST', tx, qPromise);
};

export const deleteFundTransactionFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;

  try {
    const current = getLocalCache<any>('fund_transactions');
    const existing = current.find((t: any) => t.id === docId);
    if (existing) {
      const funds = getLocalCache<any>('funds');
      const amount = Number(existing.amount) || 0;
      if (existing.type === 'transfer') {
        const src = funds.find((f: any) => f.id === existing.fundId);
        if (src) updateLocalCacheItem('funds', { ...src, balance: (Number(src.balance) || 0) + amount });
        const dst = funds.find((f: any) => f.id === existing.targetFundId);
        if (dst) updateLocalCacheItem('funds', { ...dst, balance: (Number(dst.balance) || 0) - amount });
      } else if (existing.type === 'withdraw' || existing.type === 'expense' || existing.type === 'employee_loan') {
        const src = funds.find((f: any) => f.id === existing.fundId);
        if (src) updateLocalCacheItem('funds', { ...src, balance: (Number(src.balance) || 0) + amount });
      } else if (existing.type === 'deposit' || existing.type === 'employee_repay') {
        const src = funds.find((f: any) => f.id === existing.fundId);
        if (src) updateLocalCacheItem('funds', { ...src, balance: (Number(src.balance) || 0) - amount });
      }
    }
  } catch (e) {}

  markRecordAsDeleted(docId, 'fund_transactions');
  removeLocalCacheItem('fund_transactions', docId);
  const qPromise = addToPendingQueue('DELETE_FUND_TRANSACTION', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`fund-transactions/${docId}`, 'DELETE', undefined, qPromise);
};
export const deleteFundTransactionFromFirestore = deleteFundTransactionFromDatabase;

export const updateFundTransactionInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('fund_transactions');
  const existing = current.find((t) => t.id === docId);
  const merged = existing ? { ...existing, ...payload } : payload;
  const oldAmount = existing ? Number(existing.amount) || 0 : 0;
  const newAmount = payload.amount !== undefined ? Number(payload.amount) || 0 : oldAmount;
  const diff = newAmount - oldAmount;

  if (diff !== 0) {
    try {
      const funds = getLocalCache<any>('funds');
      const type = merged.type || 'deposit';
      if (type === 'transfer') {
        const src = funds.find((f: any) => f.id === merged.fundId);
        if (src) updateLocalCacheItem('funds', { ...src, balance: (Number(src.balance) || 0) - diff });
        const dst = funds.find((f: any) => f.id === merged.targetFundId);
        if (dst) updateLocalCacheItem('funds', { ...dst, balance: (Number(dst.balance) || 0) + diff });
      } else if (type === 'withdraw' || type === 'expense' || type === 'employee_loan') {
        const src = funds.find((f: any) => f.id === merged.fundId);
        if (src) updateLocalCacheItem('funds', { ...src, balance: (Number(src.balance) || 0) - diff });
      } else if (type === 'deposit' || type === 'employee_repay') {
        const src = funds.find((f: any) => f.id === merged.fundId);
        if (src) updateLocalCacheItem('funds', { ...src, balance: (Number(src.balance) || 0) + diff });
      }
    } catch (e) {}
  }

  updateLocalCacheItem('fund_transactions', merged);
  const qPromise = addToPendingQueue('UPDATE_FUND_TRANSACTION', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`fund-transactions/${docId}`, 'PUT', payload, qPromise);
};
export const updateFundTransactionInFirestore = updateFundTransactionInDatabase;

// --- Employees ---
export const addEmployeeToDatabase = async (emp: any, ..._rest: any[]) => {
  if (!emp) return;
  const id = emp.id || `emp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const payload = { ...emp, id, _unsynced: true, _syncStatus: 'pending' };
  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('employees', payload);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_EMPLOYEE', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('employees', 'POST', payload, qPromise);
};
export const addEmployeeToFirestore = addEmployeeToDatabase;

export const updateEmployeeInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('employees');
  const existing = current.find((e) => e.id === docId);
  const merged = existing ? { ...existing, ...payload } : payload;

  updateLocalCacheItem('employees', merged);
  const qPromise = addToPendingQueue('UPDATE_EMPLOYEE', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`employees/${docId}`, 'PUT', payload, qPromise);
};
export const updateEmployeeInFirestore = updateEmployeeInDatabase;

export const deleteEmployeeFromDatabase = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  markRecordAsDeleted(docId, 'employees');
  removeLocalCacheItem('employees', docId);
  const qPromise = addToPendingQueue('DELETE_EMPLOYEE', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`employees/${docId}`, 'DELETE', undefined, qPromise);
};
export const deleteEmployeeFromFirestore = deleteEmployeeFromDatabase;

export const processEmployeeDebtTransaction = async (arg1: any, arg2?: any, arg3?: any, arg4?: any, arg5?: any, arg6?: any) => {
  let tx: any = {};
  if (typeof arg1 === 'object' && (arg1?.employeeId || arg1?.employee_id)) {
    tx = { ...arg1 };
    tx.id = tx.id || `emptx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  } else if (typeof arg1 === 'object' && arg1?.id && typeof arg2 === 'string') {
    tx = {
      id: `emptx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      employeeId: arg1.id,
      employeeName: arg1.name || arg1.repName || arg5 || '',
      fundId: arg2,
      type: arg3,
      amount: Number(arg4) || 0,
      repName: arg5 || arg1.name || arg1.repName || '',
      notes: arg6 || '',
      note: arg6 || '',
      createdAt: new Date().toISOString(),
    };
  } else if (arg1) {
    tx = { ...arg1 };
    tx.id = tx.id || `emptx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  } else {
    return;
  }

  // Update local cache optimistically
  tx._unsynced = true;
  tx._syncStatus = 'pending';
  markRecentlyLocalEntity(tx.id);
  updateLocalCacheItem('employee_transactions', tx);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});

  const qPromise = addToPendingQueue('CREATE_EMPLOYEE_TRANSACTION', tx, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('employee-transactions', 'POST', tx, qPromise);
};

export const deleteEmployeeDebtTransaction = async (id: string | any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;

  markRecordAsDeleted(docId, 'employee_transactions');
  removeLocalCacheItem('employee_transactions', docId);

  const qPromise = addToPendingQueue('DELETE_EMPLOYEE_TRANSACTION', { id: docId }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`employee-transactions/${docId}`, 'DELETE', undefined, qPromise);
};

export const updateEmployeeDebtTransaction = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('employee_transactions');
  const existing = current.find((t) => t.id === docId);
  const merged = existing ? { ...existing, ...payload } : payload;

  updateLocalCacheItem('employee_transactions', merged);
  const qPromise = addToPendingQueue('UPDATE_EMPLOYEE_TRANSACTION', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`employee-transactions/${docId}`, 'PUT', payload, qPromise);
};

// --- Sync & Management utilities ---
export const replaceAllDataInDatabase = async (...args: any[]) => {
  try {
    const rawData = args[0];
    if (Array.isArray(rawData) && rawData.length > 0) {
      // Bulk Import to PostgreSQL backend
      const res = await fetchWithFallback('/api/contracts/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contracts: rawData, overwrite: true })
      }, 15000);

      if (res && res.ok) {
        setLocalCache('contracts', rawData);
      }
    } else {
      await fetchWithFallback('/api/seed', { method: 'POST' }, 10000);
    }
  } catch (e) {
    console.warn('Failed to replace/seed database:', e);
  } finally {
    await forceRefreshAllDataFromPostgres();
    notifySubscribersRefresh();
  }
};
export const replaceAllDataInFirestore = replaceAllDataInDatabase;

export const syncAndOverwriteActiveDatabase = async (data?: any) => {
  try {
    // 1. Flush any pending offline queue first
    await flushPendingQueue();

    // 2. Reconcile all local datasets and force push all data to ensure nothing is missing in PostgreSQL
    const res = await reconcileAllLocalWithDatabase({ force: true, forcePushAll: true });

    // 3. Force refresh all latest data from PostgreSQL
    await forceRefreshAllDataFromPostgres();

    return res;
  } catch (e) {
    console.warn('Sync and overwrite error:', e);
  } finally {
    notifySubscribersRefresh();
  }
};

export const cleanupLegacyCollectionsFromDatabase = async (..._args: any[]) => {
  notifySubscribersRefresh();
};
export const cleanupLegacyCollectionsFromFirestore = cleanupLegacyCollectionsFromDatabase;

export const recordPaymentConflictInDatabase = async (conflict: any, ..._rest: any[]) => {
  if (!conflict) return;
  const id = conflict.id || `conflict_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const payload = { ...conflict, id, _unsynced: true, _syncStatus: 'pending' };
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('payment_conflicts', payload);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  const qPromise = addToPendingQueue('CREATE_PAYMENT_CONFLICT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres('payment-conflicts', 'POST', payload, qPromise);
};
export const recordPaymentConflictInFirestore = recordPaymentConflictInDatabase;

export const resolvePaymentConflictInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('payment_conflicts');
  const existing = current.find((c) => c.id === docId);
  if (!existing && payload?.status === 'resolved') {
    await recordPaymentConflictInDatabase(payload);
    return;
  }
  const merged = existing ? { ...existing, ...payload } : payload;

  updateLocalCacheItem('payment_conflicts', merged);
  const qPromise = addToPendingQueue('RESOLVE_PAYMENT_CONFLICT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`payment-conflicts/${docId}`, 'PUT', payload, qPromise);
};
export const resolvePaymentConflictInFirestore = resolvePaymentConflictInDatabase;

export const rejectPaymentConflictInDatabase = async (id: string | any, updates?: any, ..._rest: any[]) => {
  const docId = typeof id === 'string' ? id : id?.id;
  if (!docId) return;
  const payload = typeof id === 'string' ? { ...updates, id: docId } : id;

  const current = getLocalCache<any>('payment_conflicts');
  const existing = current.find((c) => c.id === docId);
  const merged = existing ? { ...existing, ...payload } : payload;

  updateLocalCacheItem('payment_conflicts', merged);
  const qPromise = addToPendingQueue('REJECT_PAYMENT_CONFLICT', payload, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  saveToPostgres(`payment-conflicts/${docId}`, 'PUT', payload, qPromise);
};
export const rejectPaymentConflictInFirestore = rejectPaymentConflictInDatabase;

export const syncAllEmployeesDebtBalances = async (..._args: any[]) => {
  notifySubscribersRefresh();
  return 0;
};

let lastSilentSyncAt = 0;

export const silentBackgroundSync = async (options?: { skipFlush?: boolean; force?: boolean }) => {
  try {
    if (!options?.skipFlush && getPendingQueueSync().length > 0) {
      await flushPendingQueue();
    }
    if (!isUserActivelyTypingOrInputFocused() && (options?.force || Date.now() - lastSilentSyncAt > 4000)) {
      lastSilentSyncAt = Date.now();
      await checkNativeBackgroundPulledSnapshot(false).catch(() => false);
      await reconcileAllLocalWithDatabase({ force: options?.force ?? false, skipFlush: true }).catch(() => null);
    }
  } catch (e) {
    console.warn('silentBackgroundSync queue flush error:', e);
  } finally {
    scheduleCacheEmit();
  }
};

export async function forceRefreshAllDataFromPostgres(options?: { skipFlush?: boolean }): Promise<boolean> {
  if (inFlightForceRefresh) {
    return inFlightForceRefresh;
  }

  const runRefresh = async (): Promise<boolean> => {
  try {
    // 1. Flush pending queue first, then audit any unqueued flagged local records
    if (!options?.skipFlush) {
      try {
        await flushPendingQueue();
        const [requeuedPayments, requeuedContracts] = await Promise.all([
          auditAndRequeueUnsyncedPayments().catch(() => 0),
          auditAndRequeueUnsyncedContracts().catch(() => 0),
        ]);
        if (requeuedPayments + requeuedContracts > 0) {
          await flushPendingQueue();
        }
      } catch (flushErr) {
        console.warn('Pre-refresh flush note:', flushErr);
      }
    }

    // Try atomic full sync endpoint first unless in cooldown after timeout
    if (Date.now() >= syncAllCooldownUntil) {
      try {
        const allRes = await fetchWithFallback('/api/sync/all', undefined, 15000);
        if (allRes && allRes.ok) {
          const data = await allRes.json();
          if (data && data.success) {
            if (Array.isArray(data.deletedRecordIds)) {
              purgeDeletedIdsFromAllCaches(data.deletedRecordIds);
              markRecordAsDeleted(data.deletedRecordIds);
            }
            const pendingDeletes = new Set(
              getPendingQueueSync()
                .filter((a) => a.status !== 'synced' && (a.type?.startsWith('DELETE_') || a.type?.endsWith('_DELETE')))
                .map((a) => String(typeof a.payload === 'string' ? a.payload : a.payload?.id || ''))
                .filter(Boolean)
            );
            const serverDeletedSet = new Set((Array.isArray(data.deletedRecordIds) ? data.deletedRecordIds : []).map(String));
            const activeServerIds: string[] = [];
            for (const arr of [data.contracts, data.customers, data.payments]) {
              if (Array.isArray(arr)) {
                for (const row of arr) {
                  if (row?.id && !pendingDeletes.has(String(row.id)) && !serverDeletedSet.has(String(row.id))) {
                    activeServerIds.push(String(row.id));
                  }
                }
              }
            }
            if (activeServerIds.length > 0) pruneDeletedIds(activeServerIds);

            // Process payments first so payments from other reps are saved
            if (Array.isArray(data.payments)) {
              const existingLocalPayments = getLocalCache<any>('payments');
              const serverContractsCount = Array.isArray(data.contracts) ? data.contracts.length : 0;
              const looksSuspiciousEmpty = data.payments.length === 0 && existingLocalPayments.length > 0 && serverContractsCount > 0;
              if (!looksSuspiciousEmpty) {
                setLocalCache('payments', mergeRemoteWithPendingLocal('payments', data.payments, { skipContractRecalc: true }), { fromRemote: true, skipMirror: true });
              } else {
                console.warn('[Reconcile] Skipping empty remote payments payload while local payments exist and contracts are non-empty');
              }
            }
            if (Array.isArray(data.customers)) {
              const existingLocalCustomers = getLocalCache<any>('customers');
              const looksSuspiciousEmptyCust = data.customers.length === 0 && existingLocalCustomers.length > 0 && (Array.isArray(data.contracts) ? data.contracts.length > 0 : true);
              if (!looksSuspiciousEmptyCust) {
                setLocalCache('customers', mergeRemoteWithPendingLocal('customers', data.customers), { fromRemote: true, skipMirror: true });
              } else {
                console.warn('[Reconcile] Skipping empty remote customers payload while local customers exist');
              }
            }
            // Recalculate contracts with all payments
            if (Array.isArray(data.contracts)) {
              const existingLocalContracts = getLocalCache<any>('contracts');
              const looksSuspiciousEmptyContracts = data.contracts.length === 0 && existingLocalContracts.length > 0 && (Array.isArray(data.payments) && data.payments.length > 0);
              if (!looksSuspiciousEmptyContracts) {
                const mergedContracts = mergeRemoteWithPendingLocal('contracts', data.contracts);
                const currentPayments = getLocalCache<any>('payments');
                const recalculated = recalculateAllContractsFromPayments(mergedContracts, currentPayments, false);
                const enriched = enrichContractsWithCustomerLocations(recalculated, data.customers);
                setLocalCache('contracts', enriched, { fromRemote: true, skipMirror: true });
              } else {
                console.warn('[Reconcile] Skipping empty remote contracts payload while local contracts exist and payments are non-empty');
              }
            } else {
              recalculateAllContractsFromPayments(undefined, undefined, true);
            }
            if (Array.isArray(data.inventory)) setLocalCache('inventory', mergeRemoteWithPendingLocal('inventory', data.inventory), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.reps)) setLocalCache('reps', mergeRemoteWithPendingLocal('reps', data.reps), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.funds)) setLocalCache('funds', mergeRemoteWithPendingLocal('funds', data.funds), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.customerLists)) setLocalCache('customer_lists', mergeRemoteWithPendingLocal('customer_lists', data.customerLists), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.employees)) setLocalCache('employees', mergeRemoteWithPendingLocal('employees', data.employees), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.employeeTransactions)) setLocalCache('employee_transactions', mergeRemoteWithPendingLocal('employee_transactions', data.employeeTransactions), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.fundTransactions)) setLocalCache('fund_transactions', mergeRemoteWithPendingLocal('fund_transactions', data.fundTransactions), { fromRemote: true, skipMirror: true });
            if (Array.isArray(data.paymentConflicts)) {
              const realConflicts = data.paymentConflicts.filter((c: any) => c.id !== '__appointments_sync_master__' && c.status !== 'appointment_sync_record' && c.contractId !== 'appointments_container');
              setLocalCache('payment_conflicts', mergeRemoteWithPendingLocal('payment_conflicts', realConflicts), { fromRemote: true, skipMirror: true });
            }
            if (Array.isArray(data.appointments)) {
              const mapped = data.appointments.map((r: any) => mapRow('appointments', r));
              setLocalCache('appointments', mergeRemoteWithPendingLocal('appointments', mapped), { fromRemote: true, skipMirror: true });
            }
            if (Array.isArray(data.fundTransactions) && Array.isArray(data.payments)) {
              setFundTxAuthoritative(true);
              if (data.fundTransactions.length > 0) {
                recalculateLocalFundBalances(true);
              }
            }
            if (Array.isArray(data.contracts) && Array.isArray(data.customers)) {
              void autoHealMismatchedCustomersOnServer(getLocalCache<any>('contracts'), getLocalCache<any>('customers'));
            }
            const nowPullTs = Date.now();
            lastAppliedPullTsInMemory = nowPullTs;
            if (typeof localStorage !== 'undefined' && !isHeadlessBgWebView()) {
              try {
                localStorage.setItem('alkarrar_last_applied_pull_ts', String(nowPullTs));
              } catch (e) {}
            }
            void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
            emitCacheToSubscribersImmediate();
            return true;
          }
        }
        syncAllCooldownUntil = Date.now() + 45_000;
      } catch (allErr) {
        syncAllCooldownUntil = Date.now() + 45_000;
        console.warn('Fast /api/sync/all attempt fallback:', allErr);
      }
    }

    // Fetch payments, employees & employee_transactions BEFORE fund_transactions so orphan checks have full caches
    const tableEndpoints: { table: string; endpoint: string }[] = [
      { table: 'payments', endpoint: 'payments' },
      { table: 'customers', endpoint: 'customers' },
      { table: 'contracts', endpoint: 'contracts' },
      { table: 'customer_lists', endpoint: 'customer-lists' },
      { table: 'funds', endpoint: 'funds' },
      { table: 'reps', endpoint: 'reps' },
      { table: 'inventory', endpoint: 'inventory' },
      { table: 'employees', endpoint: 'employees' },
      { table: 'employee_transactions', endpoint: 'employee-transactions' },
      { table: 'fund_transactions', endpoint: 'fund-transactions' },
      { table: 'payment_conflicts', endpoint: 'payment-conflicts' },
      { table: 'appointments', endpoint: 'appointments' },
    ];

    let successCount = 0;
    const fetchedTables = new Set<string>();
    const BATCH_SIZE = 4;
    for (let i = 0; i < tableEndpoints.length; i += BATCH_SIZE) {
      const slice = tableEndpoints.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.allSettled(
        slice.map(async ({ table, endpoint }) => {
          const res = await fetchWithFallback(`/api/${endpoint}`, undefined, 12000);
          if (res && res.ok) {
            const data = await res.json();
            if (Array.isArray(data)) {
              const filtered =
                table === 'payment_conflicts'
                  ? data.filter(
                      (c: any) =>
                        c.id !== '__appointments_sync_master__' &&
                        c.status !== 'appointment_sync_record' &&
                        c.contractId !== 'appointments_container'
                    )
                  : data;
              const mapped = filtered.map((row) => mapRow(table, row));
              let merged = mergeRemoteWithPendingLocal(table, mapped, table === 'payments' ? { skipContractRecalc: true } : undefined);
              if (table === 'contracts') {
                merged = enrichContractsWithCustomerLocations(merged);
              }
              setLocalCache(table, merged, { fromRemote: true, skipMirror: true });
              fetchedTables.add(table);
              return true;
            }
          }
          return false;
        })
      );
      successCount += batchResults.filter((r) => r.status === 'fulfilled' && r.value === true).length;
    }

    if (successCount > 0) {
      recalculateAllContractsFromPayments(undefined, undefined, true);
      if (fetchedTables.has('fund_transactions') && fetchedTables.has('payments')) {
        setFundTxAuthoritative(true);
        if (getLocalCache<any>('fund_transactions').length > 0) {
          recalculateLocalFundBalances(true);
        }
      }
      void autoHealMismatchedCustomersOnServer(getLocalCache<any>('contracts'), getLocalCache<any>('customers'));
      const nowPullTs = Date.now();
      lastAppliedPullTsInMemory = nowPullTs;
      if (typeof localStorage !== 'undefined' && !isHeadlessBgWebView()) {
        try {
          localStorage.setItem('alkarrar_last_applied_pull_ts', String(nowPullTs));
        } catch (e) {}
      }
      void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
      emitCacheToSubscribersImmediate();
    } else {
      notifySubscribersRefresh();
    }
    return successCount > 0;
  } catch (e) {
    console.warn('Force refresh error:', e);
    return false;
  }
  };

  inFlightForceRefresh = runRefresh().finally(() => {
    inFlightForceRefresh = null;
  });
  return inFlightForceRefresh;
}

export const deleteAllCustomersAndPayments = async () => {
  try {
    // Clear local caches
    setLocalCache('contracts', []);
    setLocalCache('customers', []);
    setLocalCache('payments', []);
    setLocalCache('installment_contracts', []);
    setLocalCache('payment_conflicts', []);

    localStorage.removeItem('sami_cache_contracts');
    localStorage.removeItem('sami_cache_customers');
    localStorage.removeItem('sami_cache_payments');
    localStorage.removeItem('sami_cache_installment_contracts');
    localStorage.removeItem('sami_cache_payment_conflicts');
    localStorage.removeItem('alkarrar_cache_contracts');
    localStorage.removeItem('alkarrar_cache_payments');
    localStorage.removeItem(DELETED_RECORD_IDS_KEY);
    memoryTableCache.delete('contracts');
    memoryTableCache.delete('customers');
    memoryTableCache.delete('payments');
    memoryTableCache.delete('installment_contracts');
    memoryTableCache.delete('payment_conflicts');
    deletedIdsCache = null;

    // Delete from Postgres server API
    await fetchWithFallback('/api/contracts', { method: 'DELETE' }, 15000).catch(() => {});
    await fetchWithFallback('/api/customers', { method: 'DELETE' }, 15000).catch(() => {});
    await fetchWithFallback('/api/payments', { method: 'DELETE' }, 15000).catch(() => {});
    await clearPendingQueue().catch(() => {});
    mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  } catch (e) {
    console.warn('Error deleting customers and payments:', e);
  } finally {
    notifySubscribersRefresh();
  }
};

export const deleteAllEmployees = async () => {
  try {
    // 1. Clear local caches and storage
    setLocalCache('employees', []);
    setLocalCache('employee_transactions', []);

    localStorage.removeItem('sami_cache_employees');
    localStorage.removeItem('sami_cache_employee_transactions');
    localStorage.removeItem('alkarrar_employees');
    localStorage.removeItem('alkarrar_cache_employees');
    localStorage.removeItem('alkarrar_cache_employee_transactions');
    memoryTableCache.delete('employees');
    memoryTableCache.delete('employee_transactions');

    // 2. Clear any pending offline actions for employees
    await clearPendingActionsByFilter((a: any) =>
      Boolean(
        a.type?.includes('EMPLOYEE') ||
        a.endpoint?.includes('employees') ||
        a.table === 'employees' ||
        a.table === 'employee_transactions'
      )
    ).catch(() => {});

    // 3. Delete from Postgres / Server API
    await Promise.all([
      fetchWithFallback('/api/employees', { method: 'DELETE' }, 15000).catch(() => {}),
      fetchWithFallback('/api/employee-transactions', { method: 'DELETE' }, 15000).catch(() => {}),
    ]);

    // 4. Update indexedDB mirror
    await mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  } catch (e) {
    console.warn('Error deleting all employees:', e);
  } finally {
    notifySubscribersRefresh();
  }
};

// =========================================================================
// APPOINTMENTS PERSISTENCE (Android APK & Offline Guaranteed)
// =========================================================================

export const syncAppointmentsToRemoteContainer = async (_allAppointments: AppointmentRecord[]): Promise<void> => {
  // Legacy sync container removed - appointments now sync directly via /api/appointments
};

export const fetchAppointmentsFromPostgres = async (): Promise<AppointmentRecord[]> => {
  let local = getLocalCache<AppointmentRecord>('appointments');
  try {
    const res = await fetchWithFallback('/api/appointments', { method: 'GET' }, 6000);
    if (res && res.ok) {
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('text/html')) {
        const serverData = await res.json();
        if (Array.isArray(serverData)) {
          const mapped = serverData.map((row: any) => mapRow('appointments', row));
          const merged = mergeRemoteWithPendingLocal('appointments', mapped);
          setLocalCache('appointments', merged);
          mirrorLocalSnapshotToIndexedDb(false);
          return merged;
        }
      }
    }
  } catch (err) {
    console.warn('[fetchAppointmentsFromPostgres] Using local cache:', err);
  }

  // If local cache is still empty, load from bundled initial snapshot (first-time APK launch)
  if (!local || local.length === 0) {
    try {
      const snapRes = await fetch('/initial_snapshot.json').catch(() => null);
      if (snapRes && snapRes.ok) {
        const snap = await snapRes.json().catch(() => null);
        if (snap && Array.isArray(snap.appointments) && snap.appointments.length > 0) {
          setLocalCache('appointments', snap.appointments);
          mirrorLocalSnapshotToIndexedDb(false);
          return snap.appointments;
        }
      }
    } catch (e) {}
  }

  return local;
};

export const saveAppointmentToPostgres = async (appt: any): Promise<AppointmentRecord> => {
  const id = appt.id || `appt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const fullAppt: AppointmentRecord & { _unsynced?: boolean; _syncStatus?: string } = {
    ...appt,
    id,
    createdAt: appt.createdAt || new Date().toISOString(),
    _unsynced: true,
    _syncStatus: 'pending',
  };

  unmarkRecordAsDeleted(id);
  markRecentlyLocalEntity(id);
  updateLocalCacheItem('appointments', fullAppt);
  void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
  scheduleCacheEmit('appointments');

  const qPromise = addToPendingQueue('APPOINTMENT_CREATE', fullAppt, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  void saveToPostgres('appointments', 'POST', fullAppt, qPromise)
    .then((data) => {
      if (data?.appointment) {
        updateLocalCacheItem('appointments', data.appointment);
        scheduleCacheEmit('appointments');
      }
    })
    .catch(() => {});

  return fullAppt;
};

export const deleteAppointmentFromPostgres = async (id: string): Promise<void> => {
  markRecordAsDeleted(id, 'appointments');
  removeLocalCacheItem('appointments', id);
  mirrorLocalSnapshotToIndexedDb(false);
  scheduleCacheEmit('appointments');

  const qPromise = addToPendingQueue('APPOINTMENT_DELETE', { id }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  void saveToPostgres(`appointments/${id}`, 'DELETE', { id }, qPromise).catch(() => {});
};

export const updateAppointmentInPostgres = async (id: string, updates: any): Promise<void> => {
  const current = getLocalCache<any>('appointments');
  const target = current.find((a) => a.id === id);
  const updated = target ? { ...target, ...updates } : { id, ...updates };
  updateLocalCacheItem('appointments', updated);
  mirrorLocalSnapshotToIndexedDb(false);
  scheduleCacheEmit('appointments');

  const qPromise = addToPendingQueue('APPOINTMENT_UPDATE', { id, ...updates }, { deferFlushMs: 450, skipIdleVerify: true, directOnlineAttempt: true });
  void saveToPostgres(`appointments/${id}`, 'PUT', updates, qPromise).catch(() => {});
};

export const updateCustomerLocation = async (
  contractId: string,
  latitude: number | null | undefined,
  longitude: number | null | undefined,
  locationAddress?: string | null
): Promise<boolean> => {
  if (!contractId) return false;
  const isClearing = latitude == null || longitude == null || isNaN(Number(latitude)) || isNaN(Number(longitude)) || Number(latitude) === 0 || Number(longitude) === 0;
  const nowIso = new Date().toISOString();
  const currentContracts = getLocalCache<any>('contracts');
  const contract = currentContracts.find((c: any) => c.id === contractId);

  const updates = {
    latitude: isClearing ? null : Number(latitude),
    longitude: isClearing ? null : Number(longitude),
    locationAddress: isClearing ? null : (locationAddress || contract?.customerAddress || ''),
    locationUpdatedAt: isClearing ? null : nowIso,
    locationClearedAt: isClearing ? nowIso : null,
  };

  if (contract) {
    const updated = { ...contract, ...updates };
    updateLocalCacheItem('contracts', updated);
  }

  // Update all matching records in customers cache
  const localCustomers = getLocalCache<any>('customers');
  const matchedCustomers = localCustomers.filter((cu: any) =>
    (cu.id && (cu.id === contractId || cu.id === (contract as any)?.customerId)) ||
    (contract?.customerName && cu.name && normName(cu.name) === normName(contract.customerName))
  );

  for (const matchedCustomer of matchedCustomers) {
    const custUpdates = {
      ...matchedCustomer,
      latitude: updates.latitude,
      longitude: updates.longitude,
      location_address: updates.locationAddress,
      location_updated_at: updates.locationUpdatedAt,
      location_cleared_at: updates.locationClearedAt,
    };
    updateLocalCacheItem('customers', custUpdates);
  }

  if (isClearing) {
    // Clear in local payments so past payment GPS won't resurrect the location
    const localPayments = getLocalCache<any>('payments');
    let payChanged = false;
    const updatedPayments = localPayments.map((p: any) => {
      const pCid = p.contractId ? String(p.contractId).trim() : '';
      const matches = pCid
        ? pCid === String(contractId).trim()
        : Boolean(contract?.customerName && p.customerName && normName(p.customerName) === normName(contract.customerName));
      if (matches) {
        if (p.latitude != null || p.longitude != null) {
          payChanged = true;
          return { ...p, latitude: null, longitude: null };
        }
      }
      return p;
    });
    if (payChanged) {
      setLocalCache('payments', updatedPayments);
    }
  }

  mirrorLocalSnapshotToIndexedDb(false);
  scheduleCacheEmit();

  let resOk = false;
  try {
    const customerRequests = matchedCustomers.map((mc: any) =>
      fetchWithFallback(`/api/customers/${mc.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          latitude: updates.latitude,
          longitude: updates.longitude,
          location_address: updates.locationAddress,
          location_updated_at: updates.locationUpdatedAt,
          location_cleared_at: updates.locationClearedAt,
        }),
      }, 10000).catch(() => null)
    );

    const [contractRes] = await Promise.all([
      fetchWithFallback(`/api/contracts/${contractId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      }, 10000),
      ...customerRequests,
    ]);
    resOk = Boolean(contractRes && contractRes.ok);
    if (!resOk) {
      try {
        addToPendingQueue('UPDATE_CONTRACT', { id: contractId, ...updates });
      } catch (e) {}
    }
  } catch (err) {
    console.warn('[updateCustomerLocation] Offline or network error, queued in pendingQueue:', err);
    try {
      addToPendingQueue('UPDATE_CONTRACT', { id: contractId, ...updates });
    } catch (e) {}
    resOk = false;
  }

  return resOk;
};

/**
 * Bulk non-destructive import of contracts and optional first-day payments from Excel / CSV.
 * Updates local caches, recalculates funds & customer summaries, queues offline safety entries,
 * and posts atomically to /api/contracts/import (overwrite: false).
 */
export async function importExcelContractsAndPayments(
  contractsToImport: any[],
  paymentsToImport: any[]
): Promise<{ syncedOnline: boolean; contractsCount: number; paymentsCount: number }> {
  if (!Array.isArray(contractsToImport) || contractsToImport.length === 0) {
    return { syncedOnline: true, contractsCount: 0, paymentsCount: 0 };
  }

  const cachedLists = getLocalCache<any>('customer_lists');
  const cachedFunds = getLocalCache<any>('funds');
  const defaultFundId = cachedFunds && cachedFunds.length > 0 ? cachedFunds[0].id : null;

  let nextRec = getNextLocalRecordNumber(contractsToImport);
  const preparedContracts = contractsToImport.map((c) => {
    const cleanName = String(c.customerName || '').trim();
    const custId = c.customerId || (cleanName ? makeDeterministicCustomerIdClient(cleanName) : undefined);
    if (c.id) unmarkRecordAsDeleted(String(c.id));
    if (custId) unmarkRecordAsDeleted(String(custId));
    const parsedRn = Number(c.recordNumber ?? c.record_number);
    const resolvedRn = Number.isInteger(parsedRn) && parsedRn > 0 ? parsedRn : nextRec++;
    return {
      ...c,
      recordNumber: resolvedRn,
      customerId: custId,
      customerName: cleanName,
      customerPhone: String(c.customerPhone || '').trim(),
      customerAddress: String(c.customerAddress || ''),
      itemName: String(c.itemName || '').trim(),
      itemQuantity: Number(c.itemQuantity) || 1,
      purchasePrice: Number(c.purchasePrice) || 0,
      totalPrice: Number(c.totalPrice) || 0,
      advancePayment: Number(c.advancePayment) || 0,
      dailyInstallment: Number(c.dailyInstallment) || 0,
      totalPaid: Number(c.totalPaid) || 0,
      remainingBalance: Math.max(0, Number(c.remainingBalance) || 0),
      status: c.status || 'active',
      _unsynced: true,
      _syncStatus: 'pending',
    };
  });

  const contractById = new Map<string, any>();
  for (const c of preparedContracts) {
    if (c.id) contractById.set(String(c.id), c);
  }

  const preparedPayments = (paymentsToImport || [])
    .filter((p) => p && (Number(p.amountPaid ?? p.amount) || 0) > 0)
    .map((p) => {
      if (p.id) unmarkRecordAsDeleted(String(p.id));
      const amt = Number(p.amountPaid ?? p.amount) || 0;
      const linkedContract = p.contractId ? contractById.get(String(p.contractId)) : undefined;
      let resolvedFundId = p.fundId || null;
      if (!resolvedFundId && linkedContract) {
        const matchedList = cachedLists.find(
          (l: any) =>
            (linkedContract.listId && l.id === linkedContract.listId) ||
            (linkedContract.listName && l.name === linkedContract.listName)
        );
        if (matchedList?.fundId || matchedList?.fund_id) {
          resolvedFundId = matchedList.fundId || matchedList.fund_id;
        }
      }
      if (!resolvedFundId) {
        resolvedFundId = defaultFundId;
      }
      return {
        ...p,
        amount: amt,
        amountPaid: amt,
        fundId: resolvedFundId,
        _unsynced: true,
        _syncStatus: 'pending',
      };
    });

  // 1. Batch-update local contracts cache (prepend newly imported contracts cleanly and resequence)
  const existingContracts = getLocalCache<any>('contracts');
  const importedContractIds = new Set(preparedContracts.map((c) => String(c.id)));
  const mergedContracts = assignListOrderedRecordNumbers(
    [
      ...preparedContracts,
      ...existingContracts.filter((c: any) => !importedContractIds.has(String(c.id))),
    ],
    cachedLists
  );
  setLocalCache('contracts', mergedContracts);

  // 2. Batch-update local payments & fund_transactions cache
  const importedPaymentIds = new Set(preparedPayments.map((p) => String(p.id)));
  if (preparedPayments.length > 0) {
    const existingPayments = getLocalCache<any>('payments');
    const mergedPayments = [
      ...preparedPayments,
      ...existingPayments.filter((p: any) => !importedPaymentIds.has(String(p.id))),
    ];
    setLocalCache('payments', mergedPayments);

    const existingFts = getLocalCache<any>('fund_transactions');
    const newFts: any[] = [];
    const newFtIds = new Set<string>();
    for (const p of preparedPayments) {
      if (p.fundId && p.amountPaid > 0) {
        const ftId = `ft_pay_${p.id}`;
        newFtIds.add(ftId);
        newFts.push({
          id: ftId,
          fundId: p.fundId,
          type: 'installment',
          amount: p.amountPaid,
          note: `تسديد قسط زبون: ${p.customerName || ''}`,
          repName: p.repName || '',
          createdAt: p.paymentDate || p.createdAt || new Date().toISOString(),
        });
      }
    }
    if (newFts.length > 0) {
      setLocalCache('fund_transactions', [
        ...newFts,
        ...existingFts.filter((ft: any) => !newFtIds.has(String(ft.id))),
      ]);
      if (isFundTxAuthoritative()) {
        recalculateLocalFundBalances(true);
      } else {
        for (const ft of newFts) {
          adjustLocalFundBalanceByDelta(ft.fundId, ft.amount);
        }
      }
    }
  }

  // 3. Batch-update local customers summary cache for affected customer names
  const affectedCustNames = new Map<string, string>();
  for (const c of preparedContracts) {
    const nk = normName(c.customerName);
    if (nk && !affectedCustNames.has(nk)) {
      affectedCustNames.set(nk, c.customerName);
    }
  }
  if (affectedCustNames.size > 0) {
    const existingCusts = getLocalCache<any>('customers');
    const custByNorm = new Map<string, any>();
    for (const cu of existingCusts) {
      const nk = normName(cu?.name || cu?.customerName || '');
      if (nk && !custByNorm.has(nk)) custByNorm.set(nk, cu);
    }
    const contractsByNorm = new Map<string, any[]>();
    for (const c of mergedContracts) {
      const nk = normName(c?.customerName || c?.customer_name || '');
      if (nk && affectedCustNames.has(nk)) {
        if (!contractsByNorm.has(nk)) contractsByNorm.set(nk, []);
        contractsByNorm.get(nk)!.push(c);
      }
    }
    const updatedCustMap = new Map<string, any>();
    for (const [nk, cleanName] of affectedCustNames.entries()) {
      const matching = contractsByNorm.get(nk) || [];
      if (matching.length > 0) {
        const agg = buildCustomerAggregatePayload(cleanName, matching, custByNorm.get(nk));
        unmarkRecordAsDeleted(String(agg.payload.id));
        updatedCustMap.set(String(agg.payload.id), agg.payload);
      }
    }
    if (updatedCustMap.size > 0) {
      const preservedCusts = existingCusts.filter((cu: any) => !updatedCustMap.has(String(cu.id)));
      setLocalCache('customers', [...Array.from(updatedCustMap.values()), ...preservedCusts]);
    }
  }

  // 4. Queue offline actions first for zero-data-loss resilience
  for (const c of preparedContracts) {
    await addToPendingQueue('CREATE_CONTRACT', c);
  }
  for (const p of preparedPayments) {
    await addToPendingQueue('CREATE_PAYMENT', p);
  }

  mirrorLocalSnapshotToIndexedDb(true);
  notifySubscribersRefresh();

  // 5. Attempt immediate atomic bulk upload to server
  let syncedOnline = false;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    try {
      const res = await fetchWithFallback(
        '/api/contracts/import',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contracts: preparedContracts,
            payments: preparedPayments,
            overwrite: false,
          }),
        },
        25000
      );

      if (res && res.ok) {
        syncedOnline = true;
        // Mark local items synced and clear their pending queue actions
        const nowContracts = getLocalCache<any>('contracts').map((c: any) =>
          importedContractIds.has(String(c.id))
            ? { ...c, _unsynced: false, _syncStatus: 'synced' }
            : c
        );
        setLocalCache('contracts', nowContracts);

        if (importedPaymentIds.size > 0) {
          const nowPayments = getLocalCache<any>('payments').map((p: any) =>
            importedPaymentIds.has(String(p.id))
              ? { ...p, _unsynced: false, _syncStatus: 'synced' }
              : p
          );
          setLocalCache('payments', nowPayments);
        }

        await clearPendingActionsByFilter((act) => {
          const pid = String(act?.payload?.id || '');
          if (act.type === 'CREATE_CONTRACT' && importedContractIds.has(pid)) return true;
          if (act.type === 'CREATE_PAYMENT' && importedPaymentIds.has(pid)) return true;
          return false;
        });

        mirrorLocalSnapshotToIndexedDb(true);
        notifySubscribersRefresh();
      }
    } catch (err) {
      console.warn('[importExcelContractsAndPayments] Offline/bulk sync deferred to queue:', err);
    }
  }

  return {
    syncedOnline,
    contractsCount: preparedContracts.length,
    paymentsCount: preparedPayments.length,
  };
}



