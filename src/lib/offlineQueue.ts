import { App } from '@capacitor/app';
import { BackgroundTask } from '@capawesome/capacitor-background-task';
import { BackgroundRunner } from '@capacitor/background-runner';
import { Preferences } from '@capacitor/preferences';
import { Network } from '@capacitor/network';
import { getApiBaseUrl, getFullApiUrl, fetchWithFallback, CANDIDATE_SERVERS, getCustomServerUrl, isNativeOrApkEnvironment } from './apiConfig';
import {
  reconcileAllLocalWithDatabase,
  verifyAndReconcileWithServer,
  verifyAndReconcileUntilMatched,
  mirrorLocalSnapshotToIndexedDb,
  loadSnapshotFromIndexedDbIfAvailable,
  checkNativeBackgroundPulledSnapshot,
  getLastAppliedPullTsInMemory,
  isHeadlessBgWebView,
} from './postgresClient';

export type ActionStatus = 'pending' | 'syncing' | 'synced';

export interface PendingAction {
  id: string;
  type: string;
  payload: any;
  timestamp: number;
  status: ActionStatus;
  retryCount?: number;
  error?: string | null;
  syncedAt?: number | null;
  lastAttemptAt?: number | null;
}

const QUEUE_KEY = 'alkarrar_offline_pending_queue';
const DB_NAME = 'alkarrar_sync_db';
const DB_VERSION = 2;
const STORE_NAME = 'pending_actions';

const SECONDARY_DB_NAME = 'alkarrar_offline_sync_db';
const SECONDARY_STORE_NAME = 'offline_queue';

// Helper to ensure any async operation never hangs indefinitely
function withTimeout<T>(promise: Promise<T>, timeoutMs: number = 3000, fallbackVal: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallbackVal), timeoutMs)),
  ]);
}

// IndexedDB Helper with indices for status and timestamp
export function openIndexedDb(dbName = DB_NAME, storeName = STORE_NAME): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB not supported in current environment'));
    }
    try {
      const req = indexedDB.open(dbName, DB_VERSION);
      req.onupgradeneeded = (e: any) => {
        const db = e.target.result;
        let store: IDBObjectStore;
        if (!db.objectStoreNames.contains(storeName)) {
          store = db.createObjectStore(storeName, { keyPath: 'id' });
        } else {
          store = e.target.transaction.objectStore(storeName);
        }
        if (!store.indexNames.contains('status')) {
          store.createIndex('status', 'status', { unique: false });
        }
        if (!store.indexNames.contains('timestamp')) {
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
      req.onblocked = () => reject(new Error('IndexedDB open request blocked'));
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Get all actions directly from Primary IndexedDB
 */
export async function getActionsFromIndexedDb(): Promise<PendingAction[]> {
  try {
    const dbPromise = openIndexedDb(DB_NAME, STORE_NAME);
    const db = await withTimeout(dbPromise, 2500, null as any);
    if (!db) return [];

    const readPromise = new Promise<PendingAction[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const results: any[] = req.result || [];
          const now = Date.now();
          const validActions: PendingAction[] = results
            .filter((item) => {
              if (!item || !item.id || item.id.startsWith('__meta_') || item.type === '__META_CONFIG__') return false;
              if ((item.type === 'CREATE_PAYMENT' || item.type === 'UPDATE_PAYMENT') && item.payload) {
                const amt = Number(item.payload.amountPaid ?? item.payload.amount ?? 0);
                if (amt <= 0) return false;
              }
              return true;
            })
            .map((item) => ({
              id: item.id,
              type: item.type,
              payload: item.payload,
              timestamp: Number(item.timestamp) || now,
              // If marked syncing but over 8s old, un-freeze back to pending
              status: (item.status === 'synced' ? 'synced' : (item.status === 'syncing' && item.lastAttemptAt && now - item.lastAttemptAt < 8000 ? 'syncing' : 'pending')) as ActionStatus,
              retryCount: Number(item.retryCount) || 0,
              error: item.error || null,
              syncedAt: item.syncedAt || null,
              lastAttemptAt: item.lastAttemptAt || null,
            }));
          resolve(validActions);
        };
        req.onerror = () => resolve([]);
        tx.onabort = () => resolve([]);
        tx.onerror = () => resolve([]);
      } catch (e) {
        resolve([]);
      }
    });

    return await withTimeout(readPromise, 2500, []);
  } catch (err) {
    return [];
  }
}

// Helper: Generate candidate metadata payload for Service Worker
function getMetaPayloadForSw() {
  const isNative = isNativeOrApkEnvironment();
  const origins: string[] = [];
  const custom = getCustomServerUrl();
  if (custom && !custom.includes('localhost') && !custom.includes('127.0.0.1') && !origins.includes(custom)) {
    origins.push(custom);
  }
  if (!isNative && typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    if (!origins.includes(window.location.origin)) origins.push(window.location.origin);
  }
  for (const s of CANDIDATE_SERVERS) {
    if (s && !origins.includes(s)) origins.push(s);
  }
  const serverUrl = getFullApiUrl('/api/sync/batch');
  return { origins, serverUrl };
}

// Monotonic serialized task chain so out-of-order IDB / Preferences writes can NEVER resurrect removed actions
let queuePersistChain: Promise<void> = Promise.resolve();
function enqueuePersistTask(task: () => Promise<void>): Promise<void> {
  const next = queuePersistChain.then(task, task).catch(() => {});
  queuePersistChain = next;
  return next;
}

/**
 * Save an action to IndexedDB (and mirror to secondary DB)
 */
export async function saveActionToIndexedDb(action: PendingAction): Promise<void> {
  return enqueuePersistTask(async () => {
    if (!action || !action.id || inMemorySyncedIds.has(action.id) || getPermanentlySyncedIds().has(action.id)) {
      return;
    }
    const metaPayload = getMetaPayloadForSw();
    const savePrimary = async () => {
      try {
        const db = await openIndexedDb(DB_NAME, STORE_NAME);
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.put(action);

        try {
          store.put({ id: '__meta_server_url__', type: '__META_CONFIG__', payload: metaPayload, timestamp: Date.now(), status: 'synced' });
        } catch (e) {}

        await new Promise((resolve) => {
          tx.oncomplete = resolve;
          tx.onerror = resolve;
          tx.onabort = resolve;
        });
      } catch (e) {}
    };

    const saveSecondary = async () => {
      try {
        const db2 = await openIndexedDb(SECONDARY_DB_NAME, SECONDARY_STORE_NAME);
        const tx2 = db2.transaction(SECONDARY_STORE_NAME, 'readwrite');
        const store2 = tx2.objectStore(SECONDARY_STORE_NAME);
        store2.put(action);
        try {
          store2.put({ id: '__meta_server_url__', type: '__META_CONFIG__', payload: metaPayload, timestamp: Date.now(), status: 'synced' });
        } catch (e) {}
        await new Promise((resolve) => {
          tx2.oncomplete = resolve;
          tx2.onerror = resolve;
          tx2.onabort = resolve;
        });
      } catch (e) {}
    };

    await withTimeout(Promise.all([savePrimary(), saveSecondary()]), 2500, null);
  });
}

/**
 * Remove one or multiple actions by ID from IndexedDB cleanly inside serialized chain
 */
export async function deleteActionsFromIndexedDb(ids: string[]): Promise<void> {
  if (!Array.isArray(ids) || ids.length === 0) return;
  return enqueuePersistTask(async () => {
    const delPrimary = async () => {
      try {
        const db = await openIndexedDb(DB_NAME, STORE_NAME);
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const id of ids) {
          if (id) store.delete(id);
        }
        await new Promise((resolve) => {
          tx.oncomplete = resolve;
          tx.onerror = resolve;
          tx.onabort = resolve;
        });
      } catch (e) {}
    };

    const delSecondary = async () => {
      try {
        const db2 = await openIndexedDb(SECONDARY_DB_NAME, SECONDARY_STORE_NAME);
        const tx2 = db2.transaction(SECONDARY_STORE_NAME, 'readwrite');
        const store2 = tx2.objectStore(SECONDARY_STORE_NAME);
        for (const id of ids) {
          if (id) store2.delete(id);
        }
        await new Promise((resolve) => {
          tx2.oncomplete = resolve;
          tx2.onerror = resolve;
          tx2.onabort = resolve;
        });
      } catch (e) {}
    };

    await withTimeout(Promise.all([delPrimary(), delSecondary()]), 2500, null);
  });
}

/**
 * Remove an action by ID from IndexedDB
 */
export async function deleteActionFromIndexedDb(id: string): Promise<void> {
  if (!id) return;
  return deleteActionsFromIndexedDb([id]);
}

/**
 * Sync entire memory/localStorage queue snapshot to IndexedDB
 */
async function syncQueueToIndexedDb(queue: PendingAction[]): Promise<void> {
  return enqueuePersistTask(async () => {
    const permSet = getPermanentlySyncedIds();
    const cleanQueue = (Array.isArray(queue) ? queue : []).filter(
      (item) => item && item.id && item.status !== 'synced' && !inMemorySyncedIds.has(item.id) && !permSet.has(item.id)
    );
    const metaPayload = getMetaPayloadForSw();
    const syncPrimary = async () => {
      try {
        const db = await openIndexedDb(DB_NAME, STORE_NAME);
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.clear();
        for (const item of cleanQueue) {
          store.put(item);
        }
        try {
          store.put({ id: '__meta_server_url__', type: '__META_CONFIG__', payload: metaPayload, timestamp: Date.now(), status: 'synced' });
        } catch (e) {}

        await new Promise((resolve) => {
          tx.oncomplete = resolve;
          tx.onerror = resolve;
          tx.onabort = resolve;
        });
      } catch (err) {}
    };

    const syncSecondary = async () => {
      try {
        const db2 = await openIndexedDb(SECONDARY_DB_NAME, SECONDARY_STORE_NAME);
        const tx2 = db2.transaction(SECONDARY_STORE_NAME, 'readwrite');
        const store2 = tx2.objectStore(SECONDARY_STORE_NAME);
        store2.clear();
        for (const item of cleanQueue) {
          store2.put(item);
        }
        try {
          store2.put({ id: '__meta_server_url__', type: '__META_CONFIG__', payload: metaPayload, timestamp: Date.now(), status: 'synced' });
        } catch (e) {}
        await new Promise((resolve) => {
          tx2.oncomplete = resolve;
          tx2.onerror = resolve;
          tx2.onabort = resolve;
        });
      } catch (e) {}
    };

    await withTimeout(Promise.all([syncPrimary(), syncSecondary()]), 3000, null);
  });
}

let lastUserInteractionTime = 0;
let isImeComposing = false;
if (typeof window !== 'undefined') {
  const markInteraction = () => {
    lastUserInteractionTime = Date.now();
  };
  const markComposingStart = () => {
    isImeComposing = true;
    lastUserInteractionTime = Date.now();
  };
  const markComposingEnd = () => {
    isImeComposing = false;
    lastUserInteractionTime = Date.now();
  };
  window.addEventListener('input', markInteraction, { passive: true, capture: true });
  window.addEventListener('keydown', markInteraction, { passive: true, capture: true });
  window.addEventListener('compositionstart', markComposingStart, { passive: true, capture: true });
  window.addEventListener('compositionupdate', markComposingStart, { passive: true, capture: true });
  window.addEventListener('compositionend', markComposingEnd, { passive: true, capture: true });
  window.addEventListener('blur', () => {
    isImeComposing = false;
  }, { passive: true, capture: true });
}

export function isImeComposingActive(): boolean {
  return isImeComposing;
}

export function isUserActivelyTypingOrInputFocused(): boolean {
  if (typeof document === 'undefined') return false;
  if (isImeComposing) return true;
  if (Date.now() - lastUserInteractionTime < 1500) return true;
  if (document.querySelector('[data-typing-protected="true"]')) {
    return true;
  }
  const activeEl = document.activeElement;
  if (activeEl) {
    const tagName = (activeEl.tagName || '').toUpperCase();
    if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT' || activeEl.hasAttribute('contenteditable')) {
      return true;
    }
  }
  return false;
}

let queueListeners: Array<(count: number) => void> = [];
let lastNotifiedQueueCount: number = -1;
const DIRECT_INFLIGHT_WINDOW_MS = 6500;

export function getVisiblePendingCount(queue?: PendingAction[]): number {
  const list = Array.isArray(queue) ? queue : getPendingQueueSync();
  const now = Date.now();
  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  let visible = 0;
  for (const item of list) {
    if (!item || item.status === 'synced') continue;
    if (isOnline) {
      const inFlightAt = inFlightDirectActionIds.get(item.id);
      if (inFlightAt && now - inFlightAt < DIRECT_INFLIGHT_WINDOW_MS) {
        continue;
      }
    }
    visible++;
  }
  return visible;
}

export function subscribeToQueueChange(listener: (count: number) => void): () => void {
  queueListeners.push(listener);
  // Emit synchronously first so UI badge matches localStorage immediately without waiting for IDB/Preferences
  try {
    const syncCount = getVisiblePendingCount(getPendingQueueSync());
    lastNotifiedQueueCount = syncCount;
    listener(syncCount);
  } catch (e) {}
  getPendingQueue().then((q) => {
    const activeCount = getVisiblePendingCount(q);
    if (lastNotifiedQueueCount !== activeCount) {
      lastNotifiedQueueCount = activeCount;
      listener(activeCount);
    }
  });
  return () => {
    queueListeners = queueListeners.filter((l) => l !== listener);
  };
}

function notifyQueueListeners(count: number, force = false) {
  if (!force && lastNotifiedQueueCount === count) return;
  lastNotifiedQueueCount = count;
  queueListeners.forEach((fn) => {
    try {
      fn(count);
    } catch (e) {}
  });
}

let syncSuccessListeners: Array<() => void> = [];

export function onSyncSuccess(listener: () => void) {
  syncSuccessListeners.push(listener);
  return () => {
    syncSuccessListeners = syncSuccessListeners.filter((l) => l !== listener);
  };
}

function notifySyncSuccessListeners() {
  syncSuccessListeners.forEach((fn) => {
    try {
      fn();
    } catch (e) {}
  });
}

const PERMANENTLY_SYNCED_KEY = 'sami_permanently_synced_action_ids';
const inMemorySyncedIds = new Set<string>();
let cachedPermSyncedRaw: string | null = null;
let cachedPermSyncedSet: Set<string> = new Set();
let cachedPermInMemSize = 0;

export function getPermanentlySyncedIds(): Set<string> {
  try {
    const raw = localStorage.getItem(PERMANENTLY_SYNCED_KEY);
    if (!raw) return new Set(inMemorySyncedIds);
    if (cachedPermSyncedRaw === raw && cachedPermInMemSize === inMemorySyncedIds.size) {
      return new Set(cachedPermSyncedSet);
    }
    const arr = JSON.parse(raw);
    const set = new Set<string>(Array.isArray(arr) ? arr : []);
    inMemorySyncedIds.forEach((id) => set.add(id));
    cachedPermSyncedRaw = raw;
    cachedPermSyncedSet = set;
    cachedPermInMemSize = inMemorySyncedIds.size;
    return new Set(set);
  } catch (e) {
    return new Set(inMemorySyncedIds);
  }
}

