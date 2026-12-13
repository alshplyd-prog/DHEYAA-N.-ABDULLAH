// Service Worker with Automatic Background Data Sync & Upload for PostgreSQL backend
const CACHE_NAME = 'alkarrar-pwa-cache-v7';
const SYNC_TAG = 'postgres-background-sync';
const SYNC_TAG_FALLBACK = 'alkarrar-background-sync';
const DB_NAME = 'alkarrar_sync_db';
const DB_VERSION = 2;
const STORE_NAME = 'pending_actions';

const SECONDARY_DB_NAME = 'alkarrar_offline_sync_db';
const SECONDARY_STORE_NAME = 'offline_queue';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
  // Attempt immediate background flush on activate
  handleBackgroundSync().catch(() => {});
});

// Helper: Open IndexedDB for offline queue
function openSyncDatabase(dbName = DB_NAME, storeName = STORE_NAME) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      let store;
      if (!db.objectStoreNames.contains(storeName)) {
        store = db.createObjectStore(storeName, { keyPath: 'id' });
      } else {
        store = event.target.transaction.objectStore(storeName);
      }
      if (!store.indexNames.contains('status')) {
        store.createIndex('status', 'status', { unique: false });
      }
      if (!store.indexNames.contains('timestamp')) {
        store.createIndex('timestamp', 'timestamp', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Helper: Get all pending actions from Primary & Secondary IndexedDB
async function getPendingActionsFromIndexedDB() {
  const actions = [];
  try {
    const db = await openSyncDatabase(DB_NAME, STORE_NAME);
    const primaryItems = await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    if (Array.isArray(primaryItems)) {
      const valid = primaryItems.filter((i) => i && !i.id?.startsWith('__meta_') && i.status !== 'synced');
      actions.push(...valid);
    }
  } catch (err) {
    console.warn('[SW] Primary DB read note:', err);
  }

  try {
    const db2 = await openSyncDatabase(SECONDARY_DB_NAME, SECONDARY_STORE_NAME);
    const secItems = await new Promise((resolve) => {
      const tx = db2.transaction(SECONDARY_STORE_NAME, 'readonly');
      const store = tx.objectStore(SECONDARY_STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    if (Array.isArray(secItems)) {
      for (const item of secItems) {
        if (item && !item.id?.startsWith('__meta_') && item.status !== 'synced' && !actions.some((a) => a.id === item.id)) {
          actions.push(item);
        }
      }
    }
  } catch (err) {
    // ignore
  }

  return actions;
}

// Helper: Remove processed actions from IndexedDB
async function removeProcessedFromIndexedDB(processedIds) {
  if (!Array.isArray(processedIds) || processedIds.length === 0) return;
  try {
    const db = await openSyncDatabase(DB_NAME, STORE_NAME);
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const id of processedIds) {
      store.delete(id);
    }
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch (err) {}

  try {
    const db2 = await openSyncDatabase(SECONDARY_DB_NAME, SECONDARY_STORE_NAME);
    const tx2 = db2.transaction(SECONDARY_STORE_NAME, 'readwrite');
    const store2 = tx2.objectStore(SECONDARY_STORE_NAME);
    for (const id of processedIds) {
      store2.delete(id);
    }
    await new Promise((resolve) => {
      tx2.oncomplete = resolve;
      tx2.onerror = resolve;
    });
  } catch (err) {}
}

// Helper: Get candidate sync batch endpoint URLs
async function getCandidateServerOrigins() {
  const origins = [];
  const isStaleOrFakeLocal = (o) => {
    if (!o || typeof o !== 'string') return true;
    const low = o.toLowerCase().replace(/\/+$/, '');
    return (
      low === 'https://localhost' ||
      low === 'capacitor://localhost' ||
      low === 'http://72.62.158.128' ||
      low.includes('ais-dev-') ||
      low.includes('ais-pre-') ||
      low.includes('5x4c6bq6p4ul7njqnkzon5') ||
      low.includes('asc5xuvnur4hlmpl5rfxpz')
    );
  };

  const isCapacitorWebViewOrigin =
    self.location &&
    self.location.origin &&
    (self.location.origin.toLowerCase() === 'https://localhost' || self.location.origin.toLowerCase() === 'capacitor://localhost');

  if (self.location && self.location.origin && self.location.origin !== 'null' && !isStaleOrFakeLocal(self.location.origin)) {
    origins.push(self.location.origin);
  }

  try {
    const db = await openSyncDatabase(DB_NAME, STORE_NAME);
    const meta = await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get('__meta_server_url__');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    if (meta && meta.payload) {
      if (meta.payload.serverUrl && typeof meta.payload.serverUrl === 'string') {
        try {
          const u = new URL(meta.payload.serverUrl, self.location.origin);
          if (u && u.origin && !isStaleOrFakeLocal(u.origin) && !origins.includes(u.origin)) origins.push(u.origin);
        } catch (e) {}
      }
      if (Array.isArray(meta.payload.origins)) {
        for (const o of meta.payload.origins) {
          if (o && typeof o === 'string') {
            const clean = o.trim().replace(/\/+$/, '');
            if (clean && !isStaleOrFakeLocal(clean) && !origins.includes(clean)) origins.push(clean);
          }
        }
      }
    }
  } catch (e) {}

  // Unified production VPS origin first; only add local dev origins when not in APK WebView
  const defaults = isCapacitorWebViewOrigin
    ? ['http://72.62.158.128:3000']
    : [
        'http://72.62.158.128:3000',
        'http://localhost:3000',
        'http://127.0.0.1:3000',
      ];
  for (const d of defaults) {
    if (!origins.includes(d)) origins.push(d);
  }

  return origins;
}

// Upload a single action via individual REST endpoint as fallback
async function uploadSingleActionViaRest(action, origins) {
  const { type, payload } = action;
  let endpointPath = '';
  let method = 'POST';
  const docId = payload?.id || (typeof payload === 'string' ? payload : null);

  switch (type) {
    case 'CREATE_PAYMENT':
    case 'RECORD_PAYMENT':
      endpointPath = '/api/payments';
      method = 'POST';
      break;
    case 'UPDATE_PAYMENT':
      endpointPath = docId ? `/api/payments/${docId}` : '/api/payments';
      method = 'PUT';
      break;
    case 'DELETE_PAYMENT':
      endpointPath = docId ? `/api/payments/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_CONTRACT':
      endpointPath = '/api/contracts';
      method = 'POST';
      break;
    case 'UPDATE_CONTRACT':
      endpointPath = docId ? `/api/contracts/${docId}` : '/api/contracts';
      method = 'PUT';
      break;
    case 'DELETE_CONTRACT':
      endpointPath = docId ? `/api/contracts/${docId}` : '';
      method = 'DELETE';
      break;
    case 'UPDATE_INVENTORY':
      endpointPath = docId ? `/api/inventory/${docId}` : '/api/inventory';
      method = 'PUT';
      break;
    case 'CREATE_INVENTORY':
      endpointPath = '/api/inventory';
      method = 'POST';
      break;
    case 'DELETE_INVENTORY':
      endpointPath = docId ? `/api/inventory/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_REP':
      endpointPath = '/api/reps';
      method = 'POST';
      break;
    case 'UPDATE_REP':
      endpointPath = docId ? `/api/reps/${docId}` : '/api/reps';
      method = 'PUT';
      break;
    case 'DELETE_REP':
      endpointPath = docId ? `/api/reps/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_FUND':
      endpointPath = '/api/funds';
      method = 'POST';
      break;
    case 'UPDATE_FUND':
      endpointPath = docId ? `/api/funds/${docId}` : '/api/funds';
      method = 'PUT';
      break;
    case 'DELETE_FUND':
      endpointPath = docId ? `/api/funds/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_CUSTOMER_LIST':
      endpointPath = '/api/customer-lists';
      method = 'POST';
      break;
    case 'UPDATE_CUSTOMER_LIST':
      endpointPath = docId ? `/api/customer-lists/${docId}` : '/api/customer-lists';
      method = 'PUT';
      break;
    case 'DELETE_CUSTOMER_LIST':
      endpointPath = docId ? `/api/customer-lists/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_EMPLOYEE':
      endpointPath = '/api/employees';
      method = 'POST';
      break;
    case 'UPDATE_EMPLOYEE':
      endpointPath = docId ? `/api/employees/${docId}` : '/api/employees';
      method = 'PUT';
      break;
    case 'DELETE_EMPLOYEE':
      endpointPath = docId ? `/api/employees/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_FUND_TRANSACTION':
    case 'CREATE_FUND_TX':
      endpointPath = '/api/fund-transactions';
      method = 'POST';
      break;
    case 'UPDATE_FUND_TRANSACTION':
      endpointPath = docId ? `/api/fund-transactions/${docId}` : '/api/fund-transactions';
      method = 'PUT';
      break;
    case 'DELETE_FUND_TRANSACTION':
    case 'DELETE_FUND_TX':
      endpointPath = docId ? `/api/fund-transactions/${docId}` : '';
      method = 'DELETE';
      break;
    case 'CREATE_EMPLOYEE_TRANSACTION':
    case 'CREATE_EMPLOYEE_TX':
      endpointPath = '/api/employee-transactions';
      method = 'POST';
      break;
    case 'UPDATE_EMPLOYEE_TRANSACTION':
      endpointPath = docId ? `/api/employee-transactions/${docId}` : '/api/employee-transactions';
      method = 'PUT';
      break;
    case 'DELETE_EMPLOYEE_TRANSACTION':
    case 'DELETE_EMPLOYEE_TX':
      endpointPath = docId ? `/api/employee-transactions/${docId}` : '';
      method = 'DELETE';
      break;
    case 'RESOLVE_PAYMENT_CONFLICT':
      endpointPath = docId ? `/api/payment-conflicts/${docId}` : '';
      method = 'PUT';
      break;
    case 'REJECT_PAYMENT_CONFLICT':
      endpointPath = docId ? `/api/payment-conflicts/${docId}` : '';
      method = 'DELETE';
      break;
    default:
      return false;
  }

  if (!endpointPath) return false;

  for (const origin of origins) {
    try {
      const url = `${origin}${endpointPath}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8500);
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method !== 'DELETE' ? JSON.stringify(typeof payload === 'object' ? payload : { id: docId, value: payload }) : undefined,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res && ((res.ok && res.status >= 200 && res.status < 300) || res.status === 409 || (method === 'DELETE' && (res.status === 404 || res.status === 410)))) {
        const ct = (res.headers ? res.headers.get('content-type') || '' : '').toLowerCase();
        if (!ct.includes('text/html')) {
          if (res.status === 409 || (method === 'DELETE' && (res.status === 404 || res.status === 410))) return true;
          const data = await res.json().catch(() => null);
          if (data && !data.error) return true;
        }
      }
    } catch (e) {}
  }

  return false;
}

// Direct Hostinger PostgreSQL fallback handles background synchronization via REST and Beacon

let isSwFlushing = false;

// Flush pending actions in background when network returns (even when app is completely closed)
async function flushPendingActionsInBackground() {
  if (isSwFlushing) return;
  isSwFlushing = true;
  try {
    const rawActions = await getPendingActionsFromIndexedDB();
    const actions = (rawActions || []).filter((item) => item && !item.id?.startsWith('__meta_') && item.type !== '__META_CONFIG__');
    if (!actions || actions.length === 0) {
      isSwFlushing = false;
      return;
    }

    console.log(`[Service Worker] Auto-uploading ${actions.length} pending actions to server in background...`);
    const origins = await getCandidateServerOrigins();
    const processedIds = [];

    // Path 1: Try batch sync endpoint in chunks of 200
    const SW_BATCH_CHUNK = 200;
    let networkUnreachable = false;
    for (let i = 0; i < actions.length; i += SW_BATCH_CHUNK) {
      if (networkUnreachable) break;
      const chunkActions = actions.slice(i, i + SW_BATCH_CHUNK);
      let chunkDone = false;
      let anyOriginConnected = false;

      for (const origin of origins) {
        if (chunkDone) break;
        try {
          const batchUrl = `${origin}/api/sync/batch`;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 10000);
          const attempt = await fetch(batchUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ actions: chunkActions }),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (attempt && attempt.status < 500) {
            anyOriginConnected = true;
          }
          if (attempt && attempt.ok && attempt.status >= 200 && attempt.status < 300) {
            const ct = (attempt.headers ? attempt.headers.get('content-type') || '' : '').toLowerCase();
            if (!ct.includes('text/html')) {
              const data = await attempt.json().catch(() => null);
              if (data && Array.isArray(data.processedIds)) {
                processedIds.push(...data.processedIds);
                chunkDone = true;
              } else if (data && data.success) {
                processedIds.push(...chunkActions.map((a) => a.id));
                chunkDone = true;
              }
            }
          }
        } catch (err) {}
      }

      if (!chunkDone && !anyOriginConnected) {
        networkUnreachable = true;
      }
    }

    // Path 2: Individual REST endpoints fallback only if server was reachable and left specific items unprocessed
    const remainingAfterBatch = networkUnreachable ? [] : actions.filter((a) => !processedIds.includes(a.id));
    const PARALLEL_CHUNK = 8;
    for (let i = 0; i < remainingAfterBatch.length; i += PARALLEL_CHUNK) {
      const parallelBatch = remainingAfterBatch.slice(i, i + PARALLEL_CHUNK);
      await Promise.all(
        parallelBatch.map(async (action) => {
          try {
            const ok = await uploadSingleActionViaRest(action, origins);
            if (ok) {
              processedIds.push(action.id);
            }
          } catch (err) {}
        })
      );
    }

    // Path 3: Direct PostgreSQL Beacon fallback only if server was reachable
    const remainingAfterRest = networkUnreachable ? [] : actions.filter((a) => !processedIds.includes(a.id));
    if (remainingAfterRest.length > 0) {
      for (const origin of origins) {
        try {
          const beaconUrl = `${origin}/api/sync/beacon`;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 10000);
          const bAttempt = await fetch(beaconUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ actions: remainingAfterRest }),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (bAttempt && bAttempt.ok) {
            const bData = await bAttempt.json().catch(() => ({}));
            if (Array.isArray(bData.processedIds)) {
              processedIds.push(...bData.processedIds);
              break;
            } else if (bData.success) {
              processedIds.push(...remainingAfterRest.map((a) => a.id));
              break;
            }
          }
        } catch (bErr) {}
      }
    }

    if (processedIds.length > 0) {
      await removeProcessedFromIndexedDB(processedIds);
      try {
        const db = await openSyncDatabase(DB_NAME, STORE_NAME);
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        store.put({
          id: '__meta_last_synced_ids__',
          type: '__META_CONFIG__',
          payload: { syncedIds: processedIds, timestamp: Date.now() },
          timestamp: Date.now(),
          status: 'synced'
        });
        await new Promise((r) => { tx.oncomplete = r; tx.onerror = r; });
      } catch (e) {}
      console.log(`[Service Worker] Successfully uploaded & saved ${processedIds.length} offline actions to PostgreSQL in background!`);

      // Sync completed silently in background without showing disturbing field sync notification
    } else {
      // Re-register background sync tag to retry when network becomes available
      if ('sync' in self.registration) {
        self.registration.sync.register(SYNC_TAG).catch(() => {});
        self.registration.sync.register(SYNC_TAG_FALLBACK).catch(() => {});
      }
    }
  } catch (err) {
    console.warn('[Service Worker] Background flush notice:', err);
    if ('sync' in self.registration) {
      self.registration.sync.register(SYNC_TAG).catch(() => {});
    }
  } finally {
    isSwFlushing = false;
  }
}

let isSwReconciling = false;

function swNormName(name) {
  if (!name || typeof name !== 'string') return '';
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

// Background Reconciliation: Reconcile datasets and recalculate contract balances (even when app is closed)
async function reconcileDatabaseInBackground(forcePull = false) {
  if (isSwReconciling) return;
  isSwReconciling = true;
  try {
    const origins = await getCandidateServerOrigins();
    const db = await openSyncDatabase(DB_NAME, STORE_NAME);

    // 1. Read existing local snapshot from IndexedDB
    let snapshotItem = null;
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      snapshotItem = await new Promise((res) => {
        const req = store.get('__meta_local_snapshot__');
        req.onsuccess = () => res(req.result);
        req.onerror = () => res(null);
      });
    } catch (e) {}

    const localSnapshot = snapshotItem?.payload || snapshotItem?.snapshot || {};
    const localSyncVersion = localSnapshot?.syncVersion ? String(localSnapshot.syncVersion) : '';
    const lastPulledTs = Number(localSnapshot?.timestamp || snapshotItem?.timestamp || 0) || 0;
    const hasLocalContracts = Array.isArray(localSnapshot?.contracts) && localSnapshot.contracts.length > 2;

    // On periodic 30s ticks, check tiny /api/sync/version first so we avoid downloading ~1.1MB needlessly when nothing changed
    if (!forcePull && hasLocalContracts && localSyncVersion && (Date.now() - lastPulledTs) < 90000) {
      let versionUnchanged = false;
      for (const origin of origins) {
        try {
          const vCtrl = new AbortController();
          const vTimer = setTimeout(() => vCtrl.abort(), 5000);
          const vRes = await fetch(`${origin}/api/sync/version`, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            cache: 'no-store',
            signal: vCtrl.signal,
          }).finally(() => clearTimeout(vTimer));
          if (vRes && vRes.ok) {
            const vCt = (vRes.headers ? vRes.headers.get('content-type') || '' : '').toLowerCase();
            if (!vCt.includes('text/html')) {
              const vJson = await vRes.json().catch(() => null);
              if (vJson && vJson.syncVersion !== undefined && String(vJson.syncVersion) === localSyncVersion) {
                versionUnchanged = true;
                break;
              }
              if (vJson && vJson.syncVersion !== undefined) {
                break;
              }
            }
          }
        } catch (vErr) {}
      }
      if (versionUnchanged) {
        isSwReconciling = false;
        return;
      }
    }

    // 2. Fetch authoritative datasets from server (/api/sync/all)
    let serverData = null;
    for (const origin of origins) {
      if (serverData) break;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 22000);
        const res = await fetch(`${origin}/api/sync/all`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          cache: 'no-store',
          signal: ctrl.signal,
        }).finally(() => clearTimeout(timer));
        if (res && res.ok && res.status >= 200 && res.status < 300) {
          const ct = (res.headers ? res.headers.get('content-type') || '' : '').toLowerCase();
          if (!ct.includes('text/html')) {
            const json = await res.json().catch(() => null);
            if (json && (json.success || Array.isArray(json.contracts))) {
              serverData = json;
              break;
            }
          }
        }
      } catch (err) {}
    }

    if (!serverData) {
      isSwReconciling = false;
      return;
    }

    // 3. Ingest payments and recalculate all contract balances (including payments from other reps)
    const rawPayments = Array.isArray(serverData.payments) ? serverData.payments : (localSnapshot.payments || []);
    const rawContracts = Array.isArray(serverData.contracts) ? serverData.contracts : (localSnapshot.contracts || []);

    const deletedIds = new Set(Array.isArray(serverData.deletedRecordIds) ? serverData.deletedRecordIds : (localSnapshot.deletedIds || []));
    const activePayments = rawPayments.filter((p) => p && p.id && !deletedIds.has(String(p.id)));

    const paymentsByContractId = new Map();
    const paymentsByCustomerName = new Map();

    for (const p of activePayments) {
      const amt = Number(p.amountPaid ?? p.amount_paid ?? p.amount) || 0;
      if (amt <= 0 && !p.amountPaid && !p.amount_paid && !p.amount) continue;

      const cId = p.contractId ?? p.contract_id;
      if (cId) {
        const key = String(cId);
        const list = paymentsByContractId.get(key) || [];
        list.push(p);
        paymentsByContractId.set(key, list);
      }

      const cName = p.customerName ?? p.customer_name;
      if (cName && typeof cName === 'string') {
        const normKey = swNormName(cName);
        if (normKey) {
          const list = paymentsByCustomerName.get(normKey) || [];
          list.push(p);
          paymentsByCustomerName.set(normKey, list);
        }
      }
    }

    const recalculatedContracts = rawContracts.map((c) => {
      if (!c || !c.id) return c;

      const cPayments = [
        ...(paymentsByContractId.get(String(c.id)) || []),
        ...(c.customerName ? paymentsByCustomerName.get(swNormName(c.customerName)) || [] : []),
      ];

      const uniquePayments = Array.from(new Map(cPayments.map((p) => [String(p.id), p])).values());
      const totalPrice = Number(c.totalPrice ?? c.total_price) || 0;
      const advancePayment = Number(c.advancePayment ?? c.advance_payment) || 0;
      const netFinanced = Math.max(0, totalPrice - advancePayment);

      const serverPaid = Number(
        c.actual_total_paid !== undefined && c.actual_total_paid !== null
          ? c.actual_total_paid
          : (c.totalPaid ?? c.total_paid)
      ) || 0;

      const paymentsSum = uniquePayments.reduce(
        (acc, p) => acc + (Number(p.amountPaid ?? p.amount_paid ?? p.amount) || 0),
        0
      );

      const authoritativePaid = Math.max(paymentsSum, serverPaid);
      const remainingBalance = Math.max(0, netFinanced - authoritativePaid);
      const status = (remainingBalance === 0 && (netFinanced === 0 || authoritativePaid > 0)) ? 'completed' : 'active';

      let lastPaymentDate = c.lastPaymentDate ?? c.last_payment_date ?? null;
      if (uniquePayments.length > 0) {
        const sorted = [...uniquePayments].sort(
          (a, b) =>
            new Date(b.paymentDate || b.payment_date || b.createdAt || 0).getTime() -
            new Date(a.paymentDate || a.payment_date || a.createdAt || 0).getTime()
        );
        lastPaymentDate = sorted[0]?.paymentDate || sorted[0]?.payment_date || lastPaymentDate;
      }

      return {
        ...c,
        totalPaid: authoritativePaid,
        remainingBalance,
        status,
        lastPaymentDate,
      };
    });

    // 4. Save updated snapshot back to IndexedDB so it's ready when the app is opened
    const updatedSnapshot = {
      contracts: recalculatedContracts,
      payments: rawPayments,
      customers: serverData.customers || localSnapshot.customers || [],
      inventory: serverData.inventory || localSnapshot.inventory || [],
      reps: serverData.reps || localSnapshot.reps || [],
      funds: serverData.funds || localSnapshot.funds || [],
      customerLists: serverData.customerLists || localSnapshot.customerLists || [],
      employees: serverData.employees || localSnapshot.employees || [],
      fundTx: serverData.fundTransactions || localSnapshot.fundTx || [],
      empTx: serverData.employeeTransactions || localSnapshot.empTx || [],
      appointments: serverData.appointments || localSnapshot.appointments || [],
      paymentConflicts: serverData.paymentConflicts || localSnapshot.paymentConflicts || [],
      deletedIds: Array.from(deletedIds),
      syncVersion: serverData.syncVersion || localSnapshot.syncVersion || null,
      timestamp: Date.now(),
    };

    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({
        id: '__meta_local_snapshot__',
        type: '__META_CONFIG__',
        payload: updatedSnapshot,
        status: 'synced',
        timestamp: Date.now(),
      });
      await new Promise((r) => { tx.oncomplete = r; tx.onerror = r; });
    } catch (saveErr) {}

    // 5. Notify any connected clients to update their UI
    await notifyClientsToSync('BACKGROUND_DATA_UPDATED', { snapshot: updatedSnapshot });

    // 6. External Background Notifications Dispatcher (Triggers even when the app/browser is completely closed!)
    try {
      await checkAndDispatchBackgroundNotifications(serverData, localSnapshot, db);
    } catch (notifErr) {
      console.warn('[SW] Background notification dispatch error:', notifErr);
    }
  } catch (err) {
    console.warn('[Service Worker] Background reconciliation notice:', err);
  } finally {
    isSwReconciling = false;
  }
}

// Check and trigger OS notifications in background when app is closed
async function checkAndDispatchBackgroundNotifications(serverData, localSnapshot, db) {
  if (!serverData || typeof self.registration?.showNotification !== 'function') return;

  // 1. Load already notified IDs from IndexedDB
  let notifiedIds = new Set();
  let isFirstRun = false;
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get('__meta_notified_record_ids__');
    const result = await new Promise((r) => { req.onsuccess = () => r(req.result); req.onerror = () => r(null); });
    if (result && Array.isArray(result.payload)) {
      notifiedIds = new Set(result.payload);
    } else {
      isFirstRun = true;
    }
  } catch (e) {}

  // 2. Load active sales rep configuration from IndexedDB
  let currentRep = null;
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get('__meta_current_rep__');
    const result = await new Promise((r) => { req.onsuccess = () => r(req.result); req.onerror = () => r(null); });
    if (result && result.payload) {
      currentRep = result.payload;
    }
  } catch (e) {}

  // If this is the initial population, seed all existing IDs without spamming notifications
  if (isFirstRun) {
    const allExistingIds = [];
    if (Array.isArray(serverData.contracts)) serverData.contracts.forEach((c) => c && c.id && allExistingIds.push(c.id));
    if (Array.isArray(serverData.payments)) serverData.payments.forEach((p) => p && p.id && allExistingIds.push(p.id));
    if (Array.isArray(serverData.appointments)) serverData.appointments.forEach((a) => a && a.id && allExistingIds.push(a.id));
    if (Array.isArray(serverData.employeeTransactions)) serverData.employeeTransactions.forEach((t) => t && t.id && allExistingIds.push(t.id));
    if (Array.isArray(serverData.paymentConflicts)) serverData.paymentConflicts.forEach((c) => c && c.id && allExistingIds.push(`${c.id}_${c.status}`));

    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({
        id: '__meta_notified_record_ids__',
        type: '__META_CONFIG__',
        payload: allExistingIds,
        status: 'synced',
        timestamp: Date.now(),
      });
      await new Promise((r) => { tx.oncomplete = r; tx.onerror = r; });
    } catch (e) {}
    return;
  }

  // Block external notifications when no rep is logged in
  if (!currentRep || !currentRep.id) {
    return;
  }

  // Refresh latest role & allowedListIds from serverData.reps if available
  const normSwStr = (v) => String(v || '').trim().toLowerCase();
  if (Array.isArray(serverData.reps)) {
    const freshRep = serverData.reps.find(
      (r) => r && (r.id === currentRep.id || (currentRep.name && r.name && normSwStr(r.name) === normSwStr(currentRep.name)))
    );
    if (freshRep) {
      currentRep = {
        ...currentRep,
        role: freshRep.role || currentRep.role,
        allowedListIds: freshRep.allowedListIds ?? freshRep.allowed_list_ids ?? currentRep.allowedListIds,
      };
    }
  }

  const parseSwAllowed = (raw) => {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean);
    if (typeof raw === 'string') {
      const tr = raw.trim();
      if (!tr) return [];
      if (tr.startsWith('[')) {
        try {
          const parsed = JSON.parse(tr);
          if (Array.isArray(parsed)) return parsed.map((x) => String(x || '').trim()).filter(Boolean);
        } catch (e) {}
      }
      return tr.split(',').map((x) => x.trim()).filter(Boolean);
    }
    return [];
  };

  const isAdmin = currentRep.role === 'admin' || currentRep.id === 'rep-1' || Boolean(currentRep.name && currentRep.name.includes('ضياء'));
  const isSupervisor = currentRep.role === 'supervisor';
  const allowedListIds = parseSwAllowed(currentRep.allowedListIds);
  const hasAllLists = isAdmin || allowedListIds.includes('all') || (isSupervisor && allowedListIds.length === 0);
  const isAdminOrUnrestrictedSupervisor = isAdmin || (isSupervisor && hasAllLists);

  // Build list & contract lookup maps
  const listNameToId = new Map();
  if (Array.isArray(serverData.customerLists)) {
    for (const l of serverData.customerLists) {
      if (l && l.id && l.name) listNameToId.set(normSwStr(l.name), String(l.id).trim());
    }
  }

  const contractIdToListId = new Map();
  const contractNameToListId = new Map();
  const contractIdToCustomerName = new Map();
  if (Array.isArray(serverData.contracts)) {
    for (const c of serverData.contracts) {
      if (!c) continue;
      const cid = String(c.id || '').trim();
      const cName = String(c.customerName || c.customer_name || '').trim();
      let lid = String(c.listId || c.list_id || '').trim();
      if (!lid) {
        const lName = normSwStr(c.listName || c.list_name);
        if (lName && listNameToId.has(lName)) lid = listNameToId.get(lName);
      }
      if (cid && cName) contractIdToCustomerName.set(cid, cName);
      if (lid) {
        if (cid) contractIdToListId.set(cid, lid);
        if (cName) contractNameToListId.set(normSwStr(cName), lid);
      }
    }
  }

  const resolveSwListId = (rec) => {
    if (!rec) return null;
    const directId = String(rec.listId || rec.list_id || '').trim();
    if (directId) return directId;
    const directName = normSwStr(rec.listName || rec.list_name);
    if (directName && listNameToId.has(directName)) return listNameToId.get(directName);
    const cId = String(rec.contractId || rec.contract_id || '').trim();
    if (cId && contractIdToListId.has(cId)) return contractIdToListId.get(cId);
    const cName = normSwStr(rec.customerName || rec.customer_name);
    if (cName && contractNameToListId.has(cName)) return contractNameToListId.get(cName);
    return null;
  };

  const swCanAccessList = (listId, listName) => {
    if (hasAllLists) return true;
    if (allowedListIds.length === 0) return false;
    if (listId && allowedListIds.includes(String(listId).trim())) return true;
    if (listName) {
      const resolvedFromName = listNameToId.get(normSwStr(listName));
      if (resolvedFromName && allowedListIds.includes(resolvedFromName)) return true;
    }
    return false;
  };

  const newNotifiedIds = [];

  // A. Sales (Contracts) -> Anyone who has access to the customer list
  if (Array.isArray(serverData.contracts)) {
    for (const c of serverData.contracts) {
      if (!c || !c.id || notifiedIds.has(c.id)) continue;
      newNotifiedIds.push(c.id);

      const effectiveListId = resolveSwListId(c);
      if (swCanAccessList(effectiveListId, c.listName || c.list_name)) {
        const priceFmt = Number(c.totalPrice || c.total_price || 0).toLocaleString('en-US');
        const instFmt = Number(c.dailyInstallment || c.daily_installment || 0).toLocaleString('en-US');
        self.registration.showNotification('🛍️ إشعار مبيع جديد', {
          body: `"${c.customerName || c.customer_name || 'زبون'}" - القسط: ${instFmt} د.ع - بقيمة (${priceFmt} د.ع) - ${c.itemName || c.item_name || 'مادة'} (${c.repName || c.rep_name || 'المندوب'})`,
          icon: '/pwa-192x192.png',
          badge: '/favicon.png',
          sound: '/superqi_transfer.wav',
          tag: `sale_${c.id}`,
          vibrate: [200, 100, 200],
          renotify: true,
        }).catch(() => {});
      }
    }
  }

  // B. Installments / Payments notifications disabled per user preference
  if (Array.isArray(serverData.payments)) {
    for (const p of serverData.payments) {
      if (p && p.id && !notifiedIds.has(p.id)) {
        newNotifiedIds.push(p.id);
      }
    }
  }

  // C. Appointments -> Anyone who has access to the customer list
  if (Array.isArray(serverData.appointments)) {
    for (const a of serverData.appointments) {
      if (!a || !a.id || notifiedIds.has(a.id)) continue;
      newNotifiedIds.push(a.id);

      const effectiveListId = resolveSwListId(a);
      if (swCanAccessList(effectiveListId, a.listName || a.list_name)) {
        const cName = a.customerName || a.customer_name || 'زبون';
        const apptDate = a.appointmentDate || a.appointment_date || '';
        const apptTime = a.appointmentTime || a.appointment_time || '';
        const apptNote = a.note || a.notes || '';
        self.registration.showNotification('📅 إشعار موعد جديد', {
          body: `"${cName}" - بتاريخ ${apptDate}${apptTime ? ` الساعة ${apptTime}` : ''}${apptNote ? ` (${apptNote})` : ''}`,
          icon: '/pwa-192x192.png',
          badge: '/favicon.png',
          sound: '/superqi_transfer.wav',
          tag: `new_appt_${a.id}`,
          vibrate: [200, 100, 200],
          renotify: true,
        }).catch(() => {});
      }
    }
  }

  // D. Payment Conflicts (pending_review & resolved) -> Anyone who has access to the list or assigned rep
  if (Array.isArray(serverData.paymentConflicts)) {
    for (const c of serverData.paymentConflicts) {
      if (!c || !c.id || (c.status !== 'pending_review' && c.status !== 'resolved')) continue;
      const conflictKey = `${c.id}_${c.status}`;
      if (notifiedIds.has(conflictKey)) continue;
      newNotifiedIds.push(conflictKey);

      const cTs = c.status === 'resolved'
        ? (c.resolvedAt || c.resolved_at || c.createdAt || c.created_at)
        : (c.createdAt || c.created_at);
      const cTsMs = cTs ? new Date(cTs).getTime() : 0;
      if (cTsMs > 0 && !isNaN(cTsMs) && (Date.now() - cTsMs) > 24 * 60 * 60 * 1000) continue;

      const effectiveListId = resolveSwListId(c);
      const isAssociatedRep = Boolean(
        currentRep.name &&
        c.repName &&
        normSwStr(c.repName) === normSwStr(currentRep.name)
      );
      if (isAssociatedRep || swCanAccessList(effectiveListId, c.listName || c.list_name)) {
        const cName = c.customerName || c.customer_name || 'زبون';
        const cRep = c.repName || c.rep_name || 'المندوب';
        if (c.status === 'pending_review') {
          self.registration.showNotification('تنبيه تعارض الدفعات', {
            body: `دفعة معلقة للزبون "${cName}" تتجاوز المتبقي مضافة بواسطة المندوب ${cRep}`,
            icon: '/pwa-192x192.png',
            badge: '/favicon.png',
            sound: '/superqi_transfer.wav',
            tag: `conflict_${c.id}_${c.status}`,
            vibrate: [200, 100, 200],
            renotify: true,
          }).catch(() => {});
        } else {
          const accepted = Number(c.acceptedAmount ?? c.accepted_amount ?? c.actualRemainingBalance ?? c.actual_remaining_balance ?? 0);
          const attempted = Number(c.attemptedAmount ?? c.attempted_amount ?? 0);
          const excess = c.excessAmount !== undefined || c.excess_amount !== undefined
            ? Number(c.excessAmount ?? c.excess_amount ?? 0)
            : Math.max(0, attempted - accepted);
          self.registration.showNotification('🔔 إشعار تسوية وتصفية دفعة', {
            body: `تمت تسوية حساب "${cName}" (المقبول: ${accepted.toLocaleString('en-US')} د.ع | الفائض بحوزة ${cRep}: ${excess.toLocaleString('en-US')} د.ع)`,
            icon: '/pwa-192x192.png',
            badge: '/favicon.png',
            sound: '/superqi_transfer.wav',
            tag: `conflict_${c.id}_${c.status}`,
            vibrate: [200, 100, 200],
            renotify: true,
          }).catch(() => {});
        }
      }
    }
  }

  // E. Debts / Advances / Repayments -> STRICTLY only the representative/employee who owns the debt/repayment
  const swEmployees = Array.isArray(serverData.employees) ? serverData.employees : [];
  const normSwArName = (s) => normSwStr(s).replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
  if (Array.isArray(serverData.employeeTransactions)) {
    for (const t of serverData.employeeTransactions) {
      if (!t || !t.id || notifiedIds.has(t.id)) continue;
      newNotifiedIds.push(t.id);

      const empId = String(t.employeeId || t.employee_id || '').trim();
      const empRec = swEmployees.find((e) => e && (e.id === empId || e.repId === empId));
      const empName = t.employeeName || t.employee_name || empRec?.name || '';
      const linkedRepId = String(empRec?.repId || '').trim();
      const myRepId = String(currentRep.id || '').trim();
      const isTargetRep = Boolean(
        (empName && currentRep.name && normSwArName(empName) === normSwArName(currentRep.name)) ||
        (myRepId && (
          empId === myRepId ||
          empId === `rep-emp-${myRepId}` ||
          empId === `rep_${myRepId}` ||
          (linkedRepId && linkedRepId === myRepId)
        ))
      );

      if (isTargetRep) {
        const amtFmt = Number(t.amount || 0).toLocaleString('en-US');
        if (t.type === 'loan') {
          self.registration.showNotification('💸 إشعار دين / سلفة', {
            body: `تم تسجيل سلفة/دين بمبلغ (${amtFmt} د.ع) لـ "${empName || 'الموظف'}"${t.note ? ` - ${t.note}` : ''}`,
            icon: '/pwa-192x192.png',
            badge: '/favicon.png',
            sound: '/superqi_transfer.wav',
            tag: `emp_debt_${t.id}`,
            vibrate: [200, 100, 200],
            renotify: true,
          }).catch(() => {});
        } else {
          self.registration.showNotification('💵 إشعار راجع دين', {
            body: `تم تسجيل سداد/راجع دين بمبلغ (${amtFmt} د.ع) من "${empName || 'الموظف'}"${t.note ? ` - ${t.note}` : ''}`,
            icon: '/pwa-192x192.png',
            badge: '/favicon.png',
            sound: '/superqi_transfer.wav',
            tag: `emp_repay_${t.id}`,
            vibrate: [200, 100, 200],
            renotify: true,
          }).catch(() => {});
        }
      }
    }
  }

  // 4. Save updated notified IDs back to IndexedDB
  if (newNotifiedIds.length > 0) {
    const updatedNotified = Array.from(notifiedIds).concat(newNotifiedIds);
    const trimmed = updatedNotified.slice(-5000);
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put({
        id: '__meta_notified_record_ids__',
        type: '__META_CONFIG__',
        payload: trimmed,
        status: 'synced',
        timestamp: Date.now(),
      });
      await new Promise((r) => { tx.oncomplete = r; tx.onerror = r; });
    } catch (e) {}
  }
}

// Helper to notify all open windows/webviews
async function notifyClientsToSync(customType = 'TRIGGER_BACKGROUND_SYNC', extraData = {}) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clients && clients.length > 0) {
      for (const client of clients) {
        client.postMessage({
          type: customType,
          timestamp: Date.now(),
          ...extraData,
        });
      }
    }
  } catch (e) {}
}

// Full background sync handler: flushes pending actions and reconciles all data
async function handleBackgroundSync(forcePull = false) {
  await flushPendingActionsInBackground();
  await reconcileDatabaseInBackground(forcePull);
  await notifyClientsToSync('BACKGROUND_DATA_UPDATED');
}

// Listen for Background Sync event from browser/OS (triggered even when app is closed)
self.addEventListener('sync', (event) => {
  console.log('[Service Worker] Automatic Background Sync triggered by OS/Network:', event.tag);
  event.waitUntil(handleBackgroundSync(true));
});

// Listen for Periodic Background Sync
self.addEventListener('periodicsync', (event) => {
  console.log('[Service Worker] Periodic Background Sync triggered by OS:', event.tag);
  event.waitUntil(handleBackgroundSync(true));
});

// Receive messages from application or background triggers
self.addEventListener('message', (event) => {
  if (
    event.data &&
    (event.data.type === 'QUEUE_UPDATED' ||
      event.data.type === 'REGISTER_SYNC' ||
      event.data.type === 'NETWORK_ONLINE' ||
      event.data.type === 'FLUSH_QUEUE_IMMEDIATELY' ||
      event.data.type === 'RECONCILE_ON_CLOSE' ||
      event.data.type === 'TRIGGER_PULL' ||
      event.data.type === 'BACKGROUND_RECONCILE_NOW')
  ) {
    if ('sync' in self.registration) {
      self.registration.sync.register(SYNC_TAG).catch(() => {});
      self.registration.sync.register(SYNC_TAG_FALLBACK).catch(() => {});
    }
    const shouldForce =
      event.data.type === 'NETWORK_ONLINE' ||
      event.data.type === 'TRIGGER_PULL' ||
      event.data.type === 'BACKGROUND_RECONCILE_NOW';
    // Attempt immediate background flush and reconciliation
    handleBackgroundSync(shouldForce).catch(() => {});
  }

  // Handle explicit external notification requests from application
  if (event.data && event.data.type === 'SHOW_NOTIFICATION') {
    const p = event.data.payload || {};
    const title = p.title || 'الكرار للتقسيط';
    const options = {
      body: p.body || '',
      icon: p.icon || '/pwa-192x192.png',
      badge: p.badge || '/favicon.png',
      sound: p.sound || '/superqi_transfer.wav',
      tag: p.tag || `notif-${Date.now()}`,
      vibrate: p.vibrate || [200, 100, 200],
      data: p.data || {},
      renotify: true,
    };
    if (self.registration && typeof self.registration.showNotification === 'function') {
      self.registration.showNotification(title, options).catch((err) => {
        console.warn('[SW] showNotification error:', err);
      });
    }
  }
});

// Helper: verify list access permission for an incoming Web Push payload against locally stored rep profile
async function canShowPushForStoredRep(pushPayloadData) {
  try {
    const meta = pushPayloadData?.data || {};
    if (!meta || (!meta.type && !meta.listId && !meta.targetRepName && !meta.targetRepId)) {
      return true;
    }
    const db = await openSyncDatabase(DB_NAME, STORE_NAME);
    const repItem = await new Promise((r) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('__meta_current_rep__');
      req.onsuccess = () => r(req.result);
      req.onerror = () => r(null);
    });
    const rep = repItem?.payload;
    if (!rep || !rep.id) return false;

    const snapItem = await new Promise((r) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('__meta_local_snapshot__');
      req.onsuccess = () => r(req.result);
      req.onerror = () => r(null);
    });
    const snap = snapItem?.payload || {};
    const norm = (s) => String(s || '').trim().toLowerCase();
    const reps = Array.isArray(snap.reps) ? snap.reps : [];
    const liveRep = reps.find((r) => r && (r.id === rep.id || (rep.name && r.name && norm(r.name) === norm(rep.name))));
    const role = liveRep?.role || rep.role;
    const rawAllowed = liveRep?.allowedListIds ?? liveRep?.allowed_list_ids ?? rep.allowedListIds;
    const allowedArr = Array.isArray(rawAllowed)
      ? rawAllowed.map((x) => String(x || '').trim()).filter(Boolean)
      : (typeof rawAllowed === 'string' ? rawAllowed.split(',').map((x) => x.trim()).filter(Boolean) : []);

    const isAdmin = role === 'admin' || rep.id === 'rep-1' || Boolean(rep.name && rep.name.includes('ضياء'));
    const isSupervisor = role === 'supervisor';
    const hasAllLists = isAdmin || allowedArr.includes('all') || (isSupervisor && allowedArr.length === 0);
    const isAdminOrUnrestricted = isAdmin || (isSupervisor && hasAllLists);

    if (meta.type === 'payment') {
      return false;
    }
    if (meta.type === 'sale' || meta.type === 'appointment') {
      if (hasAllLists) return true;
      const listId = meta.listId ? String(meta.listId).trim() : '';
      return Boolean(listId && allowedArr.includes(listId));
    }
    if (meta.type === 'conflict') {
      if (hasAllLists) return true;
      if (meta.targetRepName && rep.name && norm(meta.targetRepName) === norm(rep.name)) return true;
      const listId = meta.listId ? String(meta.listId).trim() : '';
      return Boolean(listId && allowedArr.includes(listId));
    }
    if (meta.type === 'debt' || meta.type === 'repay') {
      const normName = (s) => norm(s).replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
      const snapEmployees = Array.isArray(snap.employees) ? snap.employees : [];
      const empRec = snapEmployees.find((e) =>
        e && ((meta.targetRepId && (e.id === meta.targetRepId || e.repId === meta.targetRepId)) ||
          (meta.targetRepName && e.name && normName(e.name) === normName(meta.targetRepName)))
      );
      const ownerName = empRec?.name || meta.targetRepName;
      const ownerRepId = empRec?.repId || meta.targetRepId;
      if (ownerName && rep.name && normName(ownerName) === normName(rep.name)) return true;
      if (rep.id && (
        ownerRepId === rep.id ||
        ownerRepId === `rep-emp-${rep.id}` ||
        ownerRepId === `rep_${rep.id}` ||
        meta.targetRepId === rep.id ||
        meta.targetRepId === `rep-emp-${rep.id}` ||
        meta.targetRepId === `rep_${rep.id}`
      )) return true;
      return false;
    }
    return true;
  } catch (e) {
    return true;
  }
}

// Standard Web Push Event (triggers even when browser/app is completely closed)
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: 'الكرار للتقسيط', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'الكرار للتقسيط';
  const options = {
    body: data.body || '',
    icon: data.icon || '/pwa-192x192.png',
    badge: data.badge || '/favicon.png',
    sound: data.sound || '/superqi_transfer.wav',
    tag: data.tag || `push-${Date.now()}`,
    vibrate: [200, 100, 200],
    data: data.data || {},
    renotify: true,
  };
  event.waitUntil((async () => {
    try {
      const allowed = await canShowPushForStoredRep(data);
      if (allowed && self.registration && typeof self.registration.showNotification === 'function' && title) {
        await self.registration.showNotification(title, options).catch(() => {});
      }
    } catch (e) {}
    await reconcileDatabaseInBackground(true).catch(() => {});
  })());
});

// Notification click listener: brings the window/tab to focus when clicked
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('/');
      }
    })
  );
});

// BroadcastChannel listener for instant cross-tab & cross-context sync triggers
if (typeof BroadcastChannel !== 'undefined') {
  try {
    const swBroadcast = new BroadcastChannel('alkarrar_sync_channel');
    swBroadcast.onmessage = (event) => {
      if (
        event.data &&
        (event.data.type === 'QUEUE_UPDATED' ||
          event.data.type === 'TRIGGER_SYNC' ||
          event.data.type === 'NETWORK_ONLINE')
      ) {
        if ('sync' in self.registration) {
          self.registration.sync.register(SYNC_TAG).catch(() => {});
          self.registration.sync.register(SYNC_TAG_FALLBACK).catch(() => {});
        }
        handleBackgroundSync().catch(() => {});
      }
    };
  } catch (e) {}
}

// Clean periodic heartbeat in Service Worker (every 30s)
setInterval(() => {
  if (!isSwFlushing && !isSwReconciling) {
    handleBackgroundSync().catch(() => {});
  }
}, 30000);

// Map Tiles Offline Cache (tile.openstreetmap.org / cartocdn)
const MAP_TILES_CACHE_NAME = 'alkarrar-map-tiles-v1';
const OFFLINE_TILE_SVG = `data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="%231e293b"/><path d="M0 64h256M0 128h256M0 192h256M64 0v256M128 0v256M192 0v256" stroke="%23334155" stroke-width="1"/><circle cx="128" cy="128" r="4" fill="%2364748b" opacity="0.4"/></svg>`;

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Check if this request is a map tile request
  const isMapTile =
    url.hostname.includes('tile.openstreetmap.org') ||
    url.hostname.includes('openstreetmap.org') ||
    url.hostname.includes('cartocdn.com') ||
    url.pathname.endsWith('.png') && (url.pathname.includes('/10/') || url.pathname.includes('/11/') || url.pathname.includes('/12/') || url.pathname.includes('/13/') || url.pathname.includes('/14/') || url.pathname.includes('/15/') || url.pathname.includes('/16/') || url.pathname.includes('/17/'));

  if (isMapTile) {
    event.respondWith(
      caches.open(MAP_TILES_CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) {
          return cached;
        }

        return fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.ok) {
              cache.put(event.request, networkResponse.clone()).catch(() => {});
            }
            return networkResponse;
          })
          .catch(() => {
            // Offline fallback tile
            return new Response(
              '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256"><rect width="256" height="256" fill="#1e293b"/><path d="M0 64h256M0 128h256M0 192h256M64 0v256M128 0v256M192 0v256" stroke="#334155" stroke-width="1"/><circle cx="128" cy="128" r="4" fill="#64748b" opacity="0.4"/></svg>',
              {
                headers: { 'Content-Type': 'image/svg+xml' },
              }
            );
          });
      })
    );
  }
});
