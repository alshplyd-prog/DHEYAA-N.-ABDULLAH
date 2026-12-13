// Capacitor Background Runner Worker script
// Runs in a headless background JS runtime on mobile devices (Android / iOS)

addEventListener('syncOfflineQueue', async (resolve, reject, args) => {
  try {
    console.log('[BackgroundRunner] Woke up to check and sync offlineQueue...');
    
    // 1. Read stored server config or use candidate servers (production VPS first)
    let candidateServers = [
      'http://72.62.158.128:3000'
    ];
    if (typeof CapacitorKV !== 'undefined') {
      try {
        const storedKeys = ['alkarrar_custom_server_url', 'alkarrar_backend_server_url'];
        for (const k of storedKeys) {
          const custom = await CapacitorKV.get(k);
          if (
            custom &&
            typeof custom === 'string' &&
            (custom.startsWith('http://') || custom.startsWith('https://')) &&
            !custom.includes('localhost') &&
            !custom.includes('127.0.0.1') &&
            !custom.includes('ais-dev-') &&
            !custom.includes('ais-pre-') &&
            !custom.includes('5x4c6bq6p4ul7njqnkzon5') &&
            !custom.includes('asc5xuvnur4hlmpl5rfxpz')
          ) {
            const cleanCustom = custom.replace(/\/+$/, '');
            if (!candidateServers.includes(cleanCustom)) {
              candidateServers.unshift(cleanCustom);
            }
          }
        }
      } catch (e) {}
    }
    
    const fetchWithTimeout = (url, options, timeoutMs = 9500) => {
      return Promise.race([
        fetch(url, options),
        new Promise((_, reject) => setTimeout(() => reject(new Error('BackgroundRunner fetch timeout')), timeoutMs)),
      ]);
    };

    let queue = [];
    const syncedSet = new Set();
    if (typeof CapacitorKV !== 'undefined') {
      try {
        const rawSynced = await CapacitorKV.get('alkarrar_native_synced_ids');
        if (rawSynced && typeof rawSynced === 'string' && rawSynced.startsWith('[')) {
          const parsedSynced = JSON.parse(rawSynced);
          if (Array.isArray(parsedSynced)) {
            for (const sid of parsedSynced) {
              if (sid) syncedSet.add(String(sid));
            }
          }
        }
      } catch (e) {}
      try {
        const raw = await CapacitorKV.get('alkarrar_offline_pending_queue');
        if (raw && typeof raw === 'string') {
          queue = JSON.parse(raw);
        }
      } catch (e) {
        console.warn('[BackgroundRunner] CapacitorKV read error:', e);
      }
    }

    const pendingActions = Array.isArray(queue)
      ? queue.filter(item => item && item.id && item.status !== 'synced' && !item.id.startsWith('__meta_') && !syncedSet.has(item.id))
      : [];

    const processedIds = [];
    let activeWorkingServer = candidateServers[0];

    if (pendingActions.length > 0) {
      console.log(`[BackgroundRunner] Found ${pendingActions.length} pending items. Uploading to backend servers...`);

      // Path 1: Batch sync to PostgreSQL backend
      for (const sUrl of candidateServers) {
        if (processedIds.length > 0) break;
        try {
          const batchResp = await fetchWithTimeout(`${sUrl}/api/sync/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ actions: pendingActions, timestamp: Date.now() }),
          }, 9500);
          if (batchResp && batchResp.ok) {
            const ct = (batchResp.headers && typeof batchResp.headers.get === 'function' ? batchResp.headers.get('content-type') || '' : '').toLowerCase();
            if (ct.includes('text/html')) continue;
            const batchJson = await batchResp.json().catch(() => null);
            if (!batchJson) continue;
            activeWorkingServer = sUrl;
            if (Array.isArray(batchJson.processedIds)) {
              processedIds.push(...batchJson.processedIds);
            } else if (batchJson.success) {
              processedIds.push(...pendingActions.map(a => a.id));
            }
            break;
          }
        } catch (bErr) {
          console.warn('[BackgroundRunner] Batch sync notice for ' + sUrl + ':', bErr);
        }
      }

      // Path 2: Individual REST endpoints fallback for remaining items
      const remainingActions = pendingActions.filter(a => !processedIds.includes(a.id));
      for (const action of remainingActions) {
        try {
          const { type, payload } = action;
          if (!payload) continue;

          let table = '';
          let method = 'POST';
          const docId = typeof payload === 'string' ? payload : (payload.id || payload.contractId);

          if (type.includes('CONTRACT')) table = 'contracts';
          else if (type.includes('PAYMENT') && !type.includes('CONFLICT')) table = 'payments';
          else if (type.includes('INVENTORY')) table = 'inventory';
          else if (type.includes('REP')) table = 'reps';
          else if (type.includes('FUND_TX') || type.includes('FUND_TRANSACTION')) table = 'fund-transactions';
          else if (type.includes('FUND')) table = 'funds';
          else if (type.includes('CUSTOMER_LIST')) table = 'customer-lists';
          else if (type.includes('EMPLOYEE_TX') || type.includes('EMPLOYEE_TRANSACTION')) table = 'employee-transactions';
          else if (type.includes('EMPLOYEE')) table = 'employees';
          else if (type.includes('CONFLICT')) table = 'payment-conflicts';
          else if (type.includes('APPOINTMENT')) table = 'appointments';

          if (!table) continue;

          const isDelete = type.startsWith('DELETE_') || type.startsWith('REJECT_');
          const isUpdate = type.startsWith('UPDATE_') || type.startsWith('RESOLVE_');
          let url = `${activeWorkingServer}/api/${table}`;
          if ((isDelete || isUpdate) && docId) {
            url += `/${encodeURIComponent(docId)}`;
            method = isDelete ? 'DELETE' : 'PUT';
          }

          const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          };

          const body = !isDelete ? JSON.stringify(payload) : undefined;

          const resp = await fetchWithTimeout(url, { method, headers, body }, 8500);
          if (resp && ((resp.ok && resp.status < 400) || resp.status === 409 || (isDelete && (resp.status === 404 || resp.status === 410)))) {
            processedIds.push(action.id);
          }
        } catch (err) {
          console.warn('[BackgroundRunner] Item upload error:', err);
        }
      }

      if (processedIds.length > 0 && typeof CapacitorKV !== 'undefined') {
        try {
          for (const pid of processedIds) {
            if (pid) syncedSet.add(String(pid));
          }
          const mergedSynced = Array.from(syncedSet);
          const trimmedSynced = mergedSynced.length > 2000 ? mergedSynced.slice(mergedSynced.length - 2000) : mergedSynced;
          await CapacitorKV.set('alkarrar_native_synced_ids', JSON.stringify(trimmedSynced));

          const updatedQueue = queue.filter(item => item && item.id && !processedIds.includes(item.id) && !syncedSet.has(item.id));
          await CapacitorKV.set('alkarrar_offline_pending_queue', JSON.stringify(updatedQueue));
        } catch (e) {}
      }
    }

    // Always pull latest server snapshot (/api/sync/all) even when upload queue is empty
    let pulledSnapshotSaved = false;
    const pullCandidates = [activeWorkingServer, ...candidateServers.filter(u => u !== activeWorkingServer)];
    for (const sUrl of pullCandidates) {
      try {
        const pullResp = await fetchWithTimeout(`${sUrl}/api/sync/all`, {
          method: 'GET',
          headers: { 'Accept': 'application/json' },
        }, 12000);
        if (pullResp && pullResp.ok) {
          const ct = (pullResp.headers && typeof pullResp.headers.get === 'function' ? pullResp.headers.get('content-type') || '' : '').toLowerCase();
          if (ct.includes('text/html')) continue;
          const pullText = await pullResp.text().catch(() => '');
          if (pullText && pullText.trim().startsWith('{')) {
            const parsed = JSON.parse(pullText);
            if (parsed && (parsed.success || Array.isArray(parsed.contracts))) {
              if (typeof CapacitorKV !== 'undefined') {
                await CapacitorKV.set('alkarrar_background_pulled_snapshot', pullText.trim());
                await CapacitorKV.set('alkarrar_background_pulled_at', String(Date.now()));
              }
              pulledSnapshotSaved = true;
              break;
            }
          }
        }
      } catch (pullErr) {
        console.warn('[BackgroundRunner] Pull /api/sync/all failed for ' + sUrl + ':', pullErr);
      }
    }

    console.log(`[BackgroundRunner] Finished background sync. Uploaded=${processedIds.length}, Pulled=${pulledSnapshotSaved}`);
    resolve({ status: 'success', syncedCount: processedIds.length, pulled: pulledSnapshotSaved });
  } catch (globalErr) {
    console.error('[BackgroundRunner] Global sync error:', globalErr);
    resolve({ status: 'error', error: String(globalErr) });
  }
});