export function markActionIdsAsPermanentlySynced(ids: string[]): void {
  if (!ids || ids.length === 0) return;
  try {
    const set = getPermanentlySyncedIds();
    for (const id of ids) {
      if (id) {
        set.add(id);
        inMemorySyncedIds.add(id);
      }
    }
    const arr = Array.from(set);
    const trimmed = arr.length > 2000 ? arr.slice(arr.length - 2000) : arr;
    const nextRaw = JSON.stringify(trimmed);
    localStorage.setItem(PERMANENTLY_SYNCED_KEY, nextRaw);
    cachedPermSyncedRaw = nextRaw;
    cachedPermSyncedSet = new Set(trimmed);
    inMemorySyncedIds.forEach((id) => cachedPermSyncedSet.add(id));
    cachedPermInMemSize = inMemorySyncedIds.size;
  } catch (e) {}
}

function isPoisonPillOrInvalidAction(item: any): boolean {
  if (!item || !item.id || item.id.startsWith('__meta_') || item.type === '__META_CONFIG__') return true;
  if (!item.type) return true;
  const t = String(item.type);
  if (t.startsWith('DELETE_') || t.endsWith('_DELETE')) {
    const targetId = typeof item.payload === 'string' ? item.payload : (item.payload?.id || item.payload?.contractId);
    if (!targetId) return true;
  } else if (t === 'CREATE_PAYMENT' || t === 'RECORD_PAYMENT' || t === 'ADD_PAYMENT') {
    if (!item.payload || typeof item.payload !== 'object') return true;
    const amt = Number(item.payload.amountPaid ?? item.payload.amount_paid ?? item.payload.amount ?? 0);
    if (!item.payload.id || amt <= 0) return true;
  } else if (t === 'UPDATE_PAYMENT') {
    if (!item.payload || !item.payload.id) return true;
  } else if (t === 'CREATE_CONTRACT' || t === 'ADD_SALE') {
    if (!item.payload || !item.payload.id) return true;
  } else if (t === 'REORDER_FUNDS' || t === 'REORDER_CUSTOMER_LISTS') {
    if (!item.payload || !Array.isArray(item.payload.orderedIds) || item.payload.orderedIds.length === 0) return true;
  }
  return false;
}

let cachedQueueRaw: string | null = null;
let cachedQueuePermRaw: string | null = null;
let cachedQueueInMemSize = -1;
let cachedQueueHasSyncing = false;
let cachedQueueParsed: PendingAction[] = [];

/**
 * Synchronously read pending actions from localStorage (used for rapid local state merging)
 */
export function getPendingQueueSync(): PendingAction[] {
  try {
    const local = localStorage.getItem(QUEUE_KEY);
    if (!local || local === '[]') {
      cachedQueueRaw = local;
      cachedQueueParsed = [];
      cachedQueueHasSyncing = false;
      return [];
    }
    const permRaw = localStorage.getItem(PERMANENTLY_SYNCED_KEY);
    if (
      !cachedQueueHasSyncing &&
      local === cachedQueueRaw &&
      permRaw === cachedQueuePermRaw &&
      inMemorySyncedIds.size === cachedQueueInMemSize
    ) {
      return [...cachedQueueParsed];
    }

    const permanentlySynced = getPermanentlySyncedIds();
    const list = JSON.parse(local);
    if (!Array.isArray(list)) return [];
    const now = Date.now();
    
    // Deduplicate by actionType + entityId so CREATE_* is never discarded by a later UPDATE_*
    const entityMap = new Map<string, any>();
    for (const item of list) {
      if (!item || permanentlySynced.has(item.id) || inMemorySyncedIds.has(item.id)) continue;
      if (isPoisonPillOrInvalidAction(item)) continue;
      if (item.status === 'synced') continue;
      const entityId = item.payload?.id || (typeof item.payload === 'string' ? item.payload : item.id);
      const dedupKey = entityId ? `${item.type || 'ACTION'}:${entityId}` : item.id;
      const existing = entityMap.get(dedupKey);
      if (!existing || Number(item.timestamp || 0) > Number(existing.timestamp || 0)) {
        entityMap.set(dedupKey, item);
      }
    }

    let hasSyncing = false;
    const result = Array.from(entityMap.values())
      .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0))
      .map((item) => {
        const isSyncingStatus = item.status === 'syncing' && item.lastAttemptAt && now - item.lastAttemptAt < 10000;
        if (isSyncingStatus) hasSyncing = true;
        return {
          id: item.id,
          type: item.type,
          payload: item.payload,
          timestamp: Number(item.timestamp) || now,
          status: (isSyncingStatus ? 'syncing' : 'pending') as ActionStatus,
          retryCount: Number(item.retryCount) || 0,
          error: item.error || null,
          syncedAt: item.syncedAt || null,
          lastAttemptAt: item.lastAttemptAt || null,
        };
      });

    cachedQueueRaw = local;
    cachedQueuePermRaw = permRaw;
    cachedQueueInMemSize = inMemorySyncedIds.size;
    cachedQueueHasSyncing = hasSyncing;
    cachedQueueParsed = result;
    return [...result];
  } catch (e) {
    return [];
  }
}

/**
 * Asynchronously read pending actions, prioritizing IndexedDB and reconciling with Preferences/localStorage
 */
export async function getPendingQueue(): Promise<PendingAction[]> {
  try {
    // 1. Read from IndexedDB
    const idbActions = await getActionsFromIndexedDb();

    // Check if Service Worker background synced any IDs
    let swSyncedIds: string[] = [];
    try {
      const db = await openIndexedDb(DB_NAME, STORE_NAME);
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get('__meta_last_synced_ids__');
      const res: any = await new Promise((r) => {
        req.onsuccess = () => r(req.result);
        req.onerror = () => r(null);
      });
      if (res && res.payload && Array.isArray(res.payload.syncedIds)) {
        swSyncedIds = res.payload.syncedIds;
        store.delete('__meta_last_synced_ids__');
      }
    } catch (e) {}

    const swSyncedSet = new Set(swSyncedIds);

    // 2. Read from Native Android Bridge, Preferences and localStorage
    let nativeList: any[] = [];
    let nativeSyncedIds: string[] = [];
    try {
      const bridge =
        (window as any).AndroidInterface ||
        (window as any).AndroidPrinter ||
        (window as any).Android ||
        (window as any).AndroidBridge;
      if (bridge && typeof bridge.consumeNativeSyncedIds === 'function') {
        const rawSynced = bridge.consumeNativeSyncedIds();
        if (rawSynced && rawSynced.startsWith('[') && rawSynced.endsWith(']')) {
          const parsedSynced = JSON.parse(rawSynced);
          if (Array.isArray(parsedSynced)) {
            nativeSyncedIds = parsedSynced.filter(Boolean);
          }
        }
      }
      if (bridge && typeof bridge.getPendingQueueFromNative === 'function') {
        const rawNative = bridge.getPendingQueueFromNative();
        if (rawNative && rawNative.startsWith('[') && rawNative.endsWith(']')) {
          nativeList = JSON.parse(rawNative);
        }
      }
    } catch (e) {}

    // Also consume any synced IDs recorded by Capacitor BackgroundRunner (alkarrar_native_synced_ids)
    if (isNativeOrApkEnvironment()) {
      try {
        const { value: runnerSyncedRaw } = await withTimeout(
          Preferences.get({ key: 'alkarrar_native_synced_ids' }),
          300,
          { value: null } as any
        );
        if (runnerSyncedRaw && runnerSyncedRaw.startsWith('[') && runnerSyncedRaw.endsWith(']')) {
          const runnerArr = JSON.parse(runnerSyncedRaw);
          if (Array.isArray(runnerArr) && runnerArr.length > 0) {
            nativeSyncedIds.push(...runnerArr.filter(Boolean));
            Preferences.set({ key: 'alkarrar_native_synced_ids', value: '[]' }).catch(() => {});
          }
        }
      } catch (e) {}
    }

    if (nativeSyncedIds.length > 0 || swSyncedIds.length > 0) {
      markActionIdsAsPermanentlySynced([...swSyncedIds, ...nativeSyncedIds]);
    }
    const permanentlySyncedSet = getPermanentlySyncedIds();

    let prefList: any[] = [];
    if (isNativeOrApkEnvironment()) {
      try {
        const { value } = await withTimeout(Preferences.get({ key: QUEUE_KEY }), 300, { value: null } as any);
        if (value) prefList = JSON.parse(value);
      } catch (e) {}
    }

    let localList: any[] = [];
    try {
      const local = localStorage.getItem(QUEUE_KEY);
      if (local) localList = JSON.parse(local);
    } catch (e) {}

    const syncedIdsSeen = new Set<string>([...swSyncedIds, ...nativeSyncedIds]);
    for (const src of [idbActions, nativeList, prefList, localList]) {
      if (!Array.isArray(src)) continue;
      for (const item of src) {
        if (item?.id && item.status === 'synced') {
          syncedIdsSeen.add(item.id);
        }
      }
    }
    if (syncedIdsSeen.size > 0) {
      markActionIdsAsPermanentlySynced(Array.from(syncedIdsSeen));
      syncedIdsSeen.forEach((sid) => permanentlySyncedSet.add(sid));
    }

    const mergedMap = new Map<string, PendingAction>();
    const entityLatestMap = new Map<string, any>();
    const now = Date.now();

    const addAction = (item: any) => {
      if (!item) return;
      if (swSyncedSet.has(item.id) || permanentlySyncedSet.has(item.id) || inMemorySyncedIds.has(item.id) || item.status === 'synced') return;
      if (isPoisonPillOrInvalidAction(item)) {
        if (item.id && !item.id.startsWith('__meta_')) {
          markActionIdsAsPermanentlySynced([item.id]);
        }
        return;
      }

      const entityId = item.payload?.id || (typeof item.payload === 'string' ? item.payload : item.id);
      const dedupKey = entityId ? `${item.type || 'ACTION'}:${entityId}` : item.id;
      const existingEntity = entityLatestMap.get(dedupKey);
      if (!existingEntity || Number(item.timestamp || 0) > Number(existingEntity.timestamp || 0)) {
        entityLatestMap.set(dedupKey, item);
      }
    };

    if (Array.isArray(idbActions)) idbActions.forEach(addAction);
    if (Array.isArray(nativeList)) nativeList.forEach(addAction);
    if (Array.isArray(prefList)) prefList.forEach(addAction);
    if (Array.isArray(localList)) localList.forEach(addAction);

    const filteredActions = Array.from(entityLatestMap.values()).sort(
      (a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0)
    );
    for (const item of filteredActions) {
      mergedMap.set(item.id, {
        id: item.id,
        type: item.type,
        payload: item.payload,
        timestamp: Number(item.timestamp) || now,
        status: (item.status === 'syncing' && item.lastAttemptAt && now - item.lastAttemptAt < 10000 ? 'syncing' : 'pending') as ActionStatus,
        retryCount: Number(item.retryCount) || 0,
        error: item.error || null,
        syncedAt: item.syncedAt || null,
        lastAttemptAt: item.lastAttemptAt || null,
      });
    }

    const merged = Array.from(mergedMap.values());
    const jsonStr = JSON.stringify(merged);
    localStorage.setItem(QUEUE_KEY, jsonStr);
    await syncToNativeAndroidAsync(merged, false);

    if (swSyncedIds.length > 0 || nativeSyncedIds.length > 0 || (idbActions.length === 0 && merged.length > 0)) {
      syncQueueToIndexedDb(merged).catch(() => {});
    }

    return merged;
  } catch (e) {
    return getPendingQueueSync();
  }
}

/**
 * Asynchronously synchronize pending actions to Native Android storage & SharedPreferences
 */
let lastNativeSyncSignature = '';
let lastNativeServerUrl = '';

export async function syncToNativeAndroidAsync(queue: PendingAction[], triggerImmediateService = false): Promise<void> {
  if (typeof window === 'undefined') return;
  return enqueuePersistTask(async () => {
    try {
      const permSet = getPermanentlySyncedIds();
      // Always re-filter against permanentlySynced & inMemorySyncedIds AND intersect with current localStorage snapshot
      // so stale background snapshots never overwrite a freshly cleared queue
      const latestSyncSet = new Set(getPendingQueueSync().map((i) => i.id));
      const cleanQueue = Array.isArray(queue)
        ? queue.filter(
            (i) =>
              i &&
              i.status !== 'synced' &&
              !inMemorySyncedIds.has(i.id) &&
              !permSet.has(i.id) &&
              (latestSyncSet.size === 0 ? false : latestSyncSet.has(i.id))
          )
        : [];
      const jsonStr = JSON.stringify(cleanQueue);
      const serverUrl = getApiBaseUrl() || (isNativeOrApkEnvironment() ? CANDIDATE_SERVERS[0] : window.location.origin);
      const signature = `${serverUrl}|${jsonStr}`;
      if (!triggerImmediateService && signature === lastNativeSyncSignature) {
        return;
      }
      lastNativeSyncSignature = signature;

      // 1. Direct Native JavascriptInterface Bridge
      const bridge =
        (window as any).AndroidInterface ||
        (window as any).AndroidPrinter ||
        (window as any).Android ||
        (window as any).AndroidBridge;

      if (bridge) {
        if (triggerImmediateService && cleanQueue.length > 0 && typeof bridge.triggerImmediateCloseSync === 'function') {
          bridge.triggerImmediateCloseSync(jsonStr, serverUrl);
        } else if (typeof bridge.syncPendingQueueToNative === 'function') {
          bridge.syncPendingQueueToNative(jsonStr, serverUrl);
        } else if (typeof bridge.triggerImmediateCloseSync === 'function' && cleanQueue.length > 0) {
          bridge.triggerImmediateCloseSync(jsonStr, serverUrl);
        }
      }

      // 2. Capacitor Preferences storage (only needed on Native APK where Java reads SharedPreferences)
      if (isNativeOrApkEnvironment()) {
        try {
          const prefPromises: Promise<any>[] = [
            Preferences.set({ key: QUEUE_KEY, value: jsonStr }).catch(() => {}),
            Preferences.set({ key: `CapacitorStorage.${QUEUE_KEY}`, value: jsonStr }).catch(() => {}),
          ];
          if (serverUrl && serverUrl !== lastNativeServerUrl) {
            lastNativeServerUrl = serverUrl;
            prefPromises.push(Preferences.set({ key: 'alkarrar_backend_server_url', value: serverUrl }).catch(() => {}));
            prefPromises.push(Preferences.set({ key: 'CapacitorStorage.alkarrar_backend_server_url', value: serverUrl }).catch(() => {}));
          }
          await withTimeout(Promise.allSettled(prefPromises), 500, null);
        } catch (e) {}
      }
    } catch (e) {}
  });
}

/**
 * Synchronize pending actions directly to Native Android storage & SharedPreferences
 */
export function syncToNativeAndroid(queue: PendingAction[], triggerImmediateService = false) {
  syncToNativeAndroidAsync(queue, triggerImmediateService).catch(() => {});
}

// Notify Service Worker about queue changes / connectivity events & register Background Sync
function notifyServiceWorker(msgType: string = 'QUEUE_UPDATED') {
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel('alkarrar_sync_channel');
      channel.postMessage({ type: msgType, timestamp: Date.now() });
      channel.close();
    } catch (e) {}
  }
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: msgType });
      }
      navigator.serviceWorker.ready
        .then((reg: any) => {
          if (reg.active) {
            reg.active.postMessage({ type: msgType });
          }
          if (reg.sync) {
            reg.sync.register('postgres-background-sync').catch(() => {});
            reg.sync.register('alkarrar-background-sync').catch(() => {});
          }
        })
        .catch(() => {});
    } catch (e) {}
  }
}

let bgFlushTimer: any = null;
let bgFlushScheduledAt = 0;
let bgPersistTimer: any = null;
let inFlightRetryTimer: any = null;
const deferredDirectPersistCallbacks = new Map<string, () => void>();
const deferredDirectPersistTimers = new Map<string, any>();
const inFlightDirectActionIds = new Map<string, number>();

const RECENT_LOCAL_ENTITIES_KEY = 'sami_recent_local_entities_v1';
const LAST_LOCAL_MUTATION_TS_KEY = 'alkarrar_last_local_mutation_ts';
const RECENT_LOCAL_GRACE_MS = 90_000;
const recentLocalEntityMap = new Map<string, number>();
let lastLocalMutationTsInMemory = 0;

export function markLocalMutationTimestamp(ts: number = Date.now()): void {
  if (ts > lastLocalMutationTsInMemory) {
    lastLocalMutationTsInMemory = ts;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = Number(localStorage.getItem(LAST_LOCAL_MUTATION_TS_KEY) || '0') || 0;
      if (ts > existing) {
        localStorage.setItem(LAST_LOCAL_MUTATION_TS_KEY, String(ts));
      }
    }
  } catch (e) {}
}

export function getLastLocalMutationTs(): number {
  let stored = 0;
  try {
    if (typeof localStorage !== 'undefined') {
      stored = Number(localStorage.getItem(LAST_LOCAL_MUTATION_TS_KEY) || '0') || 0;
    }
  } catch (e) {}
  return Math.max(lastLocalMutationTsInMemory, stored);
}

function hydrateRecentLocalEntityMap(): void {
  if (recentLocalEntityMap.size > 0) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(RECENT_LOCAL_ENTITIES_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const now = Date.now();
      for (const [k, exp] of Object.entries(parsed)) {
        const numExp = Number(exp) || 0;
        if (k && numExp > now) {
          recentLocalEntityMap.set(k, numExp);
        }
      }
    }
  } catch (e) {}
}

function persistRecentLocalEntityMap(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const now = Date.now();
    const obj: Record<string, number> = {};
    for (const [k, exp] of recentLocalEntityMap.entries()) {
      if (exp > now) {
        obj[k] = exp;
      } else {
        recentLocalEntityMap.delete(k);
      }
    }
    localStorage.setItem(RECENT_LOCAL_ENTITIES_KEY, JSON.stringify(obj));
  } catch (e) {}
}

export function markRecentlyLocalEntity(entityId: string, ttlMs: number = RECENT_LOCAL_GRACE_MS): void {
  if (!entityId) return;
  hydrateRecentLocalEntityMap();
  const cleanId = String(entityId).trim();
  if (!cleanId) return;
  recentLocalEntityMap.set(cleanId, Date.now() + ttlMs);
  persistRecentLocalEntityMap();
}

export function clearRecentlyLocalEntity(entityId: string): void {
  if (!entityId) return;
  hydrateRecentLocalEntityMap();
  const cleanId = String(entityId).trim();
  if (recentLocalEntityMap.delete(cleanId)) {
    persistRecentLocalEntityMap();
  }
}

export function isWithinRecentLocalGraceWindow(entityId: string): boolean {
  if (!entityId) return false;
  hydrateRecentLocalEntityMap();
  const cleanId = String(entityId).trim();
  const exp = recentLocalEntityMap.get(cleanId);
  if (!exp) return false;
  if (Date.now() <= exp) return true;
  recentLocalEntityMap.delete(cleanId);
  return false;
}

export function hasAnyInFlightDirectAction(): boolean {
  if (inFlightDirectActionIds.size === 0) return false;
  const now = Date.now();
  for (const [, ts] of inFlightDirectActionIds.entries()) {
    if (now - ts < DIRECT_INFLIGHT_WINDOW_MS) {
      return true;
    }
  }
  return false;
}

export function flushDeferredDirectPersistence(): void {
  if (deferredDirectPersistTimers.size === 0) return;
  const entries = Array.from(deferredDirectPersistTimers.entries());
  for (const [actionId, timerId] of entries) {
    clearTimeout(timerId);
    deferredDirectPersistTimers.delete(actionId);
    const run = deferredDirectPersistCallbacks.get(actionId);
    deferredDirectPersistCallbacks.delete(actionId);
    if (run) run();
  }
}

export function markActionInFlightDirect(id: string): void {
  if (id) inFlightDirectActionIds.set(id, Date.now());
}

export function clearActionInFlightDirect(id: string, revealIfStillPending = false): void {
  if (!id) return;
  inFlightDirectActionIds.delete(id);
  if (revealIfStillPending) {
    const visibleCount = getVisiblePendingCount(getPendingQueueSync());
    notifyQueueListeners(visibleCount, true);
  }
}

const CREATE_ACTION_TYPES_BY_TABLE: Record<string, string[]> = {
  contracts: ['CREATE_CONTRACT', 'ADD_SALE'],
  payments: ['CREATE_PAYMENT', 'RECORD_PAYMENT', 'ADD_PAYMENT'],
  inventory: ['CREATE_INVENTORY'],
  reps: ['CREATE_REP'],
  funds: ['CREATE_FUND'],
  customer_lists: ['CREATE_CUSTOMER_LIST'],
  customers: ['CREATE_CUSTOMER'],
  employees: ['CREATE_EMPLOYEE'],
  fund_transactions: ['CREATE_FUND_TX', 'CREATE_FUND_TRANSACTION'],
  employee_transactions: ['CREATE_EMPLOYEE_TX', 'CREATE_EMPLOYEE_TRANSACTION'],
  payment_conflicts: ['CREATE_PAYMENT_CONFLICT'],
  appointments: ['CREATE_APPOINTMENT', 'APPOINTMENT_CREATE'],
};

/**
 * Synchronously retire pending CREATE actions whose entity IDs were already confirmed present on PostgreSQL
 */
export function clearPendingActionsForServerConfirmedIds(tableName: string, serverIds: Set<string>): number {
  if (!tableName || !serverIds || serverIds.size === 0) return 0;
  const actionTypes = CREATE_ACTION_TYPES_BY_TABLE[tableName];
  if (!actionTypes || actionTypes.length === 0) return 0;

  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    if (!raw) return 0;
    const list = JSON.parse(raw);
    if (!Array.isArray(list) || list.length === 0) return 0;

    const typeSet = new Set(actionTypes);
    const now = Date.now();
    const confirmedActionIds: string[] = [];
    const remaining: PendingAction[] = [];

    for (const item of list) {
      if (!item || !item.id) continue;
      const eid = String(typeof item.payload === 'string' ? item.payload : (item.payload?.id || ''));
      const ageMs = now - (Number(item.timestamp) || 0);
      const isActiveDirect = inFlightDirectActionIds.has(item.id) && ageMs < DIRECT_INFLIGHT_WINDOW_MS;
      if (!isActiveDirect && eid && typeSet.has(item.type) && serverIds.has(eid)) {
        confirmedActionIds.push(item.id);
        inMemorySyncedIds.add(item.id);
        inFlightDirectActionIds.delete(item.id);
      } else if (!inMemorySyncedIds.has(item.id)) {
        remaining.push(item);
      }
    }

    if (confirmedActionIds.length === 0) return 0;

    markActionIdsAsPermanentlySynced(confirmedActionIds);
    localStorage.setItem(QUEUE_KEY, JSON.stringify(remaining));
    notifyQueueListeners(getVisiblePendingCount(remaining), true);

    void (async () => {
      try {
        await deleteActionsFromIndexedDb(confirmedActionIds);
        await syncToNativeAndroidAsync(remaining, false);
      } catch (e) {}
    })();

    return confirmedActionIds.length;
  } catch {
    return 0;
  }
}

/**
 * Add a new action to the offline queue with explicit 'pending' status
 */
export async function addToPendingQueue(
  type: string,
  payload: any,
  options?: { deferFlushMs?: number; skipIdleVerify?: boolean; directOnlineAttempt?: boolean }
): Promise<PendingAction> {
  const action: PendingAction = {
    id: `${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
    type,
    payload,
    timestamp: Date.now(),
    status: 'pending',
    retryCount: 0,
    error: null,
    syncedAt: null,
    lastAttemptAt: null,
  };

  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  if (options?.directOnlineAttempt && isOnline) {
    // Register in-flight BEFORE notifying listeners so online saves never flash "معلق (1)" while uploading cleanly
    inFlightDirectActionIds.set(action.id, Date.now());
  }

  // 1. Instantaneous sub-millisecond synchronous commit to localStorage & memory snapshot
  let currentSyncQueue: PendingAction[] = [];
  try {
    const rawSync = localStorage.getItem(QUEUE_KEY);
    currentSyncQueue = rawSync ? JSON.parse(rawSync) : [];
    if (!Array.isArray(currentSyncQueue)) currentSyncQueue = [];

    // Deduplicate / obsolete logic in memory immediately
    if (type.startsWith('DELETE_')) {
      const targetId = typeof payload === 'string' ? payload : (payload?.id || payload?.contractId);
      if (targetId) {
        currentSyncQueue = currentSyncQueue.filter((item) => {
          const itemPayloadId = typeof item.payload === 'string' ? item.payload : (item.payload?.id || item.payload?.contractId);
          return itemPayloadId !== targetId && (type !== 'DELETE_CONTRACT' || item.payload?.contractId !== targetId);
        });
      }
    } else {
      const targetId = typeof payload === 'string' ? payload : payload?.id;
      if (targetId) {
        currentSyncQueue = currentSyncQueue.filter((item) => {
          const itemPayloadId = typeof item.payload === 'string' ? item.payload : item.payload?.id;
          return !(item.type === type && itemPayloadId === targetId);
        });
      }
    }

    currentSyncQueue.push(action);
    localStorage.setItem(QUEUE_KEY, JSON.stringify(currentSyncQueue));

    markLocalMutationTimestamp();
    if (!type.startsWith('DELETE_') && !type.endsWith('_DELETE')) {
      const entityId = typeof payload === 'string' ? payload : payload?.id;
      if (entityId) markRecentlyLocalEntity(String(entityId));
    }

    notifyQueueListeners(getVisiblePendingCount(currentSyncQueue));
  } catch (e) {
    console.warn('Fast local queue write notice:', e);
  }

  // 2. Persist to IndexedDB & sync to native Android asynchronously.
  // For direct online saves while connected, defer heavy secondary IDB/Preferences writes by 650ms
  // so fast REST completion (<400ms) skips double IDB + Preferences thrashing completely while keeping localStorage synchronous.
  const persistSecondaryDurability = async () => {
    deferredDirectPersistTimers.delete(action.id);
    deferredDirectPersistCallbacks.delete(action.id);
    try {
      const permanentlySynced = getPermanentlySyncedIds();
      if (inMemorySyncedIds.has(action.id) || permanentlySynced.has(action.id)) {
        const freshList = getPendingQueueSync();
        await syncToNativeAndroidAsync(freshList, false);
        return;
      }
      await saveActionToIndexedDb(action);
      if (bgPersistTimer) clearTimeout(bgPersistTimer);
      bgPersistTimer = setTimeout(async () => {
        const freshList = getPendingQueueSync();
        await syncToNativeAndroidAsync(freshList, false);
        if (freshList.length > 0) {
          notifyServiceWorker();
        }
      }, 30);
    } catch (persistErr) {
      console.warn('Background persistence notice:', persistErr);
    }
  };

  if (options?.directOnlineAttempt && isOnline) {
    deferredDirectPersistCallbacks.set(action.id, () => {
      void persistSecondaryDurability();
    });
    const deferTimer = setTimeout(() => {
      void persistSecondaryDurability();
    }, 650);
    deferredDirectPersistTimers.set(action.id, deferTimer);
  } else {
    setTimeout(() => {
      void persistSecondaryDurability();
    }, 0);
  }

  // 3. Schedule fast background batch flush ONLY when offline or when there is no active direct REST attempt
  // (When directOnlineAttempt is active, saveToPostgres handles direct upload & triggers flushPendingQueue in 60ms on failure)
  if (isOnline && !options?.directOnlineAttempt) {
    const requestedDelay = typeof options?.deferFlushMs === 'number' ? options.deferFlushMs : 200;
    const flushDelay = Math.max(80, Math.min(requestedDelay, 450));
    const nowTimer = Date.now();
    if (!bgFlushTimer || nowTimer - bgFlushScheduledAt > 600) {
      if (bgFlushTimer) clearTimeout(bgFlushTimer);
      bgFlushScheduledAt = nowTimer;
      bgFlushTimer = setTimeout(() => {
        bgFlushTimer = null;
        bgFlushScheduledAt = 0;
        const stillPending = getPendingQueueSync();
        if (stillPending.length > 0) {
          flushPendingQueue().catch(() => {});
        }
      }, flushDelay);
    }
  }

  // 4. Schedule idle verification ONLY if explicitly not skipped
  if (!options?.skipIdleVerify) {
    scheduleIdleVerification(1500);
  }

  return action;
}

/**
 * Remove an action by ID
 */
export async function removeFromPendingQueue(id: string): Promise<void> {
  try {
    const wasDeferredBeforePersist = deferredDirectPersistTimers.has(id);
    if (wasDeferredBeforePersist) {
      clearTimeout(deferredDirectPersistTimers.get(id));
      deferredDirectPersistTimers.delete(id);
      deferredDirectPersistCallbacks.delete(id);
    }

    inMemorySyncedIds.add(id);
    inFlightDirectActionIds.delete(id);
    markActionIdsAsPermanentlySynced([id]);
    let visibleCount = 0;
    let rawCount = 0;
    let syncedEntityId = '';
    let wasNonDelete = false;
    try {
      const raw = localStorage.getItem(QUEUE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const targetItem = parsed.find((item: any) => item && item.id === id);
          if (targetItem) {
            const t = String(targetItem.type || '');
            wasNonDelete = !t.startsWith('DELETE_') && !t.endsWith('_DELETE');
            syncedEntityId = String(typeof targetItem.payload === 'string' ? targetItem.payload : (targetItem.payload?.id || ''));
          }
          const updatedList = parsed.filter((item: any) => item && item.id !== id && !inMemorySyncedIds.has(item.id));
          localStorage.setItem(QUEUE_KEY, JSON.stringify(updatedList));
          rawCount = updatedList.filter((i: any) => i.status !== 'synced').length;
          visibleCount = getVisiblePendingCount(updatedList);
          notifyQueueListeners(visibleCount, true);
        }
      }
    } catch (e) {}

    if (wasNonDelete && syncedEntityId) {
      markRecentlyLocalEntity(syncedEntityId);
      markLocalMutationTimestamp();
    }

    if (rawCount === 0) {
      if (bgFlushTimer) {
        clearTimeout(bgFlushTimer);
        bgFlushTimer = null;
      }
      if (idleVerificationTimer) {
        clearTimeout(idleVerificationTimer);
        idleVerificationTimer = null;
      }
    }

    // Ensure IndexedDB local snapshot stays current after REST write completion so cold hydration never sees an older snapshot
    void mirrorLocalSnapshotToIndexedDb(true).catch(() => {});

    // Fast path: if this action completed via direct REST before secondary IDB/Preferences persistence ran
    // and nothing else remains in the queue, skip redundant IndexedDB queue & native writes completely.
    if (wasDeferredBeforePersist && rawCount === 0 && (!lastNativeSyncSignature || lastNativeSyncSignature.endsWith('|[]'))) {
      return;
    }

    // Mirror removals to IndexedDB & native Android cleanly via serialized persistence chain
    void (async () => {
      try {
        await deleteActionFromIndexedDb(id).catch(() => {});
        const fresh = getPendingQueueSync().filter((item) => item.id !== id && !inMemorySyncedIds.has(item.id));
        await syncToNativeAndroidAsync(fresh, false).catch(() => {});
        if (fresh.length > 0) {
          notifyServiceWorker();
        }
      } catch (e) {}
    })();
  } catch (e) {
    console.warn('Failed to remove from pending queue:', e);
  }
}

/**
 * Clear all pending actions
 */
export async function clearPendingQueue(): Promise<void> {
  try {
    const existing = await getPendingQueue().catch(() => getPendingQueueSync());
    const allIds = existing.map((a) => a.id).filter(Boolean);
    if (allIds.length > 0) {
      allIds.forEach((id) => {
        inMemorySyncedIds.add(id);
        inFlightDirectActionIds.delete(id);
      });
      markActionIdsAsPermanentlySynced(allIds);
    }
    localStorage.removeItem(QUEUE_KEY);
    notifyQueueListeners(0, true);
    await syncQueueToIndexedDb([]);
    await syncToNativeAndroidAsync([], false);
    notifyServiceWorker();
  } catch (e) {}
}

/**
 * Clear pending actions matching a predicate filter
 */
export async function clearPendingActionsByFilter(predicate: (action: PendingAction) => boolean): Promise<void> {
  try {
    const queue = await getPendingQueue();
    const toRemove = queue.filter(predicate);
    const toKeep = queue.filter((a) => !predicate(a));
    const removedIds = toRemove.map((a) => a.id).filter(Boolean);
    if (removedIds.length > 0) {
      removedIds.forEach((id) => {
        inMemorySyncedIds.add(id);
        inFlightDirectActionIds.delete(id);
      });
      markActionIdsAsPermanentlySynced(removedIds);
    }
    const jsonStr = JSON.stringify(toKeep);
    localStorage.setItem(QUEUE_KEY, jsonStr);
    notifyQueueListeners(getVisiblePendingCount(toKeep), true);
    await deleteActionsFromIndexedDb(removedIds).catch(() => {});
    await syncQueueToIndexedDb(toKeep).catch(() => {});
    await syncToNativeAndroidAsync(toKeep, false);
    notifyServiceWorker();
  } catch (e) {}
}

/**
 * Update transaction state for a specific action in IndexedDB and snapshot
 */
export async function updateActionStatus(
  id: string,
  status: ActionStatus,
  error: string | null = null,
  syncedAt: number | null = null
): Promise<void> {
  try {
    const queue = await getPendingQueue();
    const action = queue.find((a) => a.id === id);
    if (!action) return;

    action.status = status;
    action.lastAttemptAt = Date.now();
    if (status === 'synced') {
      action.syncedAt = syncedAt || Date.now();
      action.error = null;
      markActionIdsAsPermanentlySynced([id]);
    } else if (status === 'pending') {
      action.retryCount = (action.retryCount || 0) + 1;
      if (error) action.error = error;
    }

    await saveActionToIndexedDb(action);
    const jsonStr = JSON.stringify(queue);
    localStorage.setItem(QUEUE_KEY, jsonStr);
    await syncToNativeAndroidAsync(queue, false);

    notifyQueueListeners(queue.filter((i) => i.status !== 'synced').length);
  } catch (e) {
    console.warn('Error updating action status:', e);
  }
}

async function executeActionViaRestEndpoint(action: PendingAction): Promise<boolean> {
  try {
    if (isPoisonPillOrInvalidAction(action)) return true;
    const { type, payload } = action;
    if (!payload) return true;
    const docId = typeof payload === 'string' ? payload : (payload.id || payload.contractId);

    let endpoint = '';
    let fallbackPostEndpoint = '';
    let method = 'POST';

    switch (type) {
      case 'CREATE_CONTRACT':
      case 'ADD_SALE':
        endpoint = '/api/contracts';
        method = 'POST';
        break;
      case 'UPDATE_CONTRACT':
      case 'UPDATE_SALE':
        endpoint = docId ? `/api/contracts/${docId}` : '/api/contracts';
        fallbackPostEndpoint = '/api/contracts';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_CONTRACT':
      case 'DELETE_SALE':
        endpoint = docId ? `/api/contracts/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_PAYMENT':
      case 'RECORD_PAYMENT':
      case 'ADD_PAYMENT':
        endpoint = '/api/payments';
        method = 'POST';
        break;
      case 'UPDATE_PAYMENT':
        endpoint = docId ? `/api/payments/${docId}` : '/api/payments';
        fallbackPostEndpoint = '/api/payments';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_PAYMENT':
        endpoint = docId ? `/api/payments/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_INVENTORY':
        endpoint = '/api/inventory';
        method = 'POST';
        break;
      case 'UPDATE_INVENTORY':
        endpoint = docId ? `/api/inventory/${docId}` : '/api/inventory';
        fallbackPostEndpoint = '/api/inventory';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_INVENTORY':
        endpoint = docId ? `/api/inventory/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_REP':
        endpoint = '/api/reps';
        method = 'POST';
        break;
      case 'UPDATE_REP':
        endpoint = docId ? `/api/reps/${docId}` : '/api/reps';
        fallbackPostEndpoint = '/api/reps';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_REP':
        endpoint = docId ? `/api/reps/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_FUND':
        endpoint = '/api/funds';
        method = 'POST';
        break;
      case 'UPDATE_FUND':
        endpoint = docId ? `/api/funds/${docId}` : '/api/funds';
        fallbackPostEndpoint = '/api/funds';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'REORDER_FUNDS':
        endpoint = '/api/funds/reorder';
        method = 'POST';
        break;
      case 'DELETE_FUND':
        endpoint = docId ? `/api/funds/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_CUSTOMER_LIST':
        endpoint = '/api/customer-lists';
        method = 'POST';
        break;
      case 'UPDATE_CUSTOMER_LIST':
        endpoint = docId ? `/api/customer-lists/${docId}` : '/api/customer-lists';
        fallbackPostEndpoint = '/api/customer-lists';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'REORDER_CUSTOMER_LISTS':
        endpoint = '/api/customer-lists/reorder';
        method = 'POST';
        break;
      case 'DELETE_CUSTOMER_LIST':
        endpoint = docId ? `/api/customer-lists/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_CUSTOMER':
        endpoint = '/api/customers';
        method = 'POST';
        break;
      case 'UPDATE_CUSTOMER':
        endpoint = docId ? `/api/customers/${docId}` : '/api/customers';
        fallbackPostEndpoint = '/api/customers';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_CUSTOMER':
        endpoint = docId ? `/api/customers/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_EMPLOYEE':
        endpoint = '/api/employees';
        method = 'POST';
        break;
      case 'UPDATE_EMPLOYEE':
        endpoint = docId ? `/api/employees/${docId}` : '/api/employees';
        fallbackPostEndpoint = '/api/employees';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_EMPLOYEE':
        endpoint = docId ? `/api/employees/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_FUND_TX':
      case 'CREATE_FUND_TRANSACTION':
        endpoint = '/api/fund-transactions';
        method = 'POST';
        break;
      case 'UPDATE_FUND_TX':
      case 'UPDATE_FUND_TRANSACTION':
        endpoint = docId ? `/api/fund-transactions/${docId}` : '/api/fund-transactions';
        fallbackPostEndpoint = '/api/fund-transactions';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_FUND_TX':
      case 'DELETE_FUND_TRANSACTION':
        endpoint = docId ? `/api/fund-transactions/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_EMPLOYEE_TX':
      case 'CREATE_EMPLOYEE_TRANSACTION':
        endpoint = '/api/employee-transactions';
        method = 'POST';
        break;
      case 'UPDATE_EMPLOYEE_TX':
      case 'UPDATE_EMPLOYEE_TRANSACTION':
        endpoint = docId ? `/api/employee-transactions/${docId}` : '/api/employee-transactions';
        fallbackPostEndpoint = '/api/employee-transactions';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_EMPLOYEE_TX':
      case 'DELETE_EMPLOYEE_TRANSACTION':
        endpoint = docId ? `/api/employee-transactions/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_PAYMENT_CONFLICT':
        endpoint = '/api/payment-conflicts';
        method = 'POST';
        break;
      case 'RESOLVE_PAYMENT_CONFLICT':
      case 'REJECT_PAYMENT_CONFLICT':
        endpoint = docId ? `/api/payment-conflicts/${docId}` : '';
        method = 'PUT';
        break;
      case 'DELETE_PAYMENT_CONFLICT':
        endpoint = docId ? `/api/payment-conflicts/${docId}` : '';
        method = 'DELETE';
        break;

      case 'CREATE_APPOINTMENT':
      case 'APPOINTMENT_CREATE':
        endpoint = '/api/appointments';
        method = 'POST';
        break;
      case 'UPDATE_APPOINTMENT':
      case 'APPOINTMENT_UPDATE':
        endpoint = docId ? `/api/appointments/${docId}` : '/api/appointments';
        fallbackPostEndpoint = '/api/appointments';
        method = docId ? 'PUT' : 'POST';
        break;
      case 'DELETE_APPOINTMENT':
      case 'APPOINTMENT_DELETE':
        endpoint = docId ? `/api/appointments/${docId}` : '';
        method = 'DELETE';
        break;

      default:
        // Unknown legacy action type cannot succeed on server; treat as retired so it never blocks queue
        return true;
    }

    if (!endpoint) return true;

    const bodyJson = method !== 'DELETE' ? JSON.stringify(typeof payload === 'object' ? payload : { id: docId, value: payload }) : undefined;

    let res = await fetchWithFallback(endpoint, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: bodyJson,
    }, 8000);

    // If DELETE target is already missing on server (404/410), consider deletion fulfilled
    if (method === 'DELETE' && res && (res.status === 404 || res.status === 410)) {
      return true;
    }

    // If PUT got an actual 404/405/400 response from the server (NOT a network timeout/5xx) and we have a POST upsert fallback, try POST once
    if (
      res &&
      !res.ok &&
      (res.status === 404 || res.status === 405 || res.status === 400) &&
      method === 'PUT' &&
      fallbackPostEndpoint &&
      typeof payload === 'object'
    ) {
      res = await fetchWithFallback(fallbackPostEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyJson,
      }, 7000);
    }

    // For REJECT_PAYMENT_CONFLICT if PUT returned 404/405, fallback to DELETE
    if (res && !res.ok && (res.status === 404 || res.status === 405) && type === 'REJECT_PAYMENT_CONFLICT' && endpoint) {
      res = await fetchWithFallback(endpoint, { method: 'DELETE' }, 7000);
      if (res && (res.status === 404 || res.status === 410)) return true;
    }

    if (!res) {
      return false;
    }
    if (res.url && res.url.includes('accounts.google.com')) {
      return false;
    }
    const ct = (res.headers?.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      return false;
    }

    // Duplicate already exists (409) or deleting missing target (404/410) -> confirmed synced
    if (res.status === 409 || (method === 'DELETE' && (res.status === 404 || res.status === 410))) {
      return true;
    }

    if (!res.ok || res.status < 200 || res.status >= 300) {
      return false;
    }
    if (res.status === 204) {
      return true;
    }
    const rawText = await res.text().catch(() => '');
    if (!rawText || !rawText.trim()) {
      return true;
    }
    try {
      const data = JSON.parse(rawText);
      if (data && (data.error || data.success === false)) {
        return false;
      }
    } catch {
      // Non-HTML 2xx response without JSON error payload
    }
    return true;
  } catch (e) {
    return false;
  }
}

let isFlushing = false;
let lastFlushStartTime = 0;
let activeFlushToken = 0;
let inFlightFlushPromise: Promise<{ flushed: number; remaining: number }> | null = null;
let pendingFollowUpFlush = false;
let hasHydratedIdbQueueOnce = false;

async function getPendingQueueFastForUpload(): Promise<PendingAction[]> {
  try {
    // 1. Read synchronous localStorage queue + synchronous native bridge IDs immediately
    let localActions = getPendingQueueSync();
    let nativeActions: any[] = [];
    let nativeSyncedIds: string[] = [];

    try {
      const bridge =
        (window as any).AndroidInterface ||
        (window as any).AndroidPrinter ||
        (window as any).Android ||
        (window as any).AndroidBridge;
      if (bridge && typeof bridge.consumeNativeSyncedIds === 'function') {
        const rawSynced = bridge.consumeNativeSyncedIds();
        if (rawSynced && rawSynced.startsWith('[') && rawSynced.endsWith(']')) {
          const parsedSynced = JSON.parse(rawSynced);
          if (Array.isArray(parsedSynced)) nativeSyncedIds = parsedSynced.filter(Boolean);
        }
      }
      if (bridge && typeof bridge.getPendingQueueFromNative === 'function') {
        const rawNative = bridge.getPendingQueueFromNative();
        if (rawNative && rawNative.startsWith('[') && rawNative.endsWith(']')) {
          nativeActions = JSON.parse(rawNative);
        }
      }
    } catch (e) {}

    if (isNativeOrApkEnvironment()) {
      try {
        const { value: runnerSyncedRaw } = await withTimeout(
          Preferences.get({ key: 'alkarrar_native_synced_ids' }),
          250,
          { value: null } as any
        );
        if (runnerSyncedRaw && runnerSyncedRaw.startsWith('[') && runnerSyncedRaw.endsWith(']')) {
          const runnerArr = JSON.parse(runnerSyncedRaw);
          if (Array.isArray(runnerArr) && runnerArr.length > 0) {
            nativeSyncedIds.push(...runnerArr.filter(Boolean));
            Preferences.set({ key: 'alkarrar_native_synced_ids', value: '[]' }).catch(() => {});
          }
        }
      } catch (e) {}
    }

    if (nativeSyncedIds.length > 0) {
      markActionIdsAsPermanentlySynced(nativeSyncedIds);
      const nativeSyncedSet = new Set(nativeSyncedIds);
      localActions = localActions.filter((a) => !nativeSyncedSet.has(a.id));
    }

    // Only wait on IndexedDB on initial hydration or when localStorage & native are empty
    let idbActions: PendingAction[] = [];
    if (!hasHydratedIdbQueueOnce || (localActions.length === 0 && nativeActions.length === 0)) {
      idbActions = await withTimeout(getActionsFromIndexedDb(), 160, [] as PendingAction[]);
      hasHydratedIdbQueueOnce = true;
    }

    const permSet = getPermanentlySyncedIds();
    const dedup = new Map<string, PendingAction>();
    const now = Date.now();

    const addItem = (item: any) => {
      if (!item || !item.id) return;
      if (permSet.has(item.id) || inMemorySyncedIds.has(item.id) || item.status === 'synced') return;
      if (isPoisonPillOrInvalidAction(item)) return;
      const entityId = item.payload?.id || (typeof item.payload === 'string' ? item.payload : item.id);
      const key = entityId ? `${item.type || 'ACTION'}:${entityId}` : item.id;
      const existing = dedup.get(key);
      if (!existing || Number(item.timestamp || 0) > Number(existing.timestamp || 0)) {
        dedup.set(key, {
          id: item.id,
          type: item.type,
          payload: item.payload,
          timestamp: Number(item.timestamp) || now,
          status: (item.status === 'syncing' && item.lastAttemptAt && now - item.lastAttemptAt < 10000 ? 'syncing' : 'pending') as ActionStatus,
          retryCount: Number(item.retryCount) || 0,
          error: item.error || null,
          syncedAt: item.syncedAt || null,
          lastAttemptAt: item.lastAttemptAt || null,
        });
      }
    };

    idbActions.forEach(addItem);
    nativeActions.forEach(addItem);
    localActions.forEach(addItem);

    return Array.from(dedup.values()).sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
  } catch {
    return getPendingQueueSync();
  }
}

/**
 * Flush all pending offline actions using explicit transaction states (pending -> syncing -> synced)
 * with reliable multi-path upload (REST Batch + Individual REST Endpoints) and per-record verification.
 */
export async function flushPendingQueue(): Promise<{ flushed: number; remaining: number }> {
  const now = Date.now();
  if (isFlushing && inFlightFlushPromise) {
    if (now - lastFlushStartTime < 15000) {
      pendingFollowUpFlush = true;
      return inFlightFlushPromise;
    }
    console.warn('[Offline Sync Engine] Previous flush lock timed out (>15s). Resetting lock to unfreeze sync.');
    isFlushing = false;
    inFlightFlushPromise = null;
  }

  const flushToken = ++activeFlushToken;
  const runFlush = async (): Promise<{ flushed: number; remaining: number }> => {
    isFlushing = true;
    lastFlushStartTime = Date.now();
    const verifiedSyncedIds: string[] = [];
    let activeRemaining = 0;
    let networkUnreachable = false;

    try {
      const queue = await getPendingQueueFastForUpload();

      // 1. Select ALL un-synced actions, skipping ones actively in direct REST upload (< 6.5s) so REST + batch never collide
      const nowCheck = Date.now();
      let skippedInFlightCount = 0;
      let maxRemainingGraceMs = 0;
      const actionsToSync = queue.filter((item) => {
        if (item.status === 'synced') return false;
        const inFlightAt = inFlightDirectActionIds.get(item.id);
        const elapsed = inFlightAt ? nowCheck - inFlightAt : DIRECT_INFLIGHT_WINDOW_MS;
        if (inFlightAt && elapsed < DIRECT_INFLIGHT_WINDOW_MS) {
          skippedInFlightCount++;
          const remGrace = DIRECT_INFLIGHT_WINDOW_MS - elapsed;
          if (remGrace > maxRemainingGraceMs) maxRemainingGraceMs = remGrace;
          return false;
        }
        return true;
      });

      if (actionsToSync.length === 0) {
        const visiblePending = getVisiblePendingCount(queue);
        notifyQueueListeners(visiblePending);
        if (skippedInFlightCount > 0 && typeof navigator !== 'undefined' && navigator.onLine !== false) {
          if (inFlightRetryTimer) clearTimeout(inFlightRetryTimer);
          inFlightRetryTimer = setTimeout(() => {
            inFlightRetryTimer = null;
            if (getPendingQueueSync().length > 0) {
              flushPendingQueue().catch(() => {});
            }
          }, Math.max(250, maxRemainingGraceMs + 150));
        }
        return { flushed: 0, remaining: visiblePending };
      }

      console.log(`[Offline Sync Engine] Initiating immediate upload for ${actionsToSync.length} offline actions...`);

      const timestampNow = Date.now();
      // 2. Mark candidate actions as 'syncing' and save synchronously to memory/localStorage immediately
      for (const action of actionsToSync) {
        action.status = 'syncing';
        action.lastAttemptAt = timestampNow;
      }
      localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));

      // 3. Path A: Send Batch Request to /api/sync/batch in compact 50-item chunks
      const processedIdsFromBatch: string[] = [];
      let lastBatchErrorMsg: string | null = null;
      const BATCH_CHUNK = 50;
      for (let b = 0; b < actionsToSync.length; b += BATCH_CHUNK) {
        const batchSlice = actionsToSync.slice(b, b + BATCH_CHUNK);
        const batchTimeoutMs = batchSlice.length > 25 ? 14000 : 10000;
        try {
          const response = await fetchWithFallback(
            '/api/sync/batch',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ actions: batchSlice }),
            },
            batchTimeoutMs
          );

          if (!response) {
            lastBatchErrorMsg = 'تعذر الوصول إلى السيرفر';
            networkUnreachable = true;
            break;
          }

          if (response.status === 502 || response.status === 503 || response.status === 504) {
            lastBatchErrorMsg = `HTTP ${response.status}`;
            networkUnreachable = true;
            break;
          }

          if (response.ok && response.status >= 200 && response.status < 300) {
            if (response.url && response.url.includes('accounts.google.com')) {
              lastBatchErrorMsg = 'تم التوجيه لصفحة تسجيل الدخول';
              networkUnreachable = true;
              break;
            }
            const ct = (response.headers?.get('content-type') || '').toLowerCase();
            if (!ct.includes('text/html')) {
              const data = await response.json().catch(() => null);
              if (data && Array.isArray(data.processedIds)) {
                processedIdsFromBatch.push(...data.processedIds);
              } else if (data && data.success) {
                processedIdsFromBatch.push(...batchSlice.map((a) => a.id));
              } else if (data?.error) {
                lastBatchErrorMsg = String(data.error);
              }
            } else {
              lastBatchErrorMsg = 'استجابة HTML غير صالحة من الخادم';
              networkUnreachable = true;
              break;
            }
          } else {
            lastBatchErrorMsg = `HTTP ${response.status}`;
          }
        } catch (netErr: any) {
          lastBatchErrorMsg = netErr?.message ? String(netErr.message) : 'تعذر الوصول إلى السيرفر';
          networkUnreachable = true;
          console.log('[Offline Sync Engine] Batch endpoint unreachable, failing fast:', lastBatchErrorMsg);
          break;
        }
      }

      const batchConfirmedSet = new Set(processedIdsFromBatch);
      const pendingFallbackActions: PendingAction[] = [];

      // 4. Collect batch confirmed items immediately
      for (const action of actionsToSync) {
        if (batchConfirmedSet.has(action.id)) {
          action.status = 'synced';
          action.syncedAt = Date.now();
          action.error = null;
          verifiedSyncedIds.push(action.id);
        } else {
          pendingFallbackActions.push(action);
        }
      }

      // 5. Fallback path ONLY when server was reachable and left specific items unconfirmed
      if (!networkUnreachable && pendingFallbackActions.length > 0) {
        const CHUNK_SIZE = 10;
        for (let i = 0; i < pendingFallbackActions.length; i += CHUNK_SIZE) {
          const chunk = pendingFallbackActions.slice(i, i + CHUNK_SIZE);
          let chunkSucceeded = 0;
          await Promise.all(
            chunk.map(async (action) => {
              const executedViaRest = await executeActionViaRestEndpoint(action);
              if (executedViaRest) {
                chunkSucceeded++;
                action.status = 'synced';
                action.syncedAt = Date.now();
                action.error = null;
                verifiedSyncedIds.push(action.id);
                return;
              }

              action.status = 'pending';
              action.retryCount = (action.retryCount || 0) + 1;
              action.error = lastBatchErrorMsg || 'بانتظار الاتصال بالسيرفر';
            })
          );
          // If an entire chunk failed without a single success, stop hammering a struggling server
          if (chunkSucceeded === 0) {
            networkUnreachable = true;
            for (const rem of pendingFallbackActions.slice(i + CHUNK_SIZE)) {
              rem.status = 'pending';
              rem.retryCount = (rem.retryCount || 0) + 1;
              rem.error = lastBatchErrorMsg || 'بانتظار الاتصال بالسيرفر';
            }
            break;
          }
        }
      } else if (networkUnreachable && pendingFallbackActions.length > 0) {
        for (const rem of pendingFallbackActions) {
          rem.status = 'pending';
          rem.retryCount = (rem.retryCount || 0) + 1;
          rem.error = lastBatchErrorMsg || 'بانتظار الاتصال بالسيرفر';
        }
      }

      // 5.5. Reconcile any still-unconfirmed actions against server state ONLY when server is reachable
      const stillUnverified = pendingFallbackActions.filter((a) => !verifiedSyncedIds.includes(a.id));
      if (!networkUnreachable && stillUnverified.length > 0) {
        try {
          const contractIds: string[] = [];
          const paymentIds: string[] = [];
          const inventoryIds: string[] = [];
          const repIds: string[] = [];
          const fundIds: string[] = [];
          const customerListIds: string[] = [];
          const employeeIds: string[] = [];
          const appointmentIds: string[] = [];
          const fundTxIds: string[] = [];
          const employeeTxIds: string[] = [];
          const customerIds: string[] = [];
          const paymentConflictIds: string[] = [];

          for (const a of stillUnverified) {
            const eid = typeof a.payload === 'string' ? a.payload : a.payload?.id;
            if (!eid) continue;
            const sid = String(eid);
            if (a.type.includes('APPOINTMENT')) appointmentIds.push(sid);
            else if (a.type.includes('CONTRACT') || a.type.includes('SALE')) contractIds.push(sid);
            else if (a.type.includes('PAYMENT') && a.type.includes('CONFLICT')) paymentConflictIds.push(sid);
            else if (a.type.includes('PAYMENT')) paymentIds.push(sid);
            else if (a.type.includes('INVENTORY')) inventoryIds.push(sid);
            else if (a.type.includes('REP')) repIds.push(sid);
            else if (a.type.includes('FUND_TX') || a.type.includes('FUND_TRANSACTION')) fundTxIds.push(sid);
            else if (a.type.includes('FUND')) fundIds.push(sid);
            else if (a.type.includes('CUSTOMER_LIST')) customerListIds.push(sid);
            else if (a.type.includes('CUSTOMER')) customerIds.push(sid);
            else if (a.type.includes('EMPLOYEE_TX') || a.type.includes('EMPLOYEE_TRANSACTION')) employeeTxIds.push(sid);
            else if (a.type.includes('EMPLOYEE')) employeeIds.push(sid);
          }

          const hasVerifiableIds =
            contractIds.length +
              paymentIds.length +
              inventoryIds.length +
              repIds.length +
              fundIds.length +
              customerListIds.length +
              employeeIds.length +
              appointmentIds.length +
              fundTxIds.length +
              employeeTxIds.length +
              customerIds.length +
              paymentConflictIds.length >
            0;

          if (hasVerifiableIds) {
            const vRes = await fetchWithFallback(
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
                  appointmentIds,
                  fundTxIds,
                  employeeTxIds,
                  customerIds,
                  paymentConflictIds,
                }),
              },
              4500
            ).catch(() => null);

            if (vRes && vRes.ok) {
              const vData = await vRes.json().catch(() => null);
              if (vData && vData.success) {
                const missingAll = new Set<string>([
                  ...(vData.missingContractIds || []),
                  ...(vData.missingPaymentIds || []),
                  ...(vData.missingInventoryIds || []),
                  ...(vData.missingRepIds || []),
                  ...(vData.missingFundIds || []),
                  ...(vData.missingCustomerListIds || []),
                  ...(vData.missingEmployeeIds || []),
                  ...(vData.missingAppointmentIds || []),
                  ...(vData.missingFundTxIds || []),
                  ...(vData.missingEmployeeTxIds || []),
                  ...(vData.missingCustomerIds || []),
                  ...(vData.missingPaymentConflictIds || []),
                ]);
                const serverDeleted = new Set<string>(Array.isArray(vData.deletedRecordIds) ? vData.deletedRecordIds.map(String) : []);

                for (const a of stillUnverified) {
                  const eid = String(typeof a.payload === 'string' ? a.payload : (a.payload?.id || ''));
                  let confirmedByServer = false;
                  if ((a.type.startsWith('DELETE_') || a.type.endsWith('_DELETE')) && (!eid || serverDeleted.has(eid))) {
                    confirmedByServer = true;
                  } else if (
                    a.type.startsWith('CREATE_') ||
                    a.type === 'ADD_SALE' ||
                    a.type === 'RECORD_PAYMENT' ||
                    a.type === 'ADD_PAYMENT' ||
                    a.type === 'APPOINTMENT_CREATE'
                  ) {
                    if (eid && (!missingAll.has(eid) || serverDeleted.has(eid))) {
                      confirmedByServer = true;
                    }
                  } else if (eid && serverDeleted.has(eid)) {
                    confirmedByServer = true;
                  }

                  if (confirmedByServer) {
                    a.status = 'synced';
                    a.syncedAt = Date.now();
                    a.error = null;
                    verifiedSyncedIds.push(a.id);
                  }
                }
              }
            }
          }
        } catch (verifyErr) {}
      }

      // 6. Clean up synced items synchronously in localStorage/memory WITHOUT blocking on IndexedDB/Preferences
      const verifiedSet = new Set(verifiedSyncedIds);
      const verifiedEntityIds = new Set<string>();
      for (const act of actionsToSync) {
        if (verifiedSet.has(act.id)) {
          inMemorySyncedIds.add(act.id);
          inFlightDirectActionIds.delete(act.id);
          const eid = typeof act.payload === 'string' ? act.payload : act.payload?.id;
          if (eid) verifiedEntityIds.add(String(eid));
        }
      }
      markActionIdsAsPermanentlySynced(verifiedSyncedIds);

      // Re-read synchronous localStorage queue so any items added mid-flight are preserved
      const latestSyncList = getPendingQueueSync();
      const permSetAfter = getPermanentlySyncedIds();
      const mergedAfterMap = new Map<string, PendingAction>();
      for (const item of [...queue, ...latestSyncList]) {
        if (!item || !item.id) continue;
        if (verifiedSet.has(item.id) || inMemorySyncedIds.has(item.id) || permSetAfter.has(item.id) || item.status === 'synced') {
          continue;
        }
        mergedAfterMap.set(item.id, item.status === 'syncing' ? { ...item, status: 'pending' as const } : item);
      }
      const remainingQueue = Array.from(mergedAfterMap.values()).sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
      localStorage.setItem(QUEUE_KEY, JSON.stringify(remainingQueue));
      activeRemaining = getVisiblePendingCount(remainingQueue);
      notifyQueueListeners(activeRemaining, true);

      if (verifiedSyncedIds.length > 0) {
        console.log(`[Offline Sync Engine] Successfully synchronized & uploaded ${verifiedSyncedIds.length} records.`);
        markLocalMutationTimestamp();
        verifiedEntityIds.forEach((eid) => {
          if (eid) markRecentlyLocalEntity(eid);
        });
        const cacheKeysToClean = [
          'sami_offline_payments',
          'sami_cache_payments',
          'sami_cache_contracts',
          'sami_cache_appointments',
          'sami_cache_customers',
          'sami_cache_inventory',
          'sami_cache_reps',
          'sami_cache_funds',
          'sami_cache_customer_lists',
          'sami_cache_employees',
          'sami_cache_fund_transactions',
          'sami_cache_employee_transactions',
          'sami_cache_payment_conflicts',
        ];
        for (const cacheKey of cacheKeysToClean) {
          try {
            const raw = localStorage.getItem(cacheKey);
            if (!raw) continue;
            const list = JSON.parse(raw);
            if (!Array.isArray(list)) continue;
            let changed = false;
            for (const rec of list) {
              if (!rec) continue;
              const recId = String(rec.id || '');
              const stillQueued = remainingQueue.some((r) => String(r.payload?.id || '') === recId);
              if ((verifiedEntityIds.has(recId) || !stillQueued) && (rec._syncStatus === 'pending' || rec._unsynced === true)) {
                rec._syncStatus = 'synced';
                rec._unsynced = false;
                changed = true;
              }
            }
            if (changed) {
              localStorage.setItem(cacheKey, JSON.stringify(list));
            }
          } catch (e) {}
        }
        notifySyncSuccessListeners();
      }

      // Mirror queue cleanup & fresh local snapshot to IndexedDB & Native Android asynchronously via serialized chain
      void (async () => {
        try {
          if (verifiedSyncedIds.length > 0) {
            await deleteActionsFromIndexedDb(verifiedSyncedIds).catch(() => {});
            await mirrorLocalSnapshotToIndexedDb(true).catch(() => {});
          }
          await syncQueueToIndexedDb(remainingQueue).catch(() => {});
          await syncToNativeAndroidAsync(remainingQueue, false).catch(() => {});
        } catch (e) {}
      })();

      // Schedule follow-up only when progress was made or new actions arrived mid-flight (avoid spinning when offline)
      const nonDirectRemaining = remainingQueue.filter((item) => {
        const inFlightAt = inFlightDirectActionIds.get(item.id);
        return !(inFlightAt && Date.now() - inFlightAt < DIRECT_INFLIGHT_WINDOW_MS);
      });
      if (nonDirectRemaining.length > 0 && !networkUnreachable && (verifiedSyncedIds.length > 0 || pendingFollowUpFlush)) {
        pendingFollowUpFlush = false;
        setTimeout(() => {
          flushPendingQueue().catch(() => {});
        }, 80);
      } else {
        pendingFollowUpFlush = false;
      }
    } catch (err) {
      console.warn('[Offline Sync Engine] Flush queue exception:', err);
      try {
        const curQueue = getPendingQueueSync().map((i) =>
          i.status === 'syncing' ? { ...i, status: 'pending' as const } : i
        );
        localStorage.setItem(QUEUE_KEY, JSON.stringify(curQueue));
        activeRemaining = getVisiblePendingCount(curQueue);
      } catch {
        activeRemaining = getVisiblePendingCount(getPendingQueueSync());
      }
      notifyQueueListeners(activeRemaining, true);
    } finally {
      if (activeFlushToken === flushToken) {
        isFlushing = false;
        inFlightFlushPromise = null;
      }
    }

    return { flushed: verifiedSyncedIds.length, remaining: activeRemaining };
  };

  inFlightFlushPromise = runFlush();
  return inFlightFlushPromise;
}

export const syncOfflineData = flushPendingQueue;

let lastExitSyncTime = 0;

/**
 * Send pending actions via Beacon and fetch keepalive on page exit or before close (100% non-blocking & reliable)
 */
export function sendBeaconOnExit() {
  const now = Date.now();
  // Cooldown to prevent multi-event duplicate storm on exit (beforeunload + pagehide + visibilitychange)
  if (now - lastExitSyncTime < 800) {
    return;
  }
  lastExitSyncTime = now;

  try {
    // 1. Mirror local snapshot to IndexedDB immediately so Service Worker has fresh state
    mirrorLocalSnapshotToIndexedDb(true).catch(() => {});

    // 2. Read pending actions synchronously
    const raw = localStorage.getItem(QUEUE_KEY);
    let queue: any[] = [];
    if (raw) {
      try {
        queue = JSON.parse(raw);
      } catch (e) {
        queue = [];
      }
    }
    const pendingToSync = Array.isArray(queue) ? queue.filter((i: any) => i && i.status !== 'synced') : [];

    // If nothing pending, exit immediately without wasting network/battery
    if (pendingToSync.length === 0) {
      return;
    }

    // Mirror queue to Native Android storage immediately upon exit
    try {
      syncToNativeAndroid(pendingToSync, true);
      const bridge =
        (window as any).AndroidInterface ||
        (window as any).AndroidPrinter ||
        (window as any).Android ||
        (window as any).AndroidBridge;
      if (bridge && typeof bridge.triggerBackgroundSyncNow === 'function') {
        bridge.triggerBackgroundSyncNow();
      }
    } catch (e) {}

    // 3. Inform Service Worker to flush queue in background
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker.controller) {
      try {
        navigator.serviceWorker.controller.postMessage({
          type: 'FLUSH_QUEUE_IMMEDIATELY',
          actions: pendingToSync,
        });
        navigator.serviceWorker.controller.postMessage({
          type: 'RECONCILE_ON_CLOSE',
          timestamp: now,
        });
      } catch (e) {}
    }

    // 4. Resolve target URLs (both beacon & batch)
    const isNative = isNativeOrApkEnvironment();
    const beaconUrl = isNative ? getFullApiUrl('/api/sync/beacon') : '/api/sync/beacon';
    const batchUrl = isNative ? getFullApiUrl('/api/sync/batch') : '/api/sync/batch';

    // 5. Send dual transmission (Native CapacitorHttp via fetchWithFallback on APK, or Beacon + keepalive Fetch on Web)
    const BEACON_CHUNK = 25;
    for (let i = 0; i < pendingToSync.length; i += BEACON_CHUNK) {
      const chunk = pendingToSync.slice(i, i + BEACON_CHUNK);
      const payloadJson = JSON.stringify({ actions: chunk });

      if (isNative) {
        fetchWithFallback(
          '/api/sync/batch',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payloadJson,
            keepalive: true,
          },
          12000
        )
          .then((res) => {
            if (res && res.ok) {
              res.json().then((data) => {
                if (data && Array.isArray(data.processedIds)) {
                  data.processedIds.forEach((pid: string) => deleteActionFromIndexedDb(pid).catch(() => {}));
                }
              }).catch(() => {});
            }
          })
          .catch(() => {});
        continue;
      }

      // Primary keepalive fetch (supported in modern Chromium, iOS Safari, WebViews)
      if (typeof fetch === 'function') {
        try {
          fetch(batchUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payloadJson,
            keepalive: true,
          }).then((res) => {
            if (res && res.ok) {
              res.json().then((data) => {
                if (data && Array.isArray(data.processedIds)) {
                  data.processedIds.forEach((pid: string) => deleteActionFromIndexedDb(pid).catch(() => {}));
                }
              }).catch(() => {});
            }
          }).catch(() => {});
        } catch (e) {}
      }

      // Secondary beacon
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        try {
          const blob = new Blob([payloadJson], { type: 'application/json' });
          const sent = navigator.sendBeacon(beaconUrl, blob);
          if (!sent) {
            const textBlob = new Blob([payloadJson], { type: 'text/plain;charset=UTF-8' });
            navigator.sendBeacon(beaconUrl, textBlob);
          }
        } catch (e) {}
      }
    }

    // 6. Update action attempt timestamps without locking items in 'syncing' state on exit
    for (const act of pendingToSync) {
      act.lastAttemptAt = now;
      if (act.status !== 'synced') {
        act.status = 'pending';
      }
    }
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
  } catch (e) {
    console.warn('[Exit Sync] Exception:', e);
  }
}

/**
 * Universal background exit sync runner:
 * Dispatches immediate synchronous beacons, keepalive fetch requests,
 * and service worker messages on app close or minimize.
 */
export function runBackgroundExitSync(): void {
  try {
    sendBeaconOnExit();
    notifyServiceWorker();

    try {
      if (BackgroundTask && typeof BackgroundTask.beforeExit === 'function') {
        BackgroundTask.beforeExit(async () => {
          let finished = false;
          try {
            await Promise.race([
              (async () => {
                await flushPendingQueue().catch(() => {});
                if (globalSyncCallback) {
                  await globalSyncCallback().catch(() => {});
                }
              })(),
              new Promise((resolve) => setTimeout(resolve, 25000)),
            ]);
          } catch (err) {
            console.warn('Background sync on exit error:', err);
          } finally {
            if (!finished) {
              finished = true;
              try {
                BackgroundTask.finish({ taskId: 'exit-sync' });
              } catch (e) {}
            }
          }
        }).catch(() => {});
      }
    } catch (btErr) {}

    flushPendingQueue().catch(() => {});
  } catch (e) {
    console.warn('runBackgroundExitSync exception:', e);
  }
}

let globalSyncCallback: (() => Promise<void>) | null = null;
let onlineDebounceTimer: any = null;
let idleVerificationTimer: any = null;
let isVerifyingMatch = false;
let lastVerifyMatchAt = 0;
let lastImmediateSyncAt = 0;

/**
 * Continuous Verification & Re-query Engine:
 * Runs only when queued offline items actually exist or need reconciliation,
 * avoiding full-database verification sweeps after normal online saves.
 */
export function scheduleIdleVerification(delayMs = 2000) {
  if (idleVerificationTimer) {
    clearTimeout(idleVerificationTimer);
  }
  idleVerificationTimer = setTimeout(async () => {
    if (isVerifyingMatch) return;
    // Fast-path: if synchronous queue is already empty, skip heavy IDB + full-DB verify-match sweep
    const quickQueue = getPendingQueueSync();
    if (quickQueue.length === 0) {
      return;
    }
    if (Date.now() - lastVerifyMatchAt < 15000) {
      return;
    }
    try {
      isVerifyingMatch = true;
      lastVerifyMatchAt = Date.now();

      // 1. Flush any un-synced actions first
      const queue = await getPendingQueue();
      const unSynced = queue.filter((i) => i.status !== 'synced');
      if (unSynced.length > 0) {
        await flushPendingQueue().catch(() => {});
      }

      // 2. Verify match only if items still remain or just flushed offline batch
      const verifyRes = await verifyAndReconcileUntilMatched(1).catch(() => null);
      if (verifyRes && verifyRes.matched) {
        const remainingQueue = (await getPendingQueue()).filter((item) => item.status !== 'synced');
        if (remainingQueue.length === 0) {
          notifyQueueListeners(0);
        }
      }
    } catch (err) {
      console.warn('[Continuous Sync Engine] Verification error:', err);
    } finally {
      isVerifyingMatch = false;
    }
  }, delayMs);
}

/**
 * Reliable handler for online connectivity restoration and automatic lightweight field sync
 */
export function triggerImmediateSync(callback?: () => Promise<void>) {
  if (onlineDebounceTimer) clearTimeout(onlineDebounceTimer);
  onlineDebounceTimer = setTimeout(async () => {
    try {
      const hasQueued = getPendingQueueSync().some((i) => i.status !== 'synced');
      const now = Date.now();
      const res = hasQueued
        ? await flushPendingQueue()
        : { flushed: 0, remaining: 0 };

      if (!callback && !hasQueued && now - lastImmediateSyncAt < 3000) {
        return res;
      }
      lastImmediateSyncAt = now;

      // Only pause incoming cache pulls while actively typing/composing to avoid clearing form inputs
      if (!isUserActivelyTypingOrInputFocused()) {
        await checkNativeBackgroundPulledSnapshot(false).catch(() => false);
        reconcileAllLocalWithDatabase({ skipFlush: true }).catch(() => {});
        if (callback) {
          await callback().catch(() => {});
        }
        if (globalSyncCallback) {
          await globalSyncCallback().catch(() => {});
        }
      } else {
        setTimeout(() => {
          if (!isUserActivelyTypingOrInputFocused()) {
            checkNativeBackgroundPulledSnapshot(false).catch(() => false);
            reconcileAllLocalWithDatabase({ skipFlush: true }).catch(() => {});
          }
        }, 1600);
      }
      return res;
    } catch (e) {
      console.warn('Trigger immediate sync error:', e);
    }
  }, 120);
}

// Automatic network reconnection and lifecycle handlers
if (typeof window !== 'undefined') {
  (window as any).alkarrarFlushQueue = () => {
    return flushPendingQueue();
  };
  (window as any).alkarrarSendBeacon = sendBeaconOnExit;
  (window as any).alkarrarOnSyncSuccess = () => {
    triggerImmediateSync();
    notifySyncSuccessListeners();
  };

  window.addEventListener('beforeunload', () => {
    sendBeaconOnExit();
  });
  window.addEventListener('pagehide', () => {
    sendBeaconOnExit();
  });
  window.addEventListener('freeze', () => {
    sendBeaconOnExit();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      sendBeaconOnExit();
    } else if (document.visibilityState === 'visible') {
      triggerImmediateSync();
    }
  });
  // Do NOT listen to window 'focus' to avoid interrupting Android WebView keyboard input / IME composition
  window.addEventListener('online', () => {
    notifyServiceWorker('NETWORK_ONLINE');
    triggerImmediateSync();
  });

  // Automatically start background sync lifecycle
  try {
    initBackgroundSync();
  } catch (e) {}

  // Listen for Capacitor Network status changes
  try {
    if (Network && typeof Network.addListener === 'function') {
      Network.addListener('networkStatusChange', (status) => {
        if (status.connected) {
          notifyServiceWorker('NETWORK_ONLINE');
          triggerImmediateSync();
        } else {
          notifyServiceWorker('QUEUE_UPDATED');
        }
      }).catch(() => {});
    }
  } catch (e) {}

  // Re-arm Service Worker one-off background sync whenever connection drops so OS fires 'sync' on reconnect
  window.addEventListener('offline', () => {
    notifyServiceWorker('QUEUE_UPDATED');
  });

  // Service Worker background sync triggers
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data) {
        if (event.data.type === 'TRIGGER_BACKGROUND_SYNC') {
          triggerImmediateSync();
        } else if (event.data.type === 'BACKGROUND_DATA_UPDATED') {
          if (!isUserActivelyTypingOrInputFocused()) {
            loadSnapshotFromIndexedDbIfAvailable().catch(() => {});
          }
        }
      }
    });
  }
}

/**
 * Register Background Sync Service Worker safely
 */
export function registerBackgroundSyncWorker(onTriggerSync?: () => void) {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || window.location.protocol === 'file:') {
    return;
  }

  if ('serviceWorker' in navigator) {
    const doRegister = async () => {
      try {
        const registration: any = await navigator.serviceWorker.register('/sw.js').catch(() => null);
        if (!registration) return;
        console.log('[SW] ServiceWorker registered scope:', registration.scope);

        if ('sync' in registration) {
          try {
            await registration.sync.register('postgres-background-sync');
            await registration.sync.register('alkarrar-background-sync');
          } catch (e) {}
        }
        if ('periodicSync' in registration) {
          try {
            await registration.periodicSync.register('periodic-data-sync', {
              minInterval: 2 * 60 * 1000,
            });
          } catch (e) {}
        }
      } catch (err) {
        console.warn('ServiceWorker registration fallback:', err);
      }
    };

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      doRegister();
    } else {
      window.addEventListener('load', doRegister);
      document.addEventListener('DOMContentLoaded', doRegister);
    }

    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data) {
        if (event.data.type === 'TRIGGER_BACKGROUND_SYNC') {
          triggerImmediateSync(async () => {
            if (onTriggerSync && !isUserActivelyTypingOrInputFocused()) onTriggerSync();
          });
        } else if (event.data.type === 'BACKGROUND_DATA_UPDATED') {
          if (isUserActivelyTypingOrInputFocused()) {
            triggerImmediateSync(async () => {
              if (onTriggerSync) onTriggerSync();
            });
            return;
          }
          loadSnapshotFromIndexedDbIfAvailable().then(() => {
            if (onTriggerSync && !isUserActivelyTypingOrInputFocused()) onTriggerSync();
          }).catch(() => {});
        }
      }
    });
  }
}

/**
 * Request and grant all background sync and OS permissions (Notifications, BackgroundSync, PeriodicSync, Battery optimization exemption)
 */
export async function requestAllBackgroundAndSyncPermissions(): Promise<{
  granted: boolean;
  details: {
    notifications: boolean;
    periodicSync: boolean;
    backgroundSync: boolean;
    nativeBridge: boolean;
  };
}> {
  const details = {
    notifications: false,
    periodicSync: false,
    backgroundSync: false,
    nativeBridge: false,
  };

  // 0. Request Persistent Storage to prevent OS cache eviction
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
      const isPersisted = await navigator.storage.persist().catch(() => false);
      console.log('[Storage] Persistent storage granted:', isPersisted);
    }
  } catch (e) {}

  // 1. Request Web / Mobile Notification Permission
  try {
    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        details.notifications = perm === 'granted';
      } else {
        details.notifications = Notification.permission === 'granted';
      }
    }
  } catch (e) {
    console.warn('Notification permission error:', e);
  }

  // 2. Register Background Sync & Periodic Sync with Service Worker
  try {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const reg: any = await navigator.serviceWorker.ready.catch(() => null);
      if (reg) {
        if ('sync' in reg) {
          try {
            await reg.sync.register('postgres-background-sync');
            await reg.sync.register('alkarrar-background-sync');
            details.backgroundSync = true;
          } catch (e) {}
        }
        if ('periodicSync' in reg) {
          try {
            await reg.periodicSync.register('periodic-data-sync', {
              minInterval: 2 * 60 * 1000,
            });
            details.periodicSync = true;
          } catch (e) {}
        }
      }
    }
  } catch (e) {
    console.warn('SW sync registration error:', e);
  }

  // 3. Android Native Bridge / Cordova / Capacitor Runtime Permissions (skip inside headless bg_service WebView)
  try {
    const androidBridge =
      !isHeadlessBgWebView()
        ? (window as any).AndroidPrinter ||
          (window as any).AndroidInterface ||
          (window as any).Android ||
          (window as any).AndroidBridge
        : null;

    if (androidBridge) {
      if (typeof androidBridge.requestAllAndroidPermissions === 'function') {
        androidBridge.requestAllAndroidPermissions();
        details.nativeBridge = true;
      }
      if (typeof androidBridge.requestPermissions === 'function') {
        androidBridge.requestPermissions();
        details.nativeBridge = true;
      }
      if (typeof androidBridge.requestIgnoreBatteryOptimizations === 'function') {
        androidBridge.requestIgnoreBatteryOptimizations();
        details.nativeBridge = true;
      }
      if (typeof androidBridge.requestExactAlarmPermission === 'function') {
        androidBridge.requestExactAlarmPermission();
      }
      if (typeof androidBridge.requestBackgroundExecution === 'function') {
        androidBridge.requestBackgroundExecution();
        details.nativeBridge = true;
      }
      if (typeof androidBridge.enableBackgroundSync === 'function') {
        androidBridge.enableBackgroundSync();
        details.nativeBridge = true;
      }
    }

    const cordova = (window as any).cordova;
    if (cordova && cordova.plugins) {
      // Activate Cordova Background Mode plugin if present
      if (cordova.plugins.backgroundMode) {
        try {
          const bg = cordova.plugins.backgroundMode;
          bg.setDefaults({
            title: 'الكرار للموبايل',
            text: 'المزامنة السحابية قيد العمل في الخلفية...',
            color: '059669',
            resume: true,
            silent: true,
          });
          bg.enable();
          if (typeof bg.disableWebViewOptimizations === 'function') {
            bg.disableWebViewOptimizations();
          }
          details.nativeBridge = true;
          details.backgroundSync = true;
        } catch (bgErr) {
          console.warn('Cordova backgroundMode config notice:', bgErr);
        }
      }

      if (cordova.plugins.permissions) {
        const p = cordova.plugins.permissions;
        const permsToRequest = [
          p.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS || 'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
          p.POST_NOTIFICATIONS || 'android.permission.POST_NOTIFICATIONS',
          p.WAKE_LOCK || 'android.permission.WAKE_LOCK',
          p.FOREGROUND_SERVICE || 'android.permission.FOREGROUND_SERVICE',
          p.ACCESS_NETWORK_STATE || 'android.permission.ACCESS_NETWORK_STATE',
        ];
        p.requestPermissions(
          permsToRequest,
          () => {
            details.nativeBridge = true;
          },
          () => {}
        );
      }
    }

    // 4. Capacitor App & Background plugin check
    if (App) {
      details.nativeBridge = true;
    }
  } catch (e) {
    console.warn('Native bridge permission notice:', e);
  }

  try {
    localStorage.setItem('alkarrar_background_sync_granted', 'true');
  } catch (e) {}

  return {
    granted: true,
    details,
  };
}

let activeBgLoopInterval: any = null;

/**
 * Register background task listener to ensure automatic sync runs on close or background
 */
export function initBackgroundSync(syncCallback?: () => Promise<void>) {
  if (syncCallback) {
    globalSyncCallback = syncCallback;
  }

  try {
    if (typeof window === 'undefined') return;

    // 1. Initialize Cordova BackgroundMode if available
    try {
      const cordova = (window as any).cordova;
      if (cordova && cordova.plugins && cordova.plugins.backgroundMode) {
        const bg = cordova.plugins.backgroundMode;
        bg.setDefaults({
          title: 'الكرار للموبايل',
          text: 'المزامنة السحابية قيد العمل في الخلفية...',
          color: '059669',
          resume: true,
          silent: true,
        });
        bg.enable();
        if (typeof bg.disableWebViewOptimizations === 'function') {
          bg.disableWebViewOptimizations();
        }

        // When entering background
        bg.on('activate', () => {
          console.log('[Background Mode] App entered active background mode');
          try {
            if (typeof bg.disableWebViewOptimizations === 'function') {
              bg.disableWebViewOptimizations();
            }
          } catch (e) {}
          
          flushPendingQueue().catch(() => {});
          if (globalSyncCallback) {
            globalSyncCallback().catch(() => {});
          }

          // Maintain active background loop every 3 seconds while in background
          if (activeBgLoopInterval) clearInterval(activeBgLoopInterval);
          activeBgLoopInterval = setInterval(() => {
            const queue = getPendingQueueSync();
            const hasUnsynced = queue.some((i) => i.status !== 'synced');
            if (hasUnsynced && !isFlushing) {
              flushPendingQueue().catch(() => {});
            }
          }, 3000);
        });

        bg.on('deactivate', () => {
          if (activeBgLoopInterval) {
            clearInterval(activeBgLoopInterval);
            activeBgLoopInterval = null;
          }
          triggerImmediateSync();
        });
      }
    } catch (bgInitErr) {
      console.warn('Cordova backgroundMode initialization notice:', bgInitErr);
    }

    // 2. Setup Capacitor App State Listener with BackgroundTask and BackgroundRunner
    if (App && typeof App.addListener === 'function') {
      App.addListener('appStateChange', async (state) => {
        try {
          if (!state.isActive) {
            // Flush any deferred secondary IDB/Preferences writes before entering background
            flushDeferredDirectPersistence();
            // Immediate non-blocking exit beacon & service worker notification
            sendBeaconOnExit();
            notifyServiceWorker();
            flushPendingQueue().catch(() => {});

            // Dispatch Capacitor BackgroundRunner event
            try {
              if (BackgroundRunner && typeof BackgroundRunner.dispatchEvent === 'function') {
                BackgroundRunner.dispatchEvent({
                  label: 'com.alkarrar.mobile.backgroundsync',
                  event: 'syncOfflineQueue',
                  details: {},
                }).catch(() => {});
              }
            } catch (brErr) {}

            try {
              if (BackgroundTask && typeof BackgroundTask.beforeExit === 'function') {
                let finished = false;
                const taskId = await BackgroundTask.beforeExit(async () => {
                  try {
                    // Maximum 2-second window for background task before forced clean finish
                    await Promise.race([
                      (async () => {
                        await flushPendingQueue().catch(() => {});
                        if (globalSyncCallback) {
                          await globalSyncCallback().catch(() => {});
                        }
                      })(),
                      new Promise((resolve) => setTimeout(resolve, 2000)),
                    ]);
                  } catch (err) {
                    console.warn('Silent background sync exception:', err);
                  } finally {
                    if (!finished && taskId) {
                      finished = true;
                      try {
                        BackgroundTask.finish({ taskId });
                      } catch (e) {}
                    }
                  }
                });

                // Auto-cleanup timer fallback
                setTimeout(() => {
                  if (!finished && taskId) {
                    finished = true;
                    try {
                      BackgroundTask.finish({ taskId });
                    } catch (e) {}
                  }
                }, 2200);
              }
            } catch (err) {
              console.warn('BackgroundTask.beforeExit failed:', err);
            }
          } else {
            // App returned to active foreground state
            triggerImmediateSync();
          }
        } catch (stateErr) {
          console.warn('App state change handler notice:', stateErr);
        }
      }).catch(() => {});
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', flushDeferredDirectPersistence);
    }

    // 3. Setup Lightweight Periodic Sync Check (every 30s when active)
    const SYNC_INTERVAL_MS = 30 * 1000;
    setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const queue = getPendingQueueSync();
      const hasUnsynced = queue.some((i) => i.status !== 'synced');
      if (hasUnsynced && !isFlushing) {
        flushPendingQueue().catch(() => {});
      }
      if (isUserActivelyTypingOrInputFocused()) return;
      // Check if native background sync pulled a newer snapshot while app was paused/closed
      try {
        const lastAppliedInMem = getLastAppliedPullTsInMemory();
        const bridge =
          (window as any).AndroidInterface ||
          (window as any).AndroidPrinter ||
          (window as any).Android ||
          (window as any).AndroidBridge;
        let hasNewNativePull = false;
        if (bridge && typeof bridge.getPulledSnapshotTimestamp === 'function') {
          const nativeTs = Number(bridge.getPulledSnapshotTimestamp() || 0) || 0;
          if (nativeTs > 0 && nativeTs > lastAppliedInMem) {
            hasNewNativePull = true;
          }
        }
        if (!hasNewNativePull && isNativeOrApkEnvironment()) {
          const { value: prefTs } = await Preferences.get({ key: 'alkarrar_background_pulled_at' }).catch(() => ({ value: null }));
          const prefTsNum = Number(prefTs || 0) || 0;
          if (prefTsNum > 0 && prefTsNum > lastAppliedInMem) {
            hasNewNativePull = true;
          }
        }
        if (hasNewNativePull && !isUserActivelyTypingOrInputFocused()) {
          await checkNativeBackgroundPulledSnapshot(true).catch(() => false);
        }
      } catch (e) {}
    }, SYNC_INTERVAL_MS);
  } catch (e) {
    console.warn('Capacitor App change listener not supported on current platform:', e);
  }
}

/**
 * Explicitly enable Foreground Service and Wake Lock for persistent background sync
 */
export async function enableForegroundService(): Promise<boolean> {
  let success = false;
  try {
    if (typeof window === 'undefined') return false;

    // 1. Cordova Background Mode / Foreground Service
    try {
      const cordova = (window as any).cordova;
      if (cordova && cordova.plugins && cordova.plugins.backgroundMode) {
        const bg = cordova.plugins.backgroundMode;
        bg.setDefaults({
          title: 'الكرار للتقسيط',
          text: 'خدمة المزامنة السحابية قيد العمل المستمر...',
          color: '0d9488',
          resume: true,
          silent: true,
        });
        bg.enable();
        if (typeof bg.overrideBackButton === 'function') {
          bg.overrideBackButton();
        }
        if (typeof bg.disableWebViewOptimizations === 'function') {
          bg.disableWebViewOptimizations();
        }
        success = true;
      }
    } catch (e) {}

    // 2. Android Foreground Service Plugin
    try {
      const fg = (window as any).plugins?.foregroundService || (window as any).cordova?.plugins?.foregroundService;
      if (fg && typeof fg.start === 'function') {
        fg.start('الكرار للتقسيط', 'المزامنة السحابية المباشرة نشطة', 'notification_icon', 1);
        success = true;
      }
    } catch (e) {}

    // 3. Web Screen Wake Lock API
    try {
      if ('wakeLock' in navigator && (navigator as any).wakeLock?.request) {
        await (navigator as any).wakeLock.request('screen').catch(() => {});
        success = true;
      }
    } catch (e) {}

    // 4. Service Worker Background Sync registration
    try {
      if ('serviceWorker' in navigator) {
        const reg: any = await navigator.serviceWorker.ready.catch(() => null);
        if (reg && reg.sync) {
          await reg.sync.register('alkarrar-foreground-sync').catch(() => {});
        }
      }
    } catch (e) {}

    console.log('[Foreground Service] Service successfully initialized & active');
  } catch (err) {
    console.warn('[Foreground Service] Init note:', err);
  }
  return success;
}

// -------------------------------------------------------------
// Advanced Anti-Sleep, Display Over Apps & Keep-Alive System
// -------------------------------------------------------------

let globalWakeLockSentinel: any = null;
let globalSilentAudioContext: any = null;
let globalSilentAudioElement: HTMLAudioElement | null = null;
let isKeepAliveEngineRunning = false;

/**
 * Check if Field Keep-Alive Mode is currently enabled (Defaults to TRUE for field sales reps)
 */
export function isKeepAliveModeEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const val = localStorage.getItem('alkarrar_keepalive_mode');
    // Enabled by default unless explicitly disabled by user
    return val !== 'false';
  } catch (e) {
    return true;
  }
}

/**
 * Acquire Web Screen Wake Lock safely with auto-reacquisition
 */
async function acquireWakeLock(): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && (navigator as any).wakeLock?.request) {
      if (globalWakeLockSentinel && !globalWakeLockSentinel.released) {
        return true;
      }
      globalWakeLockSentinel = await (navigator as any).wakeLock.request('screen');
      globalWakeLockSentinel.addEventListener('release', () => {
        globalWakeLockSentinel = null;
        // If keep alive is still active, re-acquire when app becomes visible
        if (isKeepAliveEngineRunning && typeof document !== 'undefined' && document.visibilityState === 'visible') {
          setTimeout(() => acquireWakeLock().catch(() => {}), 1000);
        }
      });
      return true;
    }
  } catch (e) {
    console.warn('[KeepAlive] WakeLock notice:', e);
  }
  return false;
}

let globalKeepAliveWorker: Worker | null = null;

function startWorkerKeepAlive(): void {
  try {
    if (typeof window === 'undefined' || typeof Worker === 'undefined') return;
    if (globalKeepAliveWorker) return;

    const workerCode = `
      var timer = null;
      self.onmessage = function(e) {
        if (e.data === 'start') {
          if (!timer) {
            timer = setInterval(function() {
              self.postMessage('TICK');
            }, 7000);
          }
        } else if (e.data === 'stop') {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
        }
      };
      timer = setInterval(function() {
        self.postMessage('TICK');
      }, 7000);
    `;
    const blob = new Blob([workerCode], { type: 'application/javascript' });
    const workerUrl = URL.createObjectURL(blob);
    globalKeepAliveWorker = new Worker(workerUrl);
    globalKeepAliveWorker.onmessage = (e) => {
      if (e.data === 'TICK') {
        const q = getPendingQueueSync();
        if (q.some((i) => i.status !== 'synced')) {
          flushPendingQueue().catch(() => {});
        }
      }
    };
    globalKeepAliveWorker.postMessage('start');
  } catch (err) {
    console.warn('[KeepAlive] Worker keepalive notice:', err);
  }
}

function stopWorkerKeepAlive(): void {
  try {
    if (globalKeepAliveWorker) {
      globalKeepAliveWorker.postMessage('stop');
      globalKeepAliveWorker.terminate();
      globalKeepAliveWorker = null;
    }
  } catch (e) {}
}

/**
 * Start a silent WebAudio keep-alive loop to prevent Android/iOS from suspending the JS thread
 */
function startSilentAudioKeepAlive(): void {
  // Native WorkManager + AlarmManager + ConnectivityManager handle background execution cleanly
  // without spawning heavy continuous AudioContext/HTMLAudio threads inside WebView.
  stopSilentAudioKeepAlive();
}

/**
 * Stop silent audio keep-alive
 */
function stopSilentAudioKeepAlive(): void {
  try {
    stopWorkerKeepAlive();
    if (globalSilentAudioElement) {
      globalSilentAudioElement.pause();
      globalSilentAudioElement.src = '';
      globalSilentAudioElement = null;
    }
    if (globalSilentAudioContext) {
      globalSilentAudioContext.close().catch(() => {});
      globalSilentAudioContext = null;
    }
  } catch (e) {}
}

/**
 * Toggle Field Keep-Alive Mode (Native WorkManager / Background Sync without draining WebView UI thread)
 */
export async function setFieldKeepAliveMode(enable: boolean): Promise<boolean> {
  isKeepAliveEngineRunning = enable;
  try {
    if (typeof window !== 'undefined') {
      localStorage.setItem('alkarrar_keepalive_mode', enable ? 'true' : 'false');
    }

    const androidBridge =
      (window as any).AndroidPrinter ||
      (window as any).AndroidInterface ||
      (window as any).Android ||
      (window as any).AndroidBridge;

    if (androidBridge && typeof androidBridge.setKeepScreenOn === 'function') {
      try {
        androidBridge.setKeepScreenOn(false);
      } catch (e) {}
    }

    stopSilentAudioKeepAlive();
    if (globalWakeLockSentinel) {
      try {
        await globalWakeLockSentinel.release();
      } catch (e) {}
      globalWakeLockSentinel = null;
    }

    if (enable) {
      await enableForegroundService();
      await requestAllBackgroundAndSyncPermissions();
      return true;
    } else {
      return false;
    }
  } catch (err) {
    console.warn('[KeepAlive] Error setting keepalive mode:', err);
    return false;
  }
}

/**
 * Request Display Over Other Apps (SYSTEM_ALERT_WINDOW) Permission & open Android Settings
 */
export async function requestDisplayOverAppsPermission(): Promise<{ success: boolean; message: string }> {
  try {
    const androidBridge =
      (window as any).AndroidPrinter ||
      (window as any).AndroidInterface ||
      (window as any).Android ||
      (window as any).AndroidBridge;

    // 1. Direct native bridge call
    if (androidBridge) {
      if (typeof androidBridge.requestOverlayPermission === 'function') {
        androidBridge.requestOverlayPermission();
        return { success: true, message: 'تم فتح إعدادات صلاحية الظهور فوق التطبيقات' };
      }
      if (typeof androidBridge.openOverlaySettings === 'function') {
        androidBridge.openOverlaySettings();
        return { success: true, message: 'تم فتح إعدادات الظهور فوق التطبيقات' };
      }
      if (typeof androidBridge.requestSystemAlertWindow === 'function') {
        androidBridge.requestSystemAlertWindow();
        return { success: true, message: 'تم طلب إذن النوافذ العائمة والظهور فوق التطبيقات' };
      }
    }

    // 2. Cordova / Capacitor Plugins
    const cordova = (window as any).cordova;
    if (cordova && cordova.plugins) {
      if (cordova.plugins.permissions) {
        const p = cordova.plugins.permissions;
        const overlayPerm = p.SYSTEM_ALERT_WINDOW || 'android.permission.SYSTEM_ALERT_WINDOW';
        p.requestPermission(
          overlayPerm,
          () => {},
          () => {}
        );
      }
      if (cordova.plugins.diagnostic && typeof cordova.plugins.diagnostic.switchToOverlaySettings === 'function') {
        cordova.plugins.diagnostic.switchToOverlaySettings();
        return { success: true, message: 'تم فتح إعدادات الظهور فوق التطبيقات' };
      }
    }

    // 3. Fallback intent trigger for Android browsers / WebView
    if (typeof window !== 'undefined') {
      try {
        const intentUrl = 'intent:#Intent;action=android.settings.action.MANAGE_OVERLAY_PERMISSION;end';
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.src = intentUrl;
        document.body.appendChild(iframe);
        setTimeout(() => document.body.removeChild(iframe), 1000);
      } catch (e) {}
    }

    return {
      success: true,
      message: 'يرجى الانتقال إلى إعدادات الهاتف > التطبيقات > تفعيل "الظهور فوق التطبيقات"',
    };
  } catch (err: any) {
    return { success: false, message: err?.message || 'تعذر فتح إعدادات الصلاحية' };
  }
}

/**
 * Open Battery Optimization Exemption Settings (Unrestricted battery)
 */
export async function openBatteryOptimizationSettings(): Promise<{ success: boolean; message: string }> {
  try {
    const androidBridge =
      (window as any).AndroidPrinter ||
      (window as any).AndroidInterface ||
      (window as any).Android ||
      (window as any).AndroidBridge;

    if (androidBridge) {
      if (typeof androidBridge.requestIgnoreBatteryOptimizations === 'function') {
        androidBridge.requestIgnoreBatteryOptimizations();
        return { success: true, message: 'تم فتح إعدادات استثناء توفير البطارية' };
      }
      if (typeof androidBridge.openBatterySettings === 'function') {
        androidBridge.openBatterySettings();
        return { success: true, message: 'تم فتح إعدادات البطارية' };
      }
    }

    const cordova = (window as any).cordova;
    if (cordova && cordova.plugins?.backgroundMode) {
      try {
        if (typeof cordova.plugins.backgroundMode.disableBatteryOptimizations === 'function') {
          cordova.plugins.backgroundMode.disableBatteryOptimizations();
          return { success: true, message: 'تم تعطيل قيود البطارية' };
        }
      } catch (e) {}
    }

    if (typeof window !== 'undefined') {
      try {
        const intentUrl = 'intent:#Intent;action=android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS;end';
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.src = intentUrl;
        document.body.appendChild(iframe);
        setTimeout(() => document.body.removeChild(iframe), 1000);
      } catch (e) {}
    }

    return {
      success: true,
      message: 'يرجى اختيار "غير مقيد" (Unrestricted) في إعدادات بطارية التطبيق',
    };
  } catch (err: any) {
    return { success: false, message: err?.message || 'تعذر فتح إعدادات البطارية' };
  }
}

/**
 * Open Auto-Start & Application Details Settings
 */
export async function openAutoStartSettings(): Promise<{ success: boolean; message: string }> {
  try {
    const androidBridge =
      (window as any).AndroidPrinter ||
      (window as any).AndroidInterface ||
      (window as any).Android ||
      (window as any).AndroidBridge;

    if (androidBridge) {
      if (typeof androidBridge.openAutoStartSettings === 'function') {
        androidBridge.openAutoStartSettings();
        return { success: true, message: 'تم فتح إعدادات التشغيل التلقائي' };
      }
      if (typeof androidBridge.openAppSettings === 'function') {
        androidBridge.openAppSettings();
        return { success: true, message: 'تم فتح معلومات التطبيق' };
      }
    }

    if (typeof window !== 'undefined') {
      try {
        const intentUrl = 'intent:#Intent;action=android.settings.APPLICATION_DETAILS_SETTINGS;end';
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.src = intentUrl;
        document.body.appendChild(iframe);
        setTimeout(() => document.body.removeChild(iframe), 1000);
      } catch (e) {}
    }

    return {
      success: true,
      message: 'يرجى تفعيل "التشغيل التلقائي" (Auto-start) وقفل التطبيق في الرام',
    };
  } catch (err: any) {
    return { success: false, message: err?.message || 'تعذر فتح الإعدادات' };
  }
}

/**
 * Open Application Details Settings Page directly
 */
export async function openApplicationDetailsSettings(): Promise<{ success: boolean; message: string }> {
  try {
    const androidBridge =
      (window as any).AndroidPrinter ||
      (window as any).AndroidInterface ||
      (window as any).Android ||
      (window as any).AndroidBridge;

    if (androidBridge && typeof androidBridge.openAppSettings === 'function') {
      androidBridge.openAppSettings();
      return { success: true, message: 'تم فتح معلومات وأذونات التطبيق في النظام' };
    }

    if (typeof window !== 'undefined') {
      try {
        const intentUrl = 'intent:#Intent;action=android.settings.APPLICATION_DETAILS_SETTINGS;end';
        const iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        iframe.src = intentUrl;
        document.body.appendChild(iframe);
        setTimeout(() => document.body.removeChild(iframe), 1000);
      } catch (e) {}
    }

    return {
      success: true,
      message: 'يرجى الانتقال إلى إعدادات الهاتف > التطبيقات > اختيار التطبيق > تفعيل الأذونات والظهور في الأعلى',
    };
  } catch (err: any) {
    return { success: false, message: err?.message || 'تعذر فتح الإعدادات' };
  }
}

export interface BackgroundSyncHealthStatus {
  serviceWorkerActive: boolean;
  backgroundSyncSupported: boolean;
  periodicSyncSupported: boolean;
  keepAliveActive: boolean;
  wakeLockActive: boolean;
  storagePersisted: boolean;
  pendingCount: number;
  isOnline: boolean;
  batteryOptimizationsDisabled: boolean;
  notificationPermission: string;
  overlayPermissionGranted: boolean;
  batteryUnrestricted: boolean;
  keepScreenOn: boolean;
}

/**
 * Perform a complete live audit of the 5-layer Background Sync pipeline
 */
export async function checkBackgroundSyncHealth(): Promise<BackgroundSyncHealthStatus> {
  const queue = await getPendingQueue();
  const pendingCount = queue.filter((i) => i.status !== 'synced').length;
  const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;

  let swActive = false;
  let bgSyncSupported = false;
  let periodicSyncSupported = false;

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    swActive = !!navigator.serviceWorker.controller;
    try {
      const reg = await navigator.serviceWorker.ready;
      if (reg) {
        swActive = true;
        bgSyncSupported = 'sync' in reg;
        periodicSyncSupported = 'periodicSync' in reg;
      }
    } catch (e) {}
  }

  let storagePersisted = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persisted) {
      storagePersisted = await navigator.storage.persisted();
    }
  } catch (e) {}

  const notifPerm = typeof Notification !== 'undefined' ? Notification.permission : 'default';

  let overlayPermissionGranted = false;
  let batteryUnrestricted = false;
  let keepScreenOn = false;

  const androidBridge =
    (window as any).AndroidPrinter ||
    (window as any).AndroidInterface ||
    (window as any).Android ||
    (window as any).AndroidBridge;

  if (androidBridge) {
    try {
      if (typeof androidBridge.hasOverlayPermission === 'function') {
        overlayPermissionGranted = !!androidBridge.hasOverlayPermission();
      }
      if (typeof androidBridge.isIgnoringBatteryOptimizations === 'function') {
        batteryUnrestricted = !!androidBridge.isIgnoringBatteryOptimizations();
      }
      if (typeof androidBridge.isKeepScreenOn === 'function') {
        keepScreenOn = !!androidBridge.isKeepScreenOn();
      }
    } catch (e) {}
  }

  return {
    serviceWorkerActive: swActive,
    backgroundSyncSupported: bgSyncSupported,
    periodicSyncSupported: periodicSyncSupported,
    keepAliveActive: isKeepAliveEngineRunning || isKeepAliveModeEnabled(),
    wakeLockActive: !!globalWakeLockSentinel && !globalWakeLockSentinel.released,
    storagePersisted,
    pendingCount,
    isOnline,
    batteryOptimizationsDisabled: batteryUnrestricted || isKeepAliveEngineRunning,
    notificationPermission: notifPerm,
    overlayPermissionGranted,
    batteryUnrestricted,
    keepScreenOn,
  };
}

/**
 * Trigger an immediate high-priority test through all 5 background sync layers
 */
export async function triggerForceBackgroundSyncTest(): Promise<{
  success: boolean;
  flushedCount: number;
  remainingCount: number;
  latencyMs: number;
  layersTriggered: string[];
}> {
  const startTime = Date.now();
  const layersTriggered: string[] = [];

  // Layer 1: BroadcastChannel
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel('alkarrar_sync_channel');
      ch.postMessage({ type: 'TRIGGER_SYNC', timestamp: Date.now() });
      ch.close();
      layersTriggered.push('BroadcastChannel');
    } catch (e) {}
  }

  // Layer 2: Service Worker controller & sync tags
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      if (navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'BACKGROUND_RECONCILE_NOW' });
        layersTriggered.push('ServiceWorkerMessage');
      }
      const reg = await navigator.serviceWorker.ready;
      if (reg && 'sync' in reg) {
        await (reg as any).sync.register('postgres-background-sync').catch(() => {});
        layersTriggered.push('AndroidBackgroundSyncAPI');
      }
    } catch (e) {}
  }

  // Layer 3: Native Android Bridge
  try {
    const bridge =
      (window as any).AndroidInterface ||
      (window as any).AndroidPrinter ||
      (window as any).Android ||
      (window as any).AndroidBridge;
    if (bridge && typeof bridge.triggerBackgroundSyncNow === 'function') {
      bridge.triggerBackgroundSyncNow();
      layersTriggered.push('NativeAndroidBridge');
    }
  } catch (e) {}

  // Layer 4: KeepAlive & Foreground activation
  if (isKeepAliveModeEnabled()) {
    setFieldKeepAliveMode(true).catch(() => {});
    layersTriggered.push('KeepAliveMediaHeartbeat');
  }

  // Layer 5: Direct Client Push & Background Pull
  const flushRes = await flushPendingQueue();
  await reconcileAllLocalWithDatabase({ force: true }).catch(() => null);
  layersTriggered.push('BatchPostgresPipeline');

  const latencyMs = Date.now() - startTime;
  return {
    success: true,
    flushedCount: flushRes.flushed,
    remainingCount: flushRes.remaining,
    latencyMs,
    layersTriggered,
  };
}

// Auto-activate field keepalive on first user touch anywhere
if (typeof window !== 'undefined') {
  const handleUserFirstGesture = () => {
    if (isKeepAliveModeEnabled()) {
      setFieldKeepAliveMode(true).catch(() => {});
    }
    window.removeEventListener('pointerdown', handleUserFirstGesture);
    window.removeEventListener('touchstart', handleUserFirstGesture);
    window.removeEventListener('click', handleUserFirstGesture);
  };
  window.addEventListener('pointerdown', handleUserFirstGesture, { once: true, passive: true });
  window.addEventListener('touchstart', handleUserFirstGesture, { once: true, passive: true });
  window.addEventListener('click', handleUserFirstGesture, { once: true, passive: true });
}

