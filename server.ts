import dotenv from "dotenv";
dotenv.config({ override: true });
import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { fileDb } from "./src/db/fileDb.ts";
import { executePg, executePgStrict, hasPgEnvConfigured, isConnectionLevelError, isPgConfigured, probePgConnection } from "./src/db/dbExecutor.ts";
import { initializeDatabaseSchema } from "./src/db/init.ts";
import { cleanupDuplicateEntities } from "./src/db/cleanupDuplicates.ts";
import { normalizeEntityName } from "./src/lib/nameHelpers.ts";
import { assignListOrderedRecordNumbers } from "./src/lib/recordNumbers.ts";
import { DEFAULT_REPS, INITIAL_FUNDS, INITIAL_EMPLOYEES } from "./src/data/initialContracts.ts";
import { registerUpdatesRoutes } from "./src/server/updates.ts";
let globalSyncVersion: number = Date.now();
let lastPgSyncVersionReadAt = 0;
let pgSyncVersionReadInFlight = false;
export function bumpSyncVersion() {
  globalSyncVersion = Date.now();
  try {
    if (isPgConfigured()) {
      executePg(
        `INSERT INTO system_settings (key, value) VALUES ('sync_version', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [String(globalSyncVersion)]
      ).catch(() => {});
    }
  } catch (e) {}
}

function refreshSyncVersionFromPgThrottled() {
  if (!isPgConfigured() || pgSyncVersionReadInFlight) return;
  const now = Date.now();
  if (now - lastPgSyncVersionReadAt < 10_000) return;
  lastPgSyncVersionReadAt = now;
  pgSyncVersionReadInFlight = true;
  Promise.race([
    executePg("SELECT value FROM system_settings WHERE key = 'sync_version' LIMIT 1").catch(() => []),
    new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 1200)),
  ])
    .then((rows) => {
      if (Array.isArray(rows) && rows[0]?.value) {
        const v = Number(rows[0].value);
        if (!isNaN(v) && v > globalSyncVersion) {
          globalSyncVersion = v;
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      pgSyncVersionReadInFlight = false;
    });
}
import fs from "fs";
import os from "os";
import net from "net";
import crypto from "crypto";
import zlib from "zlib";
import webpush from "web-push";

const SERVER_INSTANCE_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function resolveUpstreamServerUrl(): string {
  const raw = (process.env.UPSTREAM_SERVER_URL ?? "").trim().replace(/\/+$/, "");
  const lower = raw.toLowerCase();
  if (
    !raw ||
    lower.includes("alkarar.baghdad.dev") ||
    lower.includes("5x4c6bq6p4ul7njqnkzon5") ||
    lower.includes("asc5xuvnur4hlmpl5rfxpz") ||
    lower.includes("ais-dev-") ||
    lower.includes("ais-pre-")
  ) {
    return "http://72.62.158.128:3000";
  }
  return raw;
}

const UPSTREAM_SERVER_URL = resolveUpstreamServerUrl();

function getSanitizedDbConnectionInfo() {
  let host = (process.env.DB_HOST || "127.0.0.1").trim();
  let port = Number(process.env.DB_PORT || 5432) || 5432;
  let database = (process.env.DB_NAME || "app_database").trim();
  let user = (process.env.DB_USER || "app_user").trim();
  const ssl = process.env.DB_SSL === "true";

  const rawUrl = (process.env.DATABASE_URL || "").trim();
  if (rawUrl && !rawUrl.toLowerCase().includes("supabase.co") && !rawUrl.includes("[password]")) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) host = parsed.hostname;
      if (parsed.port) port = Number(parsed.port) || port;
      if (parsed.pathname && parsed.pathname !== "/") database = parsed.pathname.replace(/^\//, "");
      if (parsed.username) user = decodeURIComponent(parsed.username);
    } catch {}
  }

  return {
    host,
    port,
    database,
    user,
    ssl,
    envConfigured: hasPgEnvConfigured(),
  };
}

function isRunningOnUpstreamHost(): boolean {
  if (!UPSTREAM_SERVER_URL) return false;
  try {
    const parsed = new URL(UPSTREAM_SERVER_URL);
    const upHost = parsed.hostname.toLowerCase();
    const upPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    const localPorts = new Set(["3000", String(process.env.PORT || "3000")]);
    if (!localPorts.has(upPort)) return false;
    if (upHost === "localhost" || upHost === "127.0.0.1") return true;
    const nets = os.networkInterfaces();
    for (const ifaceList of Object.values(nets)) {
      if (!ifaceList) continue;
      for (const iface of ifaceList) {
        if (iface.address && iface.address.toLowerCase() === upHost) {
          return true;
        }
      }
    }
  } catch (e) {}
  return false;
}

function testTcpPort(host: string, port: number, timeoutMs = 1200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch (e) {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    try {
      socket.connect(port, host);
    } catch {
      finish(false);
    }
  });
}

let lastUpstreamCheckAt = 0;
let lastUpstreamSyncVersion: string | number | null = null;
let upstreamConnected = false;
let upstreamCooldownUntil = 0;
let inFlightUpstreamSync: Promise<boolean> | null = null;

function isUpstreamInCooldown(): boolean {
  return Date.now() < upstreamCooldownUntil;
}

function markUpstreamFailure(cooldownMs = 15_000) {
  upstreamConnected = false;
  upstreamCooldownUntil = Date.now() + cooldownMs;
}

function markUpstreamHealthy() {
  upstreamConnected = true;
  upstreamCooldownUntil = 0;
}

function buildCustomersFromContracts(contractsList: any[], existingCustomers: any[] = []): any[] {
  const existingByName = new Map<string, any>();
  const existingById = new Map<string, any>();
  for (const cu of existingCustomers) {
    if (cu?.id) existingById.set(String(cu.id), cu);
    if (cu?.name) existingByName.set(String(cu.name).trim().toLowerCase(), cu);
  }
  const custMap = new Map<string, any>();
  for (const c of contractsList) {
    const name = (c?.customerName || c?.customer_name || "").trim();
    if (!name) continue;
    const nk = name.toLowerCase();
    const existing = existingById.get(c.customerId || c.customer_id) || existingByName.get(nk);
    const id = existing?.id || c.customerId || c.customer_id || `cust-${Buffer.from(name).toString("base64").replace(/=/g, "")}`;
    
    const tp = Number(c.totalPrice || c.total_price) || 0;
    const paid = Number(c.totalPaid || c.total_paid) || 0;
    const rem = Number(c.remainingBalance ?? c.remaining_balance) || 0;

    if (!custMap.has(nk)) {
      custMap.set(nk, {
        id,
        name,
        phone: c.customerPhone || c.customer_phone || existing?.phone || "",
        address: c.customerAddress || c.customer_address || existing?.address || "",
        listId: c.listId || c.list_id || existing?.listId || "",
        listName: c.listName || c.list_name || existing?.listName || "",
        status: (c.status || existing?.status || "active") === "active" || rem > 0 ? "active" : "completed",
        totalPurchases: tp,
        totalPaid: paid,
        remainingBalance: rem,
        sales_count: 1,
        latitude: c.latitude ?? existing?.latitude ?? null,
        longitude: c.longitude ?? existing?.longitude ?? null,
        location_address: c.locationAddress ?? existing?.location_address ?? null,
        location_updated_at: c.locationUpdatedAt ?? existing?.location_updated_at ?? null,
      });
    } else {
      const prev = custMap.get(nk);
      prev.totalPurchases += tp;
      prev.totalPaid += paid;
      prev.remainingBalance += rem;
      prev.sales_count = (prev.sales_count || 1) + 1;
      if ((c.status || "active") === "active" || rem > 0) {
        prev.status = "active";
      }
    }
  }
  return Array.from(custMap.values()).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("text/html")) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const UPSTREAM_OUTBOX_KEY = "upstream_outbox";
let isFlushingUpstreamOutbox = false;

function isRequestMatchingUpstream(req: express.Request): boolean {
  if (req.headers["x-alkarrar-forwarded"] === "1") return true;
  if (req.headers["x-alkarrar-origin-id"] === SERVER_INSTANCE_ID) return true;
  try {
    const upHost = new URL(UPSTREAM_SERVER_URL).hostname;
    const reqHost = req.hostname || "";
    if (upHost && reqHost && upHost === reqHost) return true;
  } catch (e) {}
  return false;
}

async function sendMutationToUpstream(item: { method: string; url: string; body?: any }): Promise<{ ok: boolean; permanent?: boolean }> {
  if (!UPSTREAM_SERVER_URL || process.env.DISABLE_UPSTREAM_SYNC === "true" || isRunningOnUpstreamHost()) return { ok: false };
  if (isUpstreamInCooldown()) return { ok: false };
  const cleanUrl = item.url.startsWith("/") ? item.url : `/${item.url}`;
  const isHeavySync = cleanUrl.startsWith("/api/sync/reconcile") || cleanUrl.startsWith("/api/sync/batch") || cleanUrl.startsWith("/api/sync/beacon");
  const timeoutMs = isHeavySync ? 14000 : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const hasBody = item.method !== "DELETE" && item.method !== "GET" && item.body !== undefined;
    const res = await fetch(`${UPSTREAM_SERVER_URL}${cleanUrl}`, {
      method: item.method,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "x-alkarrar-forwarded": "1",
        "x-alkarrar-origin-id": SERVER_INSTANCE_ID,
      },
      body: hasBody ? JSON.stringify(item.body) : undefined,
    });
    if (!res.ok) {
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      if (res.status >= 500) markUpstreamFailure(12_000);
      return { ok: false, permanent };
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) {
      markUpstreamFailure(12_000);
      return { ok: false };
    }
    markUpstreamHealthy();
    return { ok: true };
  } catch {
    markUpstreamFailure(12_000);
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function flushUpstreamOutbox(): Promise<number> {
  if (isPgConfigured() || !UPSTREAM_SERVER_URL || process.env.DISABLE_UPSTREAM_SYNC === "true" || isRunningOnUpstreamHost()) return 0;
  if (isFlushingUpstreamOutbox || isUpstreamInCooldown()) return 0;
  isFlushingUpstreamOutbox = true;
  let flushed = 0;
  try {
    const outbox = fileDb.get<any>(UPSTREAM_OUTBOX_KEY) || [];
    if (!Array.isArray(outbox) || outbox.length === 0) return 0;

    const now = Date.now();
    const remaining: any[] = [];
    let upstreamDead = false;
    for (let i = 0; i < outbox.length; i++) {
      const entry = outbox[i];
      if (!entry || !entry.method || !entry.url) continue;
      // Expire items older than 24h or failed >= 6 attempts so one bad item never deadlocks sync
      const ageMs = entry.timestamp ? now - Number(entry.timestamp) : 0;
      const attempts = Number(entry.attempts || 0);
      if (attempts >= 6 || ageMs > 24 * 60 * 60 * 1000) {
        continue;
      }
      if (upstreamDead) {
        remaining.push(entry);
        continue;
      }
      const res = await sendMutationToUpstream(entry);
      if (res.ok) {
        flushed++;
        upstreamConnected = true;
      } else if (res.permanent) {
        // Discard permanently rejected 4xx mutations so newer updates continue flowing
        continue;
      } else {
        entry.attempts = attempts + 1;
        entry.lastAttemptAt = now;
        if (entry.attempts < 6) {
          remaining.push(entry);
        }
        // Only abort remaining items if it wasn't a heavy reconcile timeout
        if (!String(entry.url).startsWith("/api/sync/reconcile")) {
          upstreamDead = true;
        }
      }
    }
    fileDb.setAll(UPSTREAM_OUTBOX_KEY, remaining);
    return flushed;
  } finally {
    isFlushingUpstreamOutbox = false;
  }
}

function enqueueAndForwardUpstreamMutation(method: string, url: string, body?: any) {
  if (isPgConfigured() || !UPSTREAM_SERVER_URL || process.env.DISABLE_UPSTREAM_SYNC === "true" || isRunningOnUpstreamHost()) return;
  try {
    const cleanUrl = url.startsWith("/") ? url : `/${url}`;
    if (!cleanUrl.startsWith("/api/")) return;
    let outbox = fileDb.get<any>(UPSTREAM_OUTBOX_KEY) || [];
    if (!Array.isArray(outbox)) outbox = [];
    // Deduplicate redundant /api/sync/reconcile snapshots and identical /api/customers writes so outbox stays compact
    if (cleanUrl.startsWith("/api/sync/reconcile")) {
      outbox = outbox.filter((e: any) => !String(e?.url || "").startsWith("/api/sync/reconcile"));
    } else if (method === "POST" && cleanUrl === "/api/customers" && body?.id) {
      outbox = outbox.filter((e: any) => !(e?.method === "POST" && e?.url === "/api/customers" && e?.body?.id === body.id));
    }
    outbox.push({
      id: `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      method,
      url: cleanUrl,
      body,
      timestamp: Date.now(),
      attempts: 0,
    });
    fileDb.setAll(UPSTREAM_OUTBOX_KEY, outbox.slice(-500));
    void flushUpstreamOutbox();
  } catch (e) {}
}

async function syncFromUpstreamServer(force = false): Promise<boolean> {
  if (!UPSTREAM_SERVER_URL || process.env.DISABLE_UPSTREAM_SYNC === "true" || isRunningOnUpstreamHost()) return false;
  if (isPgConfigured()) return false;
  if (!force && isUpstreamInCooldown()) return false;

  const currentContracts = fileDb.get<any>("contracts") || [];
  const needsUrgentSeed = currentContracts.length <= 2;

  if (!force && !needsUrgentSeed && Date.now() - lastUpstreamCheckAt < 10_000) {
    return upstreamConnected;
  }
  if (inFlightUpstreamSync) {
    return inFlightUpstreamSync;
  }

  inFlightUpstreamSync = (async () => {
    try {
      lastUpstreamCheckAt = Date.now();
      const verRes = await fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/sync/version`, 3500);
      if (!verRes || verRes.syncVersion === undefined) {
        markUpstreamFailure(15_000);
        return false;
      }
      markUpstreamHealthy();

      // Flush queued local writes to upstream BEFORE pulling updates
      await flushUpstreamOutbox().catch(() => 0);
      const pendingOutbox = fileDb.get<any>(UPSTREAM_OUTBOX_KEY) || [];
      const hasFreshNonReconcileWrites = Array.isArray(pendingOutbox) && pendingOutbox.some((e: any) =>
        e && !String(e.url || "").startsWith("/api/sync/reconcile") && (Date.now() - Number(e.timestamp || 0)) < 60_000
      );
      if (hasFreshNonReconcileWrites) {
        // Only hold off briefly if fresh incremental writes are actively draining
        return true;
      }

      if (!force && !needsUrgentSeed && lastUpstreamSyncVersion !== null && String(verRes.syncVersion) === String(lastUpstreamSyncVersion)) {
        return true;
      }

      const [contracts, payments, customerLists, funds, inventory, reps] = await Promise.all([
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/contracts`, 10000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/payments`, 10000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/customer-lists`, 8000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/funds`, 8000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/inventory`, 8000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/reps`, 8000),
      ]);
      const [employees, appointments, fundTransactions, employeeTransactions, paymentConflicts] = await Promise.all([
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/employees`, 8000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/appointments`, 8000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/fund-transactions`, 10000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/employee-transactions`, 8000),
        fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/payment-conflicts`, 8000),
      ]);

      let updatedAny = false;
      if (Array.isArray(contracts) && (contracts.length > 2 || currentContracts.length <= 2)) {
        fileDb.setAll("contracts", contracts);
        const existingCustomers = fileDb.get<any>("customers") || [];
        fileDb.setAll("customers", buildCustomersFromContracts(contracts, existingCustomers));
        updatedAny = true;
      }
      if (Array.isArray(payments) && payments.length > 0) {
        fileDb.setAll("payments", payments);
        updatedAny = true;
      }
      if (Array.isArray(customerLists) && customerLists.length > 0) {
        fileDb.setAll("customer_lists", customerLists);
      }
      if (Array.isArray(funds) && funds.length > 0) {
        fileDb.setAll("cash_funds", funds);
        fileDb.setAll("funds", funds);
      }
      if (Array.isArray(inventory) && inventory.length > 0) {
        fileDb.setAll("inventory_items", inventory);
      }
      if (Array.isArray(reps) && reps.length > 0) {
        fileDb.setAll("reps", preserveRealRepCodes(reps));
      }
      if (Array.isArray(employees) && employees.length > 0) {
        fileDb.setAll("employees", employees);
      }
      if (Array.isArray(appointments)) {
        fileDb.setAll("appointments", appointments);
      }
      if (Array.isArray(fundTransactions) && fundTransactions.length > 0) {
        fileDb.setAll("fund_transactions", fundTransactions);
      }
      if (Array.isArray(employeeTransactions)) {
        fileDb.setAll("employee_transactions", employeeTransactions);
      }
      if (Array.isArray(paymentConflicts)) {
        fileDb.setAll("payment_conflicts", paymentConflicts);
      }

      if (updatedAny) {
        lastUpstreamSyncVersion = verRes.syncVersion;
        globalSyncVersion = Date.now();
        console.log(`[Upstream Sync] Synced live data from ${UPSTREAM_SERVER_URL}: contracts=${Array.isArray(contracts) ? contracts.length : 0}, payments=${Array.isArray(payments) ? payments.length : 0}`);
      } else {
        lastUpstreamSyncVersion = verRes.syncVersion;
      }
      return true;
    } catch (e) {
      markUpstreamFailure(15_000);
      return false;
    } finally {
      inFlightUpstreamSync = null;
    }
  })();

  return inFlightUpstreamSync;
}

const pgNormName = (col: string) =>
  `LOWER(TRIM(REGEXP_REPLACE(REGEXP_REPLACE(REPLACE(COALESCE(${col}, ''), CHR(160), ' '), CHR(8203)||'|'||CHR(8204)||'|'||CHR(8205)||'|'||CHR(8206)||'|'||CHR(8207)||'|'||CHR(65279), '', 'g'), '\\s+', ' ', 'g')))`;

const pgPaymentAmtExpr = (alias = '') => {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(NULLIF(${prefix}amount_paid, 0), NULLIF(${prefix}amount, 0), 0)`;
};

const pgActiveSalesWhere = (alias = 's') => {
  const prefix = alias ? `${alias}.` : '';
  const idCol = `${prefix}id`;
  const nameCol = `${prefix}customer_name`;
  return `TRIM(COALESCE(${nameCol}, '')) != ''
    AND ${idCol} NOT LIKE 'pay_%' AND ${idCol} NOT LIKE 'fund_%' AND ${idCol} NOT LIKE 'emp_%' AND ${idCol} NOT LIKE 'item_%' AND ${idCol} NOT LIKE 'ft_%' AND ${idCol} NOT LIKE 'emptx_%' AND ${idCol} NOT LIKE 'conflict_%'
    AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = ${idCol} AND (dr.table_name IN ('sales', 'contracts', 'unknown') OR dr.table_name IS NULL))`;
};

const pgActivePaymentsWhere = (alias = 'p') => {
  const prefix = alias ? `${alias}.` : '';
  const idCol = `${prefix}id`;
  return `${pgPaymentAmtExpr(alias)} > 0
    AND (${idCol} LIKE 'pay_%' OR (${idCol} NOT LIKE 'contract_%' AND ${idCol} NOT LIKE 'emp_%' AND ${idCol} NOT LIKE 'item_%' AND ${idCol} NOT LIKE 'fund_%'))
    AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = ${idCol} AND dr.table_name = 'payments')`;
};

function mapContractRow(r: any) {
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

  return {
    id: r.id,
    recordNumber: r.record_number != null && Number(r.record_number) > 0
      ? Number(r.record_number)
      : (r.recordNumber != null && Number(r.recordNumber) > 0 ? Number(r.recordNumber) : undefined),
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

function mapInventoryRow(r: any) {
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

function mapPaymentRow(r: any) {
  const amt = Number(r.amountPaid) || Number(r.amount_paid) || Number(r.amount) || 0;
  let cust = r.customer_name ?? r.customerName ?? r.resolved_customer_name ?? '';
  if (!cust && (r.contract_id || r.contractId)) {
    const cRow = (fileDb.get<any>("contracts") || []).find((c: any) => c.id === (r.contract_id || r.contractId));
    if (cRow?.customerName) cust = cRow.customerName;
  }
  return {
    id: r.id,
    contractId: r.contract_id ?? r.contractId ?? '',
    customerName: cust || '',
    amountPaid: amt,
    paymentDate: r.payment_date ?? r.paymentDate ?? '',
    repName: r.rep_name ?? r.repName ?? '',
    note: r.note ?? '',
    fundId: r.fund_id ?? r.fundId ?? null,
    latitude: r.latitude != null ? Number(r.latitude) : undefined,
    longitude: r.longitude != null ? Number(r.longitude) : undefined,
    updatedAt: r.updated_at ?? r.updatedAt ?? null,
    createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
    isEdited: Boolean(r.is_edited ?? r.isEdited)
  };
}

function mapRepRow(r: any) {
  let allowed = r.allowed_list_ids ?? r.allowedListIds;
  if (typeof allowed === 'string') {
    try { allowed = JSON.parse(allowed); } catch (e) { allowed = ['all']; }
  }
  if (!Array.isArray(allowed)) allowed = ['all'];
  const isDhia = Boolean(r.name && (r.name.includes('ضياء') || r.id === 'rep-1'));
  const storedRole = r.role ?? r.role_name;
  return {
    id: r.id,
    name: r.name ?? '',
    phone: r.phone ?? '',
    code: r.code ?? '',
    role: storedRole ? storedRole : (isDhia ? 'admin' : 'rep'),
    canEdit: isDhia ? true : (r.can_edit !== false && r.canEdit !== false),
    canDelete: isDhia ? true : Boolean(r.can_delete ?? r.canDelete),
    canMoveCustomer: isDhia ? true : (r.can_move_customer !== false && r.canMoveCustomer !== false),
    canSell: isDhia ? true : (r.can_sell !== false && r.canSell !== false),
    allowedListIds: isDhia ? ['all'] : allowed,
    avatarUrl: r.avatar_url ?? r.avatarUrl ?? '',
  };
}

function preserveRealRepCodes(incomingReps: any[]): any[] {
  if (!Array.isArray(incomingReps)) return [];
  const existingReps = fileDb.get<any>("reps") || [];
  const lookupExisting = (r: any) =>
    existingReps.find(
      (e: any) =>
        (e?.id && r?.id && e.id === r.id) ||
        (e?.name && r?.name && e.name.trim() === r.name.trim())
    );
  const lookupDefault = (r: any) =>
    DEFAULT_REPS.find(
      (d) =>
        (d.id && r?.id && d.id === r.id) ||
        (d.name && r?.name && d.name.trim() === r.name.trim())
    );

  return incomingReps.map((r: any) => {
    const incomingCode = String(r?.code ?? "").trim();
    if (!incomingCode || incomingCode === "0000") {
      const existing = lookupExisting(r);
      const existingCode = String(existing?.code ?? "").trim();
      if (existingCode && existingCode !== "0000") {
        return { ...r, code: existingCode };
      }
      const def = lookupDefault(r);
      if (def?.code && def.code !== "0000") {
        return { ...r, code: def.code };
      }
    }
    return r;
  });
}

function mapAppointmentRow(r: any) {
  return {
    id: r.id,
    contractId: r.contract_id || r.contractId || '',
    customerName: r.customer_name || r.customerName || '',
    customerPhone: r.customer_phone || r.customerPhone || '',
    customerAddress: r.customer_address || r.customerAddress || '',
    listId: r.list_id || r.listId || '',
    listName: r.list_name || r.listName || '',
    appointmentType: r.appointment_type || r.appointmentType || 'specific_date',
    recurringDay: r.recurring_day != null ? Number(r.recurring_day) : (r.recurringDay != null ? Number(r.recurringDay) : undefined),
    recurringDayName: r.recurring_day_name || r.recurringDayName || '',
    recurringDayOfMonth: r.recurring_day_of_month != null ? Number(r.recurring_day_of_month) : (r.recurringDayOfMonth != null ? Number(r.recurringDayOfMonth) : undefined),
    recurringMonthDayName: r.recurring_month_day_name || r.recurringMonthDayName || '',
    appointmentDate: r.appointment_date || r.appointmentDate || '',
    appointmentTime: r.appointment_time || r.appointmentTime || '',
    dueDate: r.due_date || r.dueDate || '',
    dueTime: r.due_time || r.dueTime || '',
    title: r.title || '',
    notes: r.notes || r.note || '',
    note: r.note || r.notes || '',
    status: r.status || 'pending',
    createdByName: r.created_by_name || r.createdByName || '',
    createdByRepName: r.created_by_rep_name || r.createdByRepName || '',
    createdByRepId: r.created_by_rep_id || r.createdByRepId || '',
    createdAt: r.created_at || r.createdAt || new Date().toISOString(),
  };
}

function mapCustomerRow(r: any) {
  return {
    id: r.id,
    name: r.name ?? '',
    phone: r.phone ?? '',
    address: r.address ?? '',
    listId: r.list_id ?? r.listId ?? null,
    listName: r.list_name ?? r.listName ?? null,
    notes: r.notes ?? '',
    status: r.status ?? 'active',
    latitude: r.latitude != null ? Number(r.latitude) : undefined,
    longitude: r.longitude != null ? Number(r.longitude) : undefined,
    locationAddress: r.location_address ?? r.locationAddress ?? '',
    locationUpdatedAt: r.location_updated_at ?? r.locationUpdatedAt ?? undefined,
    createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
  };
}

// Helper to adjust cash fund balance safely in both fileDb and PostgreSQL
async function adjustFundBalance(fundId: string, delta: number) {
  if (!fundId || delta === 0) return;
  try {
    // 1. fileDb update
    for (const key of ["cash_funds", "funds"]) {
      const funds = fileDb.get<any>(key) || [];
      const fund = funds.find((f: any) => f.id === fundId);
      if (fund) {
        const newBal = Math.max(0, (Number(fund.balance) || 0) + delta);
        fileDb.update(key, fundId, { ...fund, balance: newBal });
      }
    }
    // 2. PostgreSQL update
    await executePg(`UPDATE cash_funds SET balance = GREATEST(0, COALESCE(balance, 0) + $1) WHERE id = $2`, [delta, fundId]).catch(() => {});
  } catch (err) {
    console.warn("adjustFundBalance error:", fundId, delta, err);
  }
}

function compareEntitiesByOrderIndex(a: any, b: any): number {
  const oA = Number(a?.orderIndex ?? a?.order_index ?? 0);
  const oB = Number(b?.orderIndex ?? b?.order_index ?? 0);
  if (oA !== oB) return oA - oB;
  const timeA = String(a?.createdAt ?? a?.created_at ?? '');
  const timeB = String(b?.createdAt ?? b?.created_at ?? '');
  const tCmp = timeA.localeCompare(timeB);
  if (tCmp !== 0) return tCmp;
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
}

async function recalculateAllFundBalancesInPg(options?: { allowZeroWhenEmpty?: boolean }) {
  try {
    const allowZeroWhenEmpty = Boolean(options?.allowZeroWhenEmpty);
    const lists = fileDb.get<any>("customer_lists") || [];
    const funds = fileDb.get<any>("cash_funds") || fileDb.get<any>("funds") || [];
    const defaultFundId = funds.length > 0 ? funds[0].id : null;

    if (isPgConfigured()) {
      // 1. Resolve and link payments missing or with invalid fund_id in PostgreSQL
      await executePg(`
        UPDATE payments p
        SET fund_id = COALESCE(
          (
            SELECT cl.fund_id 
            FROM sales s 
            JOIN customer_lists cl ON (s.list_id = cl.id OR LOWER(TRIM(s.list_name)) = LOWER(TRIM(cl.name))) 
            WHERE (
                (TRIM(COALESCE(p.contract_id, '')) != '' AND TRIM(s.id) = TRIM(p.contract_id))
                OR (TRIM(COALESCE(p.contract_id, '')) = '' AND s.customer_name IS NOT NULL AND p.customer_name IS NOT NULL AND ${pgNormName('s.customer_name')} = ${pgNormName('p.customer_name')})
              )
              AND cl.fund_id IS NOT NULL AND cl.fund_id != ''
            LIMIT 1
          ),
          (
            SELECT cl.fund_id
            FROM sales s
            JOIN customer_lists cl ON (s.list_id = cl.id OR (s.list_name IS NOT NULL AND cl.name IS NOT NULL AND LOWER(TRIM(s.list_name)) = LOWER(TRIM(cl.name))))
            WHERE s.id = p.contract_id
              AND cl.fund_id IS NOT NULL AND cl.fund_id != ''
            LIMIT 1
          ),
          NULLIF(p.fund_id, ''),
          (
            SELECT id 
            FROM cash_funds 
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cash_funds.id)
            ORDER BY COALESCE(order_index, 0) ASC, created_at ASC 
            LIMIT 1
          )
        )
        WHERE (p.fund_id IS NULL OR p.fund_id = '' OR p.fund_id NOT IN (SELECT id FROM cash_funds WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cash_funds.id)))
          AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = p.id)
      `).catch(() => {});

      // 2. Clean up any orphan installment transactions whose payment was deleted
      await executePg(`
        DELETE FROM fund_transactions
        WHERE id LIKE 'ft_pay_%'
          AND SUBSTRING(id FROM 8) NOT IN (
            SELECT id FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
          )
      `).catch(() => {});

      // 3. Ensure all active payments have a corresponding fund_transactions record
      await executePg(`
        INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
        SELECT 
          'ft_pay_' || p.id,
          p.fund_id,
          'installment',
          ${pgPaymentAmtExpr('p')},
          'تسديد قسط زبون: ' || COALESCE(p.customer_name, ''),
          COALESCE(p.rep_name, ''),
          COALESCE(p.created_at, NOW()::text)
        FROM payments p
        WHERE ${pgActivePaymentsWhere('p')}
          AND p.fund_id IS NOT NULL 
          AND TRIM(p.fund_id) != ''
        ON CONFLICT (id) DO UPDATE 
        SET amount = EXCLUDED.amount, 
            fund_id = EXCLUDED.fund_id,
            note = EXCLUDED.note,
            rep_name = EXCLUDED.rep_name
      `).catch(() => {});

      // 3.5 Clean duplicate or orphan employee debt transactions in fund_transactions
      await executePg(`
        DELETE FROM fund_transactions
        WHERE id LIKE 'ft_emp_tx_%'
           OR (
             id LIKE 'ft_emp_%' 
             AND SUBSTRING(id FROM 8) NOT IN (
               SELECT id FROM employee_transactions
               WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = employee_transactions.id)
             )
           )
      `).catch(() => {});

      // Ensure all active employee transactions have a corresponding fund_transactions record
      await executePg(`
        INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
        SELECT 
          'ft_emp_' || et.id,
          et.fund_id,
          CASE WHEN et.type IN ('loan', 'debt', 'سلفة', 'دين') THEN 'employee_loan' ELSE 'employee_repay' END,
          COALESCE(et.amount, 0),
          CASE WHEN et.type IN ('loan', 'debt', 'سلفة', 'دين') 
            THEN 'دين / سلفة للموظف (' || COALESCE(e.name, et.rep_name, 'الموظف') || ')' || CASE WHEN et.notes IS NOT NULL AND et.notes != '' THEN ' - ' || et.notes ELSE '' END
            ELSE 'راجع دين / تسديد من الموظف (' || COALESCE(e.name, et.rep_name, 'الموظف') || ')' || CASE WHEN et.notes IS NOT NULL AND et.notes != '' THEN ' - ' || et.notes ELSE '' END
          END,
          COALESCE(et.rep_name, 'الإدارة'),
          COALESCE(et.created_at, NOW()::text)
        FROM employee_transactions et
        LEFT JOIN employees e ON e.id = et.employee_id
        WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = et.id)
          AND COALESCE(et.amount, 0) > 0
          AND et.fund_id IS NOT NULL 
          AND et.fund_id != ''
        ON CONFLICT (id) DO UPDATE 
        SET amount = EXCLUDED.amount, 
            fund_id = EXCLUDED.fund_id,
            type = EXCLUDED.type,
            note = EXCLUDED.note,
            rep_name = EXCLUDED.rep_name
      `).catch(() => {});

      // 4. Compute accurate fund balances in ONE set-based query (never zero out on query error or empty initial seed)
      await executePg(`
        WITH calc AS (
          SELECT
            cf.id AS fund_id,
            COUNT(ft.id)::int AS tx_count,
            COALESCE(SUM(
              CASE
                WHEN ft.type IN ('deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial') AND ft.fund_id = cf.id THEN COALESCE(ft.amount, 0)
                WHEN ft.type = 'transfer' AND ft.target_fund_id = cf.id THEN COALESCE(ft.amount, 0)
                WHEN ft.type IN ('withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan') AND ft.fund_id = cf.id THEN -COALESCE(ft.amount, 0)
                ELSE 0
              END
            ), 0) AS total
          FROM cash_funds cf
          LEFT JOIN fund_transactions ft
            ON (ft.fund_id = cf.id OR ft.target_fund_id = cf.id)
           AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = ft.id)
          WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cf.id)
          GROUP BY cf.id
        )
        UPDATE cash_funds cf
        SET balance = CASE
          WHEN c.tx_count > 0 OR $1::boolean THEN GREATEST(0, c.total)
          ELSE cf.balance
        END
        FROM calc c
        WHERE cf.id = c.fund_id
      `, [allowZeroWhenEmpty]).catch(() => {});
    }

    // Also update fileDb funds & transactions
    const filePayments = fileDb.get<any>("payments") || [];
    const fileFundTxs = fileDb.get<any>("fund_transactions") || [];
    const fileEmpTxs = fileDb.get<any>("employee_transactions") || [];
    const activePaymentIds = new Set(filePayments.filter((p: any) => Number(p.amountPaid ?? p.amount) > 0).map((p: any) => String(p.id)));
    const activeEmpTxIds = new Set(fileEmpTxs.map((t: any) => String(t.id)));

    // Clean orphan installment & duplicate employee debt transactions
    let updatedTxs = fileFundTxs.filter((tx: any) => {
      if (tx && tx.id && String(tx.id).startsWith("ft_pay_")) {
        const pId = String(tx.id).replace("ft_pay_", "");
        return activePaymentIds.has(pId);
      }
      if (tx && tx.id && String(tx.id).startsWith("ft_emp_tx_")) {
        return false;
      }
      if (tx && tx.id && String(tx.id).startsWith("ft_emp_")) {
        const empTxId = String(tx.id).replace("ft_emp_", "");
        return activeEmpTxIds.has(empTxId);
      }
      return true;
    });
    let txsChanged = updatedTxs.length !== fileFundTxs.length;

    let paymentsChanged = false;
    for (const p of filePayments) {
      if (!p || (Number(p.amountPaid ?? p.amount) <= 0)) continue;
      const ftId = `ft_pay_${p.id}`;
      let pFundId = await resolveFundIdForPayment(p.fundId || p.fund_id, p.contractId || p.sale_id, p.customerName || p.customer_name);
      if (!pFundId) pFundId = defaultFundId;
      if (pFundId && (p.fundId !== pFundId || p.fund_id !== pFundId)) {
        p.fundId = pFundId;
        p.fund_id = pFundId;
        paymentsChanged = true;
      }
      if (pFundId) {
        const existingTxIdx = updatedTxs.findIndex((tx: any) => tx.id === ftId);
        const amount = Number(p.amountPaid ?? p.amount) || 0;
        const txObj = {
          id: ftId,
          fundId: pFundId,
          type: 'installment',
          amount,
          note: `تسديد قسط زبون: ${p.customerName || ''}`,
          repName: p.repName || '',
          createdAt: p.createdAt || p.paymentDate || new Date().toISOString()
        };
        if (existingTxIdx >= 0) {
          if (updatedTxs[existingTxIdx].amount !== amount || updatedTxs[existingTxIdx].fundId !== pFundId) {
            updatedTxs[existingTxIdx] = { ...updatedTxs[existingTxIdx], ...txObj };
            txsChanged = true;
          }
        } else {
          updatedTxs.push(txObj);
          txsChanged = true;
        }
      }
    }

    // Ensure 1:1 synchronization for active employee debt transactions
    for (const et of fileEmpTxs) {
      if (!et || Number(et.amount) <= 0 || !et.fundId) continue;
      const ftId = `ft_emp_${et.id}`;
      const isLoan = et.type === 'loan' || et.type === 'debt' || et.type === 'سلفة' || et.type === 'دين';
      const existingTxIdx = updatedTxs.findIndex((tx: any) => tx.id === ftId);
      const amount = Number(et.amount) || 0;
      const empName = et.employeeName || et.repName || 'الموظف';
      const ftObj = {
        id: ftId,
        fundId: et.fundId,
        type: isLoan ? 'employee_loan' : 'employee_repay',
        amount,
        note: isLoan
          ? `دين / سلفة للموظف (${empName})${et.notes ? ` - ${et.notes}` : ''}`
          : `راجع دين / تسديد من الموظف (${empName})${et.notes ? ` - ${et.notes}` : ''}`,
        repName: et.repName || 'الإدارة',
        createdAt: et.createdAt || new Date().toISOString()
      };
      if (existingTxIdx >= 0) {
        if (updatedTxs[existingTxIdx].amount !== amount || updatedTxs[existingTxIdx].fundId !== et.fundId) {
          updatedTxs[existingTxIdx] = { ...updatedTxs[existingTxIdx], ...ftObj };
          txsChanged = true;
        }
      } else {
        updatedTxs.push(ftObj);
        txsChanged = true;
      }
    }

    if (paymentsChanged) {
      fileDb.setAll("payments", filePayments);
    }
    if (txsChanged) {
      fileDb.setAll("fund_transactions", updatedTxs);
    }

    // Recalculate fileDb funds balances safely (preserve existing non-zero balances if no transactions exist yet)
    if (updatedTxs.length > 0 || allowZeroWhenEmpty) {
      for (const key of ["cash_funds", "funds"]) {
        const curFunds = fileDb.get<any>(key) || [];
        const updatedCurFunds = curFunds.map((fund: any) => {
          const fundTxs = updatedTxs.filter((tx: any) => tx.fundId === fund.id || tx.targetFundId === fund.id);
          if (fundTxs.length === 0 && !allowZeroWhenEmpty && Number(fund.balance || 0) > 0) {
            return fund;
          }
          const total = fundTxs.reduce((sum: number, tx: any) => {
            const amt = Number(tx.amount) || 0;
            if (tx.fundId === fund.id) {
              if (
                tx.type === 'deposit' ||
                tx.type === 'installment' ||
                tx.type === 'transfer_in' ||
                tx.type === 'employee_repay' ||
                tx.type === 'manual_adjustment' ||
                tx.type === 'initial'
              ) {
                return sum + amt;
              } else if (tx.type === 'withdraw' || tx.type === 'transfer_out' || tx.type === 'transfer' || tx.type === 'expense' || tx.type === 'employee_loan') {
                return sum - amt;
              }
            } else if (tx.targetFundId === fund.id && tx.type === 'transfer') {
              return sum + amt;
            }
            return sum;
          }, 0);
          return { ...fund, balance: Math.max(0, total) };
        });
        fileDb.setAll(key, updatedCurFunds);
      }
    }
  } catch (err) {
    console.warn("recalculateAllFundBalancesInPg error:", err);
  }
}

// Fast targeted fund balance recalculation for only the affected fund IDs (1 SQL query + FileDB update)
async function recalculateFundBalancesForIds(fundIds: string[], options?: { allowZeroWhenEmpty?: boolean }) {
  try {
    const uniqueIds = Array.from(new Set((fundIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return;
    const allowZeroWhenEmpty = Boolean(options?.allowZeroWhenEmpty);

    if (isPgConfigured()) {
      const updatedRows = await executePg(
        `WITH calc AS (
           SELECT
             cf.id AS fund_id,
             COUNT(ft.id)::int AS tx_count,
             COALESCE(SUM(
               CASE
                 WHEN ft.type IN ('deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial') AND ft.fund_id = cf.id THEN COALESCE(ft.amount, 0)
                 WHEN ft.type = 'transfer' AND ft.target_fund_id = cf.id THEN COALESCE(ft.amount, 0)
                 WHEN ft.type IN ('withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan') AND ft.fund_id = cf.id THEN -COALESCE(ft.amount, 0)
                 ELSE 0
               END
             ), 0) AS total
           FROM cash_funds cf
           LEFT JOIN fund_transactions ft
             ON (ft.fund_id = cf.id OR ft.target_fund_id = cf.id)
            AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = ft.id)
           WHERE cf.id = ANY($1)
             AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cf.id)
           GROUP BY cf.id
         )
         UPDATE cash_funds cf
         SET balance = CASE
           WHEN c.tx_count > 0 OR $2::boolean THEN GREATEST(0, c.total)
           ELSE cf.balance
         END
         FROM calc c
         WHERE cf.id = c.fund_id
         RETURNING cf.id, cf.balance`,
        [uniqueIds, allowZeroWhenEmpty]
      ).catch(() => null);

      if (Array.isArray(updatedRows) && updatedRows.length > 0) {
        const balanceById = new Map<string, number>();
        for (const r of updatedRows) {
          if (r?.id) balanceById.set(String(r.id), Math.max(0, Number(r.balance) || 0));
        }
        for (const key of ["cash_funds", "funds"]) {
          const curFunds = fileDb.get<any>(key) || [];
          let changed = false;
          const nextFunds = curFunds.map((f: any) => {
            const b = f?.id ? balanceById.get(String(f.id)) : undefined;
            if (b !== undefined && Number(f.balance) !== b) {
              changed = true;
              return { ...f, balance: b };
            }
            return f;
          });
          if (changed) fileDb.setAll(key, nextFunds);
        }
        return;
      }
    }

    // FileDB fallback for affected funds only
    const targetSet = new Set(uniqueIds);
    const updatedTxs = fileDb.get<any>("fund_transactions") || [];
    for (const key of ["cash_funds", "funds"]) {
      const curFunds = fileDb.get<any>(key) || [];
      let changed = false;
      const nextFunds = curFunds.map((fund: any) => {
        if (!fund?.id || !targetSet.has(String(fund.id))) return fund;
        const fundTxs = updatedTxs.filter((tx: any) => tx.fundId === fund.id || tx.targetFundId === fund.id);
        if (fundTxs.length === 0 && !allowZeroWhenEmpty && Number(fund.balance || 0) > 0) {
          return fund;
        }
        const total = fundTxs.reduce((sum: number, tx: any) => {
          const amt = Number(tx.amount) || 0;
          if (tx.fundId === fund.id) {
            if (
              tx.type === 'deposit' ||
              tx.type === 'installment' ||
              tx.type === 'transfer_in' ||
              tx.type === 'employee_repay' ||
              tx.type === 'manual_adjustment' ||
              tx.type === 'initial'
            ) {
              return sum + amt;
            } else if (tx.type === 'withdraw' || tx.type === 'transfer_out' || tx.type === 'transfer' || tx.type === 'expense' || tx.type === 'employee_loan') {
              return sum - amt;
            }
          } else if (tx.targetFundId === fund.id && tx.type === 'transfer') {
            return sum + amt;
          }
          return sum;
        }, 0);
        const nextBalance = Math.max(0, total);
        if (Number(fund.balance) !== nextBalance) {
          changed = true;
          return { ...fund, balance: nextBalance };
        }
        return fund;
      });
      if (changed) fileDb.setAll(key, nextFunds);
    }
  } catch (err) {
    console.warn("recalculateFundBalancesForIds error:", err);
  }
}

// Helper to resolve the correct fund ID for a payment (resolving via customer list if needed)
async function resolveFundIdForPayment(fundId?: string | null, contractId?: string | null, customerName?: string | null): Promise<string | null> {
  try {
    const lists = fileDb.get<any>("customer_lists") || [];
    const funds = fileDb.get<any>("cash_funds") || fileDb.get<any>("funds") || [];

    // 1. If fundId is provided, check if it's already a valid cash fund
    if (fundId) {
      if (funds.some((f: any) => f.id === fundId)) return fundId;

      // Check if fundId was mistakenly passed as a listId
      const listMatch = lists.find((l: any) => l.id === fundId || (l.name && normalizeEntityName(l.name) === normalizeEntityName(fundId)));
      if (listMatch?.fundId || listMatch?.fund_id) {
        return listMatch.fundId || listMatch.fund_id;
      }

      if (isPgConfigured()) {
        const pgFund = await executePg("SELECT id FROM cash_funds WHERE id = $1 LIMIT 1", [fundId]).catch(() => []);
        if (pgFund && pgFund.length > 0) return pgFund[0].id;

        const pgList = await executePg("SELECT fund_id FROM customer_lists WHERE id = $1 OR name = $1 LIMIT 1", [fundId]).catch(() => []);
        if (pgList && pgList.length > 0 && pgList[0].fund_id) return pgList[0].fund_id;
      }
    }

    // 2. If contractId is provided, look up via contract's list
    if (contractId) {
      const contracts = fileDb.get<any>("contracts") || [];
      const contract = contracts.find((c: any) => c.id === contractId);
      const listId = contract?.listId || contract?.list_id;
      if (listId) {
        const l = lists.find((item: any) => item.id === listId || (item.name && normalizeEntityName(item.name) === normalizeEntityName(listId)));
        if (l?.fundId || l?.fund_id) return l.fundId || l.fund_id;
      }

      // Check PostgreSQL
      if (isPgConfigured()) {
        const rows = await executePg(`
          SELECT cl.fund_id 
          FROM sales s 
          JOIN customer_lists cl ON (s.list_id = cl.id OR s.list_name = cl.name) 
          WHERE s.id = $1 
          LIMIT 1
        `, [contractId]).catch(() => []);
        if (rows && rows.length > 0 && rows[0].fund_id) {
          return rows[0].fund_id;
        }
      }
    }

    // 3. If customerName is provided, look up via customer's contract
    if (customerName) {
      const contracts = fileDb.get<any>("contracts") || [];
      const contract = contracts.find((c: any) => c.customerName && normalizeEntityName(c.customerName) === normalizeEntityName(customerName));
      const listId = contract?.listId || contract?.list_id;
      if (listId) {
        const l = lists.find((item: any) => item.id === listId || (item.name && normalizeEntityName(item.name) === normalizeEntityName(listId)));
        if (l?.fundId || l?.fund_id) return l.fundId || l.fund_id;
      }

      if (isPgConfigured()) {
        const rows = await executePg(`
          SELECT cl.fund_id 
          FROM sales s 
          JOIN customer_lists cl ON (s.list_id = cl.id OR s.list_name = cl.name) 
          WHERE LOWER(TRIM(REGEXP_REPLACE(s.customer_name, '\\s+', ' ', 'g'))) = LOWER(TRIM(REGEXP_REPLACE($1, '\\s+', ' ', 'g')))
          LIMIT 1
        `, [customerName]).catch(() => []);
        if (rows && rows.length > 0 && rows[0].fund_id) {
          return rows[0].fund_id;
        }
      }
    }

    // 4. Fallback to first active cash fund so payment is never lost
    if (funds.length > 0) {
      return funds[0].id;
    }
    if (isPgConfigured()) {
      const pgFunds = await executePg(`
        SELECT id FROM cash_funds 
        WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cash_funds.id)
        ORDER BY COALESCE(order_index, 0) ASC, created_at ASC 
        LIMIT 1
      `).catch(() => []);
      if (pgFunds && pgFunds.length > 0) {
        return pgFunds[0].id;
      }
    }
  } catch (err) {
    console.warn("resolveFundIdForPayment error:", err);
  }
  return null;
}

// Concurrency lock map for payment adjustments to prevent race conditions
const paymentAdjustmentMutex = new Map<string, Promise<void>>();

// Helper to record or reverse fund balance adjustment and transaction history for payments (100% Idempotent)
async function recordPaymentFundAdjustment(
  paymentId: string,
  fundId: string,
  amount: number,
  customerName: string,
  repName: string,
  paymentDate: string,
  isReversal = false,
  skipBalanceRecalc = false
) {
  if (!fundId || amount === 0) return;
  const ftId = `ft_pay_${paymentId}`;

  // 1. Concurrency control: wait if another operation for this payment is currently in-flight
  while (paymentAdjustmentMutex.has(ftId)) {
    await paymentAdjustmentMutex.get(ftId)?.catch(() => {});
  }

  let resolveLock: () => void = () => {};
  const lockPromise = new Promise<void>((resolve) => {
    resolveLock = resolve;
  });
  paymentAdjustmentMutex.set(ftId, lockPromise);

  try {
    if (isReversal) {
      if (isPgConfigured()) {
        await executePg("DELETE FROM fund_transactions WHERE id = $1", [ftId]).catch(() => {});
      }
      fileDb.delete("fund_transactions", ftId);
    } else {
      if (!fundId || amount <= 0) return;
      const note = `تسديد قسط زبون: ${customerName || ''}`;
      const createdAt = paymentDate ? new Date(paymentDate).toISOString() : new Date().toISOString();

      if (isPgConfigured()) {
        await executePg(`
          INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
          VALUES ($1, $2, 'installment', $3, $4, $5, $6)
          ON CONFLICT (id) DO UPDATE 
          SET amount = EXCLUDED.amount, 
              fund_id = EXCLUDED.fund_id,
              note = EXCLUDED.note,
              rep_name = EXCLUDED.rep_name,
              created_at = EXCLUDED.created_at
        `, [ftId, fundId, amount, note, repName || '', createdAt]).catch(() => {});
      }

      fileDb.upsert("fund_transactions", {
        id: ftId,
        fundId,
        type: 'installment',
        amount,
        note,
        repName: repName || '',
        createdAt
      });
    }

    // Targeted balance update for just the affected fund (instantaneous instead of whole-DB sweep)
    if (!skipBalanceRecalc) {
      await recalculateFundBalancesForIds([fundId]);
    }
  } finally {
    paymentAdjustmentMutex.delete(ftId);
    resolveLock();
  }
}

function mapFundRow(r: any) {
  return {
    id: r.id,
    name: r.name ?? '',
    balance: Number(r.balance) || 0,
    description: r.description ?? '',
    orderIndex: Number(r.order_index ?? r.orderIndex ?? 0),
    createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString()
  };
}

function mapCustomerListRow(r: any) {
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

function mapFundTxRow(r: any) {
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

function mapEmployeeRow(r: any) {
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

function mapEmpTxRow(r: any) {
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

function mapConflictRow(r: any) {
  return {
    id: r.id,
    contractId: r.contract_id ?? r.contractId ?? '',
    customerName: r.customer_name ?? r.customerName ?? '',
    attemptedAmount: Number(r.attempted_amount ?? r.attemptedAmount) || 0,
    actualRemainingBalance: Number(r.actual_remaining_balance ?? r.actualRemainingBalance) || 0,
    excessAmount: Number(r.excess_amount ?? r.excessAmount) || 0,
    acceptedAmount: r.accepted_amount !== undefined && r.accepted_amount !== null
      ? Number(r.accepted_amount)
      : (r.acceptedAmount !== undefined && r.acceptedAmount !== null ? Number(r.acceptedAmount) : undefined),
    repName: r.rep_name ?? r.repName ?? '',
    note: r.note ?? '',
    paymentDate: r.payment_date ?? r.paymentDate ?? '',
    createdAt: r.created_at ?? r.createdAt ?? new Date().toISOString(),
    status: r.status ?? 'pending_review',
    resolvedBy: r.resolved_by ?? r.resolvedBy ?? undefined,
    resolvedAt: r.resolved_at ?? r.resolvedAt ?? undefined,
    resolutionNote: r.resolution_note ?? r.resolutionNote ?? undefined,
    listId: r.list_id ?? r.listId ?? undefined,
    listName: r.list_name ?? r.listName ?? undefined,
  };
}

// ==========================================
// Web Push Notifications System (Closed App / Background)
// ==========================================
let vapidKeys = {
  publicKey: process.env.VAPID_PUBLIC_KEY || '',
  privateKey: process.env.VAPID_PRIVATE_KEY || '',
};

const VAPID_KEY_FILE = path.join(process.cwd(), 'data', 'vapid_keys.json');
const PUSH_SUBS_FILE = path.join(process.cwd(), 'data', 'push_subscriptions.json');

async function initVapidKeys() {
  try {
    if (!vapidKeys.publicKey || !vapidKeys.privateKey) {
      if (fs.existsSync(VAPID_KEY_FILE)) {
        try {
          const content = JSON.parse(fs.readFileSync(VAPID_KEY_FILE, 'utf8'));
          if (content.publicKey && content.privateKey) {
            vapidKeys = content;
          }
        } catch (e) {}
      }
    }
    if (!vapidKeys.publicKey || !vapidKeys.privateKey) {
      if (isPgConfigured()) {
        try {
          await executePg("CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
          const rows = await executePg("SELECT value FROM system_settings WHERE key = 'vapid_keys'");
          if (rows.length > 0 && rows[0].value) {
            const parsed = JSON.parse(rows[0].value);
            if (parsed.publicKey && parsed.privateKey) {
              vapidKeys = parsed;
            }
          }
        } catch (e) {}
      }
    }
    if (!vapidKeys.publicKey || !vapidKeys.privateKey) {
      const generated = webpush.generateVAPIDKeys();
      vapidKeys = generated;
      try {
        if (!fs.existsSync(path.dirname(VAPID_KEY_FILE))) {
          fs.mkdirSync(path.dirname(VAPID_KEY_FILE), { recursive: true });
        }
        fs.writeFileSync(VAPID_KEY_FILE, JSON.stringify(vapidKeys, null, 2));
      } catch (e) {}
      if (isPgConfigured()) {
        try {
          await executePg(
            `INSERT INTO system_settings (key, value) VALUES ('vapid_keys', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [JSON.stringify(vapidKeys)]
          );
        } catch (e) {}
      }
    }
    if (vapidKeys.publicKey && vapidKeys.privateKey) {
      webpush.setVapidDetails('mailto:support@alkarrar.com', vapidKeys.publicKey, vapidKeys.privateKey);
      console.log('[WebPush] VAPID initialized. Public key length:', vapidKeys.publicKey.length);
    }
  } catch (err) {
    console.warn('[WebPush] VAPID initialization notice:', err);
  }
}

interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  subscription: any;
  repId?: string;
  repName?: string;
  role?: string;
  allowedListIds?: string[];
  updatedAt: number;
}

let pushSubsCache: Map<string, PushSubscriptionRecord> = new Map();

function loadPushSubsFromFile(): Map<string, PushSubscriptionRecord> {
  const map = new Map<string, PushSubscriptionRecord>();
  try {
    if (fs.existsSync(PUSH_SUBS_FILE)) {
      const arr = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8'));
      if (Array.isArray(arr)) {
        arr.forEach((item) => {
          if (item && item.endpoint) map.set(item.endpoint, item);
        });
      }
    }
  } catch (e) {}
  return map;
}

function savePushSubsToFile(map: Map<string, PushSubscriptionRecord>) {
  try {
    if (!fs.existsSync(path.dirname(PUSH_SUBS_FILE))) {
      fs.mkdirSync(path.dirname(PUSH_SUBS_FILE), { recursive: true });
    }
    fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(Array.from(map.values()), null, 2));
  } catch (e) {}
}

async function initPushSubscriptionsTable() {
  pushSubsCache = loadPushSubsFromFile();
  if (isPgConfigured()) {
    try {
      await executePg(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          endpoint TEXT PRIMARY KEY,
          subscription_json TEXT NOT NULL,
          rep_id TEXT,
          rep_name TEXT,
          role TEXT,
          allowed_list_ids TEXT,
          updated_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);
      const rows = await executePg("SELECT * FROM push_subscriptions");
      if (Array.isArray(rows)) {
        rows.forEach((r: any) => {
          try {
            const subJson = JSON.parse(r.subscription_json);
            let allowed: string[] = [];
            try { allowed = r.allowed_list_ids ? JSON.parse(r.allowed_list_ids) : []; } catch (e) {
              allowed = r.allowed_list_ids ? String(r.allowed_list_ids).split(',') : [];
            }
            pushSubsCache.set(r.endpoint, {
              id: r.endpoint,
              endpoint: r.endpoint,
              subscription: subJson,
              repId: r.rep_id,
              repName: r.rep_name,
              role: r.role,
              allowedListIds: allowed,
              updatedAt: new Date(r.updated_at || Date.now()).getTime(),
            });
          } catch (e) {}
        });
        savePushSubsToFile(pushSubsCache);
      }
    } catch (e) {
      console.warn('[WebPush] PostgreSQL subscriptions table notice:', e);
    }
  }
}

async function savePushSubscription(record: PushSubscriptionRecord) {
  pushSubsCache.set(record.endpoint, record);
  savePushSubsToFile(pushSubsCache);
  if (isPgConfigured()) {
    try {
      await executePg(
        `INSERT INTO push_subscriptions (endpoint, subscription_json, rep_id, rep_name, role, allowed_list_ids, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (endpoint) DO UPDATE SET 
           subscription_json = EXCLUDED.subscription_json,
           rep_id = EXCLUDED.rep_id,
           rep_name = EXCLUDED.rep_name,
           role = EXCLUDED.role,
           allowed_list_ids = EXCLUDED.allowed_list_ids,
           updated_at = NOW()`,
        [
          record.endpoint,
          JSON.stringify(record.subscription),
          record.repId || null,
          record.repName || null,
          record.role || null,
          JSON.stringify(record.allowedListIds || []),
        ]
      ).catch(() => {});
    } catch (e) {}
  }
}

async function removePushSubscription(endpoint: string) {
  pushSubsCache.delete(endpoint);
  savePushSubsToFile(pushSubsCache);
  if (isPgConfigured()) {
    try {
      await executePg("DELETE FROM push_subscriptions WHERE endpoint = $1", [endpoint]).catch(() => {});
    } catch (e) {}
  }
}

async function resolvePushListId(
  contractId?: string | null,
  customerName?: string | null,
  explicitListId?: string | null,
  explicitListName?: string | null
): Promise<string | null> {
  if (explicitListId && String(explicitListId).trim()) {
    return String(explicitListId).trim();
  }
  const lists = fileDb.get<any>("customer_lists") || [];
  if (explicitListName && String(explicitListName).trim()) {
    const normLName = String(explicitListName).trim().toLowerCase();
    const matchedL = lists.find((l: any) => l?.name && String(l.name).trim().toLowerCase() === normLName);
    if (matchedL?.id) return String(matchedL.id).trim();
  }
  const allContracts = fileDb.get<any>("contracts") || [];
  const normCust = (customerName || '').trim().toLowerCase();
  const matchedC = allContracts.find((c: any) =>
    (contractId && c?.id === contractId) ||
    (normCust && c?.customerName && String(c.customerName).trim().toLowerCase() === normCust)
  );
  if (matchedC) {
    const cListId = matchedC.listId || matchedC.list_id;
    if (cListId) return String(cListId).trim();
    const cListName = (matchedC.listName || matchedC.list_name || '').trim().toLowerCase();
    if (cListName) {
      const matchedL = lists.find((l: any) => l?.name && String(l.name).trim().toLowerCase() === cListName);
      if (matchedL?.id) return String(matchedL.id).trim();
    }
  }
  if (isPgConfigured()) {
    try {
      if (contractId) {
        const rows = await executePg("SELECT list_id, list_name FROM sales WHERE id = $1 LIMIT 1", [contractId]).catch(() => []);
        if (rows && rows.length > 0) {
          if (rows[0].list_id) return String(rows[0].list_id).trim();
          if (rows[0].list_name) {
            const matchedL = lists.find((l: any) => l?.name && String(l.name).trim().toLowerCase() === String(rows[0].list_name).trim().toLowerCase());
            if (matchedL?.id) return String(matchedL.id).trim();
          }
        }
      }
      if (normCust) {
        const rows = await executePg("SELECT list_id FROM sales WHERE TRIM(LOWER(customer_name)) = $1 AND list_id IS NOT NULL LIMIT 1", [normCust]).catch(() => []);
        if (rows && rows.length > 0 && rows[0].list_id) {
          return String(rows[0].list_id).trim();
        }
      }
    } catch (e) {}
  }
  return null;
}

export async function broadcastPushNotification(options: {
  title: string;
  body: string;
  tag?: string;
  type: 'sale' | 'payment' | 'appointment' | 'conflict' | 'debt' | 'repay';
  listId?: string | null;
  targetRepId?: string | null;
  targetRepName?: string | null;
  broadcastAll?: boolean;
  data?: any;
}) {
  const { title, body, tag, type, listId, targetRepId, targetRepName, broadcastAll, data } = options;
  if (type === 'payment') return;
  if (!vapidKeys.publicKey || !vapidKeys.privateKey) return;
  const subs = Array.from(pushSubsCache.values());
  if (subs.length === 0) return;

  const liveReps = fileDb.get<any>("reps") || [];
  const liveEmployees = fileDb.get<any>("employees") || [];

  const payloadString = JSON.stringify({
    title,
    body,
    tag: tag || `push_${Date.now()}`,
    icon: '/pwa-192x192.png',
    badge: '/favicon.png',
    data: {
      ...(data || {}),
      type,
      listId: listId || null,
      targetRepId: targetRepId || null,
      targetRepName: targetRepName || null,
    },
  });

  const parseAllowed = (raw: any): string[] => {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.map((x: any) => String(x || '').trim()).filter(Boolean);
    if (typeof raw === 'string') {
      const tr = raw.trim();
      if (!tr) return [];
      if (tr.startsWith('[')) {
        try {
          const parsed = JSON.parse(tr);
          if (Array.isArray(parsed)) return parsed.map((x: any) => String(x || '').trim()).filter(Boolean);
        } catch {}
      }
      return tr.split(',').map((x: string) => x.trim()).filter(Boolean);
    }
    return [];
  };

  const normArName = (s: string | undefined | null) =>
    String(s || '').trim().toLowerCase().replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');

  // Resolve linked employee record for debt/repay owner matching
  const matchedTargetEmp = (type === 'debt' || type === 'repay')
    ? liveEmployees.find((e: any) =>
        e && (
          (targetRepId && (e.id === targetRepId || e.repId === targetRepId)) ||
          (targetRepName && e.name && normArName(e.name) === normArName(targetRepName))
        )
      )
    : null;
  const resolvedOwnerRepId = matchedTargetEmp?.repId || targetRepId || '';
  const resolvedOwnerName = matchedTargetEmp?.name || targetRepName || '';

  const promises = subs.map(async (sub) => {
    if (!sub.role && !sub.repId && !sub.repName) return;

    // Resolve live role & allowedListIds from reps store if available
    const normRep = (s: string | undefined | null) => String(s || '').trim().toLowerCase();
    const matchedLiveRep = liveReps.find(
      (r: any) => r && ((sub.repId && r.id === sub.repId) || (sub.repName && r.name && normRep(r.name) === normRep(sub.repName)))
    );
    const effectiveRole = matchedLiveRep?.role || sub.role;
    const rawAllowed = matchedLiveRep?.allowedListIds ?? matchedLiveRep?.allowed_list_ids ?? sub.allowedListIds;
    const allowedArr: string[] = parseAllowed(rawAllowed);

    const isAdmin = effectiveRole === 'admin' || sub.repId === 'rep-1' || Boolean(sub.repName && sub.repName.includes('ضياء'));
    const isSupervisor = effectiveRole === 'supervisor';
    const hasAllLists = isAdmin || allowedArr.includes('all') || (isSupervisor && allowedArr.length === 0);
    const hasListAccess = Boolean(hasAllLists || (listId && allowedArr.includes(String(listId).trim())));

    if (!broadcastAll) {
      // 1. Sales & Appointments: Anyone who has access to the customer list
      if (type === 'sale' || type === 'appointment') {
        if (!hasListAccess) return;
      }
      // 2. Payment Conflicts: Admin/unrestricted supervisor, or assigned rep, or anyone with access to the list
      else if (type === 'conflict') {
        const isAssigned = Boolean(targetRepName && sub.repName && normRep(targetRepName) === normRep(sub.repName));
        if (!isAssigned && !hasListAccess) return;
      }
      // 3. Debts and Return of Debt: STRICTLY only the representative/employee who owns the account
      else if (type === 'debt' || type === 'repay') {
        const normTarget = normArName(resolvedOwnerName);
        const normSub = normArName(sub.repName);
        const subId = String(sub.repId || '').trim();
        const tId = String(resolvedOwnerRepId || '').trim();
        const rawEmpId = String(targetRepId || '').trim();
        const isOwner = Boolean(
          (normTarget && normSub && normTarget === normSub) ||
          (subId && tId && (
            tId === subId ||
            tId === `rep-emp-${subId}` ||
            tId === `rep_${subId}` ||
            subId === `rep-emp-${tId}` ||
            subId === `rep_${tId}`
          )) ||
          (subId && rawEmpId && (
            rawEmpId === subId ||
            rawEmpId === `rep-emp-${subId}` ||
            rawEmpId === `rep_${subId}`
          ))
        );
        if (!isOwner) return;
      }
    }

    try {
      await webpush.sendNotification(sub.subscription, payloadString, {
        TTL: 86400,
        urgency: 'high',
      });
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 410) {
        await removePushSubscription(sub.endpoint);
      }
    }
  });

  await Promise.allSettled(promises);
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Seed fileDb from initial_snapshot.json if contracts are missing, empty, or only demo contracts
  try {
    const existingContracts = fileDb.get("contracts") || [];
    const isOnlyDemoOrEmpty =
      existingContracts.length <= 1 ||
      (existingContracts.length <= 2 &&
        existingContracts.every((c: any) => c?.id === "contract-1" || c?.id === "contract-2"));
    if (isOnlyDemoOrEmpty) {
      const snapPath = path.join(process.cwd(), "public", "initial_snapshot.json");
      if (fs.existsSync(snapPath)) {
        const snapData = JSON.parse(fs.readFileSync(snapPath, "utf-8"));
        if (snapData) {
          if (Array.isArray(snapData.contracts) && snapData.contracts.length > 0) {
            fileDb.setAll("contracts", snapData.contracts);
            console.log(`[FileDB Seed] Seeded ${snapData.contracts.length} contracts from initial_snapshot.json`);

            const custMap = new Map();
            snapData.contracts.forEach((c: any) => {
              const name = c.customerName || c.customer_name;
              if (name) {
                const id = c.customerId || c.customer_id || `cust-${Buffer.from(name).toString("base64").replace(/=/g, "")}`;
                if (!custMap.has(id)) {
                  custMap.set(id, {
                    id,
                    name,
                    phone: c.customerPhone || c.customer_phone || "",
                    address: c.customerAddress || c.customer_address || "",
                    listId: c.listId || c.list_id || "",
                    listName: c.listName || c.list_name || "",
                    status: "active",
                    totalPurchases: Number(c.totalPrice || c.total_price) || 0,
                    totalPaid: Number(c.totalPaid || c.total_paid) || 0,
                    remainingBalance: Number(c.remainingBalance || c.remaining_balance) || 0,
                  });
                }
              }
            });
            const seededCustomers = Array.from(custMap.values());
            fileDb.setAll("customers", seededCustomers);
            console.log(`[FileDB Seed] Seeded ${seededCustomers.length} customers from contracts snapshot`);
          }
          if (Array.isArray(snapData.payments) && snapData.payments.length > 0 && (fileDb.get("payments") || []).length === 0) {
            fileDb.setAll("payments", snapData.payments);
          }
          if (Array.isArray(snapData.appointments) && snapData.appointments.length > 0) {
            fileDb.setAll("appointments", snapData.appointments);
          }
          if (Array.isArray(snapData.customerLists) && snapData.customerLists.length > 0) {
            fileDb.setAll("customer_lists", snapData.customerLists);
          }
          if (Array.isArray(snapData.funds) && snapData.funds.length > 0) {
            fileDb.setAll("cash_funds", snapData.funds);
            fileDb.setAll("funds", snapData.funds);
          }
          if (Array.isArray(snapData.reps) && snapData.reps.length > 0) {
            fileDb.setAll("reps", snapData.reps);
          }
          if (Array.isArray(snapData.inventory) && snapData.inventory.length > 0) {
            fileDb.setAll("inventory_items", snapData.inventory);
          }
          if (Array.isArray(snapData.employees) && snapData.employees.length > 0) {
            fileDb.setAll("employees", snapData.employees);
          }
        }
      }
    }

    if ((fileDb.get("cash_funds") || []).length === 0 && INITIAL_FUNDS.length > 0) {
      fileDb.setAll("cash_funds", INITIAL_FUNDS);
      fileDb.setAll("funds", INITIAL_FUNDS);
    }
    if ((fileDb.get("employees") || []).length === 0 && INITIAL_EMPLOYEES.length > 0) {
      fileDb.setAll("employees", INITIAL_EMPLOYEES);
    }
  } catch (seedErr) {
    console.warn("[FileDB Seed] Notice:", seedErr);
  }

  let pgSchemaInitInFlight: Promise<void> | null = null;
  let pgSchemaInitialized = false;

  const ensurePgSchemaAndServices = () => {
    if (pgSchemaInitialized || pgSchemaInitInFlight || !isPgConfigured()) {
      return pgSchemaInitInFlight || Promise.resolve();
    }
    pgSchemaInitInFlight = (async () => {
      await initializeDatabaseSchema();
      if (isPgConfigured()) {
        await executePg(`
          CREATE INDEX IF NOT EXISTS idx_payments_contract_id ON payments (contract_id);
          CREATE INDEX IF NOT EXISTS idx_payments_trim_contract_id ON payments (TRIM(contract_id));
          CREATE INDEX IF NOT EXISTS idx_payments_customer_name ON payments (customer_name);
          CREATE INDEX IF NOT EXISTS idx_payments_payment_date ON payments (payment_date);
          CREATE INDEX IF NOT EXISTS idx_sales_trim_id ON sales (TRIM(id));
          CREATE INDEX IF NOT EXISTS idx_sales_customer_name ON sales (customer_name);
          CREATE INDEX IF NOT EXISTS idx_sales_list_id ON sales (list_id);
          CREATE INDEX IF NOT EXISTS idx_sales_status ON sales (status);
          CREATE INDEX IF NOT EXISTS idx_deleted_records_lookup ON deleted_records (record_id, table_name);
          ALTER TABLE customers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
          ALTER TABLE cash_funds ADD COLUMN IF NOT EXISTS order_index INTEGER DEFAULT 0;
          ALTER TABLE customer_lists ADD COLUMN IF NOT EXISTS order_index INTEGER DEFAULT 0;
          ALTER TABLE customer_lists ADD COLUMN IF NOT EXISTS receipt_template TEXT DEFAULT 'template_1';
          ALTER TABLE employee_transactions ADD COLUMN IF NOT EXISTS employee_name TEXT;

          WITH numbered_funds AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY COALESCE(order_index, 0) ASC, created_at ASC, id ASC) - 1 as new_idx
            FROM cash_funds
          )
          UPDATE cash_funds cf
          SET order_index = nf.new_idx
          FROM numbered_funds nf
          WHERE cf.id = nf.id AND (cf.order_index IS NULL);

          WITH numbered_lists AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY COALESCE(order_index, 0) ASC, created_at ASC, id ASC) - 1 as new_idx
            FROM customer_lists
          )
          UPDATE customer_lists cl
          SET order_index = nl.new_idx
          FROM numbered_lists nl
          WHERE cl.id = nl.id AND (cl.order_index IS NULL);

          DELETE FROM payment_conflicts WHERE id = '__appointments_sync_master__' OR status = 'appointment_sync_record';
        `).catch(() => {});
        fileDb.delete('payment_conflicts', '__appointments_sync_master__');
        pgSchemaInitialized = true;
      }
      await cleanupDuplicateEntities().catch((e) => console.warn("Deduplication cleanup notice:", e));
      await initVapidKeys().catch((e) => console.warn("Vapid init notice:", e));
      await initPushSubscriptionsTable().catch((e) => console.warn("Push subs table notice:", e));
      refreshSyncVersionFromPgThrottled();

      // If PostgreSQL tables are empty on a freshly connected database (e.g., app_database), seed from FileDB
      let didPgAutoSeed = false;
      if (isPgConfigured()) {
        try {
          const [salesCntRows, payCntRows] = await Promise.all([
            executePg(`SELECT COUNT(*) as count FROM sales`).catch(() => []),
            executePg(`SELECT COUNT(*) as count FROM payments`).catch(() => []),
          ]);
          const pgSalesCount = Number(salesCntRows?.[0]?.count || 0);
          const pgPayCount = Number(payCntRows?.[0]?.count || 0);
          const localContracts = fileDb.get<any>("contracts") || [];
          const localPayments = fileDb.get<any>("payments") || [];

          if (pgSalesCount < localContracts.length || pgPayCount < localPayments.length || (pgSalesCount === 0 && (localContracts.length > 0 || localPayments.length > 0))) {
            console.log(`[PG Auto-Seed] Synchronizing ${localContracts.length} contracts & ${localPayments.length} payments from FileDB into PostgreSQL (PG had ${pgSalesCount}/${pgPayCount})...`);
            const seedCollections: Array<{ key: string; type: string }> = [
              { key: "reps", type: "CREATE_REP" },
              { key: "cash_funds", type: "CREATE_FUND" },
              { key: "customer_lists", type: "CREATE_CUSTOMER_LIST" },
              { key: "inventory_items", type: "CREATE_INVENTORY" },
              { key: "employees", type: "CREATE_EMPLOYEE" },
              { key: "contracts", type: "CREATE_CONTRACT" },
              { key: "payments", type: "CREATE_PAYMENT" },
              { key: "fund_transactions", type: "CREATE_FUND_TRANSACTION" },
              { key: "employee_transactions", type: "CREATE_EMPLOYEE_TRANSACTION" },
              { key: "appointments", type: "CREATE_APPOINTMENT" },
            ];
            for (const col of seedCollections) {
              const items = fileDb.get<any>(col.key) || [];
              for (const item of items) {
                if (item?.id) {
                  await processSingleSyncAction({ type: col.type, payload: item }, true).catch(() => false);
                }
              }
            }
            await syncContractBalancesInPgAndFileDb().catch(() => {});
            await recalculateAllFundBalancesInPg().catch(() => {});
            await resequenceRecordNumbersInPgAndFileDb().catch(() => {});
            didPgAutoSeed = true;
            console.log("[PG Auto-Seed] Completed PostgreSQL migration from FileDB.");
          }
        } catch (seedPgErr) {
          console.warn("[PG Auto-Seed] Notice:", seedPgErr);
        }
      }
      if (!didPgAutoSeed) {
        await recalculateAllFundBalancesInPg().catch((e) => console.warn("Recalculate balances notice:", e));
      }
    })()
      .catch((err) => console.warn("Background DB initialization notice:", err))
      .finally(() => {
        pgSchemaInitInFlight = null;
      });
    return pgSchemaInitInFlight;
  };

  // Probe PostgreSQL availability before listening so routes know whether direct PG or FileDB/upstream is active
  const pgOkAtStartup = await probePgConnection().catch(() => false);
  if (!pgOkAtStartup) {
    console.log("[DB] Direct PostgreSQL unreachable at startup; activating upstream bridge / FileDB mode.");
    if (!hasPgEnvConfigured()) {
      syncFromUpstreamServer(true).catch(() => {});
    }
    setInterval(async () => {
      if (!isPgConfigured()) {
        if (hasPgEnvConfigured()) {
          const recovered = await probePgConnection().catch(() => false);
          if (recovered) {
            console.log("[DB] Direct PostgreSQL connection recovered!");
            void ensurePgSchemaAndServices();
            return;
          }
        }
        if (!isUpstreamInCooldown()) {
          flushUpstreamOutbox().catch(() => 0);
          syncFromUpstreamServer(false).catch(() => false);
        }
      }
    }, 15000);
  } else {
    void ensurePgSchemaAndServices();
  }

  console.log("SERVER DB CONFIG:", isPgConfigured() ? "PostgreSQL + FileDB" : "Upstream Bridge + Local FileDB Engine");

  // CORS middleware for Web, APK, Capacitor, and remote clients
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, PATCH");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, Range, x-alkarrar-forwarded, x-rep-id");
    res.header("Access-Control-Expose-Headers", "Content-Length, Content-Range");
    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });

  // Gzip compression for large JSON API responses (/api/sync/all, /api/payments, /api/contracts, etc.)
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (!acceptEnc.includes('gzip')) return next();
    const origJson = res.json.bind(res);
    res.json = function (body: any) {
      try {
        const jsonStr = JSON.stringify(body);
        if (jsonStr && jsonStr.length > 16384 && !res.headersSent) {
          const compressed = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 6 });
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Length', String(compressed.length));
          return res.send(compressed);
        }
      } catch {
        // Fallback to standard JSON response
      }
      return origJson(body);
    };
    next();
  });

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));
  app.use(express.text({ type: ['text/*', 'text/plain', 'application/json'], limit: '50mb' }));

  // Robust body normalizer to automatically parse string/buffer request bodies into JSON objects
  app.use((req, res, next) => {
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
      try {
        const rawStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body;
        if (rawStr && (rawStr.trim().startsWith('{') || rawStr.trim().startsWith('['))) {
          req.body = JSON.parse(rawStr);
        }
      } catch (e) {}
    }
    next();
  });

  // URL normalization middleware for hyphenated / underscore / alias API routes
  app.use((req, _res, next) => {
    if (req.url.startsWith("/api/customer_lists") || req.url.startsWith("/api/lists")) {
      req.url = req.url.replace(/^\/api\/(customer_lists|lists)/, "/api/customer-lists");
    } else if (req.url.startsWith("/api/representatives")) {
      req.url = req.url.replace(/^\/api\/representatives/, "/api/reps");
    } else if (req.url.startsWith("/api/fund_transactions")) {
      req.url = req.url.replace("/api/fund_transactions", "/api/fund-transactions");
    } else if (req.url.startsWith("/api/employee_transactions")) {
      req.url = req.url.replace("/api/employee_transactions", "/api/employee-transactions");
    } else if (req.url.startsWith("/api/payment_conflicts")) {
      req.url = req.url.replace("/api/payment_conflicts", "/api/payment-conflicts");
    }
    next();
  });

  // Shared helpers for live representative location filtering & access control
  const ONLINE_REP_TTL_SECONDS = 2400; // 40 minutes (> 30 min check-in interval)

  const normalizeRepNameText = (name: unknown): string =>
    String(name ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();

  const isAdminRepIdentity = (
    repId: string,
    repName?: string | null,
    repRole?: string | null,
    allReps: any[] = []
  ): boolean => {
    const cleanId = String(repId || "").trim();
    const normName = normalizeRepNameText(repName);
    if (repRole === "admin") return true;
    if (cleanId === "rep-1") return true;
    if (normName && (normName === "ضياء المحاسب" || normName.includes("ضياء المحاسب"))) {
      return true;
    }
    for (const r of allReps) {
      if (!r || r.role !== "admin") continue;
      if (r.id && String(r.id).trim() === cleanId) return true;
      const rNorm = normalizeRepNameText(r.name);
      if (rNorm && normName && rNorm === normName) return true;
    }
    return false;
  };

  const formatRepLocationRecord = (row: any) => {
    const lat = Number(row?.latitude);
    const lng = Number(row?.longitude);
    const updatedAt = String(row?.updated_at || row?.updatedAt || "");
    const parsedMs = Date.parse(updatedAt);
    const secondsAgo = Number.isFinite(parsedMs)
      ? Math.max(0, Math.round((Date.now() - parsedMs) / 1000))
      : 999999;
    const explicitOnline = row?.is_online !== false && row?.isOnline !== false;
    const isOnline = explicitOnline && secondsAgo <= ONLINE_REP_TTL_SECONDS;
    const repId = String(row?.rep_id || row?.repId || row?.id || "").trim();
    const repName = String(row?.current_rep_name || row?.rep_name || row?.repName || "مندوب").trim();

    return {
      id: repId,
      repId,
      rep_id: repId,
      repName,
      rep_name: repName,
      current_rep_name: row?.current_rep_name || repName,
      latitude: Number.isFinite(lat) ? lat : 0,
      longitude: Number.isFinite(lng) ? lng : 0,
      accuracy: row?.accuracy != null && Number.isFinite(Number(row.accuracy)) ? Number(row.accuracy) : null,
      speed: row?.speed != null && Number.isFinite(Number(row.speed)) ? Number(row.speed) : null,
      battery: row?.battery != null && Number.isFinite(Number(row.battery)) ? Number(row.battery) : null,
      address: row?.address || null,
      updatedAt,
      updated_at: updatedAt,
      secondsAgo,
      isOnline,
      is_online: isOnline,
      phone: row?.rep_phone || row?.phone || null,
      rep_phone: row?.rep_phone || row?.phone || null,
      avatarUrl: row?.avatar_url || row?.avatarUrl || null,
      avatar_url: row?.avatar_url || row?.avatarUrl || null,
      role: row?.rep_role || row?.role || null,
    };
  };

  const filterRepLocationsForRequester = (
    rawRows: any[],
    allReps: any[],
    requesterRepId: string,
    onlineOnly: boolean
  ) => {
    const cleanRequesterId = String(requesterRepId || "").trim();
    const requesterRep = cleanRequesterId
      ? allReps.find((r: any) => String(r?.id || "").trim() === cleanRequesterId)
      : null;
    const requesterNormName = requesterRep?.name ? normalizeRepNameText(requesterRep.name) : "";

    return (Array.isArray(rawRows) ? rawRows : [])
      .map((row: any) => {
        const rid = String(row?.rep_id || row?.repId || row?.id || "").trim();
        const matchedRep = allReps.find((r: any) => String(r?.id || "").trim() === rid);
        return formatRepLocationRecord({
          ...row,
          current_rep_name: matchedRep?.name || row?.current_rep_name || row?.rep_name || row?.repName,
          rep_phone: matchedRep?.phone || row?.rep_phone || row?.phone,
          avatar_url: matchedRep?.avatarUrl || matchedRep?.avatar_url || row?.avatar_url || row?.avatarUrl,
          rep_role: matchedRep?.role || row?.rep_role || row?.role,
        });
      })
      .filter((r: any) => {
        if (!r.repId) return false;
        if (isAdminRepIdentity(r.repId, r.repName, r.role, allReps)) return false;
        if (cleanRequesterId && r.repId === cleanRequesterId) return false;
        if (requesterNormName && normalizeRepNameText(r.repName) === requesterNormName) return false;
        if (
          !Number.isFinite(r.latitude) ||
          !Number.isFinite(r.longitude) ||
          (r.latitude === 0 && r.longitude === 0)
        ) {
          return false;
        }
        if (onlineOnly && !r.isOnline) return false;
        return true;
      })
      .sort((a: any, b: any) => {
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return a.secondsAgo - b.secondsAgo;
      });
  };

  // Synchronous Upstream Database Bridge: when direct PostgreSQL is not local (e.g., cloud preview),
  // forward API reads, writes, sync batches, and verify-match directly to Hostinger's internal DB server.
  // Falls back transparently to local FileDB + outbox only if upstream is unreachable.
  app.use(async (req, res, next) => {
    const cleanUrl = req.originalUrl || req.url || "";
    if (
      isPgConfigured() ||
      !UPSTREAM_SERVER_URL ||
      process.env.DISABLE_UPSTREAM_SYNC === "true" ||
      isRunningOnUpstreamHost() ||
      isRequestMatchingUpstream(req) ||
      !cleanUrl.startsWith("/api/") ||
      req.path === "/api/health" ||
      req.path.startsWith("/api/upstream/") ||
      req.path.startsWith("/api/push/") ||
      req.path.startsWith("/api/seed") ||
      req.path.startsWith("/api/app-update")
    ) {
      return next();
    }

    // Intercept admin self-broadcast BEFORE forwarding to upstream
    if (req.method === "POST" && req.path === "/api/reps/location") {
      const bodyRepId = String(req.body?.repId || "").trim();
      const bodyRepName = typeof req.body?.repName === "string" ? req.body.repName : "";
      const localReps = fileDb.get<any>("reps") || [];
      const matched = localReps.find((r: any) => String(r?.id || "").trim() === bodyRepId);
      if (isAdminRepIdentity(bodyRepId, matched?.name || bodyRepName, matched?.role || null, localReps)) {
        fileDb.delete("rep_locations", bodyRepId);
        return res.json({ success: true, skipped: true });
      }
    }

    // Enforce admin-only access for live rep locations BEFORE/AROUND upstream proxy
    if (
      req.method === "GET" &&
      (req.path === "/api/reps/locations" || req.path.startsWith("/api/reps/locations/"))
    ) {
      const requesterRepId = String(req.headers["x-rep-id"] || req.query.requesterRepId || "").trim();
      if (!requesterRepId) {
        return res.status(403).json({ error: "Access restricted to administrator only" });
      }
      let localReps = fileDb.get<any>("reps") || [];
      if (localReps.length === 0) {
        const uReps = await fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/reps`, 8000);
        if (Array.isArray(uReps) && uReps.length > 0) {
          localReps = preserveRealRepCodes(uReps);
          fileDb.setAll("reps", localReps);
        }
      }
      const reqRep = localReps.find((r: any) => String(r?.id || "").trim() === requesterRepId);
      if (!reqRep || String(reqRep.role || "rep") !== "admin") {
        return res.status(403).json({ error: "Access restricted to administrator only" });
      }
    }

    if (isUpstreamInCooldown()) {
      res.locals.upstreamAttempted = true;
      return next();
    }

    try {
      const pendingOutbox = fileDb.get<any>(UPSTREAM_OUTBOX_KEY) || [];
      if (Array.isArray(pendingOutbox) && pendingOutbox.length > 0 && !isUpstreamInCooldown()) {
        if (req.path === "/api/sync/all") {
          await flushUpstreamOutbox().catch(() => 0);
        } else {
          void flushUpstreamOutbox().catch(() => 0);
        }
      }

      const isVersionCheck = req.path === "/api/sync/version";
      const isHeavyRoute =
        req.path.startsWith("/api/sync/batch") ||
        req.path.startsWith("/api/sync/reconcile") ||
        req.path.startsWith("/api/sync/all") ||
        req.path.startsWith("/api/sync/verify-match") ||
        req.path.startsWith("/api/sync/beacon");
      const timeoutMs = isVersionCheck ? 5500 : (isHeavyRoute ? 14000 : 8500);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const method = (req.method || "GET").toUpperCase();
      const hasBody = method !== "GET" && method !== "HEAD" && req.body !== undefined;

      const forwardHeaders: Record<string, string> = {
        Accept: "application/json",
        "x-alkarrar-forwarded": "1",
        "x-alkarrar-origin-id": SERVER_INSTANCE_ID,
      };
      if (hasBody) {
        forwardHeaders["Content-Type"] = "application/json";
      }
      if (typeof req.headers.authorization === "string" && req.headers.authorization) {
        forwardHeaders["Authorization"] = req.headers.authorization;
      }
      if (typeof req.headers["x-rep-id"] === "string" && req.headers["x-rep-id"]) {
        forwardHeaders["x-rep-id"] = req.headers["x-rep-id"];
      }

      const forwardPath = req.url && req.url.startsWith("/api/") ? req.url : cleanUrl;
      const targetUrl = `${UPSTREAM_SERVER_URL}${forwardPath}`;
      const upRes = await fetch(targetUrl, {
        method,
        signal: controller.signal,
        headers: forwardHeaders,
        body: hasBody
          ? typeof req.body === "string"
            ? req.body
            : JSON.stringify(req.body)
          : undefined,
      }).finally(() => clearTimeout(timer));

      const ct = (upRes.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html") || upRes.status >= 500) {
        markUpstreamFailure(12_000);
        res.locals.upstreamAttempted = true;
        return next();
      }

      const rawText = await upRes.text();
      let parsedJson: any = null;
      try {
        parsedJson = rawText ? JSON.parse(rawText) : {};
      } catch {
        // Non-JSON response from upstream API: fallback to local handler
        markUpstreamFailure(12_000);
        res.locals.upstreamAttempted = true;
        return next();
      }

      markUpstreamHealthy();
      res.locals.upstreamSynced = true;

      // If upstream /api/sync/all returned empty contracts & payments, assemble live data from upstream individual endpoints
      if (
        upRes.ok &&
        method === "GET" &&
        req.path === "/api/sync/all" &&
        parsedJson &&
        (!Array.isArray(parsedJson.contracts) || parsedJson.contracts.length === 0) &&
        (!Array.isArray(parsedJson.payments) || parsedJson.payments.length === 0)
      ) {
        const [
          uContracts,
          uPayments,
          uCustomerLists,
          uFunds,
          uInventory,
          uReps,
          uEmployees,
          uAppointments,
          uFundTx,
          uEmpTx,
          uConflicts,
          uDeleted,
        ] = await Promise.all([
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/contracts`, 18000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/payments`, 18000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/customer-lists`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/funds`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/inventory`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/reps`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/employees`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/appointments`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/fund-transactions`, 18000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/employee-transactions`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/payment-conflicts`, 12000),
          fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/deleted-records`, 10000),
        ]);

        if (Array.isArray(uContracts) && uContracts.length > 0) parsedJson.contracts = uContracts;
        if (Array.isArray(uPayments) && uPayments.length > 0) parsedJson.payments = uPayments;
        if (Array.isArray(uCustomerLists) && uCustomerLists.length > 0) parsedJson.customerLists = uCustomerLists;
        if (Array.isArray(uFunds) && uFunds.length > 0) parsedJson.funds = uFunds;
        if (Array.isArray(uInventory) && uInventory.length > 0) parsedJson.inventory = uInventory;
        if (Array.isArray(uReps) && uReps.length > 0) parsedJson.reps = preserveRealRepCodes(uReps);
        if (Array.isArray(uEmployees) && uEmployees.length > 0) parsedJson.employees = uEmployees;
        if (Array.isArray(uAppointments)) parsedJson.appointments = uAppointments;
        if (Array.isArray(uFundTx) && uFundTx.length > 0) parsedJson.fundTransactions = uFundTx;
        if (Array.isArray(uEmpTx)) parsedJson.employeeTransactions = uEmpTx;
        if (Array.isArray(uConflicts)) parsedJson.paymentConflicts = uConflicts;
        if (Array.isArray(uDeleted)) {
          parsedJson.deletedRecordIds = uDeleted.map((d: any) => d?.record_id || d?.id || d).filter(Boolean);
        }
      }

      // Keep local FileDB warm in the background for offline resilience
      if (upRes.ok && parsedJson && typeof parsedJson === "object") {
        try {
          if (method === "GET") {
            if (req.path === "/api/contracts" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("contracts", parsedJson);
              const existingCustomers = fileDb.get<any>("customers") || [];
              fileDb.setAll("customers", buildCustomersFromContracts(parsedJson, existingCustomers));
            } else if (req.path === "/api/payments" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("payments", parsedJson);
            } else if (req.path === "/api/funds" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("cash_funds", parsedJson);
              fileDb.setAll("funds", parsedJson);
            } else if (req.path === "/api/reps" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("reps", preserveRealRepCodes(parsedJson));
            } else if (req.path === "/api/customer-lists" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("customer_lists", parsedJson);
            } else if (req.path === "/api/inventory" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("inventory_items", parsedJson);
            } else if (req.path === "/api/employees" && Array.isArray(parsedJson) && parsedJson.length > 0) {
              fileDb.setAll("employees", parsedJson);
            } else if (req.path === "/api/sync/all") {
              if (Array.isArray(parsedJson.contracts) && parsedJson.contracts.length > 0) {
                fileDb.setAll("contracts", parsedJson.contracts);
                const existingCustomers = fileDb.get<any>("customers") || [];
                fileDb.setAll("customers", buildCustomersFromContracts(parsedJson.contracts, existingCustomers));
              }
              if (Array.isArray(parsedJson.payments) && parsedJson.payments.length > 0) {
                fileDb.setAll("payments", parsedJson.payments);
              }
              if (Array.isArray(parsedJson.funds) && parsedJson.funds.length > 0) {
                fileDb.setAll("cash_funds", parsedJson.funds);
                fileDb.setAll("funds", parsedJson.funds);
              }
              if (Array.isArray(parsedJson.reps) && parsedJson.reps.length > 0) {
                fileDb.setAll("reps", preserveRealRepCodes(parsedJson.reps));
              }
              if (Array.isArray(parsedJson.customerLists) && parsedJson.customerLists.length > 0) {
                fileDb.setAll("customer_lists", parsedJson.customerLists);
              }
              if (Array.isArray(parsedJson.inventory) && parsedJson.inventory.length > 0) {
                fileDb.setAll("inventory_items", parsedJson.inventory);
              }
              if (Array.isArray(parsedJson.employees) && parsedJson.employees.length > 0) {
                fileDb.setAll("employees", parsedJson.employees);
              }
              if (Array.isArray(parsedJson.appointments)) {
                fileDb.setAll("appointments", parsedJson.appointments);
              }
              if (Array.isArray(parsedJson.fundTransactions) && parsedJson.fundTransactions.length > 0) {
                fileDb.setAll("fund_transactions", parsedJson.fundTransactions);
              }
              if (Array.isArray(parsedJson.employeeTransactions)) {
                fileDb.setAll("employee_transactions", parsedJson.employeeTransactions);
              }
              if (Array.isArray(parsedJson.paymentConflicts)) {
                fileDb.setAll("payment_conflicts", parsedJson.paymentConflicts);
              }
            } else if (req.path === "/api/sync/version" && parsedJson.syncVersion !== undefined) {
              const v = Number(parsedJson.syncVersion);
              if (!isNaN(v) && v > globalSyncVersion) {
                globalSyncVersion = v;
              }
            }
          } else {
            globalSyncVersion = Date.now();
          }
        } catch (cacheErr) {}
      }

      // Always filter upstream /api/reps/locations so admin & requester self pin NEVER leak through
      if (upRes.ok && method === "GET" && req.path === "/api/reps/locations" && Array.isArray(parsedJson)) {
        const requesterRepId = String(req.headers["x-rep-id"] || req.query.requesterRepId || "").trim();
        const onlineOnly = String(req.query.onlineOnly || "").toLowerCase() === "true";
        let localReps = fileDb.get<any>("reps") || [];
        if (localReps.length === 0) {
          const uReps = await fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/reps`, 8000);
          if (Array.isArray(uReps) && uReps.length > 0) {
            localReps = preserveRealRepCodes(uReps);
            fileDb.setAll("reps", localReps);
          }
        }
        parsedJson = filterRepLocationsForRequester(parsedJson, localReps, requesterRepId, onlineOnly);
        fileDb.setAll("rep_locations", parsedJson);
      }

      // Reconcile upstream /api/reports/totals customer totals against live upstream sales/contracts
      if (
        upRes.ok &&
        method === "GET" &&
        req.path === "/api/reports/totals" &&
        parsedJson &&
        typeof parsedJson === "object" &&
        parsedJson.contracts &&
        parsedJson.customers
      ) {
        const custPaid = Number(parsedJson.customers.totalPaid) || 0;
        const custRem = Number(parsedJson.customers.totalRemaining) || 0;
        const contPaid = Number(parsedJson.contracts.totalPaidAmount) || 0;
        const contRem = Number(parsedJson.contracts.totalRemainingBalance) || 0;
        const isStale =
          parsedJson.customers.registeredCount === undefined ||
          Math.abs(custPaid - contPaid) > 0.01 ||
          Math.abs(custRem - contRem) > 0.01;
        if (isStale) {
          let uContracts = await fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/contracts`, 10000);
          if (!Array.isArray(uContracts) || uContracts.length === 0) {
            uContracts = fileDb.get<any>("contracts") || [];
          } else {
            fileDb.setAll("contracts", uContracts);
          }
          const uniqueCustCount = Array.isArray(uContracts) && uContracts.length > 0
            ? new Set(uContracts.map((c: any) => normalizeEntityName(c?.customerName)).filter(Boolean)).size
            : Number(parsedJson.contracts.total || 0);
          parsedJson.customers = {
            ...parsedJson.customers,
            registeredCount: parsedJson.customers.registeredCount ?? parsedJson.customers.total,
            total: uniqueCustCount > 0 ? uniqueCustCount : Number(parsedJson.contracts.total || 0),
            totalPaid: contPaid,
            totalRemaining: contRem,
          };
        }
      }

      return res.status(upRes.status).json(parsedJson);
    } catch {
      markUpstreamFailure(req.path === "/api/sync/version" ? 15_000 : 10_000);
      res.locals.upstreamAttempted = true;
      return next();
    }
  });

  // Mirror successful local write mutations to upstream Hostinger server when direct PostgreSQL is unavailable
  app.use((req, res, next) => {
    if (
      req.path.startsWith("/api/") &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
      !req.path.startsWith("/api/push/") &&
      !req.path.startsWith("/api/upstream/") &&
      !req.path.startsWith("/api/seed") &&
      !req.path.startsWith("/api/app-update")
    ) {
      res.on("finish", () => {
        if (
          !res.locals?.upstreamSynced &&
          !isPgConfigured() &&
          UPSTREAM_SERVER_URL &&
          process.env.DISABLE_UPSTREAM_SYNC !== "true" &&
          res.statusCode >= 200 &&
          res.statusCode < 300 &&
          !isRequestMatchingUpstream(req)
        ) {
          enqueueAndForwardUpstreamMutation(req.method, req.originalUrl, req.body);
        }
      });
    }
    next();
  });

  // Health check API route
  app.get("/api/health", async (req, res) => {
    let deletedCount = 0;
    let upstreamDbType: string | null = null;
    let upstreamHttpReachable = false;
    let upstreamSyncReachable = upstreamConnected;
    try {
      if (!isPgConfigured() && hasPgEnvConfigured()) {
        const recovered = await probePgConnection().catch(() => false);
        if (recovered) {
          void ensurePgSchemaAndServices();
        }
      }
      if (isPgConfigured()) {
        const dRes = await Promise.race([
          executePg("SELECT COUNT(*) as count FROM deleted_records").catch(() => []),
          new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 2000)),
        ]);
        if (dRes && dRes[0]?.count) deletedCount = Number(dRes[0].count);
      } else if (UPSTREAM_SERVER_URL && process.env.DISABLE_UPSTREAM_SYNC !== "true" && !isRunningOnUpstreamHost()) {
        if (!isUpstreamInCooldown()) {
          const [upHealth, upVersion] = await Promise.all([
            fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/health`, 2500),
            fetchJsonWithTimeout(`${UPSTREAM_SERVER_URL}/api/sync/version`, 2200),
          ]);
          upstreamHttpReachable = Boolean(upHealth && upHealth.status === "ok");
          const syncOk = Boolean(upVersion && upVersion.syncVersion !== undefined);
          if (upstreamHttpReachable) {
            upstreamDbType = upHealth.database || "postgresql";
            if (upHealth.deletedCount !== undefined) deletedCount = Number(upHealth.deletedCount) || 0;
            if (upHealth.syncVersion) {
              const v = Number(upHealth.syncVersion);
              if (!isNaN(v) && v > globalSyncVersion) globalSyncVersion = v;
            }
          }
          if (upstreamHttpReachable && syncOk) {
            markUpstreamHealthy();
            upstreamSyncReachable = true;
            if (upVersion.syncVersion) {
              const v = Number(upVersion.syncVersion);
              if (!isNaN(v) && v > globalSyncVersion) globalSyncVersion = v;
            }
            void flushUpstreamOutbox().catch(() => 0);
          } else {
            // Do not falsely clear circuit breaker if /api/health returns 200 while PostgreSQL /api/sync/version hangs
            markUpstreamFailure(15_000);
            upstreamSyncReachable = false;
          }
        } else {
          upstreamSyncReachable = false;
        }
      }
    } catch (e) {}

    res.json({
      status: "ok",
      database: isPgConfigured() ? "postgresql" : (upstreamConnected ? "upstream-postgresql" : "filedb"),
      upstreamConnected,
      upstreamHttpReachable,
      upstreamSyncReachable,
      upstreamDatabase: upstreamDbType,
      upstreamServerUrl: UPSTREAM_SERVER_URL,
      pgConfigured: isPgConfigured(),
      dbConfig: getSanitizedDbConnectionInfo(),
      upstreamOutboxPending: (fileDb.get<any>(UPSTREAM_OUTBOX_KEY) || []).length,
      persistent: true,
      syncVersion: globalSyncVersion,
      deletedCount,
      contractsCount: (fileDb.get("contracts") || []).length,
      timestamp: Date.now(),
    });
  });

  // Server-side upstream reachability probe (avoids HTTPS->HTTP mixed content block in web browsers)
  app.get("/api/upstream/test", async (req, res) => {
    const rawUrl = typeof req.query.url === "string" && req.query.url.trim()
      ? req.query.url.trim().replace(/\/+$/, "")
      : UPSTREAM_SERVER_URL;
    const start = Date.now();
    let parsedHost = "";
    let parsedPort = 80;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return res.status(400).json({ ok: false, latencyMs: 0, error: "Invalid protocol" });
      }
      const host = parsed.hostname.toLowerCase();
      parsedHost = host;
      parsedPort = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
      const isPrivateOrLocal =
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "0.0.0.0" ||
        host.startsWith("169.254.") ||
        host.startsWith("10.") ||
        host.startsWith("192.168.") ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host);
      if (isPrivateOrLocal && rawUrl !== UPSTREAM_SERVER_URL) {
        return res.status(400).json({ ok: false, latencyMs: 0, error: "Disallowed local/private host" });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const upRes = await fetch(`${rawUrl}/api/health`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      clearTimeout(timer);
      const latencyMs = Date.now() - start;
      if (!upRes.ok) {
        return res.json({
          ok: false,
          serverUrl: rawUrl,
          latencyMs,
          error: `HTTP ${upRes.status}: ${upRes.statusText}`,
        });
      }
      const ct = (upRes.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) {
        return res.json({
          ok: false,
          serverUrl: rawUrl,
          latencyMs,
          error: "الخادم أرجع صفحة HTML بدلاً من API JSON",
        });
      }
      const data = await upRes.json().catch(() => null);
      if (!data || typeof data !== "object") {
        return res.json({ ok: false, serverUrl: rawUrl, latencyMs, error: "استجابة JSON غير صالحة من السيرفر" });
      }

      // Also verify that PostgreSQL sync routes (/api/sync/version) actually respond and are not deadlocked
      const verRes = await fetchJsonWithTimeout(`${rawUrl}/api/sync/version`, 3500);
      const syncReachable = Boolean(verRes && verRes.syncVersion !== undefined);
      const totalLatencyMs = Date.now() - start;

      if (!syncReachable) {
        if (rawUrl === UPSTREAM_SERVER_URL) {
          markUpstreamFailure(15_000);
        }
        return res.json({
          ok: false,
          httpReachable: true,
          syncReachable: false,
          serverUrl: rawUrl,
          status: "db-stalled",
          database: data.database || "postgresql",
          pgConfigured: Boolean(data.pgConfigured),
          contractsCount: data.contractsCount,
          latencyMs: totalLatencyMs,
          error: `خادم الويب يعمل على (${rawUrl})، لكن مسار المزامنة وقاعدة البيانات لا يستجيب (انتهت المهلة) — يحتاج السيرفر الرئيسي لإعادة تشغيل أو فحص PostgreSQL`,
        });
      }

      if (rawUrl === UPSTREAM_SERVER_URL) {
        markUpstreamHealthy();
      }
      return res.json({
        ok: true,
        httpReachable: true,
        syncReachable: true,
        serverUrl: rawUrl,
        status: data.status || "ok",
        database: data.database || "postgresql",
        pgConfigured: Boolean(data.pgConfigured),
        contractsCount: data.contractsCount,
        syncVersion: verRes.syncVersion,
        latencyMs: totalLatencyMs,
      });
    } catch (err: any) {
      const latencyMs = Date.now() - start;
      if (rawUrl === UPSTREAM_SERVER_URL) {
        markUpstreamFailure(15_000);
      }
      const tcpOpen = parsedHost ? await testTcpPort(parsedHost, parsedPort, 1200) : false;
      const errorMsg =
        err?.name === "AbortError"
          ? tcpOpen
            ? `تم الاتصال بالمنفذ ${parsedPort} بنجاح، لكن مسارات API في السيرفر (${rawUrl}) لا ترد (تحقق من عملية Node.js أو قاعدة البيانات على السيرفر)`
            : `تعذر الوصول إلى السيرفر (${rawUrl}) - تأكد من تشغيل الخادم وفتح المنفذ ${parsedPort}`
          : err?.message || "تعذر الوصول إلى السيرفر";
      return res.json({
        ok: false,
        httpReachable: false,
        syncReachable: false,
        serverUrl: rawUrl,
        tcpOpen,
        latencyMs,
        error: errorMsg,
      });
    }
  });

  // Welcome message settings API
  app.get("/api/settings/welcome", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePg("SELECT value FROM system_settings WHERE key = 'welcome_message'");
          if (rows.length > 0 && rows[0].value) {
            try {
              return res.json(JSON.parse(rows[0].value));
            } catch (e) {}
          }
        } catch (pgErr) {
          try {
            await executePg("CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
            const rows = await executePg("SELECT value FROM system_settings WHERE key = 'welcome_message'");
            if (rows.length > 0 && rows[0].value) {
              return res.json(JSON.parse(rows[0].value));
            }
          } catch (e2) {}
        }
      }
      const items = fileDb.get<any>("system_settings");
      const val = items.find((i: any) => i.id === 'welcome_message') || items[0];
      if (val && val.value) {
        try { return res.json(typeof val.value === 'string' ? JSON.parse(val.value) : val.value); } catch (e) {}
      }
      res.json({ title: 'أهلاً بك في نظام مبيعات الأقساط', subtitle: 'اختر القسم الذي تريد الدخول إليه:' });
    } catch (err: any) {
      res.json({ title: 'أهلاً بك في نظام مبيعات الأقساط', subtitle: 'اختر القسم الذي تريد الدخول إليه:' });
    }
  });

  app.post("/api/settings/welcome", async (req, res) => {
    try {
      const { title, subtitle } = req.body;
      const data = {
        title: title || 'أهلاً بك في نظام مبيعات الأقساط',
        subtitle: subtitle || 'اختر القسم الذي تريد الدخول إليه:'
      };
      const jsonStr = JSON.stringify(data);
      fileDb.upsert("system_settings", { id: 'welcome_message', key: 'welcome_message', value: jsonStr });
      if (isPgConfigured()) {
        try {
          await executePg(
            `INSERT INTO system_settings (key, value) VALUES ('welcome_message', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [jsonStr]
          );
        } catch (pgErr) {
          await executePg("CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
          await executePg(
            `INSERT INTO system_settings (key, value) VALUES ('welcome_message', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [jsonStr]
          );
        }
      }
      res.json({ success: true, ...data });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Database Seed API route - Only runs on explicit admin request
  app.post("/api/seed", async (req, res) => {
    try {
      res.json({ success: true, message: 'Database ready' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/admin/init-db", async (req, res) => {
    try {
      await initializeDatabaseSchema();
      await initVapidKeys();
      await initPushSubscriptionsTable();
      res.json({ success: true, message: 'Database schema and tables initialized successfully' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Web Push Notification Routes (Closed-App Background Notifications) ---
  app.get("/api/push-vapid-public-key", (req, res) => {
    res.json({ success: true, publicKey: vapidKeys.publicKey });
  });

  app.post("/api/push-subscribe", async (req, res) => {
    try {
      const { subscription, repId, repName, role, allowedListIds } = req.body || {};
      if (!subscription || !subscription.endpoint) {
        return res.status(400).json({ error: 'Invalid subscription' });
      }
      await savePushSubscription({
        id: subscription.endpoint,
        endpoint: subscription.endpoint,
        subscription,
        repId: repId || undefined,
        repName: repName || undefined,
        role: role || undefined,
        allowedListIds: Array.isArray(allowedListIds) ? allowedListIds : [],
        updatedAt: Date.now(),
      });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/push-unsubscribe", async (req, res) => {
    try {
      const { endpoint } = req.body || {};
      if (endpoint) {
        await removePushSubscription(endpoint);
      }
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/push-test", async (req, res) => {
    try {
      await broadcastPushNotification({
        title: '🔔 إشعار تجريبي خارجي',
        body: 'تم استلام الإشعار الخارجي بنجاح حتى عندما يكون التطبيق مغلقاً تماماً!',
        tag: `test_${Date.now()}`,
        type: 'sale',
        broadcastAll: true,
      });
      res.json({
        success: true,
        subscriberCount: pushSubsCache.size,
        message: 'Test notification sent to all active subscriptions',
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Inventory API ---
  app.get("/api/inventory", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict(`
            SELECT * FROM inventory_items 
            WHERE (id LIKE 'item_%' OR (id NOT LIKE 'emp_%' AND id NOT LIKE 'pay_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'ft_%' AND id NOT LIKE 'emptx_%' AND id NOT LIKE 'conflict_%'))
              AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = inventory_items.id AND (dr.table_name = 'inventory_items' OR dr.table_name = 'inventory' OR dr.table_name = 'unknown'))
            ORDER BY name ASC
          `);
          const items = (rows || []).map(mapInventoryRow);
          if (items.length > 0 || (fileDb.get("inventory_items") || []).length === 0) {
            fileDb.setAll("inventory_items", items);
          }
          return res.json(items);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch inventory error, fallback to fileDb:", pgErr);
          }
        }
      }
      const raw = fileDb.get("inventory_items") || [];
      const clean = raw.filter((i: any) => 
        i && i.id && (i.id.startsWith('item_') || (!i.id.startsWith('emp_') && !i.id.startsWith('pay_') && !i.id.startsWith('contract_') && !i.id.startsWith('ft_') && !i.id.startsWith('emptx_') && !i.id.startsWith('conflict_')))
      );
      res.json(clean);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/inventory", async (req, res) => {
    try {
      const item = req.body;
      const id = item.id || `item_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const saved = fileDb.upsert("inventory_items", {
        id,
        name: item.name && item.name.trim() ? item.name : 'مادة',
        price: Number(item.price ?? item.sellingPrice ?? item.unitPrice) || 0,
        purchasePrice: Number(item.purchasePrice ?? item.costPrice) || 0,
        quantity: Number(item.quantity) || 0,
        dailyInstallment: Number(item.dailyInstallment) || 0,
        category: item.category || '',
        createdAt: item.createdAt || new Date().toISOString()
      });

      const query1 = `INSERT INTO inventory_items (id, name, price, purchase_price, quantity, daily_installment, category)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, price=EXCLUDED.price, purchase_price=EXCLUDED.purchase_price, quantity=EXCLUDED.quantity, daily_installment=EXCLUDED.daily_installment, category=EXCLUDED.category`;
      const vals = [id, saved.name, saved.price, saved.purchasePrice, saved.quantity, saved.dailyInstallment, saved.category];

      await executePg(query1, vals);

      bumpSyncVersion();
      res.json({ success: true, item: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/inventory/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;
      fileDb.update("inventory_items", id, updates);

      const fieldMap: Record<string, string> = {
        name: 'name',
        price: 'price',
        sellingPrice: 'price',
        purchasePrice: 'purchase_price',
        costPrice: 'purchase_price',
        purchase_price: 'purchase_price',
        quantity: 'quantity',
        dailyInstallment: 'daily_installment',
        daily_installment: 'daily_installment',
        category: 'category',
      };

      const setClauses: string[] = [];
      const values: any[] = [];
      let idx = 1;
      const addedCols = new Set<string>();

      for (const [k, v] of Object.entries(updates)) {
        if (k === 'id') continue;
        const col = fieldMap[k];
        if (col && !addedCols.has(col)) {
          addedCols.add(col);
          setClauses.push(`${col} = $${idx++}`);
          values.push(v);
        }
      }

      if (setClauses.length > 0) {
        values.push(id);
        await executePg(`UPDATE inventory_items SET ${setClauses.join(', ')} WHERE id = $${idx}`, values);
      }

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      console.error(`[PUT /api/inventory/:id] Error:`, err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/inventory/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("inventory_items", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'inventory_items') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM inventory_items WHERE id = $1`, [id]);
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  const PG_RESEQUENCE_RECORD_NUMBERS_SQL = `
    WITH ordered_lists AS (
      SELECT
        id,
        ${pgNormName('name')} AS norm_name,
        ROW_NUMBER() OVER (ORDER BY COALESCE(order_index, 0) ASC, created_at ASC NULLS LAST, id ASC) - 1 AS list_rank
      FROM customer_lists
      WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = customer_lists.id AND dr.table_name = 'customer_lists')
        AND TRIM(COALESCE(name, '')) != ''
        AND TRIM(name) != 'قائمة بدون اسم'
        AND id NOT LIKE 'pay_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'emp_%' AND id NOT LIKE 'item_%' AND id NOT LIKE 'fundtx_%'
    ),
    ranked_sales AS (
      SELECT
        s.id,
        ROW_NUMBER() OVER (
          ORDER BY COALESCE(
            (SELECT MIN(ol_id.list_rank) FROM ordered_lists ol_id WHERE ol_id.id = s.list_id),
            (SELECT MIN(ol_name.list_rank) FROM ordered_lists ol_name WHERE ol_name.norm_name = ${pgNormName('s.list_name')}),
            999999
          ) ASC,
          NULLIF(TRIM(s.created_at), '') ASC NULLS LAST,
          s.id ASC
        ) AS new_rn
      FROM sales s
      WHERE ${pgActiveSalesWhere('s')}
    )
    UPDATE sales s
    SET record_number = rs.new_rn
    FROM ranked_sales rs
    WHERE s.id = rs.id
      AND s.record_number IS DISTINCT FROM rs.new_rn
  `;

  // --- Helpers to keep customers table & GPS locations cleanly synchronized with sales ---
  let locationSchemaEnsured = false;
  let locationSchemaInFlight: Promise<void> | null = null;
  const ensureLocationSchemaInPg = async () => {
    if (locationSchemaEnsured || !isPgConfigured()) return;
    if (locationSchemaInFlight) return locationSchemaInFlight;
    locationSchemaInFlight = executePg(`
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS record_number INTEGER;
      CREATE INDEX IF NOT EXISTS idx_sales_record_number ON sales (record_number);
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS location_updated_at TEXT;
      ALTER TABLE sales ADD COLUMN IF NOT EXISTS location_cleared_at TEXT;
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS location_updated_at TEXT;
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS location_cleared_at TEXT;
      ALTER TABLE payments ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;
      ALTER TABLE payments ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;
    `)
      .then(() => {
        locationSchemaEnsured = true;
      })
      .catch(() => {
        locationSchemaEnsured = false;
      })
      .finally(() => {
        locationSchemaInFlight = null;
      });
    return locationSchemaInFlight;
  };

  const resequenceRecordNumbersInPgAndFileDb = async () => {
    try {
      if (isPgConfigured()) {
        await ensureLocationSchemaInPg();
        await executePg(PG_RESEQUENCE_RECORD_NUMBERS_SQL).catch(() => {});
        const pgRecs = await executePg(
          `SELECT id, record_number FROM sales WHERE record_number IS NOT NULL AND ${pgActiveSalesWhere('sales')}`
        ).catch(() => []);
        if (Array.isArray(pgRecs) && pgRecs.length > 0) {
          const recMap = new Map<string, number>();
          for (const r of pgRecs) {
            const rn = Number(r?.record_number);
            if (r?.id && Number.isInteger(rn) && rn > 0) {
              recMap.set(String(r.id), rn);
            }
          }
          const currentContracts = fileDb.get<any>("contracts") || [];
          let changed = false;
          const updated = currentContracts.map((c: any) => {
            const rn = c?.id ? recMap.get(String(c.id)) : undefined;
            if (rn !== undefined && c.recordNumber !== rn) {
              changed = true;
              return { ...c, recordNumber: rn };
            }
            return c;
          });
          if (changed) {
            fileDb.setAll("contracts", updated);
          }
          return;
        }
      }
      const currentContracts = fileDb.get<any>("contracts") || [];
      const currentLists = fileDb.get<any>("customer_lists") || [];
      if (currentContracts.length > 0) {
        const resequenced = assignListOrderedRecordNumbers(currentContracts, currentLists);
        fileDb.setAll("contracts", resequenced);
      }
    } catch (e) {}
  };

  const resolveUniqueRecordNumber = async (contractId: string, preferred?: any): Promise<number> => {
    const parsedPref = preferred != null ? Number(preferred) : NaN;
    const validPref = Number.isInteger(parsedPref) && parsedPref > 0 ? parsedPref : null;
    if (isPgConfigured()) {
      await ensureLocationSchemaInPg();
      if (validPref) {
        const collision = await executePg(
          `SELECT id FROM sales WHERE record_number = $1 AND id != $2 LIMIT 1`,
          [validPref, contractId]
        ).catch(() => []);
        if (Array.isArray(collision) && collision.length === 0) {
          return validPref;
        }
      }
      const existingSelf = await executePg(
        `SELECT record_number FROM sales WHERE id = $1 LIMIT 1`,
        [contractId]
      ).catch(() => []);
      if (Array.isArray(existingSelf) && existingSelf[0]?.record_number > 0) {
        return Number(existingSelf[0].record_number);
      }
      const maxRows = await executePg(`SELECT COALESCE(MAX(record_number), 0)::int AS max_rec FROM sales`).catch(() => []);
      const pgMax = Number(maxRows?.[0]?.max_rec) || 0;
      const fileMax = (fileDb.get<any>("contracts") || []).reduce(
        (m: number, x: any) => Math.max(m, Number(x?.recordNumber ?? x?.record_number) || 0),
        0
      );
      return Math.max(pgMax, fileMax) + 1;
    }
    const localContracts = fileDb.get<any>("contracts") || [];
    const existingSelf = localContracts.find((x: any) => x?.id === contractId);
    if (existingSelf?.recordNumber > 0) return Number(existingSelf.recordNumber);
    if (validPref && !localContracts.some((x: any) => x?.id !== contractId && Number(x?.recordNumber) === validPref)) {
      return validPref;
    }
    const maxLocal = localContracts.reduce((m: number, x: any) => Math.max(m, Number(x?.recordNumber) || 0), 0);
    return maxLocal + 1;
  };

  const allocateBatchRecordNumbers = async (
    items: Array<{ id: string; preferred?: any }>
  ): Promise<Map<string, number>> => {
    const result = new Map<string, number>();
    const existingById = new Map<string, number>();
    const usedNums = new Set<number>();
    let maxNum = 0;

    if (isPgConfigured()) {
      await ensureLocationSchemaInPg();
      const rows = await executePg(`SELECT id, record_number FROM sales`).catch(() => []);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const rn = Number(r?.record_number);
          if (Number.isInteger(rn) && rn > 0) {
            existingById.set(String(r.id), rn);
            usedNums.add(rn);
            if (rn > maxNum) maxNum = rn;
          }
        }
      }
    }

    const localContracts = fileDb.get<any>("contracts") || [];
    for (const lc of localContracts) {
      const rn = Number(lc?.recordNumber ?? lc?.record_number);
      if (Number.isInteger(rn) && rn > 0) {
        if (lc?.id && !existingById.has(String(lc.id))) {
          existingById.set(String(lc.id), rn);
        }
        usedNums.add(rn);
        if (rn > maxNum) maxNum = rn;
      }
    }

    for (const item of items) {
      if (!item?.id) continue;
      const cid = String(item.id);
      if (result.has(cid)) continue;
      const selfNum = existingById.get(cid);
      if (selfNum && selfNum > 0) {
        result.set(cid, selfNum);
        continue;
      }
      const parsedPref = item.preferred != null ? Number(item.preferred) : NaN;
      if (Number.isInteger(parsedPref) && parsedPref > 0 && !usedNums.has(parsedPref)) {
        usedNums.add(parsedPref);
        if (parsedPref > maxNum) maxNum = parsedPref;
        existingById.set(cid, parsedPref);
        result.set(cid, parsedPref);
        continue;
      }
      maxNum += 1;
      while (usedNums.has(maxNum)) maxNum += 1;
      usedNums.add(maxNum);
      existingById.set(cid, maxNum);
      result.set(cid, maxNum);
    }

    return result;
  };

  const makeDeterministicCustomerId = (name: string) => {
    const normalized = (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const hash = crypto.createHash('md5').update(normalized).digest('hex');
    return `cust-${hash}`;
  };

  const upsertCustomerFromSaleInPg = async (saleData: {
    id?: string;
    customerId?: string | null;
    customerName?: string;
    customerPhone?: string;
    customerAddress?: string;
    listId?: string | null;
    listName?: string | null;
    totalPrice?: number;
    totalPaid?: number;
    remainingBalance?: number;
    status?: string;
    latitude?: number | null;
    longitude?: number | null;
    locationAddress?: string | null;
    locationUpdatedAt?: string | null;
    locationClearedAt?: string | null;
  }) => {
    const cleanName = (saleData?.customerName || '').trim();
    if (!cleanName) return;

    const rawLat = saleData.latitude != null ? Number(saleData.latitude) : null;
    const rawLng = saleData.longitude != null ? Number(saleData.longitude) : null;
    const hasCoords = rawLat != null && rawLng != null && !isNaN(rawLat) && !isNaN(rawLng) && rawLat !== 0 && rawLng !== 0;
    const isCleared = Boolean(saleData.locationClearedAt) || saleData.latitude === null || saleData.longitude === null;
    const nowIso = new Date().toISOString();

    // Update fileDb customers immediately
    try {
      const existingFileCusts = fileDb.get<any>("customers") || [];
      const idx = existingFileCusts.findIndex((cu: any) =>
        (saleData.customerId && cu.id === saleData.customerId) ||
        (cu.name && cu.name.trim().toLowerCase() === cleanName.toLowerCase())
      );
      const custId = (idx >= 0 ? existingFileCusts[idx].id : null) || saleData.customerId || makeDeterministicCustomerId(cleanName);
      const existingRec = idx >= 0 ? existingFileCusts[idx] : {};
      const nextCust = {
        ...existingRec,
        id: custId,
        name: cleanName,
        phone: saleData.customerPhone || existingRec.phone || '',
        address: saleData.customerAddress || existingRec.address || '',
        listId: saleData.listId ?? existingRec.listId ?? null,
        listName: saleData.listName ?? existingRec.listName ?? null,
        totalPurchases: Number(saleData.totalPrice ?? existingRec.totalPurchases ?? 0) || 0,
        totalPaid: Number(saleData.totalPaid ?? existingRec.totalPaid ?? 0) || 0,
        remainingBalance: Number(saleData.remainingBalance ?? existingRec.remainingBalance ?? 0) || 0,
        status: saleData.status || existingRec.status || 'active',
        ...(hasCoords
          ? {
              latitude: rawLat,
              longitude: rawLng,
              location_address: saleData.locationAddress ?? existingRec.location_address ?? '',
              location_updated_at: saleData.locationUpdatedAt || nowIso,
              location_cleared_at: null,
            }
          : isCleared
            ? {
                latitude: null,
                longitude: null,
                location_address: null,
                location_updated_at: null,
                location_cleared_at: saleData.locationClearedAt || nowIso,
              }
            : {}),
      };
      fileDb.upsert("customers", nextCust);
    } catch {}

    if (!isPgConfigured()) return;
    await ensureLocationSchemaInPg();

    try {
      // Find existing customer row by customer_id or normalized name
      const existingRows = await executePg(
        `SELECT id, location_cleared_at, location_updated_at FROM customers
         WHERE ($1::text IS NOT NULL AND id = $1)
            OR ${pgNormName('name')} = ${pgNormName('$2')}
         ORDER BY created_at ASC NULLS LAST
         LIMIT 1`,
        [saleData.customerId || null, cleanName]
      ).catch(() => []);

      const custId = existingRows?.[0]?.id || saleData.customerId || makeDeterministicCustomerId(cleanName);

      // Compute authoritative totals from active sales for this customer
      const aggRows = await executePg(
        `SELECT
           COALESCE(SUM(COALESCE(total_price, 0)), 0)::float AS total_purchases,
           COALESCE(SUM(COALESCE(total_paid, 0)), 0)::float AS total_paid,
           COALESCE(SUM(COALESCE(remaining_balance, 0)), 0)::float AS remaining_balance,
           MAX(NULLIF(TRIM(customer_phone), '')) AS phone,
           MAX(NULLIF(TRIM(customer_address), '')) AS address,
           MAX(NULLIF(TRIM(list_id), '')) AS list_id,
           MAX(NULLIF(TRIM(list_name), '')) AS list_name,
           BOOL_OR(status = 'active') AS has_active
         FROM sales
         WHERE (customer_id = $1 OR ${pgNormName('customer_name')} = ${pgNormName('$2')})
           AND ${pgActiveSalesWhere('sales')}`,
        [custId, cleanName]
      ).catch(() => []);

      const agg = aggRows?.[0] || {};
      const totalPurchases = Number(agg.total_purchases ?? saleData.totalPrice ?? 0) || 0;
      const totalPaid = Number(agg.total_paid ?? saleData.totalPaid ?? 0) || 0;
      const remainingBalance = Number(agg.remaining_balance ?? saleData.remainingBalance ?? 0) || 0;
      const effPhone = saleData.customerPhone || agg.phone || '';
      const effAddress = saleData.customerAddress || agg.address || '';
      const effListId = saleData.listId ?? agg.list_id ?? null;
      const effListName = saleData.listName ?? agg.list_name ?? null;
      const effStatus = agg.has_active ? 'active' : (saleData.status || 'active');

      const latParam = hasCoords ? rawLat : null;
      const lngParam = hasCoords ? rawLng : null;
      const locAddrParam = hasCoords ? (saleData.locationAddress ?? '') : (isCleared ? null : null);
      const locUpdParam = hasCoords ? (saleData.locationUpdatedAt || nowIso) : null;
      const locClearedParam = hasCoords ? null : (isCleared ? (saleData.locationClearedAt || nowIso) : null);
      const hasLocationUpdate = hasCoords || isCleared;

      await executePg(
        `INSERT INTO customers (
           id, name, phone, address, list_id, list_name,
           total_purchases, total_paid, remaining_balance, status,
           latitude, longitude, location_address, location_updated_at, location_cleared_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (id) DO UPDATE SET
           name = COALESCE(NULLIF(TRIM(EXCLUDED.name), ''), customers.name),
           phone = COALESCE(NULLIF(TRIM(EXCLUDED.phone), ''), customers.phone),
           address = COALESCE(NULLIF(TRIM(EXCLUDED.address), ''), customers.address),
           list_id = COALESCE(EXCLUDED.list_id, customers.list_id),
           list_name = COALESCE(EXCLUDED.list_name, customers.list_name),
           total_purchases = EXCLUDED.total_purchases,
           total_paid = EXCLUDED.total_paid,
           remaining_balance = EXCLUDED.remaining_balance,
           status = EXCLUDED.status,
           latitude = CASE
             WHEN $16::boolean AND EXCLUDED.latitude IS NOT NULL THEN EXCLUDED.latitude
             WHEN $16::boolean AND EXCLUDED.location_cleared_at IS NOT NULL THEN NULL
             ELSE customers.latitude
           END,
           longitude = CASE
             WHEN $16::boolean AND EXCLUDED.longitude IS NOT NULL THEN EXCLUDED.longitude
             WHEN $16::boolean AND EXCLUDED.location_cleared_at IS NOT NULL THEN NULL
             ELSE customers.longitude
           END,
           location_address = CASE
             WHEN $16::boolean AND EXCLUDED.latitude IS NOT NULL THEN COALESCE(EXCLUDED.location_address, customers.location_address)
             WHEN $16::boolean AND EXCLUDED.location_cleared_at IS NOT NULL THEN NULL
             ELSE customers.location_address
           END,
           location_updated_at = CASE
             WHEN $16::boolean AND EXCLUDED.latitude IS NOT NULL THEN EXCLUDED.location_updated_at
             WHEN $16::boolean AND EXCLUDED.location_cleared_at IS NOT NULL THEN NULL
             ELSE customers.location_updated_at
           END,
           location_cleared_at = CASE
             WHEN $16::boolean AND EXCLUDED.latitude IS NOT NULL THEN NULL
             WHEN $16::boolean AND EXCLUDED.location_cleared_at IS NOT NULL THEN EXCLUDED.location_cleared_at
             ELSE customers.location_cleared_at
           END`,
        [
          custId, cleanName, effPhone, effAddress, effListId, effListName,
          totalPurchases, totalPaid, remainingBalance, effStatus,
          latParam, lngParam, locAddrParam, locUpdParam, locClearedParam,
          hasLocationUpdate
        ]
      );

      await executePg(`DELETE FROM deleted_records WHERE record_id = $1`, [custId]).catch(() => {});
      if (saleData.id) {
        await executePg(`UPDATE sales SET customer_id = $1 WHERE id = $2 AND (customer_id IS NULL OR customer_id = '')`, [custId, saleData.id]).catch(() => {});
      }
    } catch (e) {
      console.warn("upsertCustomerFromSaleInPg error:", e);
    }
  };

  const syncCustomersTableInPg = async () => {
    if (!isPgConfigured()) return;
    try {
      await ensureLocationSchemaInPg();

      // 1. Purge deleted records from customers table that have NO active contract in sales
      await executePg(`
        DELETE FROM customers c
        WHERE c.id IN (
          SELECT record_id FROM deleted_records 
          WHERE table_name IN ('customers', 'sales', 'contracts', 'unknown') OR table_name IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM sales s
          WHERE (
            ${pgNormName('s.customer_name')} = ${pgNormName('c.name')}
            OR s.customer_id = c.id
            OR s.id = c.id
          )
          AND ${pgActiveSalesWhere('s')}
        )
      `).catch(() => {});

      // 2. Automatically delete orphaned customers who have no active contracts in sales
      const orphaned = await executePg(`
        SELECT c.id FROM customers c
        WHERE NOT EXISTS (
          SELECT 1 FROM sales s 
          WHERE (
            ${pgNormName('s.customer_name')} = ${pgNormName('c.name')}
            OR s.customer_id = c.id
            OR s.id = c.id
          )
            AND ${pgActiveSalesWhere('s')}
        )
      `).catch(() => []);

      if (Array.isArray(orphaned) && orphaned.length > 0) {
        const orphanIds = orphaned.map((o: any) => o.id).filter(Boolean);
        if (orphanIds.length > 0) {
          await executePg(
            `INSERT INTO deleted_records (record_id, table_name)
             SELECT unnest($1::text[]), 'customers'
             ON CONFLICT (record_id) DO NOTHING`,
            [orphanIds]
          ).catch(() => {});
          await executePg(`DELETE FROM customers WHERE id = ANY($1)`, [orphanIds]).catch(() => {});
          for (const oid of orphanIds) {
            fileDb.delete("customers", oid);
          }
        }
      }

      // 2b. Deduplicate customers table so there is strictly 1 row per normalized customer name
      const allCustRows = await executePg(`
        SELECT id, name, latitude, longitude, location_address, location_updated_at, location_cleared_at, created_at
        FROM customers
        ORDER BY created_at ASC NULLS LAST, id ASC
      `).catch(() => []);

      if (Array.isArray(allCustRows) && allCustRows.length > 1) {
        const custGroups = new Map<string, any[]>();
        for (const cr of allCustRows) {
          const nk = normalizeEntityName(cr?.name);
          if (!nk) continue;
          if (!custGroups.has(nk)) custGroups.set(nk, []);
          custGroups.get(nk)!.push(cr);
        }
        for (const [, grp] of custGroups) {
          if (grp.length > 1) {
            // Prefer row with valid coordinates or deterministic ID, else earliest
            grp.sort((a, b) => {
              const aHasLoc = a.latitude != null && Number(a.latitude) !== 0 ? 1 : 0;
              const bHasLoc = b.latitude != null && Number(b.latitude) !== 0 ? 1 : 0;
              if (aHasLoc !== bHasLoc) return bHasLoc - aHasLoc;
              const aDet = String(a.id || '').startsWith('cust-') ? 1 : 0;
              const bDet = String(b.id || '').startsWith('cust-') ? 1 : 0;
              if (aDet !== bDet) return bDet - aDet;
              return String(a.id || '').localeCompare(String(b.id || ''));
            });
            const primary = grp[0];
            const dupes = grp.slice(1);
            const dupIds = dupes.map((d) => d.id).filter(Boolean);
            if (dupIds.length > 0) {
              await executePg(`UPDATE sales SET customer_id = $1 WHERE customer_id = ANY($2)`, [primary.id, dupIds]).catch(() => {});
              await executePg(`DELETE FROM customers WHERE id = ANY($1)`, [dupIds]).catch(() => {});
              await executePg(
                `INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'customers' ON CONFLICT (record_id) DO NOTHING`,
                [dupIds]
              ).catch(() => {});
              for (const did of dupIds) fileDb.delete("customers", did);
            }
          }
        }
      }

      // 3. Insert any missing customers from active sales AND sync totals/details into customers table
      const activeSales = await executePg(`
        SELECT DISTINCT ON (${pgNormName('s.customer_name')})
          id, customer_id, TRIM(REGEXP_REPLACE(REPLACE(COALESCE(customer_name, ''), CHR(160), ' '), '\\s+', ' ', 'g')) AS customer_name,
          customer_phone, customer_address, list_id, list_name,
          latitude, longitude, location_address, location_updated_at, location_cleared_at
        FROM sales s
        WHERE ${pgActiveSalesWhere('s')}
        ORDER BY ${pgNormName('s.customer_name')}, updated_at DESC NULLS LAST, created_at DESC NULLS LAST
      `).catch(() => []);

      if (Array.isArray(activeSales) && activeSales.length > 0) {
        const existingCusts = await executePg(`SELECT id, name FROM customers`).catch(() => []);
        const existingByName = new Map<string, string>();
        for (const ec of (existingCusts || [])) {
          const nk = normalizeEntityName(ec?.name);
          if (nk) existingByName.set(nk, ec.id);
        }

        for (const s of activeSales) {
          const normKey = normalizeEntityName(s.customer_name);
          if (!normKey) continue;
          const existingId = existingByName.get(normKey);
          const targetCustId = existingId || s.customer_id || makeDeterministicCustomerId(s.customer_name);
          if (!existingId) {
            await executePg(`DELETE FROM deleted_records WHERE record_id = $1`, [targetCustId]).catch(() => {});
            await upsertCustomerFromSaleInPg({
              id: s.id,
              customerId: targetCustId,
              customerName: s.customer_name,
              customerPhone: s.customer_phone,
              customerAddress: s.customer_address,
              listId: s.list_id,
              listName: s.list_name,
              latitude: s.latitude,
              longitude: s.longitude,
              locationAddress: s.location_address,
              locationUpdatedAt: s.location_updated_at,
              locationClearedAt: s.location_cleared_at,
            });
            existingByName.set(normKey, targetCustId);
          } else {
            await executePg(`DELETE FROM deleted_records WHERE record_id = $1`, [existingId]).catch(() => {});
          }
        }

        // Link sales.customer_id to canonical customer row
        await executePg(`
          UPDATE sales s
          SET customer_id = c.id
          FROM customers c
          WHERE ${pgNormName('s.customer_name')} = ${pgNormName('c.name')}
            AND (s.customer_id IS NULL OR s.customer_id = '' OR s.customer_id != c.id)
            AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = s.id AND (dr.table_name IN ('sales', 'contracts', 'unknown') OR dr.table_name IS NULL))
        `).catch(() => {});

        // Update aggregate purchases, paid, remaining, status across all customers directly from live payments + active sales
        await executePg(`
          WITH active_payments AS (
            SELECT p.contract_id,
                   ${pgNormName('p.customer_name')} AS norm_name,
                   ${pgPaymentAmtExpr('p')}::float AS amt
            FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
          ),
          by_contract AS (
            SELECT TRIM(contract_id) AS contract_id, SUM(amt)::float AS sum_paid
            FROM active_payments
            WHERE TRIM(COALESCE(contract_id, '')) != ''
            GROUP BY TRIM(contract_id)
          ),
          first_sale_by_name AS (
            SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
              TRIM(s2.id) AS contract_id,
              ${pgNormName('s2.customer_name')} AS norm_name
            FROM sales s2
            WHERE ${pgActiveSalesWhere('s2')}
            ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
          ),
          by_name AS (
            SELECT fs.contract_id, SUM(ap.amt)::float AS sum_paid
            FROM active_payments ap
            JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
            WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
            GROUP BY fs.contract_id
          ),
          live_cust_sales AS (
            SELECT
              ${pgNormName('s.customer_name')} AS norm_name,
              COALESCE(s.total_price, 0)::float AS total_price,
              GREATEST(0, COALESCE(s.total_price, 0) - COALESCE(s.advance_payment, 0))::float AS net_price,
              (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))::float AS live_paid_sum
            FROM sales s
            LEFT JOIN by_contract bc ON bc.contract_id = TRIM(s.id)
            LEFT JOIN by_name bn ON bn.contract_id = TRIM(s.id)
            WHERE ${pgActiveSalesWhere('s')}
          ),
          sale_aggs AS (
            SELECT
              norm_name,
              COALESCE(SUM(total_price), 0)::float AS total_purchases,
              COALESCE(SUM(CASE WHEN net_price > 0 THEN LEAST(net_price, live_paid_sum) ELSE live_paid_sum END), 0)::float AS total_paid,
              COALESCE(SUM(GREATEST(0, net_price - live_paid_sum)), 0)::float AS remaining_balance,
              BOOL_OR(GREATEST(0, net_price - live_paid_sum) > 0 OR (net_price > 0 AND live_paid_sum <= 0)) AS has_active
            FROM live_cust_sales
            GROUP BY norm_name
          )
          UPDATE customers c
          SET
            total_purchases = sa.total_purchases,
            total_paid = sa.total_paid,
            remaining_balance = sa.remaining_balance,
            status = CASE WHEN sa.has_active THEN 'active' ELSE 'completed' END
          FROM sale_aggs sa
          WHERE ${pgNormName('c.name')} = sa.norm_name
        `).catch(() => {});
      }

      // 4. Automatically link and fix any customer contracts with missing list_id or list_name
      await executePg(`
        -- Link by name if list_id is missing
        UPDATE sales s
        SET list_id = cl.id
        FROM customer_lists cl
        WHERE (s.list_id IS NULL OR s.list_id = '' OR s.list_id = 'unknown')
          AND TRIM(LOWER(s.list_name)) = TRIM(LOWER(cl.name));

        -- Link by list_id if list_name is missing
        UPDATE sales s
        SET list_name = cl.name
        FROM customer_lists cl
        WHERE s.list_id = cl.id
          AND (s.list_name IS NULL OR s.list_name = '');

        -- For any remaining sales without valid list_id, assign to primary customer list
        UPDATE sales
        SET list_id = (SELECT id FROM customer_lists ORDER BY order_index ASC, created_at ASC LIMIT 1),
            list_name = (SELECT name FROM customer_lists ORDER BY order_index ASC, created_at ASC LIMIT 1)
        WHERE (list_id IS NULL OR list_id = '' OR list_id = 'unknown')
          AND EXISTS (SELECT 1 FROM customer_lists);

        -- 5a. Propagate explicit location clears from sales -> customers (NO resurrection!)
        UPDATE customers c
        SET latitude = NULL, longitude = NULL, location_address = NULL, location_updated_at = NULL, location_cleared_at = s.location_cleared_at
        FROM sales s
        WHERE (c.id = s.customer_id OR TRIM(LOWER(c.name)) = TRIM(LOWER(s.customer_name)))
          AND s.location_cleared_at IS NOT NULL AND s.location_cleared_at != ''
          AND (s.latitude IS NULL OR s.latitude = 0)
          AND (c.location_updated_at IS NULL OR c.location_updated_at <= s.location_cleared_at)
          AND (c.latitude IS NOT NULL OR c.longitude IS NOT NULL);

        -- 5b. Propagate explicit location clears from customers -> sales (NO resurrection!)
        UPDATE sales s
        SET latitude = NULL, longitude = NULL, location_address = NULL, location_updated_at = NULL, location_cleared_at = c.location_cleared_at
        FROM customers c
        WHERE (c.id = s.customer_id OR TRIM(LOWER(c.name)) = TRIM(LOWER(s.customer_name)))
          AND c.location_cleared_at IS NOT NULL AND c.location_cleared_at != ''
          AND (c.latitude IS NULL OR c.latitude = 0)
          AND (s.location_updated_at IS NULL OR s.location_updated_at <= c.location_cleared_at)
          AND (s.latitude IS NOT NULL OR s.longitude IS NOT NULL);

        -- 5c. Synchronize valid GPS from sales -> customers ONLY if customer location wasn't cleared more recently
        UPDATE customers c
        SET latitude = s.latitude,
            longitude = s.longitude,
            location_address = COALESCE(NULLIF(c.location_address, ''), s.location_address),
            location_updated_at = COALESCE(s.location_updated_at, c.location_updated_at),
            location_cleared_at = NULL
        FROM sales s
        WHERE (c.id = s.customer_id OR TRIM(LOWER(c.name)) = TRIM(LOWER(s.customer_name)))
          AND (c.latitude IS NULL OR c.latitude = 0)
          AND s.latitude IS NOT NULL AND s.latitude != 0
          AND s.longitude IS NOT NULL AND s.longitude != 0
          AND (c.location_cleared_at IS NULL OR c.location_cleared_at = '' OR (s.location_updated_at IS NOT NULL AND s.location_updated_at > c.location_cleared_at));

        -- 5d. Synchronize valid GPS from customers -> sales ONLY if sales location wasn't cleared more recently
        UPDATE sales s
        SET latitude = c.latitude,
            longitude = c.longitude,
            location_address = COALESCE(NULLIF(s.location_address, ''), c.location_address),
            location_updated_at = COALESCE(c.location_updated_at, s.location_updated_at),
            location_cleared_at = NULL
        FROM customers c
        WHERE (c.id = s.customer_id OR TRIM(LOWER(c.name)) = TRIM(LOWER(s.customer_name)))
          AND (s.latitude IS NULL OR s.latitude = 0)
          AND c.latitude IS NOT NULL AND c.latitude != 0
          AND c.longitude IS NOT NULL AND c.longitude != 0
          AND (s.location_cleared_at IS NULL OR s.location_cleared_at = '' OR (c.location_updated_at IS NOT NULL AND c.location_updated_at > s.location_cleared_at));
      `).catch(() => {});

      // Refresh fileDb customers snapshot from PG so FileDB stays 1:1 with PG
      const freshCusts = await executePg(`
        SELECT * FROM customers c
        WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = c.id AND (dr.table_name = 'customers' OR dr.table_name = 'unknown'))
        ORDER BY c.name ASC
      `).catch(() => null);
      if (Array.isArray(freshCusts)) {
        fileDb.setAll("customers", freshCusts);
      }
    } catch (e) {
      console.warn("syncCustomersTableInPg error:", e);
    }
  };

  // --- Contracts API ---
  const syncContractBalancesInPgAndFileDb = async (specificContractIds?: string[]) => {
    const hasSpecific = Array.isArray(specificContractIds) && specificContractIds.length > 0;
    const targetIds = hasSpecific ? specificContractIds.filter(Boolean) : [];

    if (isPgConfigured()) {
      try {
        // Purge only invalid/zero-amount/wrong-prefix/explicitly tombstoned payments (never auto-delete valid payments whose contract may still be syncing)
        await executePg(`
          DELETE FROM payments 
          WHERE ${pgPaymentAmtExpr('payments')} <= 0
             OR id LIKE 'contract_%' OR id LIKE 'emp_%' OR id LIKE 'item_%' OR id LIKE 'fund_%'
             OR id IN (SELECT record_id FROM deleted_records WHERE table_name = 'payments');
        `).catch(() => {});

        // Permanently bind any legacy orphan payments (without contract_id) to at most the earliest active matching contract
        await executePg(`
          WITH first_sale AS (
            SELECT DISTINCT ON (${pgNormName('s.customer_name')})
              TRIM(s.id) AS contract_id,
              ${pgNormName('s.customer_name')} AS norm_name
            FROM sales s
            WHERE ${pgActiveSalesWhere('s')}
            ORDER BY ${pgNormName('s.customer_name')}, s.created_at ASC, s.id ASC
          )
          UPDATE payments p
          SET contract_id = fs.contract_id
          FROM first_sale fs
          WHERE TRIM(COALESCE(p.contract_id, '')) = ''
            AND ${pgNormName('p.customer_name')} = fs.norm_name
            AND fs.norm_name != ''
        `).catch(() => {});

        const whereClause = hasSpecific ? `AND c.id = ANY($1)` : ``;
        const params = hasSpecific ? [targetIds] : [];

        await executePg(`
          WITH active_payments AS (
            SELECT p.contract_id,
                   ${pgNormName('p.customer_name')} AS norm_name,
                   ${pgPaymentAmtExpr('p')}::float AS amt,
                   p.payment_date
            FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
          ),
          by_contract AS (
            SELECT TRIM(contract_id) AS contract_id, SUM(amt)::float AS sum_paid, MAX(payment_date) AS max_date
            FROM active_payments
            WHERE TRIM(COALESCE(contract_id, '')) != ''
            GROUP BY TRIM(contract_id)
          ),
          first_sale_by_name AS (
            SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
              TRIM(s2.id) AS contract_id,
              ${pgNormName('s2.customer_name')} AS norm_name
            FROM sales s2
            WHERE ${pgActiveSalesWhere('s2')}
            ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
          ),
          by_name AS (
            SELECT fs.contract_id, SUM(ap.amt)::float AS sum_paid, MAX(ap.payment_date) AS max_date
            FROM active_payments ap
            JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
            WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
            GROUP BY fs.contract_id
          )
          UPDATE sales c
          SET
            total_paid = CASE
              WHEN GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) > 0
              THEN LEAST(GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)), COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))
              ELSE (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))
            END,
            remaining_balance = GREATEST(0, GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) - (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))),
            last_payment_date = CASE
              WHEN bc.max_date IS NULL THEN bn.max_date
              WHEN bn.max_date IS NULL THEN bc.max_date
              WHEN bc.max_date >= bn.max_date THEN bc.max_date
              ELSE bn.max_date
            END,
            status = CASE
              WHEN GREATEST(0, GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) - (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))) = 0
                AND ((COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0)) > 0 OR GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) = 0)
              THEN 'completed'
              ELSE 'active'
            END,
            completed_at = CASE
              WHEN GREATEST(0, GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) - (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))) = 0
                AND ((COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0)) > 0 OR GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) = 0)
              THEN COALESCE(
                NULLIF(c.completed_at, ''),
                (SELECT COALESCE(NULLIF(p2.created_at, ''), CASE WHEN NULLIF(p2.payment_date, '') IS NOT NULL THEN p2.payment_date || 'T12:00:00.000Z' END)
                 FROM payments p2
                 WHERE ${pgActivePaymentsWhere('p2')}
                   AND (TRIM(COALESCE(p2.contract_id, '')) = TRIM(c.id) OR (TRIM(COALESCE(p2.contract_id, '')) = '' AND ${pgNormName('p2.customer_name')} = ${pgNormName('c.customer_name')}))
                 ORDER BY COALESCE(NULLIF(p2.created_at, ''), p2.payment_date || 'T12:00:00.000Z') DESC
                 LIMIT 1),
                NOW()::text
              )
              ELSE NULL
            END
          FROM (
            SELECT s.id
            FROM sales s
          ) agg
          LEFT JOIN by_contract bc ON bc.contract_id = TRIM(agg.id)
          LEFT JOIN by_name bn ON bn.contract_id = TRIM(agg.id)
          WHERE c.id = agg.id ${whereClause}
        `, params);

        if (!hasSpecific) {
          const pgContracts = await executePg(`
            WITH active_payments AS (
              SELECT p.contract_id,
                     ${pgNormName('p.customer_name')} AS norm_name,
                     ${pgPaymentAmtExpr('p')}::float AS amt,
                     p.payment_date
              FROM payments p
              WHERE ${pgActivePaymentsWhere('p')}
            ),
            by_contract AS (
              SELECT TRIM(contract_id) AS contract_id, COUNT(*)::int AS cnt, SUM(amt)::float AS sum_paid, MAX(payment_date) AS max_date
              FROM active_payments
              WHERE TRIM(COALESCE(contract_id, '')) != ''
              GROUP BY TRIM(contract_id)
            ),
            first_sale_by_name AS (
              SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
                TRIM(s2.id) AS contract_id,
                ${pgNormName('s2.customer_name')} AS norm_name
              FROM sales s2
              WHERE ${pgActiveSalesWhere('s2')}
              ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
            ),
            by_name AS (
              SELECT fs.contract_id, COUNT(*)::int AS cnt, SUM(ap.amt)::float AS sum_paid, MAX(ap.payment_date) AS max_date
              FROM active_payments ap
              JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
              WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
              GROUP BY fs.contract_id
            )
            SELECT
              c.*,
              COALESCE(bc.cnt, 0) + COALESCE(bn.cnt, 0) AS payment_count,
              COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0) AS actual_total_paid,
              CASE
                WHEN bc.max_date IS NULL THEN bn.max_date
                WHEN bn.max_date IS NULL THEN bc.max_date
                WHEN bc.max_date >= bn.max_date THEN bc.max_date
                ELSE bn.max_date
              END AS actual_last_payment_date
            FROM sales c
            LEFT JOIN by_contract bc ON bc.contract_id = TRIM(c.id)
            LEFT JOIN by_name bn ON bn.contract_id = TRIM(c.id)
            WHERE ${pgActiveSalesWhere('c')}
            ORDER BY c.created_at ASC, c.id ASC
          `).catch(() => []);
          if (Array.isArray(pgContracts)) {
            fileDb.setAll("contracts", pgContracts.map(mapContractRow));
          }
          const pgPayments = await executePg(`
            SELECT p.* FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
            ORDER BY p.payment_date DESC, p.created_at DESC, p.id DESC
          `).catch(() => []);
          if (Array.isArray(pgPayments)) {
            fileDb.setAll("payments", pgPayments.map(mapPaymentRow));
          }
        }
        await syncCustomersTableInPg().catch(() => {});
      } catch (err) {
        console.warn("syncContractBalancesInPg error:", err);
      }
    } else {
      try {
        const allContracts = fileDb.get("contracts") || [];
        const allPayments = fileDb.get("payments") || [];
        const updated = allContracts.map((c: any) => {
          const cNameNorm = normalizeEntityName(c.customerName);
          const cIdTrim = String(c.id || '').trim();
          const cPayments = allPayments.filter((p: any) => {
            const pCid = p?.contractId ? String(p.contractId).trim() : '';
            return pCid ? pCid === cIdTrim : Boolean(p?.customerName && cNameNorm && normalizeEntityName(p.customerName) === cNameNorm);
          });
          const paymentsSum = cPayments.reduce((sum: number, p: any) => sum + (Number(p?.amountPaid) || Number(p?.amount_paid) || Number(p?.amount) || 0), 0);
          const net = Math.max(0, (Number(c.totalPrice) || 0) - (Number(c.advancePayment) || 0));
          const totalPaid = net > 0 ? Math.min(net, paymentsSum) : paymentsSum;
          const excessAmount = Math.max(0, paymentsSum - net);
          const remainingBalance = Math.max(0, net - paymentsSum);
          const status = (remainingBalance === 0 && (net === 0 || paymentsSum > 0)) ? 'completed' : 'active';
          const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.createdAt || b.paymentDate || 0).getTime() - new Date(a.createdAt || a.paymentDate || 0).getTime());
          const lastPaymentDate = sorted[0]?.paymentDate || null;
          let completedAt: string | null = null;
          if (status === 'completed') {
            completedAt = c.completedAt || c.completed_at || sorted[0]?.createdAt || (lastPaymentDate ? `${String(lastPaymentDate).split('T')[0]}T12:00:00.000Z` : null) || c.createdAt || new Date().toISOString();
          }
          return {
            ...c,
            totalPaid,
            excessAmount,
            rawTotalPaid: paymentsSum,
            remainingBalance,
            status,
            completedAt,
            lastPaymentDate,
          };
        });
        fileDb.setAll("contracts", updated);
        const existingCustomers = fileDb.get<any>("customers") || [];
        fileDb.setAll("customers", buildCustomersFromContracts(updated, existingCustomers));
      } catch (e) {
        // ignore
      }
    }
  };

  // Targeted contract balance recalculation ONLY for specific contract IDs (zero global deletes/customer sweeps)
  const updateSpecificContractBalancesOnly = async (specificContractIds: string[]) => {
    const targetIds = Array.from(new Set((specificContractIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
    if (targetIds.length === 0) return;

    if (isPgConfigured()) {
      try {
        const updatedRows = await executePg(`
          WITH active_payments AS (
            SELECT p.contract_id,
                   ${pgNormName('p.customer_name')} AS norm_name,
                   ${pgPaymentAmtExpr('p')}::float AS amt,
                   p.payment_date
            FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
              AND (TRIM(COALESCE(p.contract_id, '')) = ANY($1) OR TRIM(COALESCE(p.contract_id, '')) = '')
          ),
          by_contract AS (
            SELECT TRIM(contract_id) AS contract_id, COUNT(*)::int AS cnt, SUM(amt)::float AS sum_paid, MAX(payment_date) AS max_date
            FROM active_payments
            WHERE TRIM(COALESCE(contract_id, '')) = ANY($1)
            GROUP BY TRIM(contract_id)
          ),
          first_sale_by_name AS (
            SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
              TRIM(s2.id) AS contract_id,
              ${pgNormName('s2.customer_name')} AS norm_name
            FROM sales s2
            WHERE ${pgActiveSalesWhere('s2')}
            ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
          ),
          by_name AS (
            SELECT fs.contract_id, COUNT(*)::int AS cnt, SUM(ap.amt)::float AS sum_paid, MAX(ap.payment_date) AS max_date
            FROM active_payments ap
            JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
            WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != '' AND fs.contract_id = ANY($1)
            GROUP BY fs.contract_id
          )
          UPDATE sales c
          SET
            total_paid = CASE
              WHEN GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) > 0
              THEN LEAST(GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)), COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))
              ELSE (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))
            END,
            remaining_balance = GREATEST(0, GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) - (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))),
            last_payment_date = CASE
              WHEN bc.max_date IS NULL THEN bn.max_date
              WHEN bn.max_date IS NULL THEN bc.max_date
              WHEN bc.max_date >= bn.max_date THEN bc.max_date
              ELSE bn.max_date
            END,
            status = CASE
              WHEN GREATEST(0, GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) - (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))) = 0
                AND ((COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0)) > 0 OR GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) = 0)
              THEN 'completed'
              ELSE 'active'
            END,
            completed_at = CASE
              WHEN GREATEST(0, GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) - (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))) = 0
                AND ((COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0)) > 0 OR GREATEST(0, COALESCE(c.total_price, 0) - COALESCE(c.advance_payment, 0)) = 0)
              THEN COALESCE(NULLIF(c.completed_at, ''), NOW()::text)
              ELSE NULL
            END
          FROM (SELECT unnest($1::text[]) AS id) agg
          LEFT JOIN by_contract bc ON bc.contract_id = TRIM(agg.id)
          LEFT JOIN by_name bn ON bn.contract_id = TRIM(agg.id)
          WHERE c.id = agg.id
          RETURNING c.*,
            COALESCE(bc.cnt, 0) + COALESCE(bn.cnt, 0) AS payment_count,
            COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0) AS actual_total_paid,
            CASE
              WHEN bc.max_date IS NULL THEN bn.max_date
              WHEN bn.max_date IS NULL THEN bc.max_date
              WHEN bc.max_date >= bn.max_date THEN bc.max_date
              ELSE bn.max_date
            END AS actual_last_payment_date
        `, [targetIds]).catch(() => null);

        if (Array.isArray(updatedRows) && updatedRows.length > 0) {
          fileDb.upsertMany("contracts", updatedRows.map(mapContractRow));
        }
      } catch (err) {
        console.warn("updateSpecificContractBalancesOnly PG notice:", err);
      }
      return;
    }

    // FileDB fallback for affected contracts only
    try {
      const targetSet = new Set(targetIds);
      const allContracts = fileDb.get<any>("contracts") || [];
      const allPayments = fileDb.get<any>("payments") || [];
      const changedContracts: any[] = [];
      for (const c of allContracts) {
        const cIdTrim = String(c?.id || '').trim();
        if (!cIdTrim || !targetSet.has(cIdTrim)) continue;
        const cNameNorm = normalizeEntityName(c.customerName);
        const cPayments = allPayments.filter((p: any) => {
          const pCid = p?.contractId ? String(p.contractId).trim() : '';
          return pCid ? pCid === cIdTrim : Boolean(p?.customerName && cNameNorm && normalizeEntityName(p.customerName) === cNameNorm);
        });
        const paymentsSum = cPayments.reduce((sum: number, p: any) => sum + (Number(p?.amountPaid) || Number(p?.amount_paid) || Number(p?.amount) || 0), 0);
        const net = Math.max(0, (Number(c.totalPrice) || 0) - (Number(c.advancePayment) || 0));
        const totalPaid = net > 0 ? Math.min(net, paymentsSum) : paymentsSum;
        const remainingBalance = Math.max(0, net - paymentsSum);
        const status = (remainingBalance === 0 && (net === 0 || paymentsSum > 0)) ? 'completed' : 'active';
        const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.createdAt || b.paymentDate || 0).getTime() - new Date(a.createdAt || a.paymentDate || 0).getTime());
        const lastPaymentDate = sorted[0]?.paymentDate || null;
        const completedAt = status === 'completed'
          ? (c.completedAt || c.completed_at || sorted[0]?.createdAt || (lastPaymentDate ? `${String(lastPaymentDate).split('T')[0]}T12:00:00.000Z` : null) || c.createdAt || new Date().toISOString())
          : null;
        changedContracts.push({
          ...c,
          totalPaid,
          excessAmount: Math.max(0, paymentsSum - net),
          rawTotalPaid: paymentsSum,
          remainingBalance,
          status,
          completedAt,
          lastPaymentDate,
        });
      }
      if (changedContracts.length > 0) {
        fileDb.upsertMany("contracts", changedContracts);
      }
    } catch {}
  };

  let housekeepingTimer: ReturnType<typeof setTimeout> | null = null;
  let housekeepingInFlight = false;
  const housekeepingPending = {
    syncCustomers: false,
    resequence: false,
    cleanupDupes: false,
  };

  const scheduleBackgroundHousekeeping = (opts: { syncCustomers?: boolean; resequence?: boolean; cleanupDupes?: boolean }) => {
    if (opts.syncCustomers) housekeepingPending.syncCustomers = true;
    if (opts.resequence) housekeepingPending.resequence = true;
    if (opts.cleanupDupes) housekeepingPending.cleanupDupes = true;
    if (housekeepingTimer) return;
    housekeepingTimer = setTimeout(async () => {
      housekeepingTimer = null;
      if (housekeepingInFlight) {
        scheduleBackgroundHousekeeping({});
        return;
      }
      housekeepingInFlight = true;
      const runCustomers = housekeepingPending.syncCustomers;
      const runReseq = housekeepingPending.resequence;
      const runDupes = housekeepingPending.cleanupDupes;
      housekeepingPending.syncCustomers = false;
      housekeepingPending.resequence = false;
      housekeepingPending.cleanupDupes = false;
      try {
        if (runDupes) await cleanupDuplicateEntities().catch(() => {});
        if (runCustomers) await syncCustomersTableInPg().catch(() => {});
        if (runReseq) await resequenceRecordNumbersInPgAndFileDb().catch(() => {});
        if (runCustomers || runReseq || runDupes) {
          bumpSyncVersion();
        }
      } catch {
      } finally {
        housekeepingInFlight = false;
        if (housekeepingPending.syncCustomers || housekeepingPending.resequence || housekeepingPending.cleanupDupes) {
          scheduleBackgroundHousekeeping({});
        }
      }
    }, 1200);
  };

  app.get(["/api/contracts", "/api/sales"], async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const sql = `
            WITH active_payments AS (
              SELECT p.contract_id,
                     ${pgNormName('p.customer_name')} AS norm_name,
                     ${pgPaymentAmtExpr('p')}::float AS amt,
                     p.payment_date
              FROM payments p
              WHERE ${pgActivePaymentsWhere('p')}
            ),
            by_contract AS (
              SELECT TRIM(contract_id) AS contract_id, COUNT(*)::int AS cnt, SUM(amt)::float AS sum_paid, MAX(payment_date) AS max_date
              FROM active_payments
              WHERE TRIM(COALESCE(contract_id, '')) != ''
              GROUP BY TRIM(contract_id)
            ),
            first_sale_by_name AS (
              SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
                TRIM(s2.id) AS contract_id,
                ${pgNormName('s2.customer_name')} AS norm_name
              FROM sales s2
              WHERE ${pgActiveSalesWhere('s2')}
              ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
            ),
            by_name AS (
              SELECT fs.contract_id, COUNT(*)::int AS cnt, SUM(ap.amt)::float AS sum_paid, MAX(ap.payment_date) AS max_date
              FROM active_payments ap
              JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
              WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
              GROUP BY fs.contract_id
            )
            SELECT
              c.*,
              COALESCE(bc.cnt, 0) + COALESCE(bn.cnt, 0) AS payment_count,
              COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0) AS actual_total_paid,
              CASE
                WHEN bc.max_date IS NULL THEN bn.max_date
                WHEN bn.max_date IS NULL THEN bc.max_date
                WHEN bc.max_date >= bn.max_date THEN bc.max_date
                ELSE bn.max_date
              END AS actual_last_payment_date
            FROM sales c
            LEFT JOIN by_contract bc ON bc.contract_id = TRIM(c.id)
            LEFT JOIN by_name bn ON bn.contract_id = TRIM(c.id)
            WHERE ${pgActiveSalesWhere('c')}
            ORDER BY c.created_at ASC, c.id ASC
          `;
          const rows = await executePgStrict(sql);
          const contracts = (rows || []).map(mapContractRow).filter((c) => c && c.id && String(c.customerName || '').trim() !== '' && !c.id.startsWith('pay_') && !c.id.startsWith('ft_') && !c.id.startsWith('emptx_'));
          if (contracts.length > 0 || (fileDb.get("contracts") || []).length === 0) {
            fileDb.setAll("contracts", contracts);
          }
          return res.json(contracts);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch contracts error, fallback to fileDb:", pgErr);
          }
        }
      }

      if (!isPgConfigured() && !res.locals?.upstreamAttempted && !isUpstreamInCooldown()) {
        await syncFromUpstreamServer(false).catch(() => {});
      }

      const rawContracts = (fileDb.get("contracts") || []).filter((c: any) => c && c.id && String(c.customerName || c.customer_name || '').trim() !== '' && !String(c.id).startsWith('pay_') && !String(c.id).startsWith('fund_') && !String(c.id).startsWith('emp_') && !String(c.id).startsWith('item_') && !String(c.id).startsWith('ft_') && !String(c.id).startsWith('emptx_') && !String(c.id).startsWith('conflict_'));
      const allContracts = assignListOrderedRecordNumbers(rawContracts, fileDb.get("customer_lists") || []);
      const allPayments = fileDb.get("payments") || [];
      const firstContractIdByName = new Map<string, string>();
      const sortedForOrphans = [...allContracts].sort((a: any, b: any) => {
        const ta = new Date(a?.createdAt || 0).getTime();
        const tb = new Date(b?.createdAt || 0).getTime();
        if (ta !== tb) return ta - tb;
        return String(a?.id || '').localeCompare(String(b?.id || ''));
      });
      for (const sc of sortedForOrphans) {
        const nk = normalizeEntityName(sc?.customerName);
        if (nk && !firstContractIdByName.has(nk)) {
          firstContractIdByName.set(nk, String(sc.id || '').trim());
        }
      }
      const contracts = allContracts.map((c: any) => {
        const cNameNorm = normalizeEntityName(c.customerName);
        const cIdTrim = String(c.id || '').trim();
        const isFirstForName = Boolean(cNameNorm && firstContractIdByName.get(cNameNorm) === cIdTrim);
        const cPayments = allPayments.filter((p: any) => {
          const amt = Number(p?.amountPaid) || Number(p?.amount_paid) || Number(p?.amount) || 0;
          if (amt <= 0 || !p?.id || p.id.startsWith('contract_') || p.id.startsWith('emp_') || p.id.startsWith('item_') || p.id.startsWith('fund_')) return false;
          const pCid = p?.contractId ? String(p.contractId).trim() : '';
          if (pCid) return pCid === cIdTrim;
          return isFirstForName && Boolean(p?.customerName && cNameNorm && normalizeEntityName(p.customerName) === cNameNorm);
        });
        const paymentsSum = cPayments.reduce((sum: number, p: any) => sum + (Number(p.amountPaid) || Number(p.amount_paid) || Number(p.amount) || 0), 0);
        const net = Math.max(0, (Number(c.totalPrice) || 0) - (Number(c.advancePayment) || 0));
        const totalPaid = net > 0 ? Math.min(net, paymentsSum) : paymentsSum;
        const excessAmount = Math.max(0, paymentsSum - net);
        const remainingBalance = Math.max(0, net - paymentsSum);
        const status = (remainingBalance === 0 && (net === 0 || paymentsSum > 0)) ? 'completed' : 'active';
        const sorted = [...cPayments].sort((a: any, b: any) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime());
        const lastPaymentDate = sorted[0]?.paymentDate || c.lastPaymentDate || null;
        return {
          ...c,
          recordNumber: c.recordNumber != null ? Number(c.recordNumber) : (c.record_number != null ? Number(c.record_number) : undefined),
          totalPaid,
          excessAmount,
          rawTotalPaid: paymentsSum,
          remainingBalance,
          status,
          lastPaymentDate,
        };
      });
      res.json(contracts);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post(["/api/contracts", "/api/sales"], async (req, res) => {
    try {
      const c = req.body;
      if (c && c.id && (String(c.id).startsWith('pay_') || String(c.id).startsWith('ft_') || String(c.id).startsWith('emptx_') || String(c.id).startsWith('conflict_'))) {
        console.warn(`[POST /api/contracts] Blocked non-contract ID: ${c.id}`);
        return res.status(400).json({ error: 'Invalid contract ID' });
      }
      const id = c.id || `contract_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const rawLat = c.latitude != null ? Number(c.latitude) : (c.lat != null ? Number(c.lat) : null);
      const rawLng = c.longitude != null ? Number(c.longitude) : (c.lng != null ? Number(c.lng) : null);
      const hasValidCoords = rawLat != null && rawLng != null && !isNaN(rawLat) && !isNaN(rawLng) && rawLat !== 0 && rawLng !== 0;

      const recordNumber = await resolveUniqueRecordNumber(id, c.recordNumber ?? c.record_number);

      const saved = fileDb.upsert("contracts", {
        id,
        recordNumber,
        customerName: c.customerName || '',
        customerPhone: c.customerPhone || '',
        customerAddress: c.customerAddress || '',
        itemId: c.itemId || null,
        itemName: c.itemName || '',
        itemQuantity: Number(c.itemQuantity) || 1,
        purchasePrice: Number(c.purchasePrice) || 0,
        listId: c.listId || null,
        listName: c.listName || null,
        totalPrice: Number(c.totalPrice) || 0,
        advancePayment: Number(c.advancePayment) || 0,
        remainingBalance: Number(c.remainingBalance) || 0,
        dailyInstallment: Number(c.dailyInstallment) || 0,
        startDate: c.startDate || new Date().toISOString().split('T')[0],
        notes: c.notes || '',
        status: c.status || 'active',
        lastPaymentDate: c.lastPaymentDate || null,
        totalPaid: Number(c.totalPaid) || 0,
        repName: c.repName || '',
        latitude: hasValidCoords ? rawLat : null,
        longitude: hasValidCoords ? rawLng : null,
        locationAddress: hasValidCoords ? (c.locationAddress || c.location_address || '') : null,
        locationUpdatedAt: hasValidCoords ? (c.locationUpdatedAt || c.location_updated_at || new Date().toISOString()) : null,
        locationClearedAt: hasValidCoords ? null : (c.locationClearedAt ?? c.location_cleared_at ?? null),
        createdAt: c.createdAt || new Date().toISOString(),
        completedAt: c.completedAt || null,
        updatedAt: c.updatedAt || null,
        isEdited: Boolean(c.isEdited)
      });

      await ensureLocationSchemaInPg();
      const sql1 = `INSERT INTO sales (
          id, record_number, customer_name, customer_phone, customer_address, item_id, item_name,
          item_quantity, purchase_price, list_id, list_name, total_price, advance_payment,
          remaining_balance, daily_installment, start_date, notes, status, last_payment_date,
          total_paid, rep_name, created_at, completed_at, updated_at, is_edited,
          latitude, longitude, location_address, location_updated_at, location_cleared_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
        ON CONFLICT (id) DO UPDATE SET
          record_number = COALESCE(NULLIF(sales.record_number, 0), EXCLUDED.record_number),
          customer_name = EXCLUDED.customer_name,
          customer_phone = EXCLUDED.customer_phone,
          customer_address = EXCLUDED.customer_address,
          list_id = EXCLUDED.list_id,
          list_name = EXCLUDED.list_name,
          total_price = EXCLUDED.total_price,
          advance_payment = EXCLUDED.advance_payment,
          remaining_balance = EXCLUDED.remaining_balance,
          daily_installment = EXCLUDED.daily_installment,
          status = EXCLUDED.status,
          total_paid = EXCLUDED.total_paid,
          last_payment_date = EXCLUDED.last_payment_date,
          updated_at = EXCLUDED.updated_at,
          is_edited = EXCLUDED.is_edited,
          latitude = EXCLUDED.latitude,
          longitude = EXCLUDED.longitude,
          location_address = EXCLUDED.location_address,
          location_updated_at = EXCLUDED.location_updated_at,
          location_cleared_at = EXCLUDED.location_cleared_at`;
      const vals = [
        id, saved.recordNumber, saved.customerName, saved.customerPhone, saved.customerAddress, saved.itemId, saved.itemName,
        saved.itemQuantity, saved.purchasePrice, saved.listId, saved.listName,
        saved.totalPrice, saved.advancePayment, saved.remainingBalance, saved.dailyInstallment,
        saved.startDate, saved.notes, saved.status, saved.lastPaymentDate, saved.totalPaid,
        saved.repName, saved.createdAt, saved.completedAt, saved.updatedAt, saved.isEdited,
        saved.latitude, saved.longitude, saved.locationAddress, saved.locationUpdatedAt, saved.locationClearedAt
      ];

      console.log(`[POST /api/contracts] Inserting contract ${id} for customer ${saved.customerName}...`);
      await executePg(sql1, vals);
      await executePg("DELETE FROM deleted_records WHERE record_id = $1", [id]).catch(() => {});
      await upsertCustomerFromSaleInPg(saved).catch(() => {});
      scheduleBackgroundHousekeeping({ resequence: true });
      const updatedSaved = (fileDb.get<any>("contracts") || []).find((x: any) => x.id === id) || saved;
      console.log(`[POST /api/contracts] Inserted ${id} into PostgreSQL successfully.`);

      bumpSyncVersion();
      res.json({ success: true, contract: updatedSaved });
      const priceFmt = Number(updatedSaved.totalPrice || 0).toLocaleString('en-US');
      const instFmt = Number(updatedSaved.dailyInstallment || 0).toLocaleString('en-US');
      void resolvePushListId(updatedSaved.id, updatedSaved.customerName, updatedSaved.listId, updatedSaved.listName)
        .then((saleListId) =>
          broadcastPushNotification({
            title: '🛍️ إشعار مبيع جديد',
            body: `"${updatedSaved.customerName}" - القسط: ${instFmt} د.ع - بقيمة (${priceFmt} د.ع) - ${updatedSaved.itemName || 'مادة'} (${updatedSaved.repName || 'المندوب'})`,
            tag: `sale_${updatedSaved.id}`,
            type: 'sale',
            listId: saleListId,
          })
        )
        .catch(() => {});
    } catch (err: any) {
      console.error(`[POST /api/contracts] Error:`, err);
      res.status(500).json({ error: err.message });
    }
  });

  // Bulk Import Contracts & Payments API with high speed & transactional consistency
  app.post(["/api/contracts/import", "/api/sales/import"], async (req, res) => {
    try {
      const body = req.body || {};
      const contractsList: any[] = Array.isArray(body) ? body : (Array.isArray(body.contracts) ? body.contracts : []);
      const paymentsList: any[] = Array.isArray(body.payments) ? body.payments : [];
      const overwrite = Boolean(body.overwrite);

      if (contractsList.length === 0 && paymentsList.length === 0) {
        return res.json({ success: true, count: 0, paymentsCount: 0, message: 'No contracts provided to import' });
      }

      if (overwrite) {
        await executePg(`DELETE FROM payments WHERE contract_id IS NOT NULL`).catch(() => {});
        await executePg(`DELETE FROM sales`).catch(() => {});
        fileDb.setAll("contracts", []);
      }

      const savedList: any[] = [];
      const savedPayments: any[] = [];
      const importedIdsToUnmark: string[] = [];
      const CHUNK_SIZE = 50;

      const normalizedImportContracts = contractsList
        .filter((c: any) => Boolean(c))
        .map((c: any) => ({
          ...c,
          _resolvedId: c.id || `contract_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        }));
      const batchRecordNums = await allocateBatchRecordNumbers(
        normalizedImportContracts.map((c: any) => ({
          id: c._resolvedId,
          preferred: c.recordNumber ?? c.record_number,
        }))
      );

      for (let i = 0; i < normalizedImportContracts.length; i += CHUNK_SIZE) {
        const chunk = normalizedImportContracts.slice(i, i + CHUNK_SIZE);
        await Promise.all(
          chunk.map(async (c: any) => {
            if (!c) return;
            const id = c._resolvedId;
            const recordNumber = batchRecordNums.get(id) || 1;
            importedIdsToUnmark.push(id);
            const totalPrice = Number(c.totalPrice ?? c.total_price ?? 0) || 0;
            const advancePayment = Number(c.advancePayment ?? c.advance_payment ?? 0) || 0;
            const totalPaid = Number(c.totalPaid ?? c.total_paid ?? 0) || 0;
            const netDue = Math.max(0, totalPrice - advancePayment);
            const remainingBalance = Math.max(
              0,
              c.remainingBalance !== undefined && c.remainingBalance !== null
                ? Number(c.remainingBalance)
                : (c.remaining_balance !== undefined && c.remaining_balance !== null
                    ? Number(c.remaining_balance)
                    : netDue - totalPaid)
            );
            const status = remainingBalance === 0 && (netDue === 0 || totalPaid > 0) ? 'completed' : (c.status || 'active');

            const saved = fileDb.upsert("contracts", {
              id,
              recordNumber,
              customerName: c.customerName || c.customer_name || '',
              customerPhone: c.customerPhone || c.customer_phone || '',
              customerAddress: c.customerAddress || c.customer_address || '',
              itemId: c.itemId || c.item_id || null,
              itemName: c.itemName || c.item_name || '',
              itemQuantity: Number(c.itemQuantity ?? c.item_quantity ?? 1) || 1,
              purchasePrice: Number(c.purchasePrice ?? c.purchase_price ?? 0) || 0,
              listId: c.listId || c.list_id || null,
              listName: c.listName || c.list_name || null,
              totalPrice,
              advancePayment,
              remainingBalance,
              dailyInstallment: Number(c.dailyInstallment ?? c.daily_installment ?? 0) || 0,
              startDate: c.startDate || c.start_date || new Date().toISOString().split('T')[0],
              notes: c.notes || '',
              status,
              lastPaymentDate: c.lastPaymentDate || c.last_payment_date || null,
              totalPaid,
              repName: c.repName || c.rep_name || '',
              createdAt: c.createdAt || c.created_at || new Date().toISOString(),
              completedAt: c.completedAt || c.completed_at || null,
              updatedAt: c.updatedAt || c.updated_at || null,
              isEdited: Boolean(c.isEdited ?? c.is_edited)
            });
            savedList.push(saved);

            const sql = `INSERT INTO sales (
                id, record_number, customer_name, customer_phone, customer_address, item_id, item_name,
                item_quantity, purchase_price, list_id, list_name, total_price, advance_payment,
                remaining_balance, daily_installment, start_date, notes, status, last_payment_date,
                total_paid, rep_name, created_at, completed_at, updated_at, is_edited
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
              ON CONFLICT (id) DO UPDATE SET
                record_number = COALESCE(NULLIF(sales.record_number, 0), EXCLUDED.record_number),
                customer_name = EXCLUDED.customer_name,
                customer_phone = EXCLUDED.customer_phone,
                customer_address = EXCLUDED.customer_address,
                item_id = EXCLUDED.item_id,
                item_name = EXCLUDED.item_name,
                item_quantity = EXCLUDED.item_quantity,
                purchase_price = EXCLUDED.purchase_price,
                list_id = EXCLUDED.list_id,
                list_name = EXCLUDED.list_name,
                total_price = EXCLUDED.total_price,
                advance_payment = EXCLUDED.advance_payment,
                remaining_balance = EXCLUDED.remaining_balance,
                daily_installment = EXCLUDED.daily_installment,
                start_date = EXCLUDED.start_date,
                notes = EXCLUDED.notes,
                status = EXCLUDED.status,
                total_paid = EXCLUDED.total_paid,
                last_payment_date = EXCLUDED.last_payment_date,
                rep_name = EXCLUDED.rep_name,
                completed_at = CASE WHEN EXCLUDED.status = 'completed' THEN COALESCE(NULLIF(sales.completed_at, ''), NULLIF(EXCLUDED.completed_at, '')) ELSE NULL END,
                updated_at = EXCLUDED.updated_at,
                is_edited = EXCLUDED.is_edited`;
            const vals = [
              saved.id, saved.recordNumber, saved.customerName, saved.customerPhone, saved.customerAddress, saved.itemId, saved.itemName,
              saved.itemQuantity, saved.purchasePrice, saved.listId, saved.listName,
              saved.totalPrice, saved.advancePayment, saved.remainingBalance, saved.dailyInstallment,
              saved.startDate, saved.notes, saved.status, saved.lastPaymentDate, saved.totalPaid,
              saved.repName, saved.createdAt, saved.completedAt, saved.updatedAt, saved.isEdited
            ];
            await executePg(sql, vals).catch((e) => console.warn('Bulk contract insert error:', e));
          })
        );
      }

      if (paymentsList.length > 0) {
        for (let i = 0; i < paymentsList.length; i += CHUNK_SIZE) {
          const chunk = paymentsList.slice(i, i + CHUNK_SIZE);
          await Promise.all(
            chunk.map(async (p: any) => {
              if (!p) return;
              const amt = Number(p.amountPaid ?? p.amount_paid ?? p.amount) || 0;
              if (amt <= 0) return;
              const pid = p.id || `pay_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
              importedIdsToUnmark.push(pid);
              const contractId = p.contractId || p.contract_id || '';
              const customerName = p.customerName || p.customer_name || '';
              const paymentDate = p.paymentDate || p.payment_date || new Date().toISOString().split('T')[0];
              const repName = p.repName || p.rep_name || '';
              const note = p.note || '';
              const createdAt = p.createdAt || p.created_at || new Date().toISOString();
              const resolvedFundId = await resolveFundIdForPayment(p.fundId || p.fund_id, contractId);

              const savedP = fileDb.upsert("payments", {
                id: pid,
                contractId,
                customerName,
                amount: amt,
                amountPaid: amt,
                paymentDate,
                repName,
                note,
                fundId: resolvedFundId,
                updatedAt: p.updatedAt || null,
                createdAt,
                isEdited: Boolean(p.isEdited ?? p.is_edited),
              });
              savedPayments.push(savedP);

              await executePg(
                `INSERT INTO payments (id, contract_id, customer_name, amount, amount_paid, payment_date, rep_name, note, fund_id, updated_at, created_at, is_edited)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                 ON CONFLICT (id) DO UPDATE SET
                   contract_id = EXCLUDED.contract_id,
                   customer_name = EXCLUDED.customer_name,
                   amount = EXCLUDED.amount,
                   amount_paid = EXCLUDED.amount_paid,
                   payment_date = EXCLUDED.payment_date,
                   rep_name = EXCLUDED.rep_name,
                   note = EXCLUDED.note,
                   fund_id = EXCLUDED.fund_id`,
                [pid, contractId, customerName, amt, amt, paymentDate, repName, note, resolvedFundId, p.updatedAt || null, createdAt, Boolean(p.isEdited ?? p.is_edited)]
              ).catch((e) => console.warn('Bulk payment insert error:', e));
            })
          );
        }
      }

      if (importedIdsToUnmark.length > 0 && isPgConfigured()) {
        await executePg(`DELETE FROM deleted_records WHERE record_id = ANY($1)`, [importedIdsToUnmark]).catch(() => {});
      }

      if (savedPayments.length > 0) {
        await recalculateAllFundBalancesInPg().catch(() => {});
        await syncContractBalancesInPgAndFileDb().catch(() => {});
      } else {
        await syncCustomersTableInPg().catch(() => {});
      }
      await resequenceRecordNumbersInPgAndFileDb();

      bumpSyncVersion();
      res.json({
        success: true,
        count: savedList.length,
        paymentsCount: savedPayments.length,
        message: `Successfully imported ${savedList.length} contracts and ${savedPayments.length} payments`,
      });
    } catch (err: any) {
      console.error('[POST /api/contracts/import] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.put(["/api/contracts/:id", "/api/sales/:id"], async (req, res) => {
    try {
      const { id } = req.params;
      if (id && (String(id).startsWith('pay_') || String(id).startsWith('ft_') || String(id).startsWith('emptx_') || String(id).startsWith('conflict_'))) {
        console.warn(`[PUT /api/contracts/:id] Blocked non-contract ID: ${id}`);
        return res.status(400).json({ error: 'Invalid contract ID' });
      }
      await ensureLocationSchemaInPg();
      const updates = req.body || {};
      const fieldMap: Record<string, string> = {
        recordNumber: 'record_number',
        record_number: 'record_number',
        customerName: 'customer_name',
        customerPhone: 'customer_phone',
        customerAddress: 'customer_address',
        itemId: 'item_id',
        itemName: 'item_name',
        itemQuantity: 'item_quantity',
        purchasePrice: 'purchase_price',
        listId: 'list_id',
        listName: 'list_name',
        totalPrice: 'total_price',
        advancePayment: 'advance_payment',
        remainingBalance: 'remaining_balance',
        dailyInstallment: 'daily_installment',
        startDate: 'start_date',
        notes: 'notes',
        status: 'status',
        lastPaymentDate: 'last_payment_date',
        totalPaid: 'total_paid',
        repName: 'rep_name',
        createdAt: 'created_at',
        completedAt: 'completed_at',
        updatedAt: 'updated_at',
        isEdited: 'is_edited',
        // Also support snake_case keys if passed directly
        customer_name: 'customer_name',
        customer_phone: 'customer_phone',
        customer_address: 'customer_address',
        item_id: 'item_id',
        item_name: 'item_name',
        item_quantity: 'item_quantity',
        purchase_price: 'purchase_price',
        list_id: 'list_id',
        list_name: 'list_name',
        total_price: 'total_price',
        advance_payment: 'advance_payment',
        remaining_balance: 'remaining_balance',
        daily_installment: 'daily_installment',
        start_date: 'start_date',
        last_payment_date: 'last_payment_date',
        total_paid: 'total_paid',
        rep_name: 'rep_name',
        created_at: 'created_at',
        completed_at: 'completed_at',
        updated_at: 'updated_at',
        is_edited: 'is_edited',
        latitude: 'latitude',
        lat: 'latitude',
        longitude: 'longitude',
        lng: 'longitude',
        locationAddress: 'location_address',
        location_address: 'location_address',
        locationUpdatedAt: 'location_updated_at',
        location_updated_at: 'location_updated_at',
        locationClearedAt: 'location_cleared_at',
        location_cleared_at: 'location_cleared_at'
      };

      const hasLatOrLng =
        updates.latitude !== undefined ||
        updates.longitude !== undefined ||
        updates.lat !== undefined ||
        updates.lng !== undefined;

      const normalizedUpdates: Record<string, any> = { ...updates };
      let newLat: number | null = null;
      let newLng: number | null = null;
      let isClearingLocation = false;
      let newLocAddress: string | null = null;
      let newLocUpdated: string | null = null;
      let newLocCleared: string | null = null;

      if (hasLatOrLng) {
        const rawLat = updates.latitude !== undefined ? updates.latitude : updates.lat;
        const rawLng = updates.longitude !== undefined ? updates.longitude : updates.lng;
        isClearingLocation =
          rawLat == null ||
          rawLng == null ||
          Number(rawLat) === 0 ||
          Number(rawLng) === 0 ||
          isNaN(Number(rawLat)) ||
          isNaN(Number(rawLng));
        const nowIso = new Date().toISOString();
        newLat = isClearingLocation ? null : Number(rawLat);
        newLng = isClearingLocation ? null : Number(rawLng);
        newLocAddress = isClearingLocation ? null : (updates.locationAddress ?? updates.location_address ?? null);
        newLocUpdated = isClearingLocation ? null : (updates.locationUpdatedAt ?? updates.location_updated_at ?? nowIso);
        newLocCleared = isClearingLocation ? (updates.locationClearedAt ?? updates.location_cleared_at ?? nowIso) : null;

        normalizedUpdates.latitude = newLat;
        normalizedUpdates.longitude = newLng;
        normalizedUpdates.locationAddress = newLocAddress;
        normalizedUpdates.locationUpdatedAt = newLocUpdated;
        normalizedUpdates.locationClearedAt = newLocCleared;
        delete normalizedUpdates.lat;
        delete normalizedUpdates.lng;
        delete normalizedUpdates.location_address;
        delete normalizedUpdates.location_updated_at;
        delete normalizedUpdates.location_cleared_at;
      }

      fileDb.update("contracts", id, normalizedUpdates);

      const setClauses: string[] = [];
      const values: any[] = [];
      let idx = 1;
      const addedCols = new Set<string>();

      for (const [k, v] of Object.entries(normalizedUpdates)) {
        if (k === 'id') continue;
        const col = fieldMap[k];
        if (col && !addedCols.has(col)) {
          addedCols.add(col);
          if (col === 'completed_at') {
            if (v === null || v === undefined || v === '') {
              setClauses.push(`completed_at = NULL`);
            } else {
              setClauses.push(`completed_at = COALESCE(NULLIF(completed_at, ''), $${idx++})`);
              values.push(v);
            }
          } else {
            setClauses.push(`${col} = $${idx++}`);
            values.push(v);
          }
        }
      }

      if (setClauses.length > 0) {
        values.push(id);
        const updatedRows = await executePg(
          `UPDATE sales SET ${setClauses.join(', ')} WHERE id = $${idx} RETURNING *`,
          values
        );
        await executePg("DELETE FROM deleted_records WHERE record_id = $1", [id]).catch(() => {});

        if (hasLatOrLng) {
          await executePg(`
            UPDATE customers
            SET latitude = $1,
                longitude = $2,
                location_address = $3,
                location_updated_at = $4,
                location_cleared_at = $5
            WHERE id IN (SELECT customer_id FROM sales WHERE id = $6 AND customer_id IS NOT NULL)
               OR TRIM(LOWER(name)) IN (SELECT TRIM(LOWER(customer_name)) FROM sales WHERE id = $6)
          `, [newLat, newLng, newLocAddress, newLocUpdated, newLocCleared, id]).catch(() => {});

          // Also update in fileDb customers
          const allCusts = fileDb.get<any>("customers") || [];
          const matchedSale = (fileDb.get<any>("contracts") || []).find((c: any) => c.id === id);
          let custChanged = false;
          for (let i = 0; i < allCusts.length; i++) {
            if (
              (matchedSale?.customerId && allCusts[i].id === matchedSale.customerId) ||
              (matchedSale?.customerName && allCusts[i].name && allCusts[i].name.trim().toLowerCase() === matchedSale.customerName.trim().toLowerCase()) ||
              allCusts[i].id === id
            ) {
              allCusts[i].latitude = newLat;
              allCusts[i].longitude = newLng;
              allCusts[i].location_address = newLocAddress;
              allCusts[i].location_updated_at = newLocUpdated;
              allCusts[i].location_cleared_at = newLocCleared;
              custChanged = true;
            }
          }
          if (custChanged) {
            fileDb.setAll("customers", allCusts);
          }

          if (isClearingLocation) {
            await executePg(`
              UPDATE payments
              SET latitude = NULL, longitude = NULL
              WHERE contract_id = $1
                 OR TRIM(LOWER(customer_name)) IN (SELECT TRIM(LOWER(customer_name)) FROM sales WHERE id = $1)
            `, [id]).catch(() => {});

            // Also clear in fileDb payments
            const allP = fileDb.get<any>("payments") || [];
            let pChanged = false;
            const targetNameLower = matchedSale?.customerName ? String(matchedSale.customerName).trim().toLowerCase() : '';
            for (let i = 0; i < allP.length; i++) {
              const payNameLower = allP[i].customerName ? String(allP[i].customerName).trim().toLowerCase() : '';
              if (allP[i].contractId === id || (targetNameLower && payNameLower === targetNameLower)) {
                if (allP[i].latitude != null || allP[i].longitude != null) {
                  allP[i].latitude = null;
                  allP[i].longitude = null;
                  pChanged = true;
                }
              }
            }
            if (pChanged) {
              fileDb.setAll("payments", allP);
            }
          }
        }

        const updatedRow = Array.isArray(updatedRows) && updatedRows[0] ? mapContractRow(updatedRows[0]) : (fileDb.get<any>("contracts") || []).find((c: any) => c.id === id);
        if (updatedRow) {
          await upsertCustomerFromSaleInPg({
            ...updatedRow,
            ...(hasLatOrLng ? {
              latitude: newLat,
              longitude: newLng,
              locationAddress: newLocAddress,
              locationUpdatedAt: newLocUpdated,
              locationClearedAt: newLocCleared,
            } : {}),
          }).catch(() => {});
        }
      }

      if (
        updates.listId !== undefined ||
        updates.list_id !== undefined ||
        updates.listName !== undefined ||
        updates.list_name !== undefined ||
        updates.createdAt !== undefined ||
        updates.created_at !== undefined
      ) {
        scheduleBackgroundHousekeeping({ resequence: true });
      }

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      console.error(`[PUT /api/contracts/:id] Error:`, err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete(["/api/contracts", "/api/sales", "/api/customers"], async (req, res) => {
    try {
      fileDb.setAll("contracts", []);
      fileDb.setAll("customers", []);
      fileDb.setAll("payments", []);
      fileDb.setAll("payment_conflicts", []);
      if (isPgConfigured()) {
        await executePg(`DELETE FROM payments`).catch(() => {});
        await executePg(`DELETE FROM payment_conflicts`).catch(() => {});
        await executePg(`DELETE FROM sales`).catch(() => {});
        await executePg(`DELETE FROM customers`).catch(() => {});
        await executePg(`DELETE FROM deleted_records WHERE table_name IN ('sales', 'contracts', 'customers', 'payments')`).catch(() => {});
      }
      bumpSyncVersion();
      res.json({ success: true, message: "All customers, contracts and payments deleted successfully" });
    } catch (err: any) {
      console.error('[DELETE /api/contracts] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete(["/api/contracts/:id", "/api/sales/:id"], async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("contracts", id);
      const allPay = fileDb.get("payments") || [];
      fileDb.setAll("payments", allPay.filter((p: any) => p.contractId !== id));

      // 1. Tombstone contract/sale in deleted_records
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'sales'), ($1, 'contracts') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});

      // 2. Fetch contract & customer details before deleting
      const contractDetails = await executePg(
        `SELECT customer_id, customer_name FROM sales WHERE id = $1 UNION SELECT customer_id, customer_name FROM contracts WHERE id = $1`,
        [id]
      ).catch(() => []);

      // 3. Register and delete associated payments + reverse fund transactions
      const relPayments = await executePg(`SELECT id, fund_id, amount, amount_paid, customer_name, rep_name, payment_date FROM payments WHERE contract_id = $1`, [id]).catch(() => []);
      if (Array.isArray(relPayments) && relPayments.length > 0) {
        for (const rp of relPayments) {
          if (rp?.id) {
            await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payments') ON CONFLICT (record_id) DO NOTHING`, [rp.id]).catch(() => {});
            const amt = Number(rp.amount_paid ?? rp.amount) || 0;
            const targetFundId = await resolveFundIdForPayment(rp.fund_id, id, rp.customer_name);
            if (targetFundId && amt > 0) {
              await recordPaymentFundAdjustment(rp.id, targetFundId, amt, rp.customer_name || '', rp.rep_name || '', rp.payment_date || '', true).catch(() => {});
            }
          }
        }
      }

      // 4. Delete from sales, contracts, and payments
      await executePg(`DELETE FROM sales WHERE id = $1`, [id]).catch(() => {});
      await executePg(`DELETE FROM contracts WHERE id = $1`, [id]).catch(() => {});
      await executePg(`DELETE FROM payments WHERE contract_id = $1`, [id]).catch(() => {});

      // 5. If the customer has no other active contracts, also delete from customers table
      if (Array.isArray(contractDetails) && contractDetails.length > 0) {
        for (const cd of contractDetails) {
          const custId = cd.customer_id;
          const custName = cd.customer_name;
          const hasOtherContracts = await executePg(
            `SELECT 1 FROM sales WHERE id != $1
               AND (customer_id = $2 OR ${pgNormName('customer_name')} = ${pgNormName('$3')})
               AND ${pgActiveSalesWhere('sales')}
             LIMIT 1`,
            [id, custId || '', custName || '']
          ).catch(() => []);

          if (!hasOtherContracts || hasOtherContracts.length === 0) {
            if (custId) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customers') ON CONFLICT (record_id) DO NOTHING`, [custId]).catch(() => {});
              await executePg(`DELETE FROM customers WHERE id = $1`, [custId]).catch(() => {});
              fileDb.delete("customers", custId);
            }
            if (custName) {
              const matchingCusts = await executePg(
                `SELECT id FROM customers WHERE ${pgNormName('name')} = ${pgNormName('$1')}`,
                [custName]
              ).catch(() => []);
              for (const mc of (matchingCusts || [])) {
                if (mc?.id) {
                  await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customers') ON CONFLICT (record_id) DO NOTHING`, [mc.id]).catch(() => {});
                  fileDb.delete("customers", mc.id);
                }
              }
              await executePg(
                `DELETE FROM customers WHERE ${pgNormName('name')} = ${pgNormName('$1')}`,
                [custName]
              ).catch(() => {});
            }
          }
        }
      }

      await syncCustomersTableInPg().catch(() => {});
      await recalculateAllFundBalancesInPg().catch(() => {});
      await resequenceRecordNumbersInPgAndFileDb();
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Payments API ---
  app.get("/api/payments", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict(`
            SELECT p.*, COALESCE(NULLIF(p.customer_name, ''), s.customer_name, '') AS resolved_customer_name
            FROM payments p
            LEFT JOIN sales s ON TRIM(p.contract_id) = TRIM(s.id)
            WHERE ${pgActivePaymentsWhere('p')}
            ORDER BY p.payment_date DESC, p.created_at DESC, p.id DESC
          `);
          const payments = (rows || []).map(mapPaymentRow).filter((p: any) => p.amountPaid > 0);
          if (payments.length > 0 || (fileDb.get("payments") || []).length === 0) {
            fileDb.setAll("payments", payments);
          }
          return res.json(payments);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch payments error, fallback to fileDb:", pgErr);
          }
        }
      }
      const filePayments = (fileDb.get("payments") || []).map(mapPaymentRow).filter((p: any) => p.amountPaid > 0);
      res.json(filePayments);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/receipt/:id", async (req, res) => {
    try {
      const { id } = req.params;
      let payment: any = null;
      let contract: any = null;

      if (isPgConfigured()) {
        try {
          const pRows = await executePg(`
            SELECT p.*, COALESCE(NULLIF(p.customer_name, ''), c.customer_name, s.customer_name, '') AS resolved_customer_name
            FROM payments p
            LEFT JOIN contracts c ON p.contract_id = c.id
            LEFT JOIN sales s ON p.contract_id = s.id
            WHERE p.id = $1 OR TRIM(p.id) = TRIM($1)
            LIMIT 1
          `, [id]);
          if (pRows && pRows.length > 0) {
            payment = mapPaymentRow(pRows[0]);
          }

          if (payment?.contractId) {
            let cRows = await executePg(`SELECT * FROM sales WHERE id = $1 LIMIT 1`, [payment.contractId]).catch(() => []);
            if (!cRows || cRows.length === 0) {
              cRows = await executePg(`SELECT * FROM contracts WHERE id = $1 LIMIT 1`, [payment.contractId]).catch(() => []);
            }
            if (cRows && cRows.length > 0) {
              contract = mapContractRow(cRows[0]);
            }
          }
        } catch (e) {
          console.warn('Error fetching receipt from PG:', e);
        }
      }

      if (!payment) {
        const filePayments = fileDb.get<any>("payments") || [];
        const found = filePayments.find((p: any) => p.id === id || String(p.id).trim() === String(id).trim());
        if (found) payment = mapPaymentRow(found);
      }

      if (!payment) {
        return res.status(404).json({ error: "Receipt not found" });
      }

      if (!contract && payment.contractId) {
        const fileContracts = fileDb.get<any>("contracts") || [];
        const foundC = fileContracts.find((c: any) => c.id === payment.contractId);
        if (foundC) contract = mapContractRow(foundC);
      }

      const amt = Number(payment.amountPaid || payment.amount || 0);
      const totalPrice = Number(contract?.totalPrice || 0);
      let totalPaid = Number(contract?.totalPaid || amt);
      let remainingBalance = Number(contract?.remainingBalance || 0);

      if (isPgConfigured() && payment?.contractId) {
        try {
          const sumRows = await executePg(`
            SELECT COALESCE(SUM(amount), 0) AS cumulative_paid
            FROM payments
            WHERE contract_id = $1 AND (created_at <= $2 OR id = $3)
          `, [payment.contractId, payment.createdAt || new Date().toISOString(), payment.id]);
          if (sumRows && sumRows.length > 0 && sumRows[0].cumulative_paid != null) {
            totalPaid = Number(sumRows[0].cumulative_paid);
            const netFinanced = Math.max(0, totalPrice - Number(contract?.advancePayment || 0));
            remainingBalance = Math.max(0, netFinanced - totalPaid);
          }
        } catch (sumErr) {}
      }

      let resolvedTemplate = contract?.receiptTemplate;
      if (!resolvedTemplate) {
        const listId = contract?.listId;
        const listName = contract?.listName;
        if (listId || listName) {
          const fileLists = fileDb.get<any>("customer_lists") || [];
          const targetList = fileLists.find((l: any) => l.id === listId || l.name === listName);
          if (targetList?.receiptTemplate || targetList?.receipt_template) {
            resolvedTemplate = targetList.receiptTemplate || targetList.receipt_template;
          }
        }
      }
      if (!resolvedTemplate && isPgConfigured() && (contract?.listId || contract?.listName)) {
        try {
          const lRows = await executePg(
            `SELECT receipt_template FROM customer_lists WHERE id = $1 OR name = $2 LIMIT 1`,
            [contract?.listId || '', contract?.listName || '']
          ).catch(() => []);
          if (lRows && lRows.length > 0 && lRows[0].receipt_template) {
            resolvedTemplate = lRows[0].receipt_template;
          }
        } catch (e) {}
      }

      res.json({
        id: payment.id,
        customerName: payment.customerName || contract?.customerName || 'زبون',
        customerPhone: contract?.customerPhone || '',
        itemName: contract?.itemName || 'قسط',
        totalPrice,
        totalPaid,
        remainingBalance,
        paidAmount: amt,
        paymentDate: payment.paymentDate,
        paymentTime: payment.paymentTime || '',
        timeStr: payment.paymentTime || '',
        repName: payment.repName || '',
        note: payment.note || '',
        template: resolvedTemplate || 'template_1',
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/statement/:id", async (req, res) => {
    try {
      const { id } = req.params;
      let contract: any = null;
      let payments: any[] = [];

      if (isPgConfigured()) {
        try {
          let cRows = await executePg(`SELECT * FROM sales WHERE id = $1 LIMIT 1`, [id]).catch(() => []);
          if (!cRows || cRows.length === 0) {
            cRows = await executePg(`SELECT * FROM contracts WHERE id = $1 LIMIT 1`, [id]).catch(() => []);
          }
          if (cRows && cRows.length > 0) {
            contract = mapContractRow(cRows[0]);
          } else {
            let cRowsByName = await executePg(`SELECT * FROM sales WHERE customer_name = $1 LIMIT 1`, [id]).catch(() => []);
            if (!cRowsByName || cRowsByName.length === 0) {
              cRowsByName = await executePg(`SELECT * FROM contracts WHERE customer_name = $1 LIMIT 1`, [id]).catch(() => []);
            }
            if (cRowsByName && cRowsByName.length > 0) {
              contract = mapContractRow(cRowsByName[0]);
            }
          }

          const targetContractId = contract?.id || id;
          const pRows = await executePg(`
            SELECT * FROM payments 
            WHERE contract_id = $1 OR contract_id = $2
            ORDER BY payment_date ASC, created_at ASC
          `, [id, targetContractId]);
          if (pRows && Array.isArray(pRows)) {
            payments = pRows.map(mapPaymentRow);
          }
        } catch (e) {
          console.warn('Error fetching statement from PG:', e);
        }
      }

      if (!contract) {
        const fileContracts = fileDb.get<any>("contracts") || [];
        const foundC = fileContracts.find((c: any) => c.id === id || c.customerName === id);
        if (foundC) contract = mapContractRow(foundC);
      }

      if (payments.length === 0) {
        const filePayments = fileDb.get<any>("payments") || [];
        const targetId = contract?.id || id;
        payments = filePayments
          .filter((p: any) => p.contractId === id || p.contractId === targetId || p.contract_id === id || p.contract_id === targetId)
          .map(mapPaymentRow);
      }

      if (!contract && payments.length === 0) {
        return res.status(404).json({ error: "Customer statement not found" });
      }

      const totalPrice = Number(contract?.totalPrice || 0);
      const advancePayment = Number(contract?.advancePayment || 0);
      const netDue = Math.max(0, totalPrice - advancePayment);
      const totalPaid = payments.reduce((sum, p) => sum + (Number(p.amountPaid || p.amount || 0) || 0), 0);
      const remainingBalance = Math.max(0, (netDue > 0 ? netDue : (contract?.remainingBalance != null ? Number(contract.remainingBalance) : 0)) - totalPaid);
      const isFinished = remainingBalance <= 0;

      res.json({
        contract: contract || {
          id,
          customerName: payments[0]?.customerName || 'زبون',
          customerPhone: (payments[0] as any)?.customerPhone || '',
          itemName: 'قسط',
          totalPrice,
          advancePayment,
          totalPaid,
          remainingBalance,
          status: isFinished ? 'completed' : 'active',
        },
        payments,
        totalPrice,
        advancePayment,
        totalPaid,
        remainingBalance,
        isFinished,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/payments", async (req, res) => {
    try {
      const p = req.body;
      const amountVal = Number(p.amount ?? p.amountPaid) || 0;
      if (amountVal <= 0) {
        return res.status(400).json({ error: "Payment amount must be greater than zero" });
      }
      const id = p.id || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? `pay_${crypto.randomUUID()}` : `pay_${Date.now()}_${Math.random().toString(36).substring(2, 11)}_${Math.random().toString(36).substring(2, 11)}`);
      const contractId = p.contractId || '';
      let customerName = p.customerName || '';
      if (!customerName && contractId) {
        const cRow = (fileDb.get<any>("contracts") || []).find((c: any) => c.id === contractId);
        if (cRow?.customerName) customerName = cRow.customerName;
      }
      const paymentDate = p.paymentDate || new Date().toISOString().split('T')[0];
      const repName = p.repName || '';
      const note = p.note || '';
      const createdAt = p.createdAt || new Date().toISOString();
      const isEdited = Boolean(p.isEdited);

      const resolvedFundId = await resolveFundIdForPayment(p.fundId, contractId);

      const latitude = p.latitude != null ? Number(p.latitude) : null;
      const longitude = p.longitude != null ? Number(p.longitude) : null;

      const saved = fileDb.upsert("payments", {
        id,
        contractId,
        customerName,
        amount: amountVal,
        amountPaid: amountVal,
        paymentDate,
        repName,
        note,
        fundId: resolvedFundId,
        latitude: latitude != null ? latitude : undefined,
        longitude: longitude != null ? longitude : undefined,
        updatedAt: p.updatedAt || null,
        createdAt,
        isEdited
      });

      const sql1 = `INSERT INTO payments (id, contract_id, customer_name, amount, amount_paid, payment_date, rep_name, note, fund_id, updated_at, created_at, is_edited, latitude, longitude)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE SET
           contract_id = COALESCE(NULLIF(EXCLUDED.contract_id, ''), payments.contract_id),
           customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), payments.customer_name),
           amount = EXCLUDED.amount,
           amount_paid = EXCLUDED.amount_paid,
           payment_date = COALESCE(NULLIF(EXCLUDED.payment_date, ''), payments.payment_date),
           rep_name = COALESCE(NULLIF(EXCLUDED.rep_name, ''), payments.rep_name),
           note = COALESCE(EXCLUDED.note, payments.note),
           fund_id = COALESCE(EXCLUDED.fund_id, payments.fund_id),
           updated_at = EXCLUDED.updated_at,
           is_edited = EXCLUDED.is_edited,
           latitude = COALESCE(EXCLUDED.latitude, payments.latitude),
           longitude = COALESCE(EXCLUDED.longitude, payments.longitude)`;
      const vals = [id, contractId, customerName, amountVal, amountVal, paymentDate, repName, note, resolvedFundId, p.updatedAt || null, createdAt, isEdited, latitude, longitude];

      if (isPgConfigured()) {
        try {
          await executePgStrict(sql1, vals);
        } catch (pgErr: any) {
          console.error(`[POST /api/payments] PostgreSQL write failed for ${id}:`, pgErr?.message || pgErr);
          return res.status(503).json({
            success: false,
            error: "Database write failed, please retry",
            retryable: true,
          });
        }
      }

      const paySideTasks: Promise<any>[] = [
        executePg("DELETE FROM deleted_records WHERE record_id = $1", [id]).catch(() => {}),
      ];

      // If payment has GPS location, immediately reflect it as the customer's location on the map
      if (contractId && latitude != null && longitude != null && !isNaN(latitude) && !isNaN(longitude) && latitude !== 0 && longitude !== 0) {
        const nowIso = new Date().toISOString();
        const locAddress = p.locationAddress || p.location_address || null;
        paySideTasks.push(
          ensureLocationSchemaInPg().then(() =>
            Promise.all([
              executePg(`
                UPDATE sales 
                SET latitude = $1,
                    longitude = $2,
                    location_address = COALESCE($3, location_address),
                    location_updated_at = $4,
                    location_cleared_at = NULL
                WHERE id = $5
              `, [latitude, longitude, locAddress, nowIso, contractId]).catch(() => {}),
              executePg(`
                UPDATE customers 
                SET latitude = $1,
                    longitude = $2,
                    location_address = COALESCE($3, location_address),
                    location_updated_at = $4,
                    location_cleared_at = NULL
                WHERE id IN (SELECT customer_id FROM sales WHERE id = $5 AND customer_id IS NOT NULL)
                   OR TRIM(LOWER(name)) IN (SELECT TRIM(LOWER(customer_name)) FROM sales WHERE id = $5)
              `, [latitude, longitude, locAddress, nowIso, contractId]).catch(() => {}),
            ])
          ).catch(() => {})
        );

        const allC = fileDb.get<any>("contracts") || [];
        const cIdx = allC.findIndex((x: any) => x.id === contractId);
        if (cIdx !== -1) {
          allC[cIdx] = {
            ...allC[cIdx],
            latitude,
            longitude,
            ...(locAddress ? { locationAddress: locAddress } : {}),
            locationUpdatedAt: nowIso,
            locationClearedAt: null,
          };
          fileDb.setAll("contracts", allC);
        }
      }

      // Adjust fund balance and update contract balances concurrently
      if (resolvedFundId && amountVal > 0) {
        paySideTasks.push(
          recordPaymentFundAdjustment(id, resolvedFundId, amountVal, customerName, repName, paymentDate, false).catch(() => {})
        );
      }
      if (contractId) {
        paySideTasks.push(updateSpecificContractBalancesOnly([contractId]).catch(() => {}));
        scheduleBackgroundHousekeeping({ syncCustomers: true });
      } else {
        paySideTasks.push(syncContractBalancesInPgAndFileDb(undefined).catch(() => {}));
      }

      await Promise.all(paySideTasks);
      bumpSyncVersion();

      res.json({ success: true, payment: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/payments/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      let existingPayment = (fileDb.get<any>("payments") || []).find((p: any) => p.id === id);
      if (!existingPayment && isPgConfigured()) {
        const rows = await executePg("SELECT * FROM payments WHERE id = $1 LIMIT 1", [id]).catch(() => []);
        if (rows && rows.length > 0) existingPayment = mapPaymentRow(rows[0]);
      }

      const oldAmt = Number(existingPayment?.amountPaid ?? existingPayment?.amount) || 0;
      const rawAmt = updates.amount !== undefined ? updates.amount : (updates.amountPaid !== undefined ? updates.amountPaid : updates.amount_paid);
      const newAmt = (rawAmt !== undefined && rawAmt !== null && rawAmt !== '' && !isNaN(Number(rawAmt)))
        ? Number(rawAmt)
        : oldAmt;
      const diff = newAmt - oldAmt;
      const contractId = updates.contractId || updates.contract_id || existingPayment?.contractId;
      const resolvedFundId = await resolveFundIdForPayment(updates.fundId || existingPayment?.fundId, contractId);

      if (resolvedFundId) {
        const cName = updates.customerName || updates.customer_name || existingPayment?.customerName || '';
        const rName = updates.repName || updates.rep_name || existingPayment?.repName || '';
        const pDate = updates.paymentDate || updates.payment_date || existingPayment?.paymentDate || '';
        await recordPaymentFundAdjustment(id, resolvedFundId, newAmt, cName, rName, pDate, false);
      }

      fileDb.update("payments", id, { ...updates, amount: newAmt, amountPaid: newAmt, fundId: resolvedFundId || updates.fundId });

      const fieldMap: Record<string, string> = {
        contractId: 'contract_id',
        contract_id: 'contract_id',
        customerName: 'customer_name',
        customer_name: 'customer_name',
        amountPaid: 'amount',
        amount: 'amount',
        paymentDate: 'payment_date',
        payment_date: 'payment_date',
        repName: 'rep_name',
        rep_name: 'rep_name',
        note: 'note',
        fundId: 'fund_id',
        fund_id: 'fund_id',
        updatedAt: 'updated_at',
        updated_at: 'updated_at',
        createdAt: 'created_at',
        created_at: 'created_at',
        isEdited: 'is_edited',
        is_edited: 'is_edited'
      };

      const setClauses: string[] = [];
      const values: any[] = [];
      let idx = 1;
      const addedCols = new Set<string>();

      if (updates.amount !== undefined || updates.amountPaid !== undefined || updates.amount_paid !== undefined) {
        setClauses.push(`amount = $${idx++}`);
        values.push(newAmt);
        setClauses.push(`amount_paid = $${idx++}`);
        values.push(newAmt);
        addedCols.add('amount');
        addedCols.add('amount_paid');
      }

      if (resolvedFundId && !updates.fundId && !updates.fund_id) {
        setClauses.push(`fund_id = $${idx++}`);
        values.push(resolvedFundId);
        addedCols.add('fund_id');
      }

      for (const [k, v] of Object.entries(updates)) {
        if (k === 'id' || k === 'amount' || k === 'amountPaid' || k === 'amount_paid') continue;
        const col = fieldMap[k];
        if (col && !addedCols.has(col)) {
          addedCols.add(col);
          setClauses.push(`${col} = $${idx++}`);
          values.push(v);
        }
      }

      if (setClauses.length > 0) {
        values.push(id);
        await executePg(`UPDATE payments SET ${setClauses.join(', ')} WHERE id = $${idx}`, values).catch(() => {});
        await executePg("DELETE FROM deleted_records WHERE record_id = $1", [id]).catch(() => {});
      }

      if (contractId) {
        await updateSpecificContractBalancesOnly([contractId]);
        scheduleBackgroundHousekeeping({ syncCustomers: true });
      } else {
        await syncContractBalancesInPgAndFileDb(undefined);
      }
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      console.error(`[PUT /api/payments/:id] Error:`, err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/payments", async (req, res) => {
    try {
      const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
      if (ids.length > 0) {
        let paymentsToDelete: any[] = [];
        if (isPgConfigured()) {
          const rows = await executePg("SELECT * FROM payments WHERE id = ANY($1)", [ids]).catch(() => []);
          if (rows && rows.length > 0) paymentsToDelete = rows.map(mapPaymentRow);
        }
        if (paymentsToDelete.length === 0) {
          paymentsToDelete = (fileDb.get<any>("payments") || []).filter((p: any) => ids.includes(p.id));
        }

        const affectedContractIds = new Set<string>();
        for (const p of paymentsToDelete) {
          const cId = p.contractId || p.contract_id;
          if (cId) affectedContractIds.add(cId);
          const amountVal = Number(p.amountPaid ?? p.amount) || 0;
          const resolvedFundId = await resolveFundIdForPayment(p.fundId, cId);
          if (resolvedFundId && amountVal > 0) {
            await recordPaymentFundAdjustment(
              p.id,
              resolvedFundId,
              amountVal,
              p.customerName || '',
              p.repName || '',
              p.paymentDate || '',
              true
            ).catch(() => {});
          }
          fileDb.delete("payments", p.id);
        }

        if (isPgConfigured()) {
          await executePg(
            `INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'payments' ON CONFLICT (record_id) DO NOTHING`,
            [ids]
          ).catch(() => {});
          await executePg(`DELETE FROM payments WHERE id = ANY($1)`, [ids]).catch(() => {});
          if (affectedContractIds.size > 0) {
            await syncContractBalancesInPgAndFileDb(Array.from(affectedContractIds));
          }
        }
        bumpSyncVersion();
        return res.json({ success: true, deletedCount: ids.length });
      }

      fileDb.setAll("payments", []);
      fileDb.setAll("payment_conflicts", []);
      if (isPgConfigured()) {
        await executePg(`DELETE FROM payments`).catch(() => {});
        await executePg(`DELETE FROM payment_conflicts`).catch(() => {});
        await syncContractBalancesInPgAndFileDb();
      }
      await recalculateAllFundBalancesInPg().catch(() => {});
      bumpSyncVersion();
      res.json({ success: true, message: "All payments deleted successfully" });
    } catch (err: any) {
      console.error('[DELETE /api/payments] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/payments/delete-batch", async (req, res) => {
    try {
      const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : [];
      if (ids.length === 0) {
        return res.json({ success: true, deletedCount: 0 });
      }

      let paymentsToDelete: any[] = [];
      if (isPgConfigured()) {
        const rows = await executePg("SELECT * FROM payments WHERE id = ANY($1)", [ids]).catch(() => []);
        if (rows && rows.length > 0) paymentsToDelete = rows.map(mapPaymentRow);
      }
      if (paymentsToDelete.length === 0) {
        paymentsToDelete = (fileDb.get<any>("payments") || []).filter((p: any) => ids.includes(p.id));
      }

      const affectedContractIds = new Set<string>();
      for (const p of paymentsToDelete) {
        const cId = p.contractId || p.contract_id;
        if (cId) affectedContractIds.add(cId);
        const amountVal = Number(p.amountPaid ?? p.amount) || 0;
        const resolvedFundId = await resolveFundIdForPayment(p.fundId, cId, p.customerName);
        if (resolvedFundId && amountVal > 0) {
          await recordPaymentFundAdjustment(
            p.id,
            resolvedFundId,
            amountVal,
            p.customerName || '',
            p.repName || '',
            p.paymentDate || '',
            true
          ).catch(() => {});
        }
        fileDb.delete("payments", p.id);
      }

      if (isPgConfigured()) {
        await executePg(
          `INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'payments' ON CONFLICT (record_id) DO NOTHING`,
          [ids]
        ).catch(() => {});
        await executePg(`DELETE FROM payments WHERE id = ANY($1)`, [ids]).catch(() => {});
        if (affectedContractIds.size > 0) {
          await syncContractBalancesInPgAndFileDb(Array.from(affectedContractIds));
        }
      }

      await recalculateAllFundBalancesInPg().catch(() => {});
      bumpSyncVersion();
      res.json({ success: true, deletedCount: ids.length });
    } catch (err: any) {
      console.error('[POST /api/payments/delete-batch] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/payments/bulk-date", async (req, res) => {
    try {
      const ids: string[] = Array.isArray(req.body?.ids)
        ? req.body.ids.map((v: any) => String(v || '').trim()).filter(Boolean)
        : [];
      const rawDate = typeof req.body?.paymentDate === 'string' ? req.body.paymentDate.trim() : '';

      if (ids.length === 0) {
        return res.json({ success: true, updatedCount: 0 });
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        return res.status(400).json({ error: "Invalid paymentDate format. Expected YYYY-MM-DD." });
      }

      const nowIso = new Date().toISOString();
      const idSet = new Set(ids);
      const affectedContractIds = new Set<string>();

      const currentPayments = fileDb.get<any>("payments") || [];
      const updatedFilePayments = currentPayments.map((p: any) => {
        if (!p || !idSet.has(String(p.id))) return p;
        const cId = p.contractId || p.contract_id;
        if (cId) affectedContractIds.add(String(cId));
        const oldCreated = String(p.createdAt || p.created_at || '');
        const timePart = oldCreated.includes('T') ? oldCreated.split('T')[1] : '12:00:00.000Z';
        return {
          ...p,
          paymentDate: rawDate,
          createdAt: `${rawDate}T${timePart}`,
          isEdited: true,
          updatedAt: nowIso,
        };
      });
      fileDb.setAll("payments", updatedFilePayments);

      const ftPayIdSet = new Set(ids.map((id) => `ft_pay_${id}`));
      const currentFts = fileDb.get<any>("fund_transactions") || [];
      const updatedFts = currentFts.map((ft: any) => {
        if (!ft || !ftPayIdSet.has(String(ft.id))) return ft;
        const oldCreated = String(ft.createdAt || ft.created_at || '');
        const timePart = oldCreated.includes('T') ? oldCreated.split('T')[1] : '12:00:00.000Z';
        return {
          ...ft,
          createdAt: `${rawDate}T${timePart}`,
        };
      });
      fileDb.setAll("fund_transactions", updatedFts);

      if (isPgConfigured()) {
        const pgRows = await executePg(
          `SELECT id, contract_id FROM payments WHERE id = ANY($1)`,
          [ids]
        ).catch(() => []);
        for (const r of (pgRows || [])) {
          if (r?.contract_id) affectedContractIds.add(String(r.contract_id));
        }

        await executePg(
          `UPDATE payments
           SET payment_date = $1,
               created_at = CASE
                 WHEN POSITION('T' IN COALESCE(created_at, '')) > 0
                 THEN $1 || 'T' || SPLIT_PART(created_at, 'T', 2)
                 ELSE $1 || 'T12:00:00.000Z'
               END,
               is_edited = true,
               updated_at = $2
           WHERE id = ANY($3)`,
          [rawDate, nowIso, ids]
        ).catch(() => {});

        const ftPayIds = Array.from(ftPayIdSet);
        await executePg(
          `UPDATE fund_transactions
           SET created_at = CASE
             WHEN POSITION('T' IN COALESCE(created_at, '')) > 0
             THEN $1 || 'T' || SPLIT_PART(created_at, 'T', 2)
             ELSE $1 || 'T12:00:00.000Z'
           END
           WHERE id = ANY($2)`,
          [rawDate, ftPayIds]
        ).catch(() => {});

        if (affectedContractIds.size > 0) {
          await syncContractBalancesInPgAndFileDb(Array.from(affectedContractIds));
        } else {
          await syncContractBalancesInPgAndFileDb();
        }
      } else {
        await syncContractBalancesInPgAndFileDb();
      }

      bumpSyncVersion();
      res.json({ success: true, updatedCount: ids.length, paymentDate: rawDate });
    } catch (err: any) {
      console.error('[POST /api/payments/bulk-date] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/payments/:id", async (req, res) => {
    try {
      const { id } = req.params;

      let existingPayment = (fileDb.get<any>("payments") || []).find((p: any) => p.id === id);
      if (!existingPayment && isPgConfigured()) {
        const rows = await executePg("SELECT * FROM payments WHERE id = $1 LIMIT 1", [id]).catch(() => []);
        if (rows && rows.length > 0) existingPayment = mapPaymentRow(rows[0]);
      }

      const contractId = existingPayment?.contractId || existingPayment?.contract_id;
      const amountVal = Number(existingPayment?.amountPaid ?? existingPayment?.amount) || 0;
      const resolvedFundId = await resolveFundIdForPayment(existingPayment?.fundId, contractId, existingPayment?.customerName);

      // Deduct from fund balance and delete corresponding fund transaction
      if (resolvedFundId && amountVal > 0) {
        await recordPaymentFundAdjustment(
          id,
          resolvedFundId,
          amountVal,
          existingPayment?.customerName || '',
          existingPayment?.repName || '',
          existingPayment?.paymentDate || '',
          true
        );
      }

      fileDb.delete("payments", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payments') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM payments WHERE id = $1`, [id]);
      await syncContractBalancesInPgAndFileDb(contractId ? [contractId] : undefined);
      await recalculateAllFundBalancesInPg().catch(() => {});
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Cash Funds API ---
  app.get("/api/funds", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict("SELECT * FROM cash_funds ORDER BY COALESCE(order_index, 0) ASC, created_at ASC, id ASC");
          const funds = (rows || []).map(mapFundRow);
          if (funds.length > 0 || (fileDb.get("cash_funds") || []).length === 0) {
            fileDb.setAll("cash_funds", funds);
            fileDb.setAll("funds", funds);
          }
          return res.json(funds);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch funds error, fallback to fileDb:", pgErr);
          }
        }
      }
      const fileFunds = (fileDb.get("cash_funds") || fileDb.get("funds") || []).map(mapFundRow).sort(compareEntitiesByOrderIndex);
      res.json(fileFunds);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/funds/recalculate", async (req, res) => {
    try {
      await recalculateAllFundBalancesInPg({ allowZeroWhenEmpty: true });
      bumpSyncVersion();
      const funds = (fileDb.get("cash_funds") || fileDb.get("funds") || []).map(mapFundRow).sort(compareEntitiesByOrderIndex);
      res.json({ success: true, funds });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/funds", async (req, res) => {
    try {
      const f = req.body;
      const fundName = (f.name || '').trim();
      if (!fundName) {
        return res.status(400).json({ error: "اسم الصندوق مطلوب" });
      }
      const normName = normalizeEntityName(fundName);

      // Check duplicate in fileDb
      const existingFunds = fileDb.get<any>("cash_funds") || [];
      if (existingFunds.some((item: any) => normalizeEntityName(item.name) === normName)) {
        return res.status(400).json({ error: "عذراً، اسم الصندوق مسجل مسبقاً ولا يمكن تكرار أسماء الصناديق" });
      }

      // Check duplicate in Postgres
      if (isPgConfigured()) {
        const checkPg = await executePg(
          "SELECT id FROM cash_funds WHERE LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $1",
          [normName]
        );
        if (checkPg && checkPg.length > 0) {
          return res.status(400).json({ error: "عذراً، اسم الصندوق مسجل مسبقاً ولا يمكن تكرار أسماء الصناديق" });
        }
      }

      const id = f.id || `fund_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const orderIndexVal = f.orderIndex !== undefined ? Number(f.orderIndex) : existingFunds.length;
      const initBalVal = Math.max(0, Number(f.balance) || 0);
      const saved = fileDb.upsert("cash_funds", {
        id,
        name: f.name || '',
        balance: initBalVal,
        description: f.description || '',
        orderIndex: orderIndexVal,
        createdAt: f.createdAt || new Date().toISOString()
      });

      const sql1 = `INSERT INTO cash_funds (id, name, balance, description, order_index) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET balance = EXCLUDED.balance, name = EXCLUDED.name, order_index = COALESCE(EXCLUDED.order_index, cash_funds.order_index)`;
      const vals = [id, saved.name, saved.balance, saved.description, orderIndexVal];

      await executePg(sql1, vals);

      if (saved.balance > 0) {
        const initId = f.initTxId || `ft_init_${id}`;
        const note = 'رصيد افتتاحي للصندوق';
        let hasInitAlready = (fileDb.get<any>("fund_transactions") || []).some(
          (tx: any) => tx.id === initId || (tx.fundId === id && String(tx.id || '').startsWith('ft_init_'))
        );
        if (!hasInitAlready && isPgConfigured()) {
          const existingInit = await executePg(
            `SELECT id FROM fund_transactions WHERE id = $1 OR (fund_id = $2 AND id LIKE 'ft_init_%') LIMIT 1`,
            [initId, id]
          ).catch(() => []);
          if (Array.isArray(existingInit) && existingInit.length > 0) {
            hasInitAlready = true;
          }
        }
        if (!hasInitAlready) {
          if (isPgConfigured()) {
            await executePg(`
              INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
              VALUES ($1, $2, 'deposit', $3, $4, 'الإدارة', NOW()::text)
              ON CONFLICT (id) DO NOTHING
            `, [initId, id, saved.balance, note]).catch(() => {});
          }
          fileDb.upsert("fund_transactions", {
            id: initId,
            fundId: id,
            type: 'deposit',
            amount: saved.balance,
            note,
            repName: 'الإدارة',
            createdAt: new Date().toISOString()
          });
        }
        await recalculateAllFundBalancesInPg();
      }

      const finalFund = (fileDb.get<any>("cash_funds") || []).find((cf: any) => cf.id === id) || saved;
      bumpSyncVersion();
      res.json({ success: true, fund: mapFundRow(finalFund) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/funds/reorder", async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (Array.isArray(orderedIds)) {
        const pgUpdates: Promise<any>[] = [];
        for (let i = 0; i < orderedIds.length; i++) {
          const fid = orderedIds[i];
          fileDb.update("cash_funds", fid, { orderIndex: i } as any);
          fileDb.update("funds", fid, { orderIndex: i } as any);
          if (isPgConfigured()) {
            pgUpdates.push(executePg("UPDATE cash_funds SET order_index = $1 WHERE id = $2", [i, fid]).catch(() => {}));
          }
        }
        if (pgUpdates.length > 0) {
          await Promise.all(pgUpdates);
        }
        bumpSyncVersion();
      }
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/funds/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      if (updates.name !== undefined) {
        const fundName = (updates.name || '').trim();
        if (!fundName) {
          return res.status(400).json({ error: "اسم الصندوق مطلوب" });
        }
        const normName = normalizeEntityName(fundName);

        const existingFunds = fileDb.get<any>("cash_funds") || [];
        if (existingFunds.some((item: any) => item.id !== id && normalizeEntityName(item.name) === normName)) {
          return res.status(400).json({ error: "عذراً، اسم الصندوق مسجل مسبقاً ولا يمكن تكرار أسماء الصناديق" });
        }

        if (isPgConfigured()) {
          const checkPg = await executePg(
            "SELECT id FROM cash_funds WHERE id != $1 AND LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $2",
            [id, normName]
          );
          if (checkPg && checkPg.length > 0) {
            return res.status(400).json({ error: "عذراً، اسم الصندوق مسجل مسبقاً ولا يمكن تكرار أسماء الصناديق" });
          }
        }
      }

      const existingFund = (fileDb.get<any>("cash_funds") || []).find((f: any) => f.id === id);
      const balanceToSet = (updates.balance !== undefined && updates.balance !== null && updates.balance !== '')
        ? Math.max(0, Number(updates.balance) || 0)
        : existingFund?.balance;

      if (updates.balance !== undefined && updates.balance !== null && updates.balance !== '') {
        const targetBal = Math.max(0, Number(updates.balance));
        if (!isNaN(targetBal)) {
          const adjId = updates.adjTxId || `ft_adj_${id}_${Date.now()}`;
          let adjAlreadyExists = (fileDb.get<any>("fund_transactions") || []).some((tx: any) => tx.id === adjId);
          if (!adjAlreadyExists && isPgConfigured()) {
            const existingAdj = await executePg("SELECT id FROM fund_transactions WHERE id = $1 LIMIT 1", [adjId]).catch(() => []);
            if (Array.isArray(existingAdj) && existingAdj.length > 0) adjAlreadyExists = true;
          }

          if (!adjAlreadyExists) {
            // Compute TRUE unclamped raw transaction sum so negative deficits are fully accounted for
            let currentRawBalance = 0;
            if (isPgConfigured()) {
              const txRes = await executePg(`
                SELECT COALESCE(SUM(
                  CASE 
                    WHEN type IN ('deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial') AND fund_id = $1 THEN amount
                    WHEN type = 'transfer' AND target_fund_id = $1 THEN amount
                    WHEN type IN ('withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan') AND fund_id = $1 THEN -amount
                    ELSE 0 
                  END
                ), 0) as total
                FROM fund_transactions
                WHERE (fund_id = $1 OR target_fund_id = $1)
                  AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = fund_transactions.id)
              `, [id]).catch(() => []);
              currentRawBalance = Number(txRes?.[0]?.total) || 0;
            } else {
              const fileFundTxs = fileDb.get<any>("fund_transactions") || [];
              currentRawBalance = fileFundTxs.reduce((sum: number, tx: any) => {
                const amt = Number(tx.amount) || 0;
                if (tx.fundId === id) {
                  if (['deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial'].includes(tx.type)) return sum + amt;
                  if (['withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan'].includes(tx.type)) return sum - amt;
                } else if (tx.targetFundId === id && tx.type === 'transfer') {
                  return sum + amt;
                }
                return sum;
              }, 0);
            }

            const diff = targetBal - currentRawBalance;
            if (diff !== 0) {
              const adjType = diff > 0 ? 'deposit' : 'withdraw';
              const adjAmt = Math.abs(diff);
              const note = 'تعديل يدوي لرصيد الخزينة';
              if (isPgConfigured()) {
                await executePg(`
                  INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
                  VALUES ($1, $2, $3, $4, $5, 'الإدارة', NOW()::text)
                  ON CONFLICT (id) DO NOTHING
                `, [adjId, id, adjType, adjAmt, note]).catch(() => {});
              }
              fileDb.upsert("fund_transactions", {
                id: adjId,
                fundId: id,
                type: adjType,
                amount: adjAmt,
                note,
                repName: 'الإدارة',
                createdAt: new Date().toISOString()
              });
            }
          }
        }
      }

      const orderIndexToSet = updates.orderIndex !== undefined || updates.order_index !== undefined
        ? Number(updates.orderIndex ?? updates.order_index)
        : existingFund?.orderIndex;

      fileDb.update("cash_funds", id, {
        ...updates,
        balance: balanceToSet ?? existingFund?.balance ?? 0,
        ...(orderIndexToSet !== undefined ? { orderIndex: orderIndexToSet } : {})
      });
      await executePg(
        `UPDATE cash_funds SET 
           name = COALESCE($1, name), 
           balance = COALESCE($2, balance), 
           description = COALESCE($3, description),
           order_index = COALESCE($4, order_index)
         WHERE id = $5`,
        [updates.name, balanceToSet !== undefined ? balanceToSet : null, updates.description, orderIndexToSet !== undefined ? orderIndexToSet : null, id]
      );

      await recalculateAllFundBalancesInPg();
      const updatedFund = (fileDb.get<any>("cash_funds") || []).find((f: any) => f.id === id);
      bumpSyncVersion();
      res.json({ success: true, fund: updatedFund ? mapFundRow(updatedFund) : undefined });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/funds/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("cash_funds", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'cash_funds') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM cash_funds WHERE id = $1`, [id]).catch(() => {});

      // Delete associated fund transactions
      const relTx = await executePg(`SELECT id FROM fund_transactions WHERE fund_id = $1 OR target_fund_id = $1`, [id]).catch(() => []);
      if (Array.isArray(relTx) && relTx.length > 0) {
        for (const tx of relTx) {
          if (tx?.id) {
            await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'fund_transactions') ON CONFLICT (record_id) DO NOTHING`, [tx.id]).catch(() => {});
            fileDb.delete("fund_transactions", tx.id);
          }
        }
      }
      await executePg(`DELETE FROM fund_transactions WHERE fund_id = $1 OR target_fund_id = $1`, [id]).catch(() => {});

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Customer Lists API ---
  app.get("/api/customer-lists", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict("SELECT * FROM customer_lists cl WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cl.id AND (dr.table_name = 'customer_lists' OR dr.table_name = 'unknown')) ORDER BY COALESCE(cl.order_index, 0) ASC, cl.created_at ASC, cl.id ASC");
          const lists = (rows || []).map(mapCustomerListRow);
          if (lists.length > 0 || (fileDb.get("customer_lists") || []).length === 0) {
            fileDb.setAll("customer_lists", lists);
          }
          return res.json(lists);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch customer-lists error, fallback to fileDb:", pgErr);
          }
        }
      }
      const fileLists = (fileDb.get("customer_lists") || []).map(mapCustomerListRow).sort(compareEntitiesByOrderIndex);
      res.json(fileLists);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/customer-lists", async (req, res) => {
    try {
      const l = req.body;
      const listName = (l.name || '').trim();
      if (!listName) {
        return res.status(400).json({ error: "اسم القائمة مطلوب" });
      }
      const normName = normalizeEntityName(listName);

      const existingLists = fileDb.get<any>("customer_lists") || [];
      if (existingLists.some((item: any) => normalizeEntityName(item.name) === normName)) {
        return res.status(400).json({ error: "عذراً، اسم القائمة مسجل مسبقاً ولا يمكن تكرار أسماء القوائم" });
      }

      if (isPgConfigured()) {
        const checkPg = await executePg(
          "SELECT id FROM customer_lists WHERE LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $1",
          [normName]
        );
        if (checkPg && checkPg.length > 0) {
          return res.status(400).json({ error: "عذراً، اسم القائمة مسجل مسبقاً ولا يمكن تكرار أسماء القوائم" });
        }
      }

      const id = l.id || `list_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const fundIdVal = l.fundId || l.fund_id || '';
      const orderIndexVal = l.orderIndex !== undefined ? Number(l.orderIndex) : existingLists.length;
      const receiptTemplateVal = l.receiptTemplate || l.receipt_template || 'template_1';
      const saved = fileDb.upsert("customer_lists", {
        id,
        name: l.name || '',
        fundId: fundIdVal,
        fund_id: fundIdVal,
        description: l.description || '',
        orderIndex: orderIndexVal,
        receiptTemplate: receiptTemplateVal,
        receipt_template: receiptTemplateVal,
        createdAt: l.createdAt || new Date().toISOString()
      });

      await executePg(
        `INSERT INTO customer_lists (id, name, fund_id, description, order_index, receipt_template) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, fund_id = EXCLUDED.fund_id, order_index = COALESCE(EXCLUDED.order_index, customer_lists.order_index), receipt_template = COALESCE(EXCLUDED.receipt_template, customer_lists.receipt_template)`,
        [id, saved.name, saved.fundId || null, saved.description, orderIndexVal, receiptTemplateVal]
      );

      await resequenceRecordNumbersInPgAndFileDb();
      bumpSyncVersion();
      res.json({ success: true, list: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/customer-lists/reorder", async (req, res) => {
    try {
      const { orderedIds } = req.body;
      if (Array.isArray(orderedIds)) {
        const pgUpdates: Promise<any>[] = [];
        for (let i = 0; i < orderedIds.length; i++) {
          const lid = orderedIds[i];
          fileDb.update("customer_lists", lid, { orderIndex: i } as any);
          if (isPgConfigured()) {
            pgUpdates.push(executePg("UPDATE customer_lists SET order_index = $1 WHERE id = $2", [i, lid]).catch(() => {}));
          }
        }
        if (pgUpdates.length > 0) {
          await Promise.all(pgUpdates);
        }
        await resequenceRecordNumbersInPgAndFileDb();
        bumpSyncVersion();
      }
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/customer-lists/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      if (updates.name !== undefined) {
        const listName = (updates.name || '').trim();
        if (!listName) {
          return res.status(400).json({ error: "اسم القائمة مطلوب" });
        }
        const normName = normalizeEntityName(listName);

        const existingLists = fileDb.get<any>("customer_lists") || [];
        if (existingLists.some((item: any) => item.id !== id && normalizeEntityName(item.name) === normName)) {
          return res.status(400).json({ error: "عذراً، اسم القائمة مسجل مسبقاً ولا يمكن تكرار أسماء القوائم" });
        }

        if (isPgConfigured()) {
          const checkPg = await executePg(
            "SELECT id FROM customer_lists WHERE id != $1 AND LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $2",
            [id, normName]
          );
          if (checkPg && checkPg.length > 0) {
            return res.status(400).json({ error: "عذراً، اسم القائمة مسجل مسبقاً ولا يمكن تكرار أسماء القوائم" });
          }
        }
      }

      const fundIdVal = updates.fundId !== undefined ? updates.fundId : updates.fund_id;
      const receiptTemplateVal = updates.receiptTemplate !== undefined 
        ? updates.receiptTemplate 
        : (updates.receipt_template !== undefined ? updates.receipt_template : undefined);
      const existingList = (fileDb.get<any>("customer_lists") || []).find((l: any) => l.id === id);
      const orderIndexToSet = updates.orderIndex !== undefined || updates.order_index !== undefined
        ? Number(updates.orderIndex ?? updates.order_index)
        : existingList?.orderIndex;

      const mergedList = {
        ...existingList,
        ...updates,
        ...(fundIdVal !== undefined ? { fundId: fundIdVal, fund_id: fundIdVal } : {}),
        ...(orderIndexToSet !== undefined ? { orderIndex: orderIndexToSet } : {}),
        ...(receiptTemplateVal !== undefined ? { receiptTemplate: receiptTemplateVal, receipt_template: receiptTemplateVal } : {})
      };
      fileDb.update("customer_lists", id, mergedList);
      await executePg(
        `UPDATE customer_lists SET 
           name = COALESCE($1, name), 
           fund_id = COALESCE($2, fund_id), 
           description = COALESCE($3, description),
           order_index = COALESCE($4, order_index),
           receipt_template = COALESCE($5, receipt_template)
         WHERE id = $6`, 
        [updates.name, fundIdVal, updates.description, orderIndexToSet !== undefined ? orderIndexToSet : null, receiptTemplateVal ?? null, id]
      );
      await resequenceRecordNumbersInPgAndFileDb();
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/customer-lists/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("customer_lists", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customer_lists') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM customer_lists WHERE id = $1`, [id]);
      await resequenceRecordNumbersInPgAndFileDb();
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Customers API (جدول الزبائن) ---
  app.get("/api/customers", async (req, res) => {
    try {
      const pgOk = isPgConfigured() && (await probePgConnection().catch(() => false));
      if (pgOk) {
        await syncCustomersTableInPg().catch(() => {});
        const rows = await executePgStrict(`
          SELECT 
            c.*,
            (
              SELECT COUNT(*)::int FROM sales s
              WHERE (s.customer_id = c.id OR ${pgNormName('s.customer_name')} = ${pgNormName('c.name')})
                AND ${pgActiveSalesWhere('s')}
            ) as sales_count
          FROM customers c
          WHERE NOT EXISTS (
            SELECT 1 FROM deleted_records dr 
            WHERE dr.record_id = c.id AND (dr.table_name IN ('customers', 'unknown') OR dr.table_name IS NULL)
          )
          ORDER BY c.name ASC
        `).catch(() => null);

        if (Array.isArray(rows)) {
          const contractsList = await executePg(`SELECT * FROM sales WHERE ${pgActiveSalesWhere('sales')}`).catch(() => []);
          const paymentsList = await executePg(`SELECT * FROM payments WHERE ${pgActivePaymentsWhere('payments')}`).catch(() => []);
          const built = buildCustomersFromContracts(
            Array.isArray(contractsList) ? contractsList.map(mapContractRow) : [],
            rows
          );
          fileDb.setAll("customers", built);
          return res.json(built);
        }
      }

      const fileCustomers = fileDb.get("customers") || [];
      const fileContracts = fileDb.get("contracts") || fileDb.get("sales") || [];
      const authoritative = buildCustomersFromContracts(fileContracts, fileCustomers);
      fileDb.setAll("customers", authoritative);
      return res.json(authoritative);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/customers", async (req, res) => {
    try {
      const b = req.body || {};
      const name = (b.name || b.customerName || '').trim();
      const id = b.id || (name ? makeDeterministicCustomerId(name) : `cust-${Date.now()}`);
      const phone = b.phone || b.customerPhone || '';
      const address = b.address || b.customerAddress || '';
      const listId = b.listId || b.list_id || null;
      const listName = b.listName || b.list_name || null;
      const notes = b.notes || '';
      const totalPurchases = Number(b.totalPurchases ?? b.total_purchases) || 0;
      const totalPaid = Number(b.totalPaid ?? b.total_paid) || 0;
      const remainingBalance = Number(b.remainingBalance ?? b.remaining_balance) || 0;
      const status = b.status || 'active';

      const rawLat = b.latitude !== undefined ? b.latitude : b.lat;
      const rawLng = b.longitude !== undefined ? b.longitude : b.lng;
      const hasValidCoords =
        rawLat != null &&
        rawLng != null &&
        !isNaN(Number(rawLat)) &&
        !isNaN(Number(rawLng)) &&
        Number(rawLat) !== 0 &&
        Number(rawLng) !== 0;
      const nowIso = new Date().toISOString();
      const latVal = hasValidCoords ? Number(rawLat) : null;
      const lngVal = hasValidCoords ? Number(rawLng) : null;
      const locAddrVal = hasValidCoords ? (b.locationAddress ?? b.location_address ?? address ?? '') : null;
      const locUpdVal = hasValidCoords ? (b.locationUpdatedAt ?? b.location_updated_at ?? nowIso) : null;

      if (isPgConfigured()) {
        await ensureLocationSchemaInPg();
        await executePg(`
          INSERT INTO customers (
            id, name, phone, address, list_id, list_name, notes,
            total_purchases, total_paid, remaining_balance, status,
            latitude, longitude, location_address, location_updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
          ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            phone = COALESCE(NULLIF(TRIM(EXCLUDED.phone), ''), customers.phone),
            address = COALESCE(NULLIF(TRIM(EXCLUDED.address), ''), customers.address),
            list_id = COALESCE(EXCLUDED.list_id, customers.list_id),
            list_name = COALESCE(EXCLUDED.list_name, customers.list_name),
            notes = COALESCE(NULLIF(TRIM(EXCLUDED.notes), ''), customers.notes),
            total_purchases = EXCLUDED.total_purchases,
            total_paid = EXCLUDED.total_paid,
            remaining_balance = EXCLUDED.remaining_balance,
            status = EXCLUDED.status,
            latitude = CASE WHEN $16::boolean AND (customers.latitude IS NULL OR customers.latitude = 0) AND (customers.location_cleared_at IS NULL OR customers.location_cleared_at = '') THEN EXCLUDED.latitude ELSE customers.latitude END,
            longitude = CASE WHEN $16::boolean AND (customers.longitude IS NULL OR customers.longitude = 0) AND (customers.location_cleared_at IS NULL OR customers.location_cleared_at = '') THEN EXCLUDED.longitude ELSE customers.longitude END,
            location_address = CASE WHEN $16::boolean AND (customers.location_address IS NULL OR customers.location_address = '') AND (customers.location_cleared_at IS NULL OR customers.location_cleared_at = '') THEN EXCLUDED.location_address ELSE customers.location_address END,
            location_updated_at = CASE WHEN $16::boolean AND (customers.location_updated_at IS NULL OR customers.location_updated_at = '') AND (customers.location_cleared_at IS NULL OR customers.location_cleared_at = '') THEN EXCLUDED.location_updated_at ELSE customers.location_updated_at END
        `, [
          id, name, phone, address, listId, listName, notes,
          totalPurchases, totalPaid, remainingBalance, status,
          latVal, lngVal, locAddrVal, locUpdVal, hasValidCoords
        ]).catch(() => {});
        await executePg(`DELETE FROM deleted_records WHERE record_id = $1`, [id]).catch(() => {});
      }

      const customerPayload = {
        id,
        name,
        phone,
        address,
        listId,
        listName,
        notes,
        totalPurchases,
        totalPaid,
        remainingBalance,
        status,
        ...(hasValidCoords
          ? {
              latitude: latVal,
              longitude: lngVal,
              location_address: locAddrVal,
              location_updated_at: locUpdVal,
            }
          : {}),
      };
      fileDb.upsert("customers", customerPayload);
      bumpSyncVersion();

      res.json({ success: true, customer: customerPayload });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/customers/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const b = req.body || {};
      const hasLocationUpdate = b.latitude !== undefined || b.longitude !== undefined || b.lat !== undefined || b.lng !== undefined;
      const rawLat = b.latitude !== undefined ? b.latitude : b.lat;
      const rawLng = b.longitude !== undefined ? b.longitude : b.lng;
      const isClearing = hasLocationUpdate && (rawLat == null || rawLng == null || Number(rawLat) === 0 || Number(rawLng) === 0 || isNaN(Number(rawLat)) || isNaN(Number(rawLng)));
      const nowIso = new Date().toISOString();
      const latVal = hasLocationUpdate ? (isClearing ? null : Number(rawLat)) : undefined;
      const lngVal = hasLocationUpdate ? (isClearing ? null : Number(rawLng)) : undefined;
      const locAddrVal = hasLocationUpdate ? (isClearing ? null : (b.locationAddress ?? b.location_address ?? null)) : (b.locationAddress ?? b.location_address);
      const locUpdVal = hasLocationUpdate ? (isClearing ? null : (b.locationUpdatedAt ?? b.location_updated_at ?? nowIso)) : (b.locationUpdatedAt ?? b.location_updated_at);
      const locClearedVal = hasLocationUpdate ? (isClearing ? (b.locationClearedAt ?? b.location_cleared_at ?? nowIso) : null) : (b.locationClearedAt ?? b.location_cleared_at);

      if (isPgConfigured()) {
        await ensureLocationSchemaInPg();
        const updCust = await executePg(`
          UPDATE customers SET
            name = COALESCE($1, name),
            phone = COALESCE($2, phone),
            address = COALESCE($3, address),
            list_id = COALESCE($4, list_id),
            list_name = COALESCE($5, list_name),
            notes = COALESCE($6, notes),
            status = COALESCE($7, status),
            latitude = CASE WHEN $8::boolean THEN $9::double precision ELSE latitude END,
            longitude = CASE WHEN $8::boolean THEN $10::double precision ELSE longitude END,
            location_address = CASE WHEN $8::boolean THEN $11::text ELSE COALESCE($11, location_address) END,
            location_updated_at = CASE WHEN $8::boolean THEN $12::text ELSE COALESCE($12, location_updated_at) END,
            location_cleared_at = CASE WHEN $8::boolean THEN $13::text ELSE COALESCE($13, location_cleared_at) END
          WHERE id = $14
          RETURNING name
        `, [
          b.name ?? null,
          b.phone ?? null,
          b.address ?? null,
          b.listId ?? b.list_id ?? null,
          b.listName ?? b.list_name ?? null,
          b.notes ?? null,
          b.status ?? null,
          hasLocationUpdate,
          latVal ?? null,
          lngVal ?? null,
          locAddrVal ?? null,
          locUpdVal ?? null,
          locClearedVal ?? null,
          id
        ]).catch(() => []);

        if (hasLocationUpdate) {
          const custName = updCust?.[0]?.name || b.name || null;
          await executePg(`
            UPDATE sales
            SET latitude = $1,
                longitude = $2,
                location_address = $3,
                location_updated_at = $4,
                location_cleared_at = $5
            WHERE customer_id = $6
               OR ($7::text IS NOT NULL AND TRIM(LOWER(customer_name)) = TRIM(LOWER($7)))
               OR TRIM(LOWER(customer_name)) IN (SELECT TRIM(LOWER(name)) FROM customers WHERE id = $6)
          `, [latVal ?? null, lngVal ?? null, locAddrVal ?? null, locUpdVal ?? null, locClearedVal ?? null, id, custName]).catch(() => {});

          if (isClearing) {
            await executePg(`
              UPDATE payments
              SET latitude = NULL, longitude = NULL
              WHERE ($1::text IS NOT NULL AND TRIM(LOWER(customer_name)) = TRIM(LOWER($1)))
                 OR TRIM(LOWER(customer_name)) IN (SELECT TRIM(LOWER(name)) FROM customers WHERE id = $2)
            `, [custName, id]).catch(() => {});
          }
        }
      }

      fileDb.update("customers", id, {
        ...b,
        ...(hasLocationUpdate ? {
          latitude: latVal ?? null,
          longitude: lngVal ?? null,
          locationAddress: locAddrVal ?? null,
          location_address: locAddrVal ?? null,
          locationUpdatedAt: locUpdVal ?? null,
          location_updated_at: locUpdVal ?? null,
          locationClearedAt: locClearedVal ?? null,
          location_cleared_at: locClearedVal ?? null,
        } : {})
      });
      if (hasLocationUpdate) {
        const custObj = (fileDb.get<any>("customers") || []).find((c: any) => c.id === id);
        const targetNameLower = (custObj?.name || b.name || '').trim().toLowerCase();
        const allC = fileDb.get<any>("contracts") || [];
        let cChanged = false;
        for (let i = 0; i < allC.length; i++) {
          const cn = (allC[i].customerName || '').trim().toLowerCase();
          if (allC[i].customerId === id || allC[i].id === id || (targetNameLower && cn === targetNameLower)) {
            allC[i].latitude = latVal ?? null;
            allC[i].longitude = lngVal ?? null;
            allC[i].locationAddress = locAddrVal ?? null;
            allC[i].locationUpdatedAt = locUpdVal ?? null;
            allC[i].locationClearedAt = locClearedVal ?? null;
            cChanged = true;
          }
        }
        if (cChanged) fileDb.setAll("contracts", allC);

        if (isClearing && targetNameLower) {
          const allP = fileDb.get<any>("payments") || [];
          let pChanged = false;
          for (let i = 0; i < allP.length; i++) {
            if ((allP[i].customerName || '').trim().toLowerCase() === targetNameLower && (allP[i].latitude != null || allP[i].longitude != null)) {
              allP[i].latitude = null;
              allP[i].longitude = null;
              pChanged = true;
            }
          }
          if (pChanged) fileDb.setAll("payments", allP);
        }
      }
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/customers/:id", async (req, res) => {
    try {
      const { id } = req.params;
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customers') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      
      const custRows = await executePg(`SELECT id, name FROM customers WHERE id = $1`, [id]).catch(() => []);
      const custName = custRows?.[0]?.name;
      
      await executePg(`DELETE FROM customers WHERE id = $1`, [id]).catch(() => {});
      if (custName) {
        await executePg(`DELETE FROM customers WHERE name = $1`, [custName]).catch(() => {});
      }
      fileDb.delete("customers", id);

      // Also cascade delete all sales, contracts, and payments belonging to this customer
      const relSales = await executePg(
        `SELECT id FROM sales WHERE customer_id = $1 OR customer_name = $2
         UNION
         SELECT id FROM contracts WHERE customer_id = $1 OR customer_name = $2`,
        [id, custName || '']
      ).catch(() => []);

      if (Array.isArray(relSales) && relSales.length > 0) {
        for (const s of relSales) {
          if (s?.id) {
            await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'sales'), ($1, 'contracts') ON CONFLICT (record_id) DO NOTHING`, [s.id]).catch(() => {});
            await executePg(`DELETE FROM sales WHERE id = $1`, [s.id]).catch(() => {});
            await executePg(`DELETE FROM contracts WHERE id = $1`, [s.id]).catch(() => {});

            const relPayments = await executePg(`SELECT id, fund_id, amount, amount_paid, customer_name, rep_name, payment_date FROM payments WHERE contract_id = $1`, [s.id]).catch(() => []);
            for (const rp of relPayments) {
              if (rp?.id) {
                await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payments') ON CONFLICT (record_id) DO NOTHING`, [rp.id]).catch(() => {});
                const amt = Number(rp.amount_paid ?? rp.amount) || 0;
                const targetFundId = await resolveFundIdForPayment(rp.fund_id, s.id, rp.customer_name);
                if (targetFundId && amt > 0) {
                  await recordPaymentFundAdjustment(rp.id, targetFundId, amt, rp.customer_name || '', rp.rep_name || '', rp.payment_date || '', true).catch(() => {});
                }
              }
            }
            await executePg(`DELETE FROM payments WHERE contract_id = $1`, [s.id]).catch(() => {});
            fileDb.delete("contracts", s.id);
          }
        }
      }

      await recalculateAllFundBalancesInPg().catch(() => {});
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  let rep1VerifiedInPg = false;
  async function ensureRep1OnceInPg() {
    if (rep1VerifiedInPg) return;
    await executePg("DELETE FROM deleted_records WHERE record_id = 'rep-1' OR record_id IN (SELECT id FROM reps WHERE name LIKE '%ضياء%')").catch(() => {});
    await executePg(`
      INSERT INTO reps (id, name, phone, code, role, can_edit, can_delete, can_move_customer, can_sell, allowed_list_ids)
      VALUES ('rep-1', 'ضياء المحاسب', '07801112233', '4444', 'admin', true, true, true, true, '["all"]')
      ON CONFLICT (id) DO UPDATE SET name = 'ضياء المحاسب', role = 'admin', can_edit = true, can_delete = true, can_move_customer = true, can_sell = true, allowed_list_ids = '["all"]'
    `).catch(() => {});
    rep1VerifiedInPg = true;
  }

  // --- Sales Reps API ---
  app.get("/api/reps", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          await ensureRep1OnceInPg();

          let rows = await Promise.race([
            executePgStrict("SELECT * FROM reps r WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = r.id AND dr.record_id != 'rep-1' AND (dr.table_name = 'reps' OR dr.table_name = 'unknown')) ORDER BY r.name ASC"),
            new Promise<any[]>((_, reject) => setTimeout(() => reject(new Error('PG reps timeout')), 5000)),
          ]);
          if (rows && !rows.some((r: any) => r.id === 'rep-1')) {
            rep1VerifiedInPg = false;
            await ensureRep1OnceInPg();
            rows = await Promise.race([
              executePgStrict("SELECT * FROM reps r WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = r.id AND dr.record_id != 'rep-1' AND (dr.table_name = 'reps' OR dr.table_name = 'unknown')) ORDER BY r.name ASC"),
              new Promise<any[]>((_, reject) => setTimeout(() => reject(new Error('PG reps timeout')), 5000)),
            ]);
          }
          if (rows && rows.length > 0) {
            const reps = rows.map(mapRepRow);
            // Ensure ضياء is present
            if (!reps.some((r: any) => r.id === 'rep-1' || (r.name && r.name.includes('ضياء')))) {
              reps.unshift({
                id: 'rep-1',
                name: 'ضياء المحاسب',
                phone: '07801112233',
                code: '4444',
                role: 'admin',
                canEdit: true,
                canDelete: true,
                canMoveCustomer: true,
                canSell: true,
                allowedListIds: ['all'],
                avatarUrl: ''
              });
            }
            fileDb.setAll("reps", reps);
            return res.json(reps);
          }
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch reps error, fallback to fileDb:", pgErr);
          }
        }
      }
      let reps = preserveRealRepCodes(fileDb.get("reps") || []);
      if (!reps.some((r: any) => r.id === 'rep-1' || (r.name && r.name.includes('ضياء')))) {
        reps.unshift({
          id: 'rep-1',
          name: 'ضياء المحاسب',
          phone: '07801112233',
          code: '7351',
          role: 'admin',
          canEdit: true,
          canDelete: true,
          canMoveCustomer: true,
          canSell: true,
          allowedListIds: ['all']
        });
      }
      res.json(reps);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/reps", async (req, res) => {
    try {
      const r = req.body;
      const repName = (r.name || '').trim();
      if (!repName) {
        return res.status(400).json({ error: "اسم المندوب مطلوب" });
      }
      const normName = normalizeEntityName(repName);

      const existingReps = fileDb.get<any>("reps") || [];
      if (existingReps.some((item: any) => normalizeEntityName(item.name) === normName)) {
        return res.status(400).json({ error: "عذراً، اسم المندوب مسجل مسبقاً ولا يمكن تكرار أسماء المندوبين" });
      }

      if (isPgConfigured()) {
        const checkPg = await executePg(
          "SELECT id FROM reps WHERE LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $1",
          [normName]
        );
        if (checkPg && checkPg.length > 0) {
          return res.status(400).json({ error: "عذراً، اسم المندوب مسجل مسبقاً ولا يمكن تكرار أسماء المندوبين" });
        }
      }

      const id = r.id || `rep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const saved = fileDb.upsert("reps", {
        id,
        name: r.name || '',
        phone: r.phone || '',
        code: r.code || '',
        role: r.role || 'rep',
        canEdit: r.canEdit !== false,
        canDelete: Boolean(r.canDelete),
        canMoveCustomer: r.canMoveCustomer !== false,
        canSell: r.canSell !== false,
        allowedListIds: Array.isArray(r.allowedListIds) ? r.allowedListIds : ['all'],
        avatarUrl: r.avatarUrl || r.avatar_url || ''
      });

      const sql1 = `INSERT INTO reps (id, name, phone, code, role, can_edit, can_delete, can_move_customer, can_sell, allowed_list_ids, avatar_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, phone = EXCLUDED.phone, code = EXCLUDED.code, role = EXCLUDED.role, can_edit = EXCLUDED.can_edit, can_delete = EXCLUDED.can_delete, can_move_customer = EXCLUDED.can_move_customer, can_sell = EXCLUDED.can_sell, allowed_list_ids = EXCLUDED.allowed_list_ids, avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), reps.avatar_url)`;
      const vals = [id, saved.name, saved.phone, saved.code, saved.role, saved.canEdit, saved.canDelete, saved.canMoveCustomer, saved.canSell, JSON.stringify(saved.allowedListIds), saved.avatarUrl || null];

      await executePg(sql1, vals);

      bumpSyncVersion();
      res.json({ success: true, rep: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/reps/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      if (updates.name !== undefined) {
        const repName = (updates.name || '').trim();
        if (!repName) {
          return res.status(400).json({ error: "اسم المندوب مطلوب" });
        }
        const normName = normalizeEntityName(repName);

        const existingReps = fileDb.get<any>("reps") || [];
        if (existingReps.some((item: any) => item.id !== id && normalizeEntityName(item.name) === normName)) {
          return res.status(400).json({ error: "عذراً، اسم المندوب مسجل مسبقاً ولا يمكن تكرار أسماء المندوبين" });
        }

        if (isPgConfigured()) {
          const checkPg = await executePg(
            "SELECT id FROM reps WHERE id != $1 AND LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $2",
            [id, normName]
          );
          if (checkPg && checkPg.length > 0) {
            return res.status(400).json({ error: "عذراً، اسم المندوب مسجل مسبقاً ولا يمكن تكرار أسماء المندوبين" });
          }
        }
      }

      fileDb.update("reps", id, updates);
      await executePg(
        `UPDATE reps SET 
           name = COALESCE(NULLIF($1, ''), name), 
           phone = COALESCE(NULLIF($2, ''), phone), 
           code = COALESCE(NULLIF($3, ''), code), 
           role = COALESCE(NULLIF($4, ''), role), 
           can_edit = COALESCE($5, can_edit), 
           can_delete = COALESCE($6, can_delete), 
           can_move_customer = COALESCE($7, can_move_customer), 
           can_sell = COALESCE($8, can_sell), 
           allowed_list_ids = COALESCE($9, allowed_list_ids), 
           avatar_url = COALESCE(NULLIF($10, ''), avatar_url) 
         WHERE id = $11`,
        [
          updates.name ? String(updates.name).trim() : null,
          updates.phone ? String(updates.phone).trim() : null,
          updates.code ? String(updates.code).trim() : null,
          updates.role ? String(updates.role).trim() : null,
          updates.canEdit !== undefined ? Boolean(updates.canEdit) : null,
          updates.canDelete !== undefined ? Boolean(updates.canDelete) : null,
          updates.canMoveCustomer !== undefined ? Boolean(updates.canMoveCustomer) : null,
          updates.canSell !== undefined ? Boolean(updates.canSell) : null,
          updates.allowedListIds ? (Array.isArray(updates.allowedListIds) ? JSON.stringify(updates.allowedListIds) : String(updates.allowedListIds)) : null,
          updates.avatarUrl ?? updates.avatar_url ?? null,
          id
        ]
      );
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/reps/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("reps", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'reps') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM reps WHERE id = $1`, [id]).catch(() => {});
      await executePg(`DELETE FROM rep_locations WHERE rep_id = $1`, [id]).catch(() => {});
      await executePg(`DELETE FROM rep_location_logs WHERE rep_id = $1`, [id]).catch(() => {});
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Representatives Live Location API ---
  app.get("/api/reps/locations", async (req, res) => {
    try {
      const requesterRepId = String(req.headers["x-rep-id"] || req.query.requesterRepId || "").trim();
      if (!requesterRepId) {
        return res.status(403).json({ error: "Access restricted to administrator only" });
      }

      let requesterRole: string | null = null;
      let allReps: any[] = [];
      if (isPgConfigured()) {
        try {
          allReps = (await executePg(`SELECT id, name, phone, avatar_url, role FROM reps`)) || [];
          const foundPg = allReps.find((r: any) => String(r?.id || "").trim() === requesterRepId);
          if (foundPg) {
            requesterRole = String(foundPg.role || "rep");
          }
        } catch {}
      }
      if (!requesterRole) {
        const localReps = fileDb.get<any>("reps") || [];
        if (allReps.length === 0) allReps = localReps;
        const found = localReps.find((r: any) => String(r?.id || "").trim() === requesterRepId);
        if (found) {
          requesterRole = String(found.role || "rep");
        }
      }
      if (requesterRole !== "admin") {
        return res.status(403).json({ error: "Access restricted to administrator only" });
      }

      const onlineOnly = String(req.query.onlineOnly || "").toLowerCase() === "true";

      if (isPgConfigured()) {
        try {
          await executePg(`
            CREATE TABLE IF NOT EXISTS rep_locations (
              rep_id TEXT PRIMARY KEY,
              rep_name TEXT,
              latitude DOUBLE PRECISION NOT NULL,
              longitude DOUBLE PRECISION NOT NULL,
              accuracy DOUBLE PRECISION,
              speed DOUBLE PRECISION,
              battery INTEGER,
              address TEXT,
              is_online BOOLEAN DEFAULT TRUE,
              updated_at TEXT NOT NULL
            );
            ALTER TABLE rep_locations ADD COLUMN IF NOT EXISTS is_online BOOLEAN DEFAULT TRUE;
          `).catch(() => {});

          // Remove any leftover admin row so admin is never stored as a rep pin
          await executePg(`DELETE FROM rep_locations WHERE rep_id = 'rep-1' OR rep_id IN (SELECT id FROM reps WHERE role = 'admin')`).catch(() => {});

          const rows = await executePg(`
            SELECT rl.*, r.name as current_rep_name, r.phone as rep_phone, r.avatar_url, r.role as rep_role
            FROM rep_locations rl
            LEFT JOIN reps r ON r.id = rl.rep_id
            ORDER BY rl.updated_at DESC
          `);
          const formatted = filterRepLocationsForRequester(rows || [], allReps, requesterRepId, onlineOnly);
          return res.json(formatted);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch rep_locations error:", pgErr);
          }
        }
      }

      const localReps = allReps.length > 0 ? allReps : (fileDb.get<any>("reps") || []);
      const locs = filterRepLocationsForRequester(
        fileDb.get<any>("rep_locations") || [],
        localReps,
        requesterRepId,
        onlineOnly
      );
      res.json(locs);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/reps/location", async (req, res) => {
    try {
      const { repId, repName, latitude, longitude, accuracy, speed, battery, address } = req.body || {};
      const cleanRepId = typeof repId === "string" || typeof repId === "number" ? String(repId).trim() : "";
      if (!cleanRepId || cleanRepId.length > 120) {
        return res.status(400).json({ error: "Invalid or missing repId" });
      }

      const lat = Number(latitude);
      const lng = Number(longitude);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180 ||
        (lat === 0 && lng === 0)
      ) {
        return res.status(400).json({ error: "Invalid latitude or longitude coordinates" });
      }

      const parsedAccuracy = accuracy != null && Number.isFinite(Number(accuracy)) && Number(accuracy) >= 0
        ? Math.round(Number(accuracy) * 10) / 10
        : null;
      const parsedSpeed = speed != null && Number.isFinite(Number(speed)) && Number(speed) >= 0
        ? Math.round(Number(speed) * 100) / 100
        : null;
      const parsedBattery = battery != null && Number.isFinite(Number(battery))
        ? Math.max(0, Math.min(100, Math.round(Number(battery))))
        : null;
      const cleanAddress = typeof address === "string" ? address.trim().slice(0, 200) || null : null;

      let resolvedRepName = typeof repName === "string" && repName.trim() ? repName.trim().slice(0, 120) : "مندوب";
      let resolvedRepRole: string | null = null;
      let allReps: any[] = fileDb.get<any>("reps") || [];
      if (isPgConfigured()) {
        try {
          const pgReps = await executePg(`SELECT id, name, role FROM reps`);
          if (pgReps && pgReps.length > 0) allReps = pgReps;
          const foundPg = allReps.find((r: any) => String(r?.id || "").trim() === cleanRepId);
          if (foundPg) {
            if (foundPg.name) {
              resolvedRepName = String(foundPg.name).trim().slice(0, 120);
            }
            resolvedRepRole = foundPg.role ? String(foundPg.role) : null;
          }
        } catch {}
      } else {
        const found = allReps.find((r: any) => String(r?.id || "").trim() === cleanRepId);
        if (found) {
          if (found.name) {
            resolvedRepName = String(found.name).trim().slice(0, 120);
          }
          resolvedRepRole = found.role ? String(found.role) : null;
        }
      }

      if (isAdminRepIdentity(cleanRepId, resolvedRepName, resolvedRepRole, allReps)) {
        fileDb.delete("rep_locations", cleanRepId);
        if (isPgConfigured()) {
          await executePg(`DELETE FROM rep_locations WHERE rep_id = $1`, [cleanRepId]).catch(() => {});
        }
        return res.json({ success: true, skipped: true });
      }

      const now = new Date().toISOString();
      const locationData = {
        id: cleanRepId,
        rep_id: cleanRepId,
        rep_name: resolvedRepName,
        latitude: lat,
        longitude: lng,
        accuracy: parsedAccuracy,
        speed: parsedSpeed,
        battery: parsedBattery,
        address: cleanAddress,
        is_online: true,
        updated_at: now
      };

      fileDb.upsert("rep_locations", locationData);

      if (isPgConfigured()) {
        try {
          await executePg(`
            CREATE TABLE IF NOT EXISTS rep_locations (
              rep_id TEXT PRIMARY KEY,
              rep_name TEXT,
              latitude DOUBLE PRECISION NOT NULL,
              longitude DOUBLE PRECISION NOT NULL,
              accuracy DOUBLE PRECISION,
              speed DOUBLE PRECISION,
              battery INTEGER,
              address TEXT,
              is_online BOOLEAN DEFAULT TRUE,
              updated_at TEXT NOT NULL
            );
            ALTER TABLE rep_locations ADD COLUMN IF NOT EXISTS is_online BOOLEAN DEFAULT TRUE;
          `).catch(() => {});

          await executePg(`
            INSERT INTO rep_locations (rep_id, rep_name, latitude, longitude, accuracy, speed, battery, address, is_online, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (rep_id) DO UPDATE SET
              rep_name = EXCLUDED.rep_name,
              latitude = EXCLUDED.latitude,
              longitude = EXCLUDED.longitude,
              accuracy = EXCLUDED.accuracy,
              speed = EXCLUDED.speed,
              battery = EXCLUDED.battery,
              address = EXCLUDED.address,
              is_online = TRUE,
              updated_at = EXCLUDED.updated_at
          `, [
            locationData.rep_id,
            locationData.rep_name,
            locationData.latitude,
            locationData.longitude,
            locationData.accuracy,
            locationData.speed,
            locationData.battery,
            locationData.address,
            true,
            now
          ]);
        } catch (pgErr) {
          console.warn("Postgres save rep_location error:", pgErr);
        }
      }

      res.json({ success: true, location: formatRepLocationRecord(locationData) });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/reps/location/offline", async (req, res) => {
    try {
      let body = req.body;
      if (typeof body === "string") {
        try { body = JSON.parse(body); } catch { body = {}; }
      }
      const cleanRepId = typeof body?.repId === "string" || typeof body?.repId === "number"
        ? String(body.repId).trim()
        : "";
      if (!cleanRepId || cleanRepId.length > 120) {
        return res.status(400).json({ error: "Invalid or missing repId" });
      }

      const existing = (fileDb.get<any>("rep_locations") || []).find(
        (r: any) => String(r?.rep_id || r?.id) === cleanRepId
      );
      if (existing) {
        fileDb.upsert("rep_locations", {
          ...existing,
          id: cleanRepId,
          rep_id: cleanRepId,
          is_online: false,
        });
      }

      if (isPgConfigured()) {
        await executePg(
          `UPDATE rep_locations SET is_online = FALSE WHERE rep_id = $1`,
          [cleanRepId]
        ).catch(() => {});
      }

      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/reps/locations/:repId/logs", async (req, res) => {
    try {
      const requesterRepId = String(req.headers["x-rep-id"] || req.query.requesterRepId || "").trim();
      if (!requesterRepId) {
        return res.status(403).json({ error: "Access restricted to administrator only" });
      }
      let requesterRole: string | null = null;
      if (isPgConfigured()) {
        try {
          const repRows = await executePg(`SELECT role FROM reps WHERE id = $1 LIMIT 1`, [requesterRepId]);
          if (repRows && repRows.length > 0) requesterRole = String(repRows[0].role || "rep");
        } catch {}
      }
      if (!requesterRole) {
        const found = (fileDb.get<any>("reps") || []).find((r: any) => String(r?.id || "").trim() === requesterRepId);
        if (found) requesterRole = String(found.role || "rep");
      }
      if (requesterRole !== "admin") {
        return res.status(403).json({ error: "Access restricted to administrator only" });
      }

      const { repId } = req.params;
      if (isPgConfigured()) {
        try {
          const rows = await executePg(`
            SELECT * FROM rep_locations 
            WHERE rep_id = $1 
            LIMIT 1
          `, [repId]);
          return res.json(rows || []);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch rep_locations single row error:", pgErr);
          }
        }
      }
      const existing = (fileDb.get<any>("rep_locations") || []).filter((r: any) => String(r?.rep_id || r?.id) === String(repId));
      res.json(existing);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Fund Transactions API ---
  app.get("/api/fund-transactions", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict("SELECT * FROM fund_transactions ORDER BY created_at DESC");
          const txs = (rows || []).map(mapFundTxRow);
          if (txs.length > 0 || (fileDb.get("fund_transactions") || []).length === 0) {
            fileDb.setAll("fund_transactions", txs);
          }
          return res.json(txs);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch fund-transactions error, fallback to fileDb:", pgErr);
          }
        }
      }
      res.json(fileDb.get("fund_transactions"));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/fund-transactions", async (req, res) => {
    try {
      const t = req.body;
      const id = t.id || `fundtx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const fundId = t.fundId || t.fund_id || '';
      const targetFundId = t.targetFundId || t.target_fund_id || null;
      const type = t.type || 'deposit';
      const amount = Number(t.amount) || 0;
      const note = t.note || t.description || '';
      const repName = t.repName || t.rep_name || '';
      const createdAt = t.createdAt || t.created_at || new Date().toISOString();

      if (isPgConfigured()) {
        await executePg(
          `INSERT INTO fund_transactions (id, fund_id, target_fund_id, type, amount, note, rep_name, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE 
           SET fund_id = EXCLUDED.fund_id,
               target_fund_id = EXCLUDED.target_fund_id,
               type = EXCLUDED.type,
               amount = EXCLUDED.amount,
               note = EXCLUDED.note,
               rep_name = EXCLUDED.rep_name,
               created_at = EXCLUDED.created_at`,
          [id, fundId, targetFundId, type, amount, note, repName, createdAt]
        ).catch(() => {});
      }

      const saved = fileDb.upsert("fund_transactions", {
        id,
        fundId,
        targetFundId,
        type,
        amount,
        note,
        repName,
        createdAt
      });

      await recalculateAllFundBalancesInPg();

      bumpSyncVersion();
      res.json({ success: true, transaction: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/fund-transactions/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      fileDb.update("fund_transactions", id, updates);
      if (isPgConfigured()) {
        await executePg(
          `UPDATE fund_transactions SET 
             fund_id = COALESCE($1, fund_id),
             target_fund_id = COALESCE($2, target_fund_id),
             type = COALESCE($3, type),
             amount = COALESCE($4, amount),
             note = COALESCE($5, note),
             rep_name = COALESCE($6, rep_name)
           WHERE id = $7`,
          [updates.fundId || updates.fund_id, updates.targetFundId || updates.target_fund_id, updates.type, updates.amount, updates.note, updates.repName || updates.rep_name, id]
        ).catch(() => {});
      }

      await recalculateAllFundBalancesInPg();

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/fund-transactions/:id", async (req, res) => {
    try {
      const { id } = req.params;

      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'fund_transactions') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      fileDb.delete("fund_transactions", id);
      await executePg(`DELETE FROM fund_transactions WHERE id = $1`, [id]).catch(() => {});

      await recalculateAllFundBalancesInPg({ allowZeroWhenEmpty: true });

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Employees API ---
  app.get("/api/employees", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict("SELECT * FROM employees ORDER BY name ASC");
          const emps = (rows || []).map(mapEmployeeRow);
          if (emps.length > 0 || (fileDb.get("employees") || []).length === 0) {
            fileDb.setAll("employees", emps);
          }
          return res.json(emps);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch employees error, fallback to fileDb:", pgErr);
          }
        }
      }
      res.json(fileDb.get("employees"));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/employees", async (req, res) => {
    try {
      const e = req.body;
      const empName = (e.name || '').trim();
      if (!empName) {
        return res.status(400).json({ error: "اسم الموظف مطلوب" });
      }
      const normName = normalizeEntityName(empName);

      const existingEmps = fileDb.get<any>("employees") || [];
      if (existingEmps.some((item: any) => normalizeEntityName(item.name) === normName)) {
        return res.status(400).json({ error: "عذراً، اسم الموظف مسجل مسبقاً ولا يمكن تكرار أسماء الموظفين" });
      }

      if (isPgConfigured()) {
        const checkPg = await executePg(
          "SELECT id FROM employees WHERE LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $1",
          [normName]
        );
        if (checkPg && checkPg.length > 0) {
          return res.status(400).json({ error: "عذراً، اسم الموظف مسجل مسبقاً ولا يمكن تكرار أسماء الموظفين" });
        }
      }

      const id = e.id || `emp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const saved = fileDb.upsert("employees", {
        id,
        name: e.name || '',
        phone: e.phone || '',
        jobTitle: e.jobTitle || '',
        position: e.position || '',
        salary: Number(e.salary) || 0,
        debtBalance: Number(e.debtBalance) || 0,
        totalDebt: Number(e.totalDebt) || 0,
        isRep: Boolean(e.isRep),
        repId: e.repId || null,
        createdAt: e.createdAt || new Date().toISOString()
      });

      await executePg(
        `INSERT INTO employees (id, name, phone, job_title, position, salary, debt_balance, total_debt, is_rep, rep_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, salary = EXCLUDED.salary, debt_balance = EXCLUDED.debt_balance`,
        [id, saved.name, saved.phone, saved.jobTitle, saved.position, saved.salary, saved.debtBalance, saved.totalDebt, saved.isRep, saved.repId, saved.createdAt]
      );

      bumpSyncVersion();
      res.json({ success: true, employee: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/employees/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;

      if (updates.name !== undefined) {
        const empName = (updates.name || '').trim();
        if (!empName) {
          return res.status(400).json({ error: "اسم الموظف مطلوب" });
        }
        const normName = normalizeEntityName(empName);

        const existingEmps = fileDb.get<any>("employees") || [];
        if (existingEmps.some((item: any) => item.id !== id && normalizeEntityName(item.name) === normName)) {
          return res.status(400).json({ error: "عذراً، اسم الموظف مسجل مسبقاً ولا يمكن تكرار أسماء الموظفين" });
        }

        if (isPgConfigured()) {
          const checkPg = await executePg(
            "SELECT id FROM employees WHERE id != $1 AND LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))) = $2",
            [id, normName]
          );
          if (checkPg && checkPg.length > 0) {
            return res.status(400).json({ error: "عذراً، اسم الموظف مسجل مسبقاً ولا يمكن تكرار أسماء الموظفين" });
          }
        }
      }

      fileDb.update("employees", id, updates);
      await executePg(
        `UPDATE employees SET name = COALESCE($1, name), phone = COALESCE($2, phone), job_title = COALESCE($3, job_title), position = COALESCE($4, position), salary = COALESCE($5, salary), debt_balance = COALESCE($6, debt_balance), total_debt = COALESCE($7, total_debt) WHERE id = $8`,
        [updates.name, updates.phone, updates.jobTitle, updates.position, updates.salary, updates.debtBalance, updates.totalDebt, id]
      );
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/cleanup-duplicates", async (req, res) => {
    try {
      await cleanupDuplicateEntities();
      res.json({ success: true, message: "تم تنظيف الأسماء المكررة بنجاح" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/employees", async (req, res) => {
    try {
      const allEmps = fileDb.get<any>("employees") || [];
      const empIds = allEmps.map((e: any) => e.id).filter(Boolean);
      
      fileDb.setAll("employees", []);
      
      if (isPgConfigured()) {
        if (empIds.length > 0) {
          await executePg(
            `INSERT INTO deleted_records (record_id, table_name) 
             SELECT unnest($1::text[]), 'employees' 
             ON CONFLICT (record_id) DO NOTHING`,
            [empIds]
          ).catch(() => {});
        }
        await executePg(`
          INSERT INTO deleted_records (record_id, table_name)
          SELECT id, 'employees' FROM employees
          ON CONFLICT (record_id) DO NOTHING
        `).catch(() => {});
        await executePg(`DELETE FROM employees`).catch(() => {});

        await executePg(`
          INSERT INTO deleted_records (record_id, table_name)
          SELECT id, 'employee_transactions' FROM employee_transactions
          ON CONFLICT (record_id) DO NOTHING
        `).catch(() => {});
        await executePg(`DELETE FROM employee_transactions`).catch(() => {});
        fileDb.setAll("employee_transactions", []);
      }
      
      bumpSyncVersion();
      res.json({ success: true, message: "تم حذف جميع الموظفين بنجاح" });
    } catch (err: any) {
      console.error('[DELETE /api/employees] Error:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/employees/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("employees", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'employees') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM employees WHERE id = $1`, [id]).catch(() => {});

      // Also cascade delete related employee transactions
      const relTx = await executePg(`SELECT id FROM employee_transactions WHERE employee_id = $1`, [id]).catch(() => []);
      if (Array.isArray(relTx) && relTx.length > 0) {
        for (const tx of relTx) {
          if (tx?.id) {
            await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'employee_transactions') ON CONFLICT (record_id) DO NOTHING`, [tx.id]).catch(() => {});
            fileDb.delete("employee_transactions", tx.id);
          }
        }
      }
      await executePg(`DELETE FROM employee_transactions WHERE employee_id = $1`, [id]).catch(() => {});

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Employee Transactions API ---
  app.get("/api/employee-transactions", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict("SELECT * FROM employee_transactions ORDER BY created_at DESC");
          const txs = (rows || []).map(mapEmpTxRow);
          if (txs.length > 0 || (fileDb.get("employee_transactions") || []).length === 0) {
            fileDb.setAll("employee_transactions", txs);
          }
          return res.json(txs);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch employee-transactions error, fallback to fileDb:", pgErr);
          }
        }
      }
      res.json(fileDb.get("employee_transactions"));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/employee-transactions", async (req, res) => {
    try {
      const et = req.body;
      const id = et.id || `emptx_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const saved = fileDb.upsert("employee_transactions", {
        id,
        employeeId: et.employeeId || '',
        employeeName: et.employeeName || et.repName || '',
        fundId: et.fundId || '',
        type: et.type || 'loan',
        amount: Number(et.amount) || 0,
        notes: et.notes || et.note || '',
        note: et.notes || et.note || '',
        repName: et.repName || et.employeeName || '',
        createdAt: et.createdAt || new Date().toISOString()
      });

      await executePg(
        `INSERT INTO employee_transactions (id, employee_id, fund_id, type, amount, notes, note, rep_name, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET
           amount = EXCLUDED.amount, type = EXCLUDED.type, notes = EXCLUDED.notes, fund_id = EXCLUDED.fund_id`,
        [id, saved.employeeId, saved.fundId, saved.type, saved.amount, saved.notes, saved.notes, saved.repName, saved.createdAt]
      );

      const empRecord = (fileDb.get<any>("employees") || []).find(
        (e: any) => e && (e.id === saved.employeeId || e.repId === saved.employeeId)
      );
      const isLoan = saved.type === 'loan' || (saved.type as string) === 'debt' || (saved.type as string) === 'سلفة' || (saved.type as string) === 'دين';
      const amount = Number(saved.amount) || 0;
      const empName = et.employeeName || empRecord?.name || saved.repName || 'الموظف';
      const ftId = `ft_emp_${id}`;
      const ftType = isLoan ? 'employee_loan' : 'employee_repay';
      const ftNote = isLoan
        ? `دين / سلفة للموظف (${empName})${saved.notes ? ` - ${saved.notes}` : ''}`
        : `راجع دين / تسديد من الموظف (${empName})${saved.notes ? ` - ${saved.notes}` : ''}`;

      if (saved.fundId && amount > 0) {
        if (isPgConfigured()) {
          await executePg(
            `INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (id) DO UPDATE SET amount = EXCLUDED.amount, note = EXCLUDED.note, type = EXCLUDED.type`,
            [ftId, saved.fundId, ftType, amount, ftNote, saved.repName || 'الإدارة', saved.createdAt]
          ).catch(() => {});
        }
        fileDb.upsert("fund_transactions", {
          id: ftId,
          fundId: saved.fundId,
          type: ftType,
          amount,
          note: ftNote,
          repName: saved.repName || 'الإدارة',
          createdAt: saved.createdAt
        });

        // Adjust fund balance: if loan -> decreases (-amount), if repay -> increases (+amount)
        await adjustFundBalance(saved.fundId, isLoan ? -amount : +amount);
      }

      bumpSyncVersion();
      const amtFmt = amount.toLocaleString('en-US');
      broadcastPushNotification({
        title: isLoan ? '💸 إشعار دين جديد' : '💵 إشعار راجع دين',
        body: isLoan
          ? `تم تسجيل دين بمبلغ (${amtFmt} د.ع) على "${empName}"${saved.notes ? ` (${saved.notes})` : ''} بواسطة ${saved.repName || 'الإدارة'}`
          : `تم تسجيل راجع دين بمبلغ (${amtFmt} د.ع) من "${empName}"${saved.notes ? ` (${saved.notes})` : ''} بواسطة ${saved.repName || 'الإدارة'}`,
        tag: `emp_${isLoan ? 'debt' : 'repay'}_${saved.id}`,
        type: isLoan ? 'debt' : 'repay',
        targetRepId: empRecord?.repId || saved.employeeId,
        targetRepName: empName,
      }).catch(() => {});

      res.json({ success: true, transaction: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/employee-transactions/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body;
      let existing = (fileDb.get<any>("employee_transactions") || []).find((x: any) => x.id === id);
      if (!existing && isPgConfigured()) {
        const rows = await executePg("SELECT * FROM employee_transactions WHERE id = $1 LIMIT 1", [id]).catch(() => []);
        if (rows && rows.length > 0) {
          existing = {
            id: rows[0].id,
            fundId: rows[0].fund_id,
            amount: Number(rows[0].amount) || 0,
            type: rows[0].type,
            notes: rows[0].notes || rows[0].note,
            repName: rows[0].rep_name
          };
        }
      }

      const oldAmount = Number(existing?.amount) || 0;
      const newAmount = Number(updates.amount !== undefined ? updates.amount : oldAmount);
      const diff = newAmount - oldAmount;
      const isLoan = (existing?.type || updates.type) === 'loan' || (existing?.type || updates.type) === 'debt';
      const fundId = updates.fundId || existing?.fundId;

      fileDb.update("employee_transactions", id, updates);
      await executePg(
        `UPDATE employee_transactions SET amount = COALESCE($1, amount), notes = COALESCE($2, notes) WHERE id = $3`,
        [updates.amount, updates.notes || updates.note, id]
      );

      // Adjust fund balance by diff
      if (fundId && diff !== 0) {
        await adjustFundBalance(fundId, isLoan ? -diff : +diff);
      }

      // Update linked fund transaction
      const ftId = `ft_emp_${id}`;
      const ftNote = isLoan
        ? `دين / سلفة للموظف (${updates.employeeName || existing?.employeeName || 'الموظف'})${updates.notes ? ` - ${updates.notes}` : ''}`
        : `راجع دين / تسديد من الموظف (${updates.employeeName || existing?.employeeName || 'الموظف'})${updates.notes ? ` - ${updates.notes}` : ''}`;
      fileDb.update<any>("fund_transactions", ftId, { amount: newAmount, note: ftNote } as any);
      if (isPgConfigured()) {
        await executePg(`UPDATE fund_transactions SET amount = $1, note = $2 WHERE id = $3`, [newAmount, ftNote, ftId]).catch(() => {});
      }

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/employee-transactions", async (req, res) => {
    try {
      fileDb.setAll("employee_transactions", []);
      if (isPgConfigured()) {
        await executePg(`
          INSERT INTO deleted_records (record_id, table_name)
          SELECT id, 'employee_transactions' FROM employee_transactions
          ON CONFLICT (record_id) DO NOTHING
        `).catch(() => {});
        await executePg(`DELETE FROM employee_transactions`).catch(() => {});
      }
      bumpSyncVersion();
      res.json({ success: true, message: "تم حذف جميع حركات وسجلات الموظفين بنجاح" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/employee-transactions/:id", async (req, res) => {
    try {
      const { id } = req.params;
      let existing = (fileDb.get<any>("employee_transactions") || []).find((x: any) => x.id === id);
      if (!existing && isPgConfigured()) {
        const rows = await executePg("SELECT * FROM employee_transactions WHERE id = $1 LIMIT 1", [id]).catch(() => []);
        if (rows && rows.length > 0) {
          existing = {
            id: rows[0].id,
            fundId: rows[0].fund_id,
            amount: Number(rows[0].amount) || 0,
            type: rows[0].type,
            notes: rows[0].notes || rows[0].note,
            repName: rows[0].rep_name,
            createdAt: rows[0].created_at
          };
        }
      }

      if (existing && existing.amount && existing.fundId) {
        const isLoan = existing.type === 'loan' || (existing.type as string) === 'debt' || (existing.type as string) === 'سلفة' || (existing.type as string) === 'دين';
        const amount = Number(existing.amount) || 0;
        // On deletion of loan: fund balance increases (+amount). On deletion of repay: fund balance decreases (-amount).
        await adjustFundBalance(existing.fundId, isLoan ? +amount : -amount);
      }

      // Delete linked fund transactions
      const ftId = `ft_emp_${id}`;
      const ftIdAlt = `ft_emptx_${id}`;
      fileDb.delete("fund_transactions", ftId);
      fileDb.delete("fund_transactions", ftIdAlt);
      if (isPgConfigured()) {
        await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'fund_transactions'), ($2, 'fund_transactions') ON CONFLICT (record_id) DO NOTHING`, [ftId, ftIdAlt]).catch(() => {});
        await executePg(`DELETE FROM fund_transactions WHERE id = $1 OR id = $2`, [ftId, ftIdAlt]).catch(() => {});
      }

      fileDb.delete("employee_transactions", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'employee_transactions') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM employee_transactions WHERE id = $1`, [id]).catch(() => {});
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Payment Conflicts API ---
  app.get("/api/payment-conflicts", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict("SELECT * FROM payment_conflicts ORDER BY created_at DESC");
          const conflicts = (rows || []).map(mapConflictRow);
          if (conflicts.length > 0 || (fileDb.get("payment_conflicts") || []).length === 0) {
            fileDb.setAll("payment_conflicts", conflicts);
          }
          return res.json(conflicts);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("Postgres fetch payment-conflicts error, fallback to fileDb:", pgErr);
          }
        }
      }
      res.json(fileDb.get("payment_conflicts"));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/payment-conflicts", async (req, res) => {
    try {
      const pc = req.body;
      const id = pc.id || `conflict_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const saved = fileDb.upsert("payment_conflicts", {
        id,
        contractId: pc.contractId || '',
        customerName: pc.customerName || '',
        listId: pc.listId || pc.list_id || undefined,
        listName: pc.listName || pc.list_name || undefined,
        attemptedAmount: Number(pc.attemptedAmount) || 0,
        actualRemainingBalance: Number(pc.actualRemainingBalance) || 0,
        excessAmount: Number(pc.excessAmount) || 0,
        acceptedAmount: Number(pc.acceptedAmount) || 0,
        repName: pc.repName || '',
        note: pc.note || '',
        paymentDate: pc.paymentDate || '',
        createdAt: pc.createdAt || new Date().toISOString(),
        status: pc.status || 'pending_review',
        resolvedBy: pc.resolvedBy || null,
        resolvedAt: pc.resolvedAt || null,
        resolutionNote: pc.resolutionNote || null
      });

      await executePg(
        `INSERT INTO payment_conflicts (id, contract_id, customer_name, attempted_amount, actual_remaining_balance, excess_amount, accepted_amount, rep_name, note, payment_date, created_at, status, resolved_by, resolved_at, resolution_note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           excess_amount = EXCLUDED.excess_amount,
           accepted_amount = EXCLUDED.accepted_amount,
           resolved_by = EXCLUDED.resolved_by,
           resolved_at = EXCLUDED.resolved_at,
           resolution_note = EXCLUDED.resolution_note`,
        [id, saved.contractId, saved.customerName, saved.attemptedAmount, saved.actualRemainingBalance, saved.excessAmount, saved.acceptedAmount, saved.repName, saved.note, saved.paymentDate, saved.createdAt, saved.status, saved.resolvedBy, saved.resolvedAt, saved.resolutionNote]
      ).catch((err) => {
        console.warn("Postgres insert payment_conflict warning:", err?.message || err);
      });

      bumpSyncVersion();
      const conflictListId = await resolvePushListId(saved.contractId, saved.customerName, (saved as any).listId, (saved as any).listName);
      if (saved.status === 'resolved') {
        const excessFmt = Number(saved.excessAmount || 0).toLocaleString('en-US');
        const acceptedFmt = Number(saved.acceptedAmount || 0).toLocaleString('en-US');
        broadcastPushNotification({
          title: '🔔 إشعار تسوية تصفير الحساب',
          body: `تمت تسوية وتصفير حساب الزبون "${saved.customerName}". الواصل يطابق سعر البيع (${acceptedFmt} د.ع). المبلغ الفائض في حوزة المندوب "${saved.repName || 'المندوب'}": ${excessFmt} د.ع`,
          tag: `conflict_${saved.id}_resolved`,
          type: 'conflict',
          listId: conflictListId,
          targetRepName: saved.repName,
        }).catch(() => {});
      } else {
        broadcastPushNotification({
          title: 'تنبيه تعارض الدفعات',
          body: `دفعة معلقة للزبون "${saved.customerName}" تتجاوز المتبقي مضافة بواسطة المندوب ${saved.repName || 'المندوب'}`,
          tag: `conflict_${saved.id}`,
          type: 'conflict',
          listId: conflictListId,
          targetRepName: saved.repName,
        }).catch(() => {});
      }
      res.json({ success: true, conflict: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/payment-conflicts/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      const existingBefore = (fileDb.get("payment_conflicts") || []).find((c: any) => c.id === id);
      const mergedConflict = fileDb.upsert("payment_conflicts", {
        ...(existingBefore || {}),
        ...updates,
        id,
      });
      await executePg(
        `INSERT INTO payment_conflicts (id, contract_id, customer_name, attempted_amount, actual_remaining_balance, excess_amount, accepted_amount, rep_name, note, payment_date, created_at, status, resolved_by, resolved_at, resolution_note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (id) DO UPDATE SET
           status = COALESCE(EXCLUDED.status, payment_conflicts.status),
           resolved_by = COALESCE(EXCLUDED.resolved_by, payment_conflicts.resolved_by),
           resolved_at = COALESCE(EXCLUDED.resolved_at, payment_conflicts.resolved_at),
           resolution_note = COALESCE(EXCLUDED.resolution_note, payment_conflicts.resolution_note),
           accepted_amount = COALESCE(EXCLUDED.accepted_amount, payment_conflicts.accepted_amount),
           excess_amount = COALESCE(EXCLUDED.excess_amount, payment_conflicts.excess_amount)`,
        [
          id,
          mergedConflict.contractId || mergedConflict.contract_id || '',
          mergedConflict.customerName || mergedConflict.customer_name || '',
          Number(mergedConflict.attemptedAmount ?? mergedConflict.attempted_amount) || 0,
          Number(mergedConflict.actualRemainingBalance ?? mergedConflict.actual_remaining_balance) || 0,
          Number(mergedConflict.excessAmount ?? mergedConflict.excess_amount) || 0,
          Number(mergedConflict.acceptedAmount ?? mergedConflict.accepted_amount) || 0,
          mergedConflict.repName || mergedConflict.rep_name || '',
          mergedConflict.note || '',
          mergedConflict.paymentDate || mergedConflict.payment_date || '',
          mergedConflict.createdAt || mergedConflict.created_at || new Date().toISOString(),
          updates.status || mergedConflict.status || 'pending_review',
          updates.resolvedBy ?? updates.resolved_by ?? mergedConflict.resolvedBy ?? null,
          updates.resolvedAt ?? updates.resolved_at ?? mergedConflict.resolvedAt ?? null,
          updates.resolutionNote ?? updates.resolution_note ?? mergedConflict.resolutionNote ?? null,
        ]
      ).catch((err) => {
        console.warn("Postgres update payment_conflict warning:", err?.message || err);
      });
      bumpSyncVersion();

      if ((updates.status || mergedConflict.status) === 'resolved') {
        const listId = await resolvePushListId(
          mergedConflict.contractId,
          mergedConflict.customerName,
          updates.listId || mergedConflict.listId,
          updates.listName || mergedConflict.listName
        );
        const excessFmt = Number(mergedConflict.excessAmount ?? updates.excessAmount ?? 0).toLocaleString('en-US');
        const acceptedFmt = Number(mergedConflict.acceptedAmount ?? updates.acceptedAmount ?? 0).toLocaleString('en-US');
        broadcastPushNotification({
          title: '🔔 إشعار تسوية تصفير الحساب',
          body: `تمت تسوية وتصفير حساب الزبون "${mergedConflict.customerName || ''}". الواصل يطابق سعر البيع (${acceptedFmt} د.ع). المبلغ الفائض في حوزة المندوب "${mergedConflict.repName || 'المندوب'}": ${excessFmt} د.ع`,
          tag: `conflict_${mergedConflict.id}_resolved`,
          type: 'conflict',
          listId,
          targetRepName: mergedConflict.repName,
        }).catch(() => {});
      }

      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/payment-conflicts/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("payment_conflicts", id);
      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payment_conflicts') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
      await executePg(`DELETE FROM payment_conflicts WHERE id = $1`, [id]).catch(() => {});
      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // -------------------------------------------------------------
  // APPOINTMENTS ENDPOINTS (PostgreSQL + fileDb Fallback + Real-time Sync)
  // -------------------------------------------------------------
  app.get("/api/appointments", async (req, res) => {
    try {
      if (isPgConfigured()) {
        try {
          const rows = await executePgStrict(`
            SELECT * FROM appointments
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = appointments.id AND (dr.table_name = 'appointments' OR dr.table_name = 'unknown'))
            ORDER BY created_at DESC
          `);
          const items = (rows || []).map(mapAppointmentRow);
          if (items.length > 0 || (fileDb.get("appointments") || []).length === 0) {
            fileDb.setAll("appointments", items);
          }
          return res.json(items);
        } catch (pgErr) {
          if (!isConnectionLevelError(pgErr) && isPgConfigured()) {
            console.warn("PostgreSQL fetch appointments warning, fallback to fileDb:", pgErr);
          }
        }
      }
      const records = fileDb.get("appointments") || [];
      res.json(records);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/appointments", async (req, res) => {
    try {
      const appt = req.body || {};
      const id = appt.id || `appt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const cAt = appt.createdAt || new Date().toISOString();
      const saved = fileDb.upsert("appointments", {
        ...appt,
        id,
        createdAt: cAt,
      });

      if (isPgConfigured()) {
        try {
          const query = `
            INSERT INTO appointments (
              id, contract_id, customer_name, customer_phone, customer_address,
              list_id, list_name, appointment_type, recurring_day, recurring_day_name,
              recurring_day_of_month, recurring_month_day_name, appointment_date,
              appointment_time, due_date, due_time, title, notes, note, status,
              created_by_name, created_by_rep_name, created_by_rep_id, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
            ON CONFLICT (id) DO UPDATE SET
              contract_id = EXCLUDED.contract_id,
              customer_name = EXCLUDED.customer_name,
              customer_phone = EXCLUDED.customer_phone,
              customer_address = EXCLUDED.customer_address,
              list_id = EXCLUDED.list_id,
              list_name = EXCLUDED.list_name,
              appointment_type = EXCLUDED.appointment_type,
              recurring_day = EXCLUDED.recurring_day,
              recurring_day_name = EXCLUDED.recurring_day_name,
              recurring_day_of_month = EXCLUDED.recurring_day_of_month,
              recurring_month_day_name = EXCLUDED.recurring_month_day_name,
              appointment_date = EXCLUDED.appointment_date,
              appointment_time = EXCLUDED.appointment_time,
              due_date = EXCLUDED.due_date,
              due_time = EXCLUDED.due_time,
              title = EXCLUDED.title,
              notes = EXCLUDED.notes,
              note = EXCLUDED.note,
              status = EXCLUDED.status,
              created_by_name = EXCLUDED.created_by_name,
              created_by_rep_name = EXCLUDED.created_by_rep_name,
              created_by_rep_id = EXCLUDED.created_by_rep_id
          `;
          const vals = [
            id,
            appt.contractId || appt.contract_id || null,
            appt.customerName || appt.customer_name || '',
            appt.customerPhone || appt.customer_phone || '',
            appt.customerAddress || appt.customer_address || '',
            appt.listId || appt.list_id || null,
            appt.listName || appt.list_name || '',
            appt.appointmentType || appt.appointment_type || 'specific_date',
            appt.recurringDay != null ? Number(appt.recurringDay) : (appt.recurring_day != null ? Number(appt.recurring_day) : null),
            appt.recurringDayName || appt.recurring_day_name || '',
            appt.recurringDayOfMonth != null ? Number(appt.recurringDayOfMonth) : (appt.recurring_day_of_month != null ? Number(appt.recurring_day_of_month) : null),
            appt.recurringMonthDayName || appt.recurring_month_day_name || '',
            appt.appointmentDate || appt.appointment_date || '',
            appt.appointmentTime || appt.appointment_time || '',
            appt.dueDate || appt.due_date || '',
            appt.dueTime || appt.due_time || '',
            appt.title || '',
            appt.notes || appt.note || '',
            appt.note || appt.notes || '',
            appt.status || 'pending',
            appt.createdByName || appt.created_by_name || '',
            appt.createdByRepName || appt.created_by_rep_name || '',
            appt.createdByRepId || appt.created_by_rep_id || '',
            cAt
          ];
          await executePg(query, vals);
          await executePg("DELETE FROM deleted_records WHERE record_id = $1", [id]).catch(() => {});
        } catch (pgErr) {
          console.warn("PostgreSQL save appointment warning:", pgErr);
        }
      }

      bumpSyncVersion();
      const apptListId = await resolvePushListId(saved.contractId, saved.customerName, saved.listId, saved.listName);
      broadcastPushNotification({
        title: '📅 إشعار موعد جديد',
        body: `"${saved.customerName}" - بتاريخ ${saved.appointmentDate}${saved.appointmentTime ? ` الساعة ${saved.appointmentTime}` : ''}${saved.note ? ` (${saved.note})` : ''}`,
        tag: `new_appt_${saved.id}`,
        type: 'appointment',
        listId: apptListId,
      }).catch(() => {});
      res.json({ success: true, appointment: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put("/api/appointments/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const updates = req.body || {};
      const updated = fileDb.update("appointments", id, updates);

      if (isPgConfigured()) {
        try {
          const fieldMap: Record<string, string> = {
            contractId: 'contract_id',
            contract_id: 'contract_id',
            customerName: 'customer_name',
            customer_name: 'customer_name',
            customerPhone: 'customer_phone',
            customer_phone: 'customer_phone',
            customerAddress: 'customer_address',
            customer_address: 'customer_address',
            listId: 'list_id',
            list_id: 'list_id',
            listName: 'list_name',
            list_name: 'list_name',
            appointmentType: 'appointment_type',
            appointment_type: 'appointment_type',
            recurringDay: 'recurring_day',
            recurring_day: 'recurring_day',
            recurringDayName: 'recurring_day_name',
            recurring_day_name: 'recurring_day_name',
            recurringDayOfMonth: 'recurring_day_of_month',
            recurring_day_of_month: 'recurring_day_of_month',
            recurringMonthDayName: 'recurring_month_day_name',
            recurring_month_day_name: 'recurring_month_day_name',
            appointmentDate: 'appointment_date',
            appointment_date: 'appointment_date',
            appointmentTime: 'appointment_time',
            appointment_time: 'appointment_time',
            dueDate: 'due_date',
            due_date: 'due_date',
            dueTime: 'due_time',
            due_time: 'due_time',
            title: 'title',
            notes: 'notes',
            note: 'note',
            status: 'status',
          };

          const setClauses: string[] = [];
          const values: any[] = [];
          let idx = 1;
          const addedCols = new Set<string>();

          for (const [k, v] of Object.entries(updates)) {
            if (k === 'id') continue;
            const col = fieldMap[k];
            if (col && !addedCols.has(col)) {
              addedCols.add(col);
              setClauses.push(`${col} = $${idx++}`);
              values.push(v);
            }
          }

          if (setClauses.length > 0) {
            values.push(id);
            await executePg(`UPDATE appointments SET ${setClauses.join(', ')} WHERE id = $${idx}`, values);
          }
        } catch (pgErr) {
          console.warn("PostgreSQL update appointment warning:", pgErr);
        }
      }

      bumpSyncVersion();
      res.json({ success: true, appointment: updated });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/appointments/:id", async (req, res) => {
    try {
      const { id } = req.params;
      fileDb.delete("appointments", id);

      if (isPgConfigured()) {
        try {
          await executePg(`DELETE FROM appointments WHERE id = $1`, [id]);
          await executePg(
            `INSERT INTO deleted_records (record_id, table_name, deleted_at) VALUES ($1, 'appointments', NOW()) ON CONFLICT (record_id) DO NOTHING`,
            [id]
          ).catch(() => {});
        } catch (pgErr) {
          console.warn("PostgreSQL delete appointment warning:", pgErr);
        }
      }

      bumpSyncVersion();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Debug Tables & Schema Status API ---
  app.get("/api/debug/tables", async (req, res) => {
    try {
      if (!isPgConfigured()) {
        return res.json({ success: false, message: "PostgreSQL is not configured" });
      }

      const tablesToCheck = [
        "sales",
        "contracts",
        "payments",
        "cash_funds",
        "inventory_items",
        "employees",
        "reps",
        "customer_lists",
        "customers",
        "fund_transactions",
        "employee_transactions",
        "payment_conflicts"
      ];

      const report: Record<string, any> = {};

      for (const table of tablesToCheck) {
        try {
          const countRes = await executePg(`SELECT COUNT(*)::int AS count FROM ${table}`);
          const sampleRes = await executePg(`SELECT * FROM ${table} LIMIT 1`);
          const columns = sampleRes[0] ? Object.keys(sampleRes[0]) : [];
          report[table] = {
            exists: true,
            rowCount: countRes[0]?.count ?? 0,
            columns: columns
          };
        } catch (err: any) {
          report[table] = {
            exists: false,
            error: err.message
          };
        }
      }

      res.json({
        success: true,
        database: "postgresql",
        timestamp: new Date().toISOString(),
        tables: report
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Driving street navigation route proxy API (OSRM + openstreetmap mirrors) with in-memory caching
  const routeCache = new Map<string, { data: any; expiry: number }>();

  app.get("/api/route", async (req, res) => {
    try {
      const fromLat = Number(req.query.fromLat ?? req.query.startLat);
      const fromLng = Number(req.query.fromLng ?? req.query.startLng);
      const toLat = Number(req.query.toLat ?? req.query.endLat);
      const toLng = Number(req.query.toLng ?? req.query.endLng);

      if (isNaN(fromLat) || isNaN(fromLng) || isNaN(toLat) || isNaN(toLng)) {
        return res.status(400).json({ error: "Invalid coordinates provided" });
      }

      // Check route cache (5 min TTL)
      const cacheKey = `${fromLat.toFixed(4)},${fromLng.toFixed(4)}_${toLat.toFixed(4)},${toLng.toFixed(4)}`;
      const cached = routeCache.get(cacheKey);
      if (cached && cached.expiry > Date.now()) {
        return res.json(cached.data);
      }

      const endpoints = [
        `https://router.project-osrm.org/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=false`,
        `https://routing.openstreetmap.de/routed-car/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=false`,
        `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=false`,
      ];

      for (const endpoint of endpoints) {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8500);
          const response = await fetch(endpoint, {
            headers: {
              'User-Agent': 'InstallmentApp/2.0 (Street Navigation Driving Route)',
              'Accept': 'application/json'
            },
            signal: controller.signal
          });
          clearTimeout(timeoutId);

          if (response.ok) {
            const data: any = await response.json();
            if (data && data.code === 'Ok' && data.routes && data.routes[0]) {
              const route = data.routes[0];
              const geoCoords = route.geometry.coordinates || [];
              const coordinates = geoCoords.map(([lng, lat]: [number, number]) => [lat, lng]);
              
              if (coordinates.length >= 2) {
                const result = {
                  success: true,
                  distance: Math.round(route.distance),
                  duration: Math.round(route.duration),
                  coordinates,
                };

                // Store in cache for 5 minutes
                if (routeCache.size > 200) {
                  const firstKey = routeCache.keys().next().value;
                  if (firstKey) routeCache.delete(firstKey);
                }
                routeCache.set(cacheKey, { data: result, expiry: Date.now() + 5 * 60 * 1000 });

                return res.json(result);
              }
            }
          }
        } catch (fetchErr) {
          // Try next endpoint
        }
      }

      res.status(502).json({ error: "Routing services unavailable" });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Reports & Summary Totals API ---
  app.get("/api/reports/totals", async (req, res) => {
    try {
      const pgLive = await probePgConnection().catch(() => false);
      if (pgLive) {
        await syncCustomersTableInPg().catch(() => {});
        const todayStr = new Date().toISOString().split('T')[0];
        const monthPrefix = todayStr.substring(0, 7);
        const queryErrors: Record<string, string> = {};

        const [
          salesStatsRes,
          paymentStatsRes,
          fundsStatsRes,
          inventoryStatsRes,
          employeesStatsRes,
          repsStatsRes,
          customersStatsRes,
          fundTxStatsRes,
          customerListsStatsRes,
          locationsStatsRes,
        ] = await Promise.all([
          // 1. العقود والمبيعات (حساب الواصل والباقي حياً من التسديدات الفعلية لضمان المطابقة 100% مع التطبيق)
          executePg(`
            WITH active_payments AS (
              SELECT p.id,
                     p.contract_id,
                     ${pgNormName('p.customer_name')} AS norm_name,
                     ${pgPaymentAmtExpr('p')}::float AS amt
              FROM payments p
              WHERE ${pgActivePaymentsWhere('p')}
            ),
            by_contract AS (
              SELECT TRIM(contract_id) AS contract_id, SUM(amt)::float AS sum_paid
              FROM active_payments
              WHERE TRIM(COALESCE(contract_id, '')) != ''
              GROUP BY TRIM(contract_id)
            ),
            first_sale_by_name AS (
              SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
                TRIM(s2.id) AS contract_id,
                ${pgNormName('s2.customer_name')} AS norm_name
              FROM sales s2
              WHERE ${pgActiveSalesWhere('s2')}
              ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
            ),
            by_name AS (
              SELECT fs.contract_id, SUM(ap.amt)::float AS sum_paid
              FROM active_payments ap
              JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
              WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
              GROUP BY fs.contract_id
            ),
            live_sales AS (
              SELECT
                s.id,
                COALESCE(s.total_price, 0)::float AS total_price,
                COALESCE(s.advance_payment, 0)::float AS advance_payment,
                GREATEST(0, COALESCE(s.total_price, 0) - COALESCE(s.advance_payment, 0))::float AS net_price,
                (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))::float AS live_paid_sum
              FROM sales s
              LEFT JOIN by_contract bc ON bc.contract_id = TRIM(s.id)
              LEFT JOIN by_name bn ON bn.contract_id = TRIM(s.id)
              WHERE ${pgActiveSalesWhere('s')}
            ),
            computed_sales AS (
              SELECT
                id,
                total_price,
                advance_payment,
                CASE WHEN net_price > 0 THEN LEAST(net_price, live_paid_sum) ELSE live_paid_sum END AS live_paid,
                GREATEST(0, net_price - live_paid_sum) AS live_remaining
              FROM live_sales
            )
            SELECT
              COUNT(*)::int AS total_contracts,
              COUNT(CASE WHEN live_remaining > 0 OR live_paid = 0 THEN 1 END)::int AS active_contracts,
              COUNT(CASE WHEN live_remaining <= 0 AND live_paid > 0 THEN 1 END)::int AS completed_contracts,
              COALESCE(SUM(total_price), 0)::float AS total_sales_amount,
              COALESCE(SUM(live_paid), 0)::float AS total_paid_amount,
              COALESCE(SUM(live_remaining), 0)::float AS total_remaining_balance,
              COALESCE(SUM(advance_payment), 0)::float AS total_advance_payment
            FROM computed_sales
          `).catch(async (err) => {
            queryErrors["sales"] = err.message;
            console.warn("Notice: sales table query failed, trying contracts view/table:", err.message);
            return executePg(`
              SELECT 
                COUNT(*)::int AS total_contracts,
                COUNT(CASE WHEN status = 'active' THEN 1 END)::int AS active_contracts,
                COUNT(CASE WHEN status = 'completed' THEN 1 END)::int AS completed_contracts,
                COALESCE(SUM(total_price), 0)::float AS total_sales_amount,
                COALESCE(SUM(total_paid), 0)::float AS total_paid_amount,
                COALESCE(SUM(remaining_balance), 0)::float AS total_remaining_balance,
                COALESCE(SUM(advance_payment), 0)::float AS total_advance_payment
              FROM contracts
              WHERE TRIM(COALESCE(customer_name, '')) != ''
                AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = contracts.id)
            `).catch((err2) => {
              queryErrors["contracts"] = err2.message;
              console.error("Error querying sales/contracts:", err2.message);
              return [{}];
            });
          }),

          // 2. التسديدات والمقبوضات (تحويل payment_date::text لضمان التوافق مع Text/Date/Timestamp)
          executePg(`
            SELECT 
              COUNT(*)::int AS total_payments_count,
              COALESCE(SUM(${pgPaymentAmtExpr('p')}), 0)::float AS total_payments_amount,
              COALESCE(SUM(CASE WHEN p.payment_date::text LIKE $1 || '%' THEN ${pgPaymentAmtExpr('p')} ELSE 0 END), 0)::float AS today_payments_amount,
              COALESCE(SUM(CASE WHEN p.payment_date::text LIKE $2 THEN ${pgPaymentAmtExpr('p')} ELSE 0 END), 0)::float AS month_payments_amount
            FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
          `, [todayStr, `${monthPrefix}%`]).catch((err) => {
            queryErrors["payments"] = err.message;
            console.error("Error querying payments:", err.message);
            return [{}];
          }),

          // 3. الصناديق (استعلام يدعم balance أو current_balance تلقائياً)
          executePg(`
            SELECT 
              COUNT(*)::int AS funds_count,
              COALESCE(SUM(balance), 0)::float AS total_funds_balance
            FROM cash_funds
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cash_funds.id AND (dr.table_name IN ('cash_funds', 'funds') OR dr.table_name = 'unknown' OR dr.table_name IS NULL))
          `).catch(async () => {
            return executePg(`
              SELECT 
                COUNT(*)::int AS funds_count,
                COALESCE(SUM(current_balance), 0)::float AS total_funds_balance
              FROM cash_funds
              WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = cash_funds.id AND (dr.table_name IN ('cash_funds', 'funds') OR dr.table_name = 'unknown' OR dr.table_name IS NULL))
            `).catch((err) => {
              queryErrors["cash_funds"] = err.message;
              console.error("Error querying cash_funds:", err.message);
              return [{}];
            });
          }),

          // 4. المخزن والمواد
          executePg(`
            SELECT 
              COUNT(*)::int AS total_inventory_items,
              COALESCE(SUM(quantity), 0)::int AS total_inventory_quantity,
              COALESCE(SUM(quantity * purchase_price), 0)::float AS total_inventory_value
            FROM inventory_items
            WHERE (id LIKE 'item_%' OR (id NOT LIKE 'emp_%' AND id NOT LIKE 'pay_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'ft_%' AND id NOT LIKE 'emptx_%' AND id NOT LIKE 'conflict_%'))
              AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = inventory_items.id AND (dr.table_name = 'inventory_items' OR dr.table_name = 'inventory' OR dr.table_name = 'unknown'))
          `).catch((err) => {
            queryErrors["inventory_items"] = err.message;
            console.error("Error querying inventory_items:", err.message);
            return [{}];
          }),

          // 5. الموظفين (متوافق مع جدول employees وتجاهل المعرفات الخاطئة)
          executePg(`
            SELECT 
              COUNT(*)::int AS total_employees,
              COUNT(*)::int AS active_employees
            FROM employees
            WHERE id NOT LIKE 'item_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'pay_%' AND id NOT LIKE 'ft_%'
              AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = employees.id)
          `).catch((err) => {
            queryErrors["employees"] = err.message;
            console.error("Error querying employees:", err.message);
            return [{}];
          }),

          // 6. المندوبين (متوافق مع جدول reps)
          executePg(`
            SELECT 
              COUNT(*)::int AS total_reps,
              COUNT(CASE WHEN role IS NOT NULL THEN 1 END)::int AS active_reps
            FROM reps
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = reps.id AND dr.record_id != 'rep-1')
          `).catch((err) => {
            queryErrors["reps"] = err.message;
            console.error("Error querying reps:", err.message);
            return [{}];
          }),

          // 7. الزبائن (حساب الزبائن الفريدين بتطبيع كامل للأسماء والمسافات وحساب الأرصدة الحية من التسديدات)
          executePg(`
            WITH active_payments AS (
              SELECT p.contract_id,
                     ${pgNormName('p.customer_name')} AS norm_name,
                     ${pgPaymentAmtExpr('p')}::float AS amt
              FROM payments p
              WHERE ${pgActivePaymentsWhere('p')}
            ),
            by_contract AS (
              SELECT TRIM(contract_id) AS contract_id, SUM(amt)::float AS sum_paid
              FROM active_payments
              WHERE TRIM(COALESCE(contract_id, '')) != ''
              GROUP BY TRIM(contract_id)
            ),
            first_sale_by_name AS (
              SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
                TRIM(s2.id) AS contract_id,
                ${pgNormName('s2.customer_name')} AS norm_name
              FROM sales s2
              WHERE ${pgActiveSalesWhere('s2')}
              ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
            ),
            by_name AS (
              SELECT fs.contract_id, SUM(ap.amt)::float AS sum_paid
              FROM active_payments ap
              JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
              WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
              GROUP BY fs.contract_id
            ),
            live_cust_sales AS (
              SELECT
                ${pgNormName('s.customer_name')} AS norm_cust_name,
                GREATEST(0, COALESCE(s.total_price, 0) - COALESCE(s.advance_payment, 0))::float AS net_price,
                (COALESCE(bc.sum_paid, 0) + COALESCE(bn.sum_paid, 0))::float AS live_paid_sum
              FROM sales s
              LEFT JOIN by_contract bc ON bc.contract_id = TRIM(s.id)
              LEFT JOIN by_name bn ON bn.contract_id = TRIM(s.id)
              WHERE ${pgActiveSalesWhere('s')}
            )
            SELECT 
              COUNT(DISTINCT norm_cust_name)::int AS total_customers,
              COALESCE(SUM(CASE WHEN net_price > 0 THEN LEAST(net_price, live_paid_sum) ELSE live_paid_sum END), 0)::float AS total_paid,
              COALESCE(SUM(GREATEST(0, net_price - live_paid_sum)), 0)::float AS total_remaining,
              (SELECT COUNT(*)::int FROM customers c WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = c.id AND (dr.table_name IN ('customers', 'unknown') OR dr.table_name IS NULL))) AS registered_customers_count
            FROM live_cust_sales
          `).catch(async () => {
            return executePg(`
              SELECT 
                COUNT(DISTINCT ${pgNormName('customer_name')})::int AS total_customers,
                COALESCE(SUM(total_paid), 0)::float AS total_paid,
                COALESCE(SUM(remaining_balance), 0)::float AS total_remaining
              FROM contracts
              WHERE customer_name IS NOT NULL AND TRIM(customer_name) != ''
                AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = contracts.id)
            `).catch((err) => {
              queryErrors["customers"] = err.message;
              return [{}];
            });
          }),

          // 8. عدد عمليات الصناديق
          executePg(`
            SELECT COUNT(*)::int AS total_fund_transactions
            FROM fund_transactions
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = fund_transactions.id)
          `).catch((err) => {
            queryErrors["fund_transactions"] = err.message;
            return [{}];
          }),

          // 9. القوائم وقوائم الزبائن
          executePg(`
            SELECT COUNT(*)::int AS total_lists
            FROM customer_lists
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = customer_lists.id)
          `).catch(() => executePg(`
            SELECT COUNT(DISTINCT TRIM(list_id))::int AS total_lists
            FROM sales
            WHERE list_id IS NOT NULL AND TRIM(list_id) != ''
              AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = sales.id)
          `).catch(() => [{}])),

          // 10. المواقع الجغرافية المثبتة (GPS) للزبائن والمندوبين
          executePg(`
            SELECT 
              COUNT(CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL AND latitude != 0 AND longitude != 0 THEN 1 END)::int AS total_locations,
              COUNT(DISTINCT CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL AND latitude != 0 AND longitude != 0 THEN ${pgNormName('customer_name')} END)::int AS unique_customers_with_locations,
              (SELECT COUNT(*)::int FROM rep_locations WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND latitude != 0 AND longitude != 0) AS rep_locations_count
            FROM sales
            WHERE ${pgActiveSalesWhere('sales')}
          `).catch(async () => {
            return executePg(`
              SELECT 
                COUNT(CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL AND latitude != 0 AND longitude != 0 THEN 1 END)::int AS total_locations,
                COUNT(DISTINCT CASE WHEN latitude IS NOT NULL AND longitude IS NOT NULL AND latitude != 0 AND longitude != 0 THEN ${pgNormName('customer_name')} END)::int AS unique_customers_with_locations,
                0::int AS rep_locations_count
              FROM contracts
              WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = contracts.id)
            `).catch((err) => {
              queryErrors["locations"] = err.message;
              return [{}];
            });
          }),
        ]);

        const salesStats = salesStatsRes[0] || {};
        const paymentStats = paymentStatsRes[0] || {};
        const fundsStats = fundsStatsRes[0] || {};
        const inventoryStats = inventoryStatsRes[0] || {};
        const employeesStats = employeesStatsRes[0] || {};
        const repsStats = repsStatsRes[0] || {};
        const customersStats = customersStatsRes[0] || {};
        const fundTxStats = fundTxStatsRes[0] || {};
        const customerListsStats = customerListsStatsRes[0] || {};
        const locationsStats = locationsStatsRes[0] || {};

                const fdContracts = fileDb.get<any>("contracts") || [];
        const fdPayments = fileDb.get<any>("payments") || [];
        const fdFunds = fileDb.get<any>("cash_funds") || fileDb.get<any>("funds") || [];
        const fdReps = fileDb.get<any>("reps") || [];
        const fdInventory = fileDb.get<any>("inventory_items") || fileDb.get<any>("inventory") || [];
        const fdEmployees = fileDb.get<any>("employees") || [];

        const pgTotalContracts = Number(salesStats.total_contracts || 0);
        const pgTotalPayments = Number(paymentStats.total_payments_count || 0);

        if (pgTotalContracts === 0 && fdContracts.length > 0) {
          // Self-healing async background migration from FileDB into PostgreSQL
          (async () => {
            try {
              for (const c of fdContracts) {
                if (c?.id) await processSingleSyncAction({ type: 'CREATE_CONTRACT', payload: c }, true).catch(() => {});
              }
              for (const p of fdPayments) {
                if (p?.id) await processSingleSyncAction({ type: 'CREATE_PAYMENT', payload: p }, true).catch(() => {});
              }
            } catch {}
          })();
        }

        const totalContracts = pgTotalContracts > 0 ? pgTotalContracts : fdContracts.length;
        const totalPaymentsCount = pgTotalContracts > 0 ? pgTotalPayments : (pgTotalPayments > 0 ? pgTotalPayments : fdPayments.length);
        const totalSalesAmount = pgTotalContracts > 0 ? Number(salesStats.total_sales_amount || 0) : fdContracts.reduce((s: number, c: any) => s + (Number(c.totalPrice) || 0), 0);
        const totalPaidAmount = pgTotalContracts > 0 ? Number(salesStats.total_paid_amount || 0) : fdContracts.reduce((s: number, c: any) => s + (Number(c.totalPaid) || 0), 0);
        const totalRemainingBalance = pgTotalContracts > 0 ? Number(salesStats.total_remaining_balance || 0) : fdContracts.reduce((s: number, c: any) => s + (Number(c.remainingBalance) || 0), 0);
        const totalAdvancePayment = pgTotalContracts > 0 ? Number(salesStats.total_advance_payment || 0) : fdContracts.reduce((s: number, c: any) => s + (Number(c.advancePayment) || 0), 0);
        const totalPaymentsAmount = pgTotalContracts > 0 ? Number(paymentStats.total_payments_amount || 0) : (pgTotalPayments > 0 ? Number(paymentStats.total_payments_amount || 0) : fdPayments.reduce((s: number, p: any) => s + (Number(p.amountPaid) || Number(p.amount_paid) || Number(p.amount) || 0), 0));
        const totalFundsCount = Number(fundsStats.funds_count || 0) > 0 ? Number(fundsStats.funds_count) : fdFunds.length;
        const totalFundsBalance = Number(fundsStats.total_funds_balance || 0) !== 0 ? Number(fundsStats.total_funds_balance) : fdFunds.reduce((s: number, f: any) => s + (Number(f.balance ?? f.current_balance) || 0), 0);
        const totalRepsCount = Number(repsStats.total_reps || 0) > 0 ? Number(repsStats.total_reps) : fdReps.length;
        const totalEmployeesCount = Number(employeesStats.total_employees || 0) > 0 ? Number(employeesStats.total_employees) : fdEmployees.length;
        const totalCustomersCount = pgTotalContracts > 0
          ? Number(customersStats.total_customers || 0)
          : new Set(fdContracts.map((c: any) => normalizeEntityName(c.customerName)).filter(Boolean)).size;

        return res.json({
          success: true,
          database: "postgresql",
          timestamp: new Date().toISOString(),
          contracts: {
            total: totalContracts,
            active: pgTotalContracts > 0
              ? Number(salesStats.active_contracts || 0)
              : fdContracts.filter((c: any) => c.status === 'active' || !c.status).length,
            completed: pgTotalContracts > 0
              ? Number(salesStats.completed_contracts || 0)
              : fdContracts.filter((c: any) => c.status === 'completed').length,
            totalSalesAmount,
            totalPaidAmount,
            totalRemainingBalance,
            totalAdvancePayment,
          },
          payments: {
            totalCount: totalPaymentsCount,
            totalAmount: totalPaymentsAmount,
            todayAmount: paymentStats.today_payments_amount || 0,
            monthAmount: paymentStats.month_payments_amount || 0,
          },
          funds: {
            count: totalFundsCount,
            totalBalance: totalFundsBalance,
            transactionsCount: fundTxStats.total_fund_transactions || 0,
          },
          inventory: {
            totalItems: Math.max(inventoryStats.total_inventory_items || 0, fdInventory.length),
            totalQuantity: Math.max(inventoryStats.total_inventory_quantity || 0, fdInventory.reduce((s: number, i: any) => s + (Number(i.quantity) || 0), 0)),
            totalValue: inventoryStats.total_inventory_value || 0,
          },
          employees: {
            total: totalEmployeesCount,
            active: Math.max(employeesStats.active_employees || 0, totalEmployeesCount),
          },
          reps: {
            total: totalRepsCount,
            active: Math.max(repsStats.active_reps || 0, totalRepsCount),
          },
          customers: {
            total: totalCustomersCount,
            registeredCount: Number(customersStats.registered_customers_count ?? totalCustomersCount),
            totalPaid: pgTotalContracts > 0 ? Number(customersStats.total_paid || 0) : totalPaidAmount,
            totalRemaining: pgTotalContracts > 0 ? Number(customersStats.total_remaining || 0) : totalRemainingBalance,
          },
          lists: {
            count: Math.max(customerListsStats.total_lists || 0, new Set(fdContracts.map((c: any) => c.listId || c.listName).filter(Boolean)).size),
          },
          locations: {
            total: pgTotalContracts > 0
              ? Number(locationsStats.total_locations || 0)
              : fdContracts.filter((c: any) => c.latitude != null && c.longitude != null && Number(c.latitude) !== 0 && Number(c.longitude) !== 0).length,
            customerLocations: pgTotalContracts > 0
              ? Number(locationsStats.unique_customers_with_locations || 0)
              : fdContracts.filter((c: any) => c.latitude != null && c.longitude != null && Number(c.latitude) !== 0 && Number(c.longitude) !== 0).length,
            repLocations: locationsStats.rep_locations_count || 0,
          },
          diagnostics: {
            hasErrors: Object.keys(queryErrors).length > 0,
            queryErrors: Object.keys(queryErrors).length > 0 ? queryErrors : undefined
          }
        });
      }

      // Fallback for FileDB Engine
      const allContracts = fileDb.get("contracts") || [];
      const allPayments = fileDb.get("payments") || [];
      const allFunds = fileDb.get("cash_funds") || fileDb.get("funds") || [];
      const allInventory = fileDb.get("inventory_items") || fileDb.get("inventory") || [];
      const allEmployees = fileDb.get("employees") || [];
      const allReps = fileDb.get("reps") || [];

      const todayStr = new Date().toISOString().split('T')[0];
      const monthPrefix = todayStr.substring(0, 7);

      const totalSalesAmount = allContracts.reduce((sum: number, c: any) => sum + (Number(c.totalPrice) || 0), 0);
      const totalPaidAmount = allContracts.reduce((sum: number, c: any) => sum + (Number(c.totalPaid) || 0), 0);
      const totalRemainingBalance = allContracts.reduce((sum: number, c: any) => sum + (Number(c.remainingBalance) || 0), 0);
      const totalAdvancePayment = allContracts.reduce((sum: number, c: any) => sum + (Number(c.advancePayment) || 0), 0);

      const totalPaymentsAmount = allPayments.reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0);
      const todayPaymentsAmount = allPayments
        .filter((p: any) => (p.paymentDate || '').startsWith(todayStr))
        .reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0);
      const monthPaymentsAmount = allPayments
        .filter((p: any) => (p.paymentDate || '').startsWith(monthPrefix))
        .reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0);

      const totalFundsBalance = allFunds.reduce((sum: number, f: any) => sum + (Number(f.currentBalance) || 0), 0);
      const totalInventoryQuantity = allInventory.reduce((sum: number, i: any) => sum + (Number(i.quantity) || 0), 0);
      const totalInventoryValue = allInventory.reduce((sum: number, i: any) => sum + ((Number(i.quantity) || 0) * (Number(i.purchasePrice) || 0)), 0);

      res.json({
        success: true,
        database: "filedb",
        timestamp: new Date().toISOString(),
        contracts: {
          total: allContracts.length,
          active: allContracts.filter((c: any) => c.status === 'active').length,
          completed: allContracts.filter((c: any) => c.status === 'completed').length,
          totalSalesAmount,
          totalPaidAmount,
          totalRemainingBalance,
          totalAdvancePayment,
        },
        payments: {
          totalCount: allPayments.length,
          totalAmount: totalPaymentsAmount,
          todayAmount: todayPaymentsAmount,
          monthAmount: monthPaymentsAmount,
        },
        funds: {
          count: allFunds.length,
          totalBalance: totalFundsBalance,
        },
        inventory: {
          totalItems: allInventory.length,
          totalQuantity: totalInventoryQuantity,
          totalValue: totalInventoryValue,
        },
        employees: {
          total: allEmployees.length,
          active: allEmployees.filter((e: any) => e.isActive !== false).length,
        },
        reps: {
          total: allReps.length,
          active: allReps.filter((r: any) => r.status === 'active').length,
        },
        customers: {
          total: new Set(allContracts.map((c: any) => normalizeEntityName(c?.customerName)).filter(Boolean)).size,
          registeredCount: (fileDb.get("customers") || []).length,
          totalPaid: totalPaidAmount,
          totalRemaining: totalRemainingBalance,
        },
        locations: {
          total: allContracts.filter((c: any) => c && c.latitude != null && c.longitude != null && !isNaN(Number(c.latitude)) && Number(c.latitude) !== 0).length,
          customerLocations: allContracts.filter((c: any) => c && c.latitude != null && c.longitude != null && !isNaN(Number(c.latitude)) && Number(c.latitude) !== 0).length,
          repLocations: (fileDb.get("rep_locations") || []).length,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --- Background Sync Batch & Beacon API ---
  async function processSingleSyncAction(action: any, skipBalanceRecalc: boolean = false): Promise<boolean> {
    if (!action || !action.type) return true;
    try {
      const { type, payload } = action;

      // Check if this record was previously deleted so we never resurrect it
      if (payload?.id && (type.startsWith('CREATE_') || type.startsWith('UPDATE_'))) {
        const deletedCheck = await executePg(
          `SELECT 1 FROM deleted_records WHERE record_id = $1 LIMIT 1`,
          [payload.id]
        ).catch(() => []);
        if (deletedCheck && deletedCheck.length > 0) {
          console.log(`[Sync] Record ${payload.id} is marked as deleted. Skipping ${type}.`);
          return true;
        }
      }

      switch (type) {
        case 'CREATE_CONTRACT': {
          if (!payload?.id) return true;
          const pId = String(payload.id);
          const cName = (payload.customerName ?? payload.customer_name ?? '').trim();
          if (!cName || pId.startsWith('fund_') || pId.startsWith('pay_') || pId.startsWith('emp_') || pId.startsWith('item_') || pId.startsWith('ft_') || pId.startsWith('emptx_') || pId.startsWith('conflict_')) {
            console.warn(`[Sync] Skipped invalid contract in CREATE_CONTRACT: ${pId} / ${cName}`);
            return true;
          }
          const cPhone = payload.customerPhone ?? payload.customer_phone ?? '';
          const cAddress = payload.customerAddress ?? payload.customer_address ?? '';
          const iId = payload.itemId ?? payload.item_id ?? null;
          const iName = payload.itemName ?? payload.item_name ?? 'مادة';
          const iQty = Number(payload.itemQuantity ?? payload.item_quantity ?? 1) || 1;
          const pPrice = Number(payload.purchasePrice ?? payload.purchase_price ?? 0) || 0;
          const lId = payload.listId ?? payload.list_id ?? null;
          const lName = payload.listName ?? payload.list_name ?? null;
          const tPrice = Number(payload.totalPrice ?? payload.total_price ?? 0) || 0;
          const advPay = Number(payload.advancePayment ?? payload.advance_payment ?? 0) || 0;
          const remBal = Number(payload.remainingBalance ?? payload.remaining_balance ?? (tPrice - advPay)) || 0;
          const dInst = Number(payload.dailyInstallment ?? payload.daily_installment ?? 0) || 0;
          const sDate = payload.startDate ?? payload.start_date ?? new Date().toISOString().split('T')[0];
          const notes = payload.notes ?? '';
          const status = payload.status ?? 'active';
          const lastPayDate = payload.lastPaymentDate ?? payload.last_payment_date ?? null;
          const tPaid = Number(payload.totalPaid ?? payload.total_paid ?? 0) || 0;
          const rName = payload.repName ?? payload.rep_name ?? '';
          const cAt = payload.createdAt ?? payload.created_at ?? new Date().toISOString();
          const compAt = payload.completedAt ?? payload.completed_at ?? null;
          const upAt = payload.updatedAt ?? payload.updated_at ?? new Date().toISOString();
          const isEd = Boolean(payload.isEdited ?? payload.is_edited);

          const rawLat = payload.latitude != null ? Number(payload.latitude) : (payload.lat != null ? Number(payload.lat) : null);
          const rawLng = payload.longitude != null ? Number(payload.longitude) : (payload.lng != null ? Number(payload.lng) : null);
          const hasValidCoords = rawLat != null && rawLng != null && !isNaN(rawLat) && !isNaN(rawLng) && rawLat !== 0 && rawLng !== 0;
          const lat = hasValidCoords ? rawLat : null;
          const lng = hasValidCoords ? rawLng : null;
          const locAddr = hasValidCoords ? (payload.locationAddress ?? payload.location_address ?? null) : null;
          const locUpAt = hasValidCoords ? (payload.locationUpdatedAt ?? payload.location_updated_at ?? new Date().toISOString()) : null;
          const locClrAt = hasValidCoords ? null : (payload.locationClearedAt ?? payload.location_cleared_at ?? null);

          const recNum = await resolveUniqueRecordNumber(pId, payload.recordNumber ?? payload.record_number);

          const contractObj = {
            ...payload,
            id: payload.id,
            recordNumber: recNum,
            customerName: cName,
            customerPhone: cPhone,
            customerAddress: cAddress,
            latitude: lat,
            longitude: lng,
            locationAddress: locAddr,
            locationUpdatedAt: locUpAt,
            locationClearedAt: locClrAt,
            itemId: iId,
            itemName: iName,
            itemQuantity: iQty,
            purchasePrice: pPrice,
            listId: lId,
            listName: lName,
            totalPrice: tPrice,
            advancePayment: advPay,
            remainingBalance: remBal,
            dailyInstallment: dInst,
            startDate: sDate,
            notes,
            status,
            lastPaymentDate: lastPayDate,
            totalPaid: tPaid,
            repName: rName,
            createdAt: cAt,
            completedAt: compAt,
            updatedAt: upAt,
            isEdited: isEd,
          };

          const alreadyExistedContract = (fileDb.get<any>("contracts") || []).some((x: any) => x.id === payload.id);
          fileDb.upsert("contracts", contractObj);

          await ensureLocationSchemaInPg();
          const vals = [
            payload.id, recNum, cName, cPhone, cAddress,
            iId, iName, iQty, pPrice,
            lId, lName, tPrice, advPay,
            remBal, dInst, sDate, notes,
            status, lastPayDate, tPaid, rName,
            cAt, compAt, upAt, isEd,
            lat, lng, locAddr, locUpAt, locClrAt
          ];
          await executePg(
            `INSERT INTO sales (id, record_number, customer_name, customer_phone, customer_address, item_id, item_name, item_quantity, purchase_price, list_id, list_name, total_price, advance_payment, remaining_balance, daily_installment, start_date, notes, status, last_payment_date, total_paid, rep_name, created_at, completed_at, updated_at, is_edited, latitude, longitude, location_address, location_updated_at, location_cleared_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
             ON CONFLICT (id) DO UPDATE SET
               record_number=COALESCE(NULLIF(sales.record_number, 0), EXCLUDED.record_number),
               customer_name=COALESCE(NULLIF(EXCLUDED.customer_name, ''), sales.customer_name),
               customer_phone=COALESCE(NULLIF(EXCLUDED.customer_phone, ''), sales.customer_phone),
               customer_address=COALESCE(EXCLUDED.customer_address, sales.customer_address),
               item_id=COALESCE(EXCLUDED.item_id, sales.item_id),
               item_name=COALESCE(NULLIF(EXCLUDED.item_name, ''), sales.item_name),
               item_quantity=CASE WHEN EXCLUDED.item_quantity > 0 THEN EXCLUDED.item_quantity ELSE sales.item_quantity END,
               purchase_price=CASE WHEN EXCLUDED.purchase_price > 0 THEN EXCLUDED.purchase_price ELSE sales.purchase_price END,
               list_id=COALESCE(EXCLUDED.list_id, sales.list_id),
               list_name=COALESCE(EXCLUDED.list_name, sales.list_name),
               total_price=CASE WHEN EXCLUDED.total_price > 0 THEN EXCLUDED.total_price ELSE sales.total_price END,
               advance_payment=CASE WHEN EXCLUDED.advance_payment > 0 THEN EXCLUDED.advance_payment ELSE sales.advance_payment END,
               remaining_balance=EXCLUDED.remaining_balance,
               daily_installment=CASE WHEN EXCLUDED.daily_installment > 0 THEN EXCLUDED.daily_installment ELSE sales.daily_installment END,
               start_date=COALESCE(NULLIF(EXCLUDED.start_date, ''), sales.start_date),
               notes=COALESCE(EXCLUDED.notes, sales.notes),
               status=EXCLUDED.status,
               last_payment_date=COALESCE(EXCLUDED.last_payment_date, sales.last_payment_date),
               total_paid=EXCLUDED.total_paid,
               rep_name=COALESCE(NULLIF(EXCLUDED.rep_name, ''), sales.rep_name),
               completed_at=CASE WHEN EXCLUDED.status = 'completed' THEN COALESCE(NULLIF(sales.completed_at, ''), NULLIF(EXCLUDED.completed_at, '')) ELSE NULL END,
               updated_at=EXCLUDED.updated_at,
               is_edited=EXCLUDED.is_edited,
               latitude=CASE WHEN EXCLUDED.latitude IS NOT NULL THEN EXCLUDED.latitude WHEN EXCLUDED.location_cleared_at IS NOT NULL THEN NULL ELSE sales.latitude END,
               longitude=CASE WHEN EXCLUDED.longitude IS NOT NULL THEN EXCLUDED.longitude WHEN EXCLUDED.location_cleared_at IS NOT NULL THEN NULL ELSE sales.longitude END,
               location_address=CASE WHEN EXCLUDED.latitude IS NOT NULL THEN COALESCE(EXCLUDED.location_address, sales.location_address) WHEN EXCLUDED.location_cleared_at IS NOT NULL THEN NULL ELSE sales.location_address END,
               location_updated_at=CASE WHEN EXCLUDED.latitude IS NOT NULL THEN EXCLUDED.location_updated_at WHEN EXCLUDED.location_cleared_at IS NOT NULL THEN NULL ELSE sales.location_updated_at END,
               location_cleared_at=CASE WHEN EXCLUDED.latitude IS NOT NULL THEN NULL WHEN EXCLUDED.location_cleared_at IS NOT NULL THEN EXCLUDED.location_cleared_at ELSE sales.location_cleared_at END`,
            vals
          ).catch((err) => console.warn("Error upserting contract in sync:", err));
          await executePg("DELETE FROM deleted_records WHERE record_id = $1", [payload.id]).catch(() => {});
          if (!skipBalanceRecalc) {
            await upsertCustomerFromSaleInPg(contractObj).catch(() => {});
            await resequenceRecordNumbersInPgAndFileDb();
          }
          if (!alreadyExistedContract) {
            const saleListId = await resolvePushListId(payload.id, cName, lId, lName);
            const priceFmt = tPrice.toLocaleString('en-US');
            const instFmt = dInst.toLocaleString('en-US');
            broadcastPushNotification({
              title: '🛍️ إشعار مبيع جديد',
              body: `"${cName}" - القسط: ${instFmt} د.ع - بقيمة (${priceFmt} د.ع) - ${iName || 'مادة'} (${rName || 'المندوب'})`,
              tag: `sale_${payload.id}`,
              type: 'sale',
              listId: saleListId,
            }).catch(() => {});
          }
          return true;
        }

        case 'UPDATE_CONTRACT': {
          if (!payload?.id) return true;
          const pId = String(payload.id);
          if (pId.startsWith('fund_') || pId.startsWith('pay_') || pId.startsWith('emp_') || pId.startsWith('item_') || pId.startsWith('ft_') || pId.startsWith('emptx_') || pId.startsWith('conflict_')) {
            console.warn(`[Sync] Skipped invalid contract ID in UPDATE_CONTRACT: ${payload.id}`);
            return true;
          }
          await ensureLocationSchemaInPg();
          const hasLocUpdate = payload.latitude !== undefined || payload.longitude !== undefined || payload.lat !== undefined || payload.lng !== undefined;
          const rawLat = payload.latitude !== undefined ? payload.latitude : payload.lat;
          const rawLng = payload.longitude !== undefined ? payload.longitude : payload.lng;
          const isClearingLoc = hasLocUpdate && (rawLat == null || rawLng == null || Number(rawLat) === 0 || Number(rawLng) === 0 || isNaN(Number(rawLat)) || isNaN(Number(rawLng)));
          const nowIso = new Date().toISOString();
          const normalizedPayload = { ...payload };
          let newLat: number | null = null;
          let newLng: number | null = null;
          let newLocAddr: string | null = null;
          let newLocUpd: string | null = null;
          let newLocClr: string | null = null;
          if (hasLocUpdate) {
            newLat = isClearingLoc ? null : Number(rawLat);
            newLng = isClearingLoc ? null : Number(rawLng);
            newLocAddr = isClearingLoc ? null : (payload.locationAddress ?? payload.location_address ?? null);
            newLocUpd = isClearingLoc ? null : (payload.locationUpdatedAt ?? payload.location_updated_at ?? nowIso);
            newLocClr = isClearingLoc ? (payload.locationClearedAt ?? payload.location_cleared_at ?? nowIso) : null;
            normalizedPayload.latitude = newLat;
            normalizedPayload.longitude = newLng;
            normalizedPayload.locationAddress = newLocAddr;
            normalizedPayload.locationUpdatedAt = newLocUpd;
            normalizedPayload.locationClearedAt = newLocClr;
            delete normalizedPayload.lat;
            delete normalizedPayload.lng;
            delete normalizedPayload.location_address;
            delete normalizedPayload.location_updated_at;
            delete normalizedPayload.location_cleared_at;
          }

          fileDb.update("contracts", payload.id, normalizedPayload);
          const fields: string[] = [];
          const vals: any[] = [];
          let idx = 1;
          const colMap: any = {
            recordNumber: "record_number",
            record_number: "record_number",
            customerName: "customer_name",
            customerPhone: "customer_phone",
            customerAddress: "customer_address",
            itemId: "item_id",
            itemName: "item_name",
            itemQuantity: "item_quantity",
            purchasePrice: "purchase_price",
            listId: "list_id",
            listName: "list_name",
            totalPrice: "total_price",
            advancePayment: "advance_payment",
            remainingBalance: "remaining_balance",
            dailyInstallment: "daily_installment",
            startDate: "start_date",
            notes: "notes",
            status: "status",
            lastPaymentDate: "last_payment_date",
            totalPaid: "total_paid",
            repName: "rep_name",
            completedAt: "completed_at",
            updatedAt: "updated_at",
            isEdited: "is_edited",
            customer_name: "customer_name",
            customer_phone: "customer_phone",
            customer_address: "customer_address",
            item_id: "item_id",
            item_name: "item_name",
            item_quantity: "item_quantity",
            purchase_price: "purchase_price",
            list_id: "list_id",
            list_name: "list_name",
            total_price: "total_price",
            advance_payment: "advance_payment",
            remaining_balance: "remaining_balance",
            daily_installment: "daily_installment",
            start_date: "start_date",
            last_payment_date: "last_payment_date",
            total_paid: "total_paid",
            rep_name: "rep_name",
            completed_at: "completed_at",
            updated_at: "updated_at",
            is_edited: "is_edited",
            latitude: "latitude",
            longitude: "longitude",
            locationAddress: "location_address",
            location_address: "location_address",
            locationUpdatedAt: "location_updated_at",
            location_updated_at: "location_updated_at",
            locationClearedAt: "location_cleared_at",
            location_cleared_at: "location_cleared_at"
          };
          const addedCols = new Set<string>();
          for (const [k, v] of Object.entries(normalizedPayload)) {
            if (k === "id") continue;
            const mappedCol = colMap[k];
            if (mappedCol && !addedCols.has(mappedCol)) {
              addedCols.add(mappedCol);
              fields.push(`${mappedCol} = $${idx++}`);
              vals.push(v);
            }
          }
          if (fields.length > 0) {
            vals.push(payload.id);
            const updRows = await executePg(`UPDATE sales SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`, vals).catch(() => null);
            if (isPgConfigured() && Array.isArray(updRows) && updRows.length === 0) {
              // If the contract was created and edited offline before syncing CREATE_CONTRACT, ensure it is inserted
              await processSingleSyncAction({ type: 'CREATE_CONTRACT', payload: normalizedPayload }, skipBalanceRecalc);
            }
            if (hasLocUpdate) {
              await executePg(`
                UPDATE customers
                SET latitude = $1,
                    longitude = $2,
                    location_address = $3,
                    location_updated_at = $4,
                    location_cleared_at = $5
                WHERE id IN (SELECT customer_id FROM sales WHERE id = $6 AND customer_id IS NOT NULL)
                   OR TRIM(LOWER(name)) IN (SELECT TRIM(LOWER(customer_name)) FROM sales WHERE id = $6)
              `, [newLat, newLng, newLocAddr, newLocUpd, newLocClr, payload.id]).catch(() => {});

              const allCusts = fileDb.get<any>("customers") || [];
              const matchedSale = (fileDb.get<any>("contracts") || []).find((c: any) => c.id === payload.id);
              const targetNameLower = matchedSale?.customerName ? String(matchedSale.customerName).trim().toLowerCase() : '';
              let custChanged = false;
              for (let i = 0; i < allCusts.length; i++) {
                if (
                  (matchedSale?.customerId && allCusts[i].id === matchedSale.customerId) ||
                  (targetNameLower && allCusts[i].name && allCusts[i].name.trim().toLowerCase() === targetNameLower) ||
                  allCusts[i].id === payload.id
                ) {
                  allCusts[i].latitude = newLat;
                  allCusts[i].longitude = newLng;
                  allCusts[i].location_address = newLocAddr;
                  allCusts[i].location_updated_at = newLocUpd;
                  allCusts[i].location_cleared_at = newLocClr;
                  custChanged = true;
                }
              }
              if (custChanged) fileDb.setAll("customers", allCusts);

              if (isClearingLoc) {
                await executePg(`
                  UPDATE payments
                  SET latitude = NULL, longitude = NULL
                  WHERE contract_id = $1
                     OR TRIM(LOWER(customer_name)) IN (SELECT TRIM(LOWER(customer_name)) FROM sales WHERE id = $1)
                `, [payload.id]).catch(() => {});

                const allP = fileDb.get<any>("payments") || [];
                let pChanged = false;
                for (let i = 0; i < allP.length; i++) {
                  const payNameLower = allP[i].customerName ? String(allP[i].customerName).trim().toLowerCase() : '';
                  if (allP[i].contractId === payload.id || (targetNameLower && payNameLower === targetNameLower)) {
                    if (allP[i].latitude != null || allP[i].longitude != null) {
                      allP[i].latitude = null;
                      allP[i].longitude = null;
                      pChanged = true;
                    }
                  }
                }
                if (pChanged) fileDb.setAll("payments", allP);
              }
            }
            if (!skipBalanceRecalc) {
              const updatedRow = Array.isArray(updRows) && updRows[0] ? mapContractRow(updRows[0]) : (fileDb.get<any>("contracts") || []).find((c: any) => c.id === payload.id);
              if (updatedRow) {
                await upsertCustomerFromSaleInPg(updatedRow).catch(() => {});
              }
            }
          }
          if (
            !skipBalanceRecalc &&
            (payload.listId !== undefined || payload.list_id !== undefined || payload.listName !== undefined || payload.list_name !== undefined || payload.createdAt !== undefined || payload.created_at !== undefined)
          ) {
            await resequenceRecordNumbersInPgAndFileDb();
          }
          bumpSyncVersion();
          return true;
        }

        case 'DELETE_CONTRACT': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'sales'), ($1, 'contracts') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});

          const contractDetails = await executePg(
            `SELECT customer_id, customer_name FROM sales WHERE id = $1 UNION SELECT customer_id, customer_name FROM contracts WHERE id = $1`,
            [id]
          ).catch(() => []);

          const relPayments = await executePg(`SELECT id, fund_id, amount, amount_paid, customer_name, rep_name, payment_date FROM payments WHERE contract_id = $1`, [id]).catch(() => []);
          if (Array.isArray(relPayments) && relPayments.length > 0) {
            for (const rp of relPayments) {
              if (rp?.id) {
                await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payments') ON CONFLICT (record_id) DO NOTHING`, [rp.id]).catch(() => {});
                const amt = Number(rp.amount_paid ?? rp.amount) || 0;
                const targetFundId = await resolveFundIdForPayment(rp.fund_id, id, rp.customer_name);
                if (targetFundId && amt > 0) {
                  await recordPaymentFundAdjustment(rp.id, targetFundId, amt, rp.customer_name || '', rp.rep_name || '', rp.payment_date || '', true).catch(() => {});
                }
              }
            }
          }
          fileDb.delete("contracts", id);
          const allPay = fileDb.get("payments") || [];
          fileDb.setAll("payments", allPay.filter((p: any) => p.contractId !== id));
          await executePg(`DELETE FROM sales WHERE id = $1`, [id]).catch(() => {});
          await executePg(`DELETE FROM contracts WHERE id = $1`, [id]).catch(() => {});
          await executePg(`DELETE FROM payments WHERE contract_id = $1`, [id]).catch(() => {});

          if (Array.isArray(contractDetails) && contractDetails.length > 0) {
            for (const cd of contractDetails) {
              const custId = cd.customer_id;
              const custName = cd.customer_name;
              const hasOtherContracts = await executePg(
                `SELECT 1 FROM sales WHERE id != $1
                   AND (customer_id = $2 OR ${pgNormName('customer_name')} = ${pgNormName('$3')})
                   AND ${pgActiveSalesWhere('sales')}
                 LIMIT 1`,
                [id, custId || '', custName || '']
              ).catch(() => []);

              if (!hasOtherContracts || hasOtherContracts.length === 0) {
                if (custId) {
                  await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customers') ON CONFLICT (record_id) DO NOTHING`, [custId]).catch(() => {});
                  await executePg(`DELETE FROM customers WHERE id = $1`, [custId]).catch(() => {});
                  fileDb.delete("customers", custId);
                }
                if (custName) {
                  const matchingCusts = await executePg(
                    `SELECT id FROM customers WHERE ${pgNormName('name')} = ${pgNormName('$1')}`,
                    [custName]
                  ).catch(() => []);
                  for (const mc of (matchingCusts || [])) {
                    if (mc?.id) {
                      await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customers') ON CONFLICT (record_id) DO NOTHING`, [mc.id]).catch(() => {});
                      fileDb.delete("customers", mc.id);
                    }
                  }
                  await executePg(
                    `DELETE FROM customers WHERE ${pgNormName('name')} = ${pgNormName('$1')}`,
                    [custName]
                  ).catch(() => {});
                }
              }
            }
          }

          await syncCustomersTableInPg().catch(() => {});
          await recalculateAllFundBalancesInPg().catch(() => {});
          if (!skipBalanceRecalc) {
            await resequenceRecordNumbersInPgAndFileDb();
          }
          bumpSyncVersion();
          return true;
        }

        case 'DELETE_CUSTOMER': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customers') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          const custRows = await executePg(`SELECT id, name FROM customers WHERE id = $1`, [id]).catch(() => []);
          const custName = custRows?.[0]?.name;
          await executePg(`DELETE FROM customers WHERE id = $1`, [id]).catch(() => {});
          if (custName) {
            await executePg(`DELETE FROM customers WHERE name = $1`, [custName]).catch(() => {});
          }
          fileDb.delete("customers", id);

          const relSales = await executePg(
            `SELECT id FROM sales WHERE customer_id = $1 OR customer_name = $2
             UNION
             SELECT id FROM contracts WHERE customer_id = $1 OR customer_name = $2`,
            [id, custName || '']
          ).catch(() => []);

          if (Array.isArray(relSales) && relSales.length > 0) {
            for (const s of relSales) {
              if (s?.id) {
                await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'sales'), ($1, 'contracts') ON CONFLICT (record_id) DO NOTHING`, [s.id]).catch(() => {});
                await executePg(`DELETE FROM sales WHERE id = $1`, [s.id]).catch(() => {});
                await executePg(`DELETE FROM contracts WHERE id = $1`, [s.id]).catch(() => {});
                const relPayments = await executePg(`SELECT id, fund_id, amount, amount_paid, customer_name, rep_name, payment_date FROM payments WHERE contract_id = $1`, [s.id]).catch(() => []);
                for (const rp of relPayments) {
                  if (rp?.id) {
                    await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payments') ON CONFLICT (record_id) DO NOTHING`, [rp.id]).catch(() => {});
                    const amt = Number(rp.amount_paid ?? rp.amount) || 0;
                    const targetFundId = await resolveFundIdForPayment(rp.fund_id, s.id, rp.customer_name);
                    if (targetFundId && amt > 0) {
                      await recordPaymentFundAdjustment(rp.id, targetFundId, amt, rp.customer_name || '', rp.rep_name || '', rp.payment_date || '', true).catch(() => {});
                    }
                  }
                }
                await executePg(`DELETE FROM payments WHERE contract_id = $1`, [s.id]).catch(() => {});
                fileDb.delete("contracts", s.id);
              }
            }
          }
          await recalculateAllFundBalancesInPg().catch(() => {});
          bumpSyncVersion();
          return true;
        }

        case 'CREATE_PAYMENT': {
          if (!payload?.id) return true;
          const pId = String(payload.id);
          const amt = Number(payload.amount ?? payload.amountPaid ?? payload.amount_paid) || 0;
          if (amt <= 0 || pId.startsWith('contract_') || pId.startsWith('emp_') || pId.startsWith('item_') || pId.startsWith('fund_')) {
            console.warn(`[Sync] Skipped invalid payment in CREATE_PAYMENT: ${pId} with amt: ${amt}`);
            return true;
          }
          const cId = payload.contractId ?? payload.contract_id ?? '';
          const cName = payload.customerName ?? payload.customer_name ?? '';
          const pDate = payload.paymentDate ?? payload.payment_date ?? new Date().toISOString().split('T')[0];
          const pNote = payload.note ?? payload.notes ?? '';
          const rName = payload.repName ?? payload.rep_name ?? '';
          const cAt = payload.createdAt ?? payload.created_at ?? new Date().toISOString();
          const isEd = Boolean(payload.isEdited ?? payload.is_edited);

          const resolvedFundId = await resolveFundIdForPayment(payload.fundId ?? payload.fund_id, cId);

          const pLat = payload.latitude != null ? Number(payload.latitude) : null;
          const pLng = payload.longitude != null ? Number(payload.longitude) : null;

          const alreadyExistedPayment = (fileDb.get<any>("payments") || []).some((x: any) => x.id === payload.id);
          const saved = fileDb.upsert("payments", {
            ...payload,
            id: payload.id,
            contractId: cId,
            customerName: cName,
            amount: amt,
            amountPaid: amt,
            paymentDate: pDate,
            note: pNote,
            repName: rName,
            fundId: resolvedFundId,
            latitude: pLat != null ? pLat : undefined,
            longitude: pLng != null ? pLng : undefined,
            createdAt: cAt,
            isEdited: isEd,
          });

          if (isPgConfigured()) {
            try {
              await executePgStrict(
                `INSERT INTO payments (id, contract_id, customer_name, amount, amount_paid, payment_date, note, rep_name, fund_id, created_at, is_edited, latitude, longitude)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                 ON CONFLICT (id) DO UPDATE SET
                   contract_id = COALESCE(NULLIF(EXCLUDED.contract_id, ''), payments.contract_id),
                   customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), payments.customer_name),
                   amount = EXCLUDED.amount,
                   amount_paid = EXCLUDED.amount_paid,
                   payment_date = COALESCE(NULLIF(EXCLUDED.payment_date, ''), payments.payment_date),
                   note = COALESCE(EXCLUDED.note, payments.note),
                   rep_name = COALESCE(NULLIF(EXCLUDED.rep_name, ''), payments.rep_name),
                   fund_id = COALESCE(EXCLUDED.fund_id, payments.fund_id),
                   is_edited = EXCLUDED.is_edited,
                   latitude = COALESCE(EXCLUDED.latitude, payments.latitude),
                   longitude = COALESCE(EXCLUDED.longitude, payments.longitude)`,
                [saved.id, cId, cName, amt, amt, pDate, pNote, rName, resolvedFundId, cAt, isEd, pLat, pLng]
              );
            } catch (err) {
              console.warn("Error upserting payment in sync:", err);
              return false;
            }
          }
          await executePg("DELETE FROM deleted_records WHERE record_id = $1", [saved.id]).catch(() => {});

          if (cId && pLat != null && pLng != null && !isNaN(pLat) && !isNaN(pLng) && pLat !== 0 && pLng !== 0) {
            await ensureLocationSchemaInPg();
            const nowIso = new Date().toISOString();
            const shouldForceUpdate = Boolean(payload.updateCustomerLocation || payload.shouldUpdateCustomerLocation);

            // Only update sales & customers if customer has NO location yet (first payment / deleted location) OR explicitly forced:
            await executePg(`
              UPDATE sales 
              SET latitude = $1, longitude = $2, location_updated_at = $3, location_cleared_at = NULL
              WHERE id = $4 AND ($5::boolean = true OR latitude IS NULL OR latitude = 0)
            `, [pLat, pLng, nowIso, cId, shouldForceUpdate]).catch(() => {});

            await executePg(`
              UPDATE customers 
              SET latitude = $1, longitude = $2, location_updated_at = $3, location_cleared_at = NULL
              WHERE (id IN (SELECT customer_id FROM sales WHERE id = $4 AND customer_id IS NOT NULL) OR TRIM(LOWER(name)) IN (SELECT TRIM(LOWER(customer_name)) FROM sales WHERE id = $4))
                AND ($5::boolean = true OR latitude IS NULL OR latitude = 0)
            `, [pLat, pLng, nowIso, cId, shouldForceUpdate]).catch(() => {});

            const allC = fileDb.get<any>("contracts") || [];
            const cIdx = allC.findIndex((x: any) => x.id === cId);
            if (cIdx !== -1) {
              const existingC = allC[cIdx];
              const hasOldLoc = existingC.latitude != null && Number(existingC.latitude) !== 0;
              if (shouldForceUpdate || !hasOldLoc) {
                allC[cIdx] = { ...existingC, latitude: pLat, longitude: pLng, locationUpdatedAt: nowIso, locationClearedAt: null };
                fileDb.setAll("contracts", allC);
              }
            }
          }

          if (resolvedFundId && amt > 0) {
            await recordPaymentFundAdjustment(saved.id, resolvedFundId, amt, cName, rName, pDate, false, skipBalanceRecalc);
          }

          // Update contract remaining balance and total paid in PostgreSQL when payment is added
          if (cId && !skipBalanceRecalc) {
            await updateSpecificContractBalancesOnly([cId]);
            scheduleBackgroundHousekeeping({ syncCustomers: true });
          }

          return true;
        }

        case 'UPDATE_PAYMENT': {
          if (!payload?.id) return true;
          let existingPayment = (fileDb.get<any>("payments") || []).find((p: any) => p.id === payload.id);
          if (!existingPayment && isPgConfigured()) {
            const rows = await executePg("SELECT * FROM payments WHERE id = $1 LIMIT 1", [payload.id]).catch(() => []);
            if (rows && rows.length > 0) existingPayment = mapPaymentRow(rows[0]);
          }

          const oldAmt = Number(existingPayment?.amountPaid ?? existingPayment?.amount) || 0;
          const amt = Number(payload.amount ?? payload.amountPaid ?? payload.amount_paid ?? oldAmt) || 0;
          const diff = amt - oldAmt;
          const cId = payload.contractId ?? payload.contract_id ?? existingPayment?.contractId;
          const resolvedFundId = await resolveFundIdForPayment(payload.fundId ?? payload.fund_id ?? existingPayment?.fundId, cId);

          if (resolvedFundId) {
            const cName = payload.customerName || payload.customer_name || existingPayment?.customerName || '';
            const rName = payload.repName || payload.rep_name || existingPayment?.repName || '';
            const pDate = payload.paymentDate || payload.payment_date || existingPayment?.paymentDate || '';
            await recordPaymentFundAdjustment(payload.id, resolvedFundId, amt, cName, rName, pDate, false, false);
          }

          const pDate = payload.paymentDate ?? payload.payment_date ?? null;
          const nextCreatedAt = payload.createdAt ?? payload.created_at ?? null;
          const nextIsEdited = payload.isEdited ?? payload.is_edited ?? true;
          const nextUpdatedAt = payload.updatedAt ?? payload.updated_at ?? new Date().toISOString();

          fileDb.update("payments", payload.id, {
            ...payload,
            amount: amt,
            amountPaid: amt,
            fundId: resolvedFundId || payload.fundId,
            ...(pDate ? { paymentDate: pDate } : {}),
            ...(nextCreatedAt ? { createdAt: nextCreatedAt } : {}),
            isEdited: nextIsEdited,
            updatedAt: nextUpdatedAt,
          });
          await executePg(
            `UPDATE payments
             SET amount = COALESCE($1, amount),
                 amount_paid = COALESCE($1, amount_paid),
                 note = COALESCE($2, note),
                 payment_date = COALESCE($3, payment_date),
                 rep_name = COALESCE($4, rep_name),
                 fund_id = COALESCE($5, fund_id),
                 created_at = COALESCE($6, created_at),
                 is_edited = COALESCE($7, is_edited),
                 updated_at = COALESCE($8, updated_at)
             WHERE id = $9`,
            [
              amt,
              payload.note ?? payload.notes ?? null,
              pDate,
              payload.repName ?? payload.rep_name ?? null,
              resolvedFundId ?? null,
              nextCreatedAt,
              nextIsEdited,
              nextUpdatedAt,
              payload.id,
            ]
          ).catch((err) => console.warn("Error updating payment in sync:", err));
          if (cId && !skipBalanceRecalc) {
            await updateSpecificContractBalancesOnly([cId]).catch(() => {});
            scheduleBackgroundHousekeeping({ syncCustomers: true });
          }
          return true;
        }

        case 'DELETE_PAYMENT': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;

          let existingPayment = (fileDb.get<any>("payments") || []).find((p: any) => p.id === id);
          if (!existingPayment && isPgConfigured()) {
            const rows = await executePg("SELECT * FROM payments WHERE id = $1 LIMIT 1", [id]).catch(() => []);
            if (rows && rows.length > 0) existingPayment = mapPaymentRow(rows[0]);
          }

          const contractId = payload?.contractId || payload?.contract_id || existingPayment?.contractId || existingPayment?.contract_id;
          const amt = Number(payload?.amountPaid ?? payload?.amount ?? existingPayment?.amountPaid ?? existingPayment?.amount) || 0;
          const fundId = payload?.fundId || payload?.fund_id || existingPayment?.fundId;
          const resolvedFundId = await resolveFundIdForPayment(fundId, contractId, payload?.customerName || existingPayment?.customerName);

          if (resolvedFundId && amt > 0) {
            await recordPaymentFundAdjustment(
              id,
              resolvedFundId,
              amt,
              existingPayment?.customerName || payload?.customerName || '',
              existingPayment?.repName || payload?.repName || '',
              existingPayment?.paymentDate || payload?.paymentDate || '',
              true
            );
          }

          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'payments') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("payments", id);
          await executePg(`DELETE FROM payments WHERE id = $1`, [id]).catch(() => {});

          if (contractId) {
            await syncContractBalancesInPgAndFileDb([contractId]);
          } else if (!skipBalanceRecalc) {
            await syncContractBalancesInPgAndFileDb();
          }
          return true;
        }

        case 'CREATE_INVENTORY':
        case 'UPDATE_INVENTORY': {
          if (!payload?.id) return true;
          const items = fileDb.get<any>("inventory_items");
          const existing = items.find((i: any) => i.id === payload.id) || {};
          const merged = { ...existing, ...payload };
          const saved = fileDb.upsert("inventory_items", merged);
          const itemName = saved.name && saved.name.trim() ? saved.name : (merged.name && merged.name.trim() ? merged.name : 'مادة');
          await executePg(
            `INSERT INTO inventory_items (id, name, price, purchase_price, quantity, daily_installment, category, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name, price = EXCLUDED.price, purchase_price = EXCLUDED.purchase_price,
               quantity = EXCLUDED.quantity, daily_installment = EXCLUDED.daily_installment, category = EXCLUDED.category`,
            [saved.id, itemName, saved.price ?? 0, saved.purchasePrice ?? 0, saved.quantity ?? 0, saved.dailyInstallment ?? 0, saved.category || '', saved.createdAt || new Date().toISOString()]
          ).catch((err) => console.warn("Error upserting inventory in sync:", err));
          return true;
        }

        case 'DELETE_INVENTORY': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'inventory') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("inventory_items", id);
          await executePg(`DELETE FROM inventory_items WHERE id = $1`, [id]).catch(() => {});
          await executePg(`DELETE FROM inventory WHERE id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_REP':
        case 'UPDATE_REP': {
          if (!payload?.id) return true;
          const id = payload.id;
          let existing = (fileDb.get<any>("reps") || []).find((r: any) => r.id === id);
          if (!existing && isPgConfigured()) {
            try {
              const rows = await executePg("SELECT * FROM reps WHERE id = $1 LIMIT 1", [id]);
              if (rows && rows.length > 0) {
                existing = mapRepRow(rows[0]);
              }
            } catch (e) {}
          }
          const merged = existing ? { ...existing, ...payload } : payload;
          const repName = merged.name || payload.name || existing?.name || payload.repName || id || 'مندوب';
          const saved = fileDb.upsert("reps", { ...merged, name: repName });

          if (isPgConfigured()) {
            await executePg(
              `INSERT INTO reps (id, name, phone, code, role, can_edit, can_delete, can_move_customer, can_sell, allowed_list_ids, avatar_url)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
               ON CONFLICT (id) DO UPDATE SET
                 name = COALESCE(NULLIF(EXCLUDED.name, ''), reps.name),
                 phone = COALESCE(NULLIF(EXCLUDED.phone, ''), reps.phone),
                 code = COALESCE(NULLIF(EXCLUDED.code, ''), reps.code),
                 role = COALESCE(NULLIF(EXCLUDED.role, ''), reps.role),
                 can_edit = COALESCE(EXCLUDED.can_edit, reps.can_edit),
                 can_delete = COALESCE(EXCLUDED.can_delete, reps.can_delete),
                 can_move_customer = COALESCE(EXCLUDED.can_move_customer, reps.can_move_customer),
                 can_sell = COALESCE(EXCLUDED.can_sell, reps.can_sell),
                 allowed_list_ids = COALESCE(EXCLUDED.allowed_list_ids, reps.allowed_list_ids),
                 avatar_url = COALESCE(NULLIF(EXCLUDED.avatar_url, ''), reps.avatar_url)`,
              [
                saved.id,
                repName,
                saved.phone || '',
                saved.code || '0000',
                saved.role || existing?.role || '',
                saved.canEdit !== false,
                saved.canDelete !== false,
                saved.canMoveCustomer !== false,
                saved.canSell !== false,
                Array.isArray(saved.allowedListIds) ? JSON.stringify(saved.allowedListIds) : (saved.allowedListIds || '["all"]'),
                saved.avatarUrl || ''
              ]
            ).catch((err) => console.warn("Error upserting rep in PG sync:", err));
          }
          return true;
        }

        case 'DELETE_REP': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'reps') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("reps", id);
          await executePg(`DELETE FROM reps WHERE id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_FUND':
        case 'UPDATE_FUND': {
          if (!payload?.id) return true;
          const id = String(payload.id);
          const name = (payload.name || '').trim();
          if (!name || id.startsWith('pay_') || id.startsWith('contract_') || id.startsWith('emp_') || id.startsWith('item_') || id.startsWith('ft_') || id.startsWith('emptx_') || id.startsWith('conflict_')) {
            console.warn(`[Sync] Skipped invalid fund record: ${id} with name: ${name}`);
            return true;
          }
          const incomingBalance = Number(payload.balance ?? payload.remainingCapital ?? 0);
          const preserveNonZeroBalance = Boolean(skipBalanceRecalc || action.type === 'CREATE_FUND');
          const existingFileFund = (fileDb.get<any>("cash_funds") || []).find((f: any) => f.id === id);
          const balance =
            preserveNonZeroBalance && existingFileFund && Number(existingFileFund.balance || 0) > 0 && incomingBalance === 0
              ? Number(existingFileFund.balance)
              : incomingBalance;
          const description = payload.description || payload.notes || '';
          const createdAt = payload.createdAt || new Date().toISOString();
          const orderIndex = payload.orderIndex !== undefined || payload.order_index !== undefined
            ? Number(payload.orderIndex ?? payload.order_index)
            : undefined;
          
          fileDb.upsert("cash_funds", {
            id,
            name,
            balance,
            description,
            ...(orderIndex !== undefined ? { orderIndex } : {}),
            createdAt
          });

          await executePg(
            `INSERT INTO cash_funds (id, name, balance, description, order_index, created_at)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name, 
               balance = CASE
                 WHEN $7::boolean AND cash_funds.balance > 0 AND EXCLUDED.balance = 0 THEN cash_funds.balance
                 ELSE EXCLUDED.balance
               END,
               description = EXCLUDED.description,
               order_index = COALESCE(EXCLUDED.order_index, cash_funds.order_index)`,
            [id, name, incomingBalance, description, orderIndex !== undefined ? orderIndex : null, createdAt, preserveNonZeroBalance]
          ).catch(() => {});

          if (action.type === 'CREATE_FUND' && incomingBalance > 0) {
            const initId = payload.initTxId || `ft_init_${id}`;
            let hasInit = (fileDb.get<any>("fund_transactions") || []).some(
              (tx: any) => tx.id === initId || (tx.fundId === id && String(tx.id || '').startsWith('ft_init_'))
            );
            if (!hasInit && isPgConfigured()) {
              const exInit = await executePg(
                `SELECT id FROM fund_transactions WHERE id = $1 OR (fund_id = $2 AND id LIKE 'ft_init_%') LIMIT 1`,
                [initId, id]
              ).catch(() => []);
              if (Array.isArray(exInit) && exInit.length > 0) hasInit = true;
            }
            if (!hasInit) {
              const note = 'رصيد افتتاحي للصندوق';
              if (isPgConfigured()) {
                await executePg(`
                  INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
                  VALUES ($1, $2, 'deposit', $3, $4, 'الإدارة', $5)
                  ON CONFLICT (id) DO NOTHING
                `, [initId, id, incomingBalance, note, createdAt]).catch(() => {});
              }
              fileDb.upsert("fund_transactions", {
                id: initId,
                fundId: id,
                type: 'deposit',
                amount: incomingBalance,
                note,
                repName: 'الإدارة',
                createdAt
              });
            }
          } else if (action.type === 'UPDATE_FUND' && payload.balance !== undefined && payload.balance !== null && payload.balance !== '' && payload.adjTxId) {
            const targetBal = Math.max(0, Number(payload.balance) || 0);
            const adjId = String(payload.adjTxId);
            let adjExists = (fileDb.get<any>("fund_transactions") || []).some((tx: any) => tx.id === adjId);
            if (!adjExists && isPgConfigured()) {
              const exAdj = await executePg("SELECT id FROM fund_transactions WHERE id = $1 LIMIT 1", [adjId]).catch(() => []);
              if (Array.isArray(exAdj) && exAdj.length > 0) adjExists = true;
            }
            if (!adjExists) {
              let currentRawBalance = 0;
              if (isPgConfigured()) {
                const txRes = await executePg(`
                  SELECT COALESCE(SUM(
                    CASE 
                      WHEN type IN ('deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial') AND fund_id = $1 THEN amount
                      WHEN type = 'transfer' AND target_fund_id = $1 THEN amount
                      WHEN type IN ('withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan') AND fund_id = $1 THEN -amount
                      ELSE 0 
                    END
                  ), 0) as total
                  FROM fund_transactions
                  WHERE (fund_id = $1 OR target_fund_id = $1)
                    AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = fund_transactions.id)
                `, [id]).catch(() => []);
                currentRawBalance = Number(txRes?.[0]?.total) || 0;
              } else {
                const fileFundTxs = fileDb.get<any>("fund_transactions") || [];
                currentRawBalance = fileFundTxs.reduce((sum: number, tx: any) => {
                  const amt = Number(tx.amount) || 0;
                  if (tx.fundId === id) {
                    if (['deposit', 'installment', 'transfer_in', 'employee_repay', 'manual_adjustment', 'initial'].includes(tx.type)) return sum + amt;
                    if (['withdraw', 'transfer_out', 'transfer', 'expense', 'employee_loan'].includes(tx.type)) return sum - amt;
                  } else if (tx.targetFundId === id && tx.type === 'transfer') {
                    return sum + amt;
                  }
                  return sum;
                }, 0);
              }
              const diff = targetBal - currentRawBalance;
              if (diff !== 0) {
                const adjType = diff > 0 ? 'deposit' : 'withdraw';
                const adjAmt = Math.abs(diff);
                const note = 'تعديل يدوي لرصيد الخزينة';
                if (isPgConfigured()) {
                  await executePg(`
                    INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
                    VALUES ($1, $2, $3, $4, $5, 'الإدارة', NOW()::text)
                    ON CONFLICT (id) DO NOTHING
                  `, [adjId, id, adjType, adjAmt, note]).catch(() => {});
                }
                fileDb.upsert("fund_transactions", {
                  id: adjId,
                  fundId: id,
                  type: adjType,
                  amount: adjAmt,
                  note,
                  repName: 'الإدارة',
                  createdAt: new Date().toISOString()
                });
              }
            }
          }

          return true;
        }

        case 'REORDER_FUNDS': {
          const orderedIds = payload?.orderedIds;
          if (Array.isArray(orderedIds)) {
            for (let i = 0; i < orderedIds.length; i++) {
              fileDb.update("cash_funds", orderedIds[i], { orderIndex: i } as any);
              await executePg("UPDATE cash_funds SET order_index = $1 WHERE id = $2", [i, orderedIds[i]]).catch(() => {});
            }
          }
          return true;
        }

        case 'DELETE_FUND': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'cash_funds') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("cash_funds", id);
          await executePg(`DELETE FROM cash_funds WHERE id = $1`, [id]).catch(() => {});
          const relTx = await executePg(`SELECT id FROM fund_transactions WHERE fund_id = $1 OR target_fund_id = $1`, [id]).catch(() => []);
          if (Array.isArray(relTx) && relTx.length > 0) {
            for (const tx of relTx) {
              if (tx?.id) {
                await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'fund_transactions') ON CONFLICT (record_id) DO NOTHING`, [tx.id]).catch(() => {});
                fileDb.delete("fund_transactions", tx.id);
              }
            }
          }
          await executePg(`DELETE FROM fund_transactions WHERE fund_id = $1 OR target_fund_id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_CUSTOMER_LIST':
        case 'UPDATE_CUSTOMER_LIST': {
          if (!payload?.id) return true;
          const id = String(payload.id);
          if (id.startsWith('pay_') || id.startsWith('contract_') || id.startsWith('emp_') || id.startsWith('item_') || id.startsWith('fundtx_')) {
            console.warn(`[Sync] Skipped invalid customer list ID: ${id}`);
            return true;
          }
          let existing = (fileDb.get<any>("customer_lists") || []).find((l: any) => l.id === id);
          if (!existing && isPgConfigured()) {
            try {
              const rows = await executePg("SELECT * FROM customer_lists WHERE id = $1 LIMIT 1", [id]);
              if (rows && rows.length > 0) {
                existing = rows[0];
              }
            } catch (e) {}
          }
          const merged = existing ? { ...existing, ...payload } : payload;
          const listName = (merged.name || payload.name || existing?.name || payload.listName || payload.list_name || payload.title || '').trim();
          if (!listName || listName === 'قائمة بدون اسم') {
            console.warn(`[Sync] Skipped unnamed customer list: ${id}`);
            return true;
          }
          const fundId = merged.fundId || payload.fundId || merged.fund_id || payload.fund_id || null;
          const description = merged.description || payload.description || '';
          const color = merged.color || payload.color || '#3b82f6';
          const createdAt = merged.createdAt || payload.createdAt || new Date().toISOString();
          const orderIndex = merged.orderIndex !== undefined || merged.order_index !== undefined
            ? Number(merged.orderIndex ?? merged.order_index)
            : undefined;

          const receiptTemplate = payload.receiptTemplate || payload.receipt_template || merged.receiptTemplate || merged.receipt_template || 'template_1';

          const saved = fileDb.upsert("customer_lists", {
            ...merged,
            id,
            name: listName,
            fundId,
            description,
            color,
            receiptTemplate,
            receipt_template: receiptTemplate,
            ...(orderIndex !== undefined ? { orderIndex } : {}),
            createdAt
          });

          await executePg(
            `INSERT INTO customer_lists (id, name, description, color, fund_id, order_index, receipt_template, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (id) DO UPDATE SET
               name = COALESCE(NULLIF(EXCLUDED.name, ''), customer_lists.name),
               description = COALESCE(EXCLUDED.description, customer_lists.description),
               color = COALESCE(EXCLUDED.color, customer_lists.color),
               fund_id = COALESCE(EXCLUDED.fund_id, customer_lists.fund_id),
               order_index = COALESCE(EXCLUDED.order_index, customer_lists.order_index),
               receipt_template = COALESCE(EXCLUDED.receipt_template, customer_lists.receipt_template)`,
            [id, listName, description, color, fundId, orderIndex !== undefined ? orderIndex : null, receiptTemplate, createdAt]
          ).catch((err) => console.warn("Error upserting customer list in PG sync:", err));
          if (!skipBalanceRecalc) {
            await resequenceRecordNumbersInPgAndFileDb();
          }
          return true;
        }

        case 'REORDER_CUSTOMER_LISTS': {
          const orderedIds = payload?.orderedIds;
          if (Array.isArray(orderedIds)) {
            for (let i = 0; i < orderedIds.length; i++) {
              fileDb.update("customer_lists", orderedIds[i], { orderIndex: i } as any);
              await executePg("UPDATE customer_lists SET order_index = $1 WHERE id = $2", [i, orderedIds[i]]).catch(() => {});
            }
            if (!skipBalanceRecalc) {
              await resequenceRecordNumbersInPgAndFileDb();
            }
          }
          return true;
        }

        case 'DELETE_CUSTOMER_LIST': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'customer_lists') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("customer_lists", id);
          await executePg(`DELETE FROM customer_lists WHERE id = $1`, [id]).catch(() => {});
          if (!skipBalanceRecalc) {
            await resequenceRecordNumbersInPgAndFileDb();
          }
          return true;
        }

        case 'CREATE_EMPLOYEE':
        case 'UPDATE_EMPLOYEE': {
          if (!payload?.id) return true;
          const id = payload.id;
          let existing = (fileDb.get<any>("employees") || []).find((e: any) => e.id === id);
          if (!existing && isPgConfigured()) {
            try {
              const rows = await executePg("SELECT * FROM employees WHERE id = $1 LIMIT 1", [id]);
              if (rows && rows.length > 0) {
                existing = rows[0];
              }
            } catch (e) {}
          }
          const merged = existing ? { ...existing, ...payload } : payload;
          const empName = (merged.name || payload.name || existing?.name || payload.employeeName || payload.empName || payload.repName || '').trim() || 'موظف بدون اسم';
          const phone = merged.phone || payload.phone || '';
          const jobTitle = merged.jobTitle || payload.jobTitle || merged.job_title || payload.job_title || merged.position || payload.position || '';
          const position = merged.position || payload.position || jobTitle;
          const salary = Number(merged.salary ?? payload.salary ?? 0) || 0;
          const debtBalance = Number(merged.debtBalance ?? payload.debtBalance ?? merged.debt_balance ?? payload.debt_balance ?? 0) || 0;
          const totalDebt = Number(merged.totalDebt ?? payload.totalDebt ?? merged.total_debt ?? payload.total_debt ?? 0) || 0;
          const isRep = Boolean(merged.isRep ?? payload.isRep ?? merged.is_rep ?? payload.is_rep);
          const repId = merged.repId || payload.repId || merged.rep_id || payload.rep_id || null;
          const createdAt = merged.createdAt || payload.createdAt || new Date().toISOString();

          const saved = fileDb.upsert("employees", {
            ...merged,
            id,
            name: empName,
            phone,
            jobTitle,
            position,
            salary,
            debtBalance,
            totalDebt,
            isRep,
            repId,
            createdAt
          });

          await executePg(
            `INSERT INTO employees (id, name, phone, job_title, position, salary, debt_balance, total_debt, is_rep, rep_id, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (id) DO UPDATE SET
               name = COALESCE(NULLIF(EXCLUDED.name, ''), employees.name),
               phone = COALESCE(EXCLUDED.phone, employees.phone),
               job_title = COALESCE(EXCLUDED.job_title, employees.job_title),
               position = COALESCE(EXCLUDED.position, employees.position),
               salary = COALESCE(EXCLUDED.salary, employees.salary),
               debt_balance = COALESCE(EXCLUDED.debt_balance, employees.debt_balance),
               total_debt = COALESCE(EXCLUDED.total_debt, employees.total_debt),
               is_rep = COALESCE(EXCLUDED.is_rep, employees.is_rep),
               rep_id = COALESCE(EXCLUDED.rep_id, employees.rep_id)`,
            [id, empName, phone, jobTitle, position, salary, debtBalance, totalDebt, isRep, repId, createdAt]
          ).catch((err) => console.warn("Error upserting employee in PG sync:", err));
          return true;
        }

        case 'DELETE_EMPLOYEE': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'employees') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("employees", id);
          await executePg(`DELETE FROM employees WHERE id = $1`, [id]).catch(() => {});
          const relTx = await executePg(`SELECT id FROM employee_transactions WHERE employee_id = $1`, [id]).catch(() => []);
          if (Array.isArray(relTx) && relTx.length > 0) {
            for (const tx of relTx) {
              if (tx?.id) {
                await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'employee_transactions') ON CONFLICT (record_id) DO NOTHING`, [tx.id]).catch(() => {});
                fileDb.delete("employee_transactions", tx.id);
              }
            }
          }
          await executePg(`DELETE FROM employee_transactions WHERE employee_id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_FUND_TX':
        case 'CREATE_FUND_TRANSACTION': {
          if (!payload?.id) return true;
          const id = payload.id;
          const fundId = payload.fundId || payload.fund_id || '';
          const targetFundId = payload.targetFundId || payload.target_fund_id || null;
          const type = payload.type || 'deposit';
          const amount = Number(payload.amount) || 0;
          const note = payload.note || payload.description || '';
          const repName = payload.repName || payload.rep_name || '';
          const createdAt = payload.createdAt || payload.created_at || new Date().toISOString();

          let alreadyExists = false;
          if (isPgConfigured()) {
            const insertRes = await executePg(
              `INSERT INTO fund_transactions (id, fund_id, target_fund_id, type, amount, note, rep_name, created_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
               ON CONFLICT (id) DO NOTHING
               RETURNING id`,
              [id, fundId, targetFundId, type, amount, note, repName, createdAt]
            ).catch(() => []);
            if (!insertRes || insertRes.length === 0) {
              alreadyExists = true;
            }
          } else {
            if ((fileDb.get<any>("fund_transactions") || []).some((tx: any) => tx.id === id)) {
              alreadyExists = true;
            }
          }

          fileDb.upsert("fund_transactions", { id, fundId, targetFundId, type, amount, note, repName, createdAt });

          // Update fund balance in PostgreSQL & fileDb (only when not reconciling bulk data and not already exists)
          if (!skipBalanceRecalc && !alreadyExists) {
            if (type === 'transfer') {
              if (fundId) await adjustFundBalance(fundId, -amount);
              if (targetFundId) await adjustFundBalance(targetFundId, +amount);
            } else if (type === 'withdraw' || type === 'expense' || type === 'employee_loan') {
              if (fundId) await adjustFundBalance(fundId, -amount);
            } else if (type === 'deposit' || type === 'employee_repay') {
              if (fundId) await adjustFundBalance(fundId, +amount);
            }
          }

          return true;
        }

        case 'UPDATE_FUND_TRANSACTION': {
          if (!payload?.id) return true;
          const id = payload.id;
          const existing = (fileDb.get<any>("fund_transactions") || []).find((x: any) => x.id === id);
          const oldAmount = existing ? Number(existing.amount) || 0 : 0;
          const newAmount = payload.amount !== undefined ? Number(payload.amount) || 0 : oldAmount;
          const diff = newAmount - oldAmount;
          const type = payload.type || existing?.type || 'deposit';
          const fundId = payload.fundId || existing?.fundId || payload.fund_id;
          const targetFundId = payload.targetFundId || existing?.targetFundId || payload.target_fund_id;
          const note = payload.note !== undefined ? payload.note : (existing?.note || '');

          fileDb.update("fund_transactions", id, { ...existing, ...payload, amount: newAmount, note });

          await executePg(
            `UPDATE fund_transactions SET amount = COALESCE($1, amount), note = COALESCE($2, note) WHERE id = $3`,
            [newAmount, note, id]
          ).catch(() => {});

          if (diff !== 0 && !skipBalanceRecalc) {
            if (type === 'transfer') {
              if (fundId) await adjustFundBalance(fundId, -diff);
              if (targetFundId) await adjustFundBalance(targetFundId, +diff);
            } else if (type === 'withdraw' || type === 'expense' || type === 'employee_loan') {
              if (fundId) await adjustFundBalance(fundId, -diff);
            } else if (type === 'deposit' || type === 'employee_repay') {
              if (fundId) await adjustFundBalance(fundId, +diff);
            }
          }

          return true;
        }

        case 'DELETE_FUND_TX':
        case 'DELETE_FUND_TRANSACTION': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;

          const existing = (fileDb.get<any>("fund_transactions") || []).find((x: any) => x.id === id);
          if (existing && existing.amount && !skipBalanceRecalc) {
            const amount = Number(existing.amount) || 0;
            const type = existing.type;
            const fundId = existing.fundId || existing.fund_id;
            const targetFundId = existing.targetFundId || existing.target_fund_id;

            if (type === 'transfer') {
              if (fundId) await adjustFundBalance(fundId, +amount);
              if (targetFundId) await adjustFundBalance(targetFundId, -amount);
            } else if (type === 'withdraw' || type === 'expense' || type === 'employee_loan') {
              if (fundId) await adjustFundBalance(fundId, +amount);
            } else if (type === 'deposit' || type === 'employee_repay') {
              if (fundId) await adjustFundBalance(fundId, -amount);
            }
          }

          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'fund_transactions') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("fund_transactions", id);
          await executePg(`DELETE FROM fund_transactions WHERE id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_EMPLOYEE_TX':
        case 'CREATE_EMPLOYEE_TRANSACTION':
        case 'UPDATE_EMPLOYEE_TRANSACTION': {
          if (!payload?.id) return true;
          const id = payload.id;
          const empId = payload.employeeId || payload.employee_id || '';
          const fundId = payload.fundId || payload.fund_id || 'fund-1';
          const repName = payload.repName || payload.rep_name || '';
          const type = payload.type || 'loan';
          const amount = Number(payload.amount) || 0;
          const notes = payload.notes || payload.note || '';
          const txDate = payload.date || payload.createdAt?.split('T')[0] || new Date().toISOString().split('T')[0];
          const createdAt = payload.createdAt || payload.created_at || new Date().toISOString();
          const empRecord = (fileDb.get<any>("employees") || []).find(
            (e: any) => e && (e.id === empId || e.repId === empId)
          );
          const empName = payload.employeeName || payload.employee_name || empRecord?.name || repName || 'الموظف';
          const isLoan = type === 'loan' || (type as string) === 'debt' || (type as string) === 'سلفة' || (type as string) === 'دين';

          const saved = fileDb.upsert("employee_transactions", {
            ...payload,
            id,
            employeeId: empId,
            employeeName: empName,
            fundId,
            repName,
            type,
            amount,
            notes,
            note: notes,
            date: txDate,
            createdAt
          });

          await executePg(
            `INSERT INTO employee_transactions (id, employee_id, fund_id, rep_name, type, amount, notes, note, date, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             ON CONFLICT (id) DO UPDATE SET
               amount = EXCLUDED.amount, type = EXCLUDED.type, notes = EXCLUDED.notes, fund_id = EXCLUDED.fund_id`,
            [id, empId, fundId, repName, type, amount, notes, notes, txDate, createdAt]
          ).catch((err) => console.warn("Error inserting employee_tx in PG sync:", err));

          // Manage linked fund transaction
          const ftId = `ft_emp_${id}`;
          const ftType = isLoan ? 'employee_loan' : 'employee_repay';
          const ftNote = isLoan
            ? `دين / سلفة للموظف (${empName})${notes ? ` - ${notes}` : ''}`
            : `راجع دين / تسديد من الموظف (${empName})${notes ? ` - ${notes}` : ''}`;

          let ftAlreadyExists = (fileDb.get<any>("fund_transactions") || []).some((x: any) => x.id === ftId);
          if (fundId && amount > 0) {
            if (isPgConfigured()) {
              const res = await executePg(
                `INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)
                 ON CONFLICT (id) DO UPDATE SET amount = EXCLUDED.amount, note = EXCLUDED.note, type = EXCLUDED.type
                 RETURNING id`,
                [ftId, fundId, ftType, amount, ftNote, repName || 'الإدارة', createdAt]
              ).catch(() => []);
              if (!res || res.length === 0) ftAlreadyExists = true;
            }
            fileDb.upsert("fund_transactions", {
              id: ftId,
              fundId,
              type: ftType,
              amount,
              note: ftNote,
              repName: repName || 'الإدارة',
              createdAt
            });

            if (!skipBalanceRecalc && !ftAlreadyExists) {
              await adjustFundBalance(fundId, isLoan ? -amount : +amount);
            }
          }

          if (!ftAlreadyExists) {
            const amtFmt = amount.toLocaleString('en-US');
            broadcastPushNotification({
              title: isLoan ? '💸 إشعار دين جديد' : '💵 إشعار راجع دين',
              body: isLoan
                ? `تم تسجيل دين بمبلغ (${amtFmt} د.ع) على "${empName}"${notes ? ` (${notes})` : ''} بواسطة ${payload.recordedBy || repName || 'الإدارة'}`
                : `تم تسجيل راجع دين بمبلغ (${amtFmt} د.ع) من "${empName}"${notes ? ` (${notes})` : ''} بواسطة ${payload.recordedBy || repName || 'الإدارة'}`,
              tag: `emp_${isLoan ? 'debt' : 'repay'}_${id}`,
              type: isLoan ? 'debt' : 'repay',
              targetRepId: empRecord?.repId || empId,
              targetRepName: empName,
            }).catch(() => {});
          }

          return true;
        }

        case 'DELETE_EMPLOYEE_TX':
        case 'DELETE_EMPLOYEE_TRANSACTION': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;

          let existing = (fileDb.get<any>("employee_transactions") || []).find((x: any) => x.id === id);
          if (!existing && isPgConfigured()) {
            const rows = await executePg("SELECT * FROM employee_transactions WHERE id = $1 LIMIT 1", [id]).catch(() => []);
            if (rows && rows.length > 0) {
              existing = {
                id: rows[0].id,
                fundId: rows[0].fund_id,
                amount: Number(rows[0].amount) || 0,
                type: rows[0].type
              };
            }
          }

          if (existing && existing.amount && existing.fundId && !skipBalanceRecalc) {
            const isLoan = existing.type === 'loan' || (existing.type as string) === 'debt' || (existing.type as string) === 'سلفة' || (existing.type as string) === 'دين';
            const amount = Number(existing.amount) || 0;
            await adjustFundBalance(existing.fundId, isLoan ? +amount : -amount);
          }

          const ftId = `ft_emp_${id}`;
          const ftIdAlt = `ft_emptx_${id}`;
          fileDb.delete("fund_transactions", ftId);
          fileDb.delete("fund_transactions", ftIdAlt);
          if (isPgConfigured()) {
            await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'fund_transactions'), ($2, 'fund_transactions') ON CONFLICT (record_id) DO NOTHING`, [ftId, ftIdAlt]).catch(() => {});
            await executePg(`DELETE FROM fund_transactions WHERE id = $1 OR id = $2`, [ftId, ftIdAlt]).catch(() => {});
          }

          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'employee_transactions') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          fileDb.delete("employee_transactions", id);
          await executePg(`DELETE FROM employee_transactions WHERE id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_PAYMENT_CONFLICT': {
          if (!payload?.id) return true;
          const alreadyExistedConflict = (fileDb.get<any>("payment_conflicts") || []).some((x: any) => x.id === payload.id);
          fileDb.upsert("payment_conflicts", payload);
          await executePg(
            `INSERT INTO payment_conflicts (id, contract_id, customer_name, attempted_amount, actual_remaining_balance, excess_amount, accepted_amount, rep_name, note, payment_date, created_at, status, resolved_by, resolved_at, resolution_note)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               excess_amount = EXCLUDED.excess_amount,
               accepted_amount = EXCLUDED.accepted_amount,
               resolved_by = EXCLUDED.resolved_by,
               resolved_at = EXCLUDED.resolved_at,
               resolution_note = EXCLUDED.resolution_note`,
            [
              payload.id,
              payload.contractId || payload.contract_id || '',
              payload.customerName || payload.customer_name || '',
              Number(payload.attemptedAmount || payload.attempted_amount) || 0,
              Number(payload.actualRemainingBalance || payload.actual_remaining_balance) || 0,
              Number(payload.excessAmount || payload.excess_amount) || 0,
              Number(payload.acceptedAmount || payload.accepted_amount) || 0,
              payload.repName || payload.rep_name || '',
              payload.note || '',
              payload.paymentDate || payload.payment_date || new Date().toISOString().split('T')[0],
              payload.createdAt || payload.created_at || new Date().toISOString(),
              payload.status || 'pending_review',
              payload.resolvedBy || payload.resolved_by || null,
              payload.resolvedAt || payload.resolved_at || null,
              payload.resolutionNote || payload.resolution_note || null,
            ]
          ).catch((err) => console.warn("Error inserting payment_conflict in sync:", err));
          if (!alreadyExistedConflict) {
            const conflictListId = await resolvePushListId(
              payload.contractId || payload.contract_id,
              payload.customerName || payload.customer_name,
              payload.listId || payload.list_id,
              payload.listName || payload.list_name
            );
            if ((payload.status || 'pending_review') === 'resolved') {
              const excessFmt = Number(payload.excessAmount ?? payload.excess_amount ?? 0).toLocaleString('en-US');
              const acceptedFmt = Number(payload.acceptedAmount ?? payload.accepted_amount ?? 0).toLocaleString('en-US');
              broadcastPushNotification({
                title: '🔔 إشعار تسوية تصفير الحساب',
                body: `تمت تسوية وتصفير حساب الزبون "${payload.customerName || payload.customer_name || ''}". الواصل يطابق سعر البيع (${acceptedFmt} د.ع). المبلغ الفائض في حوزة المندوب "${payload.repName || payload.rep_name || 'المندوب'}": ${excessFmt} د.ع`,
                tag: `conflict_${payload.id}_resolved`,
                type: 'conflict',
                listId: conflictListId,
                targetRepName: payload.repName || payload.rep_name,
              }).catch(() => {});
            } else {
              broadcastPushNotification({
                title: 'تنبيه تعارض الدفعات',
                body: `دفعة معلقة للزبون "${payload.customerName || payload.customer_name || ''}" تتجاوز المتبقي مضافة بواسطة المندوب ${payload.repName || payload.rep_name || 'المندوب'}`,
                tag: `conflict_${payload.id}`,
                type: 'conflict',
                listId: conflictListId,
                targetRepName: payload.repName || payload.rep_name,
              }).catch(() => {});
            }
          }
          return true;
        }

        case 'RESOLVE_PAYMENT_CONFLICT': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          const status = payload?.status || 'resolved';
          const resolvedBy = payload?.resolvedBy || payload?.resolved_by || 'المدير';
          const resolvedAt = payload?.resolvedAt || payload?.resolved_at || new Date().toISOString();
          const resolutionNote = payload?.resolutionNote || payload?.resolution_note || '';
          const acceptedAmount = Number(payload?.acceptedAmount || payload?.accepted_amount) || 0;
          const excessAmount = Number(payload?.excessAmount || payload?.excess_amount) || 0;

          const existingBefore = (fileDb.get<any>("payment_conflicts") || []).find((c: any) => c.id === id);
          const mergedConflict = fileDb.upsert("payment_conflicts", {
            ...(existingBefore || {}),
            ...(typeof payload === 'object' && payload ? payload : {}),
            id,
            status,
            resolvedBy,
            resolvedAt,
            resolutionNote,
            acceptedAmount,
            excessAmount,
          });
          await executePg(
            `INSERT INTO payment_conflicts (id, contract_id, customer_name, attempted_amount, actual_remaining_balance, excess_amount, accepted_amount, rep_name, note, payment_date, created_at, status, resolved_by, resolved_at, resolution_note)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               resolved_by = EXCLUDED.resolved_by,
               resolved_at = EXCLUDED.resolved_at,
               resolution_note = EXCLUDED.resolution_note,
               accepted_amount = EXCLUDED.accepted_amount,
               excess_amount = EXCLUDED.excess_amount`,
            [
              id,
              mergedConflict.contractId || mergedConflict.contract_id || '',
              mergedConflict.customerName || mergedConflict.customer_name || '',
              Number(mergedConflict.attemptedAmount ?? mergedConflict.attempted_amount) || 0,
              Number(mergedConflict.actualRemainingBalance ?? mergedConflict.actual_remaining_balance) || 0,
              excessAmount,
              acceptedAmount,
              mergedConflict.repName || mergedConflict.rep_name || '',
              mergedConflict.note || '',
              mergedConflict.paymentDate || mergedConflict.payment_date || '',
              mergedConflict.createdAt || mergedConflict.created_at || new Date().toISOString(),
              status,
              resolvedBy,
              resolvedAt,
              resolutionNote,
            ]
          ).catch(() => {});
          if (status === 'resolved') {
            const conflictListId = await resolvePushListId(
              mergedConflict.contractId,
              mergedConflict.customerName,
              mergedConflict.listId,
              mergedConflict.listName
            );
            const excessFmt = excessAmount.toLocaleString('en-US');
            const acceptedFmt = acceptedAmount.toLocaleString('en-US');
            broadcastPushNotification({
              title: '🔔 إشعار تسوية تصفير الحساب',
              body: `تمت تسوية وتصفير حساب الزبون "${mergedConflict.customerName || ''}". الواصل يطابق سعر البيع (${acceptedFmt} د.ع). المبلغ الفائض في حوزة المندوب "${mergedConflict.repName || 'المندوب'}": ${excessFmt} د.ع`,
              tag: `conflict_${id}_resolved`,
              type: 'conflict',
              listId: conflictListId,
              targetRepName: mergedConflict.repName,
            }).catch(() => {});
          }
          return true;
        }

        case 'REJECT_PAYMENT_CONFLICT':
        case 'DELETE_PAYMENT_CONFLICT': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          fileDb.delete("payment_conflicts", id);
          await executePg(`DELETE FROM payment_conflicts WHERE id = $1`, [id]).catch(() => {});
          return true;
        }

        case 'CREATE_APPOINTMENT':
        case 'APPOINTMENT_CREATE':
        case 'UPDATE_APPOINTMENT':
        case 'APPOINTMENT_UPDATE': {
          if (!payload?.id) return true;
          const id = payload.id;
          const alreadyExistedAppt = (fileDb.get<any>("appointments") || []).some((x: any) => x.id === id);
          const cAt = payload.createdAt || payload.created_at || new Date().toISOString();
          const apptObj = {
            ...payload,
            id,
            createdAt: cAt
          };
          fileDb.upsert("appointments", apptObj);

          const query = `
            INSERT INTO appointments (
              id, contract_id, customer_name, customer_phone, customer_address,
              list_id, list_name, appointment_type, recurring_day, recurring_day_name,
              recurring_day_of_month, recurring_month_day_name, appointment_date,
              appointment_time, due_date, due_time, title, notes, note, status,
              created_by_name, created_by_rep_name, created_by_rep_id, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
            ON CONFLICT (id) DO UPDATE SET
              contract_id = EXCLUDED.contract_id,
              customer_name = EXCLUDED.customer_name,
              customer_phone = EXCLUDED.customer_phone,
              customer_address = EXCLUDED.customer_address,
              list_id = EXCLUDED.list_id,
              list_name = EXCLUDED.list_name,
              appointment_type = EXCLUDED.appointment_type,
              recurring_day = EXCLUDED.recurring_day,
              recurring_day_name = EXCLUDED.recurring_day_name,
              recurring_day_of_month = EXCLUDED.recurring_day_of_month,
              recurring_month_day_name = EXCLUDED.recurring_month_day_name,
              appointment_date = EXCLUDED.appointment_date,
              appointment_time = EXCLUDED.appointment_time,
              due_date = EXCLUDED.due_date,
              due_time = EXCLUDED.due_time,
              title = EXCLUDED.title,
              notes = EXCLUDED.notes,
              note = EXCLUDED.note,
              status = EXCLUDED.status,
              created_by_name = EXCLUDED.created_by_name,
              created_by_rep_name = EXCLUDED.created_by_rep_name,
              created_by_rep_id = EXCLUDED.created_by_rep_id
          `;
          const vals = [
            id,
            payload.contractId || payload.contract_id || null,
            payload.customerName || payload.customer_name || '',
            payload.customerPhone || payload.customer_phone || '',
            payload.customerAddress || payload.customer_address || '',
            payload.listId || payload.list_id || null,
            payload.listName || payload.list_name || '',
            payload.appointmentType || payload.appointment_type || 'specific_date',
            payload.recurringDay != null ? Number(payload.recurringDay) : (payload.recurring_day != null ? Number(payload.recurring_day) : null),
            payload.recurringDayName || payload.recurring_day_name || '',
            payload.recurringDayOfMonth != null ? Number(payload.recurringDayOfMonth) : (payload.recurring_day_of_month != null ? Number(payload.recurring_day_of_month) : null),
            payload.recurringMonthDayName || payload.recurring_month_day_name || '',
            payload.appointmentDate || payload.appointment_date || '',
            payload.appointmentTime || payload.appointment_time || '',
            payload.dueDate || payload.due_date || '',
            payload.dueTime || payload.due_time || '',
            payload.title || '',
            payload.notes || payload.note || '',
            payload.note || payload.notes || '',
            payload.status || 'pending',
            payload.createdByName || payload.created_by_name || '',
            payload.createdByRepName || payload.created_by_rep_name || '',
            payload.createdByRepId || payload.created_by_rep_id || '',
            cAt
          ];
          await executePg(query, vals).catch((err) => console.warn("Error inserting appointment in sync:", err));
          await executePg("DELETE FROM deleted_records WHERE record_id = $1", [id]).catch(() => {});
          if (!alreadyExistedAppt && (action.type === 'CREATE_APPOINTMENT' || action.type === 'APPOINTMENT_CREATE')) {
            const apptCustomer = payload.customerName || payload.customer_name || '';
            const apptDate = payload.appointmentDate || payload.appointment_date || '';
            const apptTime = payload.appointmentTime || payload.appointment_time || '';
            const apptNote = payload.note || payload.notes || '';
            const apptListId = await resolvePushListId(
              payload.contractId || payload.contract_id,
              apptCustomer,
              payload.listId || payload.list_id,
              payload.listName || payload.list_name
            );
            broadcastPushNotification({
              title: '📅 إشعار موعد جديد',
              body: `"${apptCustomer}" - بتاريخ ${apptDate}${apptTime ? ` الساعة ${apptTime}` : ''}${apptNote ? ` (${apptNote})` : ''}`,
              tag: `new_appt_${id}`,
              type: 'appointment',
              listId: apptListId,
            }).catch(() => {});
          }
          return true;
        }

        case 'DELETE_APPOINTMENT':
        case 'APPOINTMENT_DELETE': {
          const id = typeof payload === 'string' ? payload : payload?.id;
          if (!id) return true;
          fileDb.delete("appointments", id);
          await executePg(`INSERT INTO deleted_records (record_id, table_name) VALUES ($1, 'appointments') ON CONFLICT (record_id) DO NOTHING`, [id]).catch(() => {});
          await executePg(`DELETE FROM appointments WHERE id = $1`, [id]).catch(() => {});
          return true;
        }

        default:
          return true;
      }
    } catch (e) {
      console.warn('Process sync action error:', action?.type, e);
      return false;
    }
  }

  app.get("/api/deleted-records", async (req, res) => {
    try {
      if (isPgConfigured()) {
        const rows = await executePg("SELECT record_id, table_name, deleted_at FROM deleted_records ORDER BY deleted_at DESC LIMIT 5000").catch(() => []);
        return res.json(rows || []);
      }
      res.json([]);
    } catch (e: any) {
      res.json([]);
    }
  });

  // Helper to ensure all standalone customers in `customers` table have corresponding sales/contracts
  async function autoSyncCustomersAndSalesInPg() {
    // Disabled: automatic creation of sales from customers is strictly prevented.
    return;
  }

  let lastSyncAllMaintenanceAt = 0;

  // Comprehensive atomic full-sync endpoint for 100% perfect matching between Web & Android APK
  app.get("/api/sync/all", async (req, res) => {
    try {
      const pgOk = await probePgConnection();
      if (pgOk && isPgConfigured()) {
        const forceAudit = req.query.audit === 'true' || req.query.force_recalc === 'true';
        const nowMs = Date.now();
        if (forceAudit) {
          lastSyncAllMaintenanceAt = nowMs;
          await cleanupDuplicateEntities().catch(() => {});
          await syncCustomersTableInPg().catch(() => {});
          await syncContractBalancesInPgAndFileDb().catch(() => {});
        } else if (nowMs - lastSyncAllMaintenanceAt > 10 * 60 * 1000) {
          lastSyncAllMaintenanceAt = nowMs;
          scheduleBackgroundHousekeeping({ cleanupDupes: true, syncCustomers: true });
        }

        // Ensure rep-1 exists on boot without running 2 extra write queries on every sync poll
        await ensureRep1OnceInPg().catch(() => {});

        // Wave 1 (5 heavy core tables)
        let pgContractsFailed = false;
        let pgPaymentsFailed = false;
        const [
          contractsRows,
          customersRows,
          paymentsRows,
          inventoryRows,
          repsRows,
        ] = await Promise.all([
          executePgStrict(`
            WITH active_payments AS (
              SELECT p.contract_id,
                     ${pgNormName('p.customer_name')} AS norm_name,
                     ${pgPaymentAmtExpr('p')}::float AS amt,
                     p.payment_date
              FROM payments p
              WHERE ${pgActivePaymentsWhere('p')}
            ),
            by_contract AS (
              SELECT TRIM(contract_id) AS contract_id,
                     COUNT(*)::int AS cnt,
                     SUM(amt)::float AS total_amt,
                     MAX(payment_date) AS max_date
              FROM active_payments
              WHERE TRIM(COALESCE(contract_id, '')) != ''
              GROUP BY TRIM(contract_id)
            ),
            first_sale_by_name AS (
              SELECT DISTINCT ON (${pgNormName('s2.customer_name')})
                TRIM(s2.id) AS contract_id,
                ${pgNormName('s2.customer_name')} AS norm_name
              FROM sales s2
              WHERE ${pgActiveSalesWhere('s2')}
              ORDER BY ${pgNormName('s2.customer_name')}, s2.created_at ASC, s2.id ASC
            ),
            by_name AS (
              SELECT fs.contract_id,
                     COUNT(*)::int AS cnt,
                     SUM(ap.amt)::float AS total_amt,
                     MAX(ap.payment_date) AS max_date
              FROM active_payments ap
              JOIN first_sale_by_name fs ON fs.norm_name = ap.norm_name
              WHERE TRIM(COALESCE(ap.contract_id, '')) = '' AND ap.norm_name != ''
              GROUP BY fs.contract_id
            )
            SELECT
              c.*,
              COALESCE(bc.cnt, 0) + COALESCE(bn.cnt, 0) AS payment_count,
              COALESCE(bc.total_amt, 0) + COALESCE(bn.total_amt, 0) AS actual_total_paid,
              CASE
                WHEN bc.max_date IS NULL THEN bn.max_date
                WHEN bn.max_date IS NULL THEN bc.max_date
                WHEN bc.max_date >= bn.max_date THEN bc.max_date
                ELSE bn.max_date
              END AS actual_last_payment_date
            FROM sales c
            LEFT JOIN by_contract bc ON bc.contract_id = TRIM(c.id)
            LEFT JOIN by_name bn ON bn.contract_id = TRIM(c.id)
            WHERE ${pgActiveSalesWhere('c')}
            ORDER BY c.created_at ASC, c.id ASC
          `).catch((err) => {
            pgContractsFailed = true;
            console.warn('[Sync/All] contracts query failed:', err?.message || err);
            return [];
          }),
          executePg(`
            SELECT * FROM customers c
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = c.id AND (dr.table_name IN ('customers', 'unknown') OR dr.table_name IS NULL))
            ORDER BY c.name ASC
          `).catch(() => []),
          executePgStrict(`
            SELECT p.*
            FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
            ORDER BY p.payment_date DESC, p.created_at DESC, p.id DESC
          `).catch((err) => {
            pgPaymentsFailed = true;
            console.warn('[Sync/All] payments query failed:', err?.message || err);
            return [];
          }),
          executePg(`
            SELECT * FROM inventory_items
            WHERE (id LIKE 'item_%' OR (id NOT LIKE 'emp_%' AND id NOT LIKE 'pay_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'ft_%' AND id NOT LIKE 'emptx_%' AND id NOT LIKE 'conflict_%'))
              AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND (dr.table_name = 'inventory_items' OR dr.table_name = 'inventory' OR dr.table_name = 'unknown'))
            ORDER BY name ASC
          `).catch(() => []),
          executePg(`
            SELECT * FROM reps
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND dr.record_id != 'rep-1' AND (dr.table_name = 'reps'))
            ORDER BY name ASC
          `).catch(() => []),
        ]);

        if (pgContractsFailed || pgPaymentsFailed) {
          return res.status(503).json({
            success: false,
            error: "Temporary database error during sync, please retry",
            retryable: true,
          });
        }

        // Wave 2 (4 secondary tables)
        const [
          fundsRows,
          customerListsRows,
          employeesRows,
          fundTxRows,
        ] = await Promise.all([
          executePg(`
            SELECT * FROM cash_funds
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND (dr.table_name = 'cash_funds' OR dr.table_name = 'funds'))
              AND TRIM(name) != ''
              AND id NOT LIKE 'pay_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'emp_%' AND id NOT LIKE 'item_%' AND id NOT LIKE 'ft_%' AND id NOT LIKE 'emptx_%' AND id NOT LIKE 'conflict_%'
            ORDER BY COALESCE(order_index, 0) ASC, created_at ASC, id ASC
          `).catch(() => []),
          executePg(`
            SELECT * FROM customer_lists
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND (dr.table_name = 'customer_lists'))
              AND TRIM(name) != '' AND TRIM(name) != 'قائمة بدون اسم'
              AND id NOT LIKE 'pay_%' AND id NOT LIKE 'contract_%' AND id NOT LIKE 'emp_%' AND id NOT LIKE 'item_%' AND id NOT LIKE 'fundtx_%'
            ORDER BY COALESCE(order_index, 0) ASC, created_at ASC, id ASC
          `).catch(() => []),
          executePg(`
            SELECT * FROM employees
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND (dr.table_name = 'employees'))
            ORDER BY name ASC
          `).catch(() => []),
          executePg(`
            SELECT * FROM fund_transactions
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND (dr.table_name = 'fund_transactions'))
            ORDER BY created_at DESC
          `).catch(() => []),
        ]);

        // Wave 3 (4 remaining tables)
        const [
          employeeTxRows,
          conflictsRows,
          appointmentsRows,
          deletedRows,
        ] = await Promise.all([
          executePg(`
            SELECT * FROM employee_transactions
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = id AND (dr.table_name = 'employee_transactions'))
            ORDER BY created_at DESC
          `).catch(() => []),
          executePg(`
            SELECT * FROM payment_conflicts
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = payment_conflicts.id AND (dr.table_name = 'payment_conflicts' OR dr.table_name = 'unknown'))
            ORDER BY created_at DESC LIMIT 200
          `).catch(() => []),
          executePg(`
            SELECT * FROM appointments 
            WHERE NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = appointments.id AND (dr.table_name = 'appointments' OR dr.table_name = 'unknown'))
            ORDER BY created_at DESC
          `).catch(() => []),
          executePg(`SELECT record_id, table_name FROM deleted_records ORDER BY deleted_at DESC LIMIT 5000`).catch(() => []),
        ]);

        const contracts = (contractsRows || []).map(mapContractRow);
        const payments = (paymentsRows || []).map(mapPaymentRow);
        const inventory = (inventoryRows || []).map(mapInventoryRow);
        const reps = (repsRows || []).map(mapRepRow);
        const appointments = (appointmentsRows || []).map(mapAppointmentRow);
        if (!reps.some((r: any) => r.id === 'rep-1' || (r.name && r.name.includes('ضياء')))) {
          reps.unshift({
            id: 'rep-1',
            name: 'ضياء المحاسب',
            phone: '07801112233',
            code: '4444',
            role: 'admin',
            canEdit: true,
            canDelete: true,
            canMoveCustomer: true,
            canSell: true,
            allowedListIds: ['all'],
            avatarUrl: ''
          });
        }
        const funds = (fundsRows || []).map(mapFundRow).sort(compareEntitiesByOrderIndex);
        const customerLists = (customerListsRows || []).map(mapCustomerListRow).sort(compareEntitiesByOrderIndex);
        const employees = (employeesRows || []).map((r: any) => ({
          id: r.id,
          name: r.name,
          phone: r.phone || '',
          jobTitle: r.job_title || '',
          position: r.position || '',
          salary: Number(r.salary) || 0,
          debtBalance: Number(r.debt_balance) || 0,
          totalDebt: Number(r.total_debt) || 0,
          isRep: Boolean(r.is_rep),
          repId: r.rep_id || null,
          createdAt: r.created_at || new Date().toISOString(),
        }));
        const fundTransactions = (fundTxRows || []).map((r: any) => ({
          id: r.id,
          fundId: r.fund_id,
          targetFundId: r.target_fund_id || null,
          type: r.type,
          amount: Number(r.amount) || 0,
          note: r.note || '',
          repName: r.rep_name || '',
          createdAt: r.created_at || new Date().toISOString(),
        }));
        const employeeTransactions = (employeeTxRows || []).map((r: any) => ({
          id: r.id,
          employeeId: r.employee_id,
          fundId: r.fund_id || '',
          type: r.type,
          amount: Number(r.amount) || 0,
          notes: r.notes || '',
          repName: r.rep_name || '',
          createdAt: r.created_at || new Date().toISOString(),
        }));
        const paymentConflicts = (conflictsRows || []).map(mapConflictRow);
        const protectedEmpIds = new Set([
          'rep-1', 'rep-2', 'rep-emp-rep-1', 'rep-emp-rep-2',
          'rep-emp-rep_1786620296205_ae0e2', 'rep-emp-rep_1787351248238_bgr70',
          'rep-emp-rep_1787351289887_620kg', 'rep-emp-rep_1787351318939_bysbs',
          'rep-emp-rep_1787351361675_xp56x', 'rep-emp-rep_1787351151276_4k6lg'
        ]);
        const activeContractIds = new Set(contracts.map((c: any) => String(c.id)));
        const activePaymentIds = new Set(payments.map((p: any) => String(p.id)));
        const activeItemIds = new Set(inventory.map((i: any) => String(i.id)));
        const activeRepIds = new Set(reps.map((r: any) => String(r.id)));
        const activeFundIds = new Set(funds.map((f: any) => String(f.id)));
        const activeListIds = new Set(customerLists.map((l: any) => String(l.id)));
        const activeEmpIds = new Set(employees.map((e: any) => String(e.id)));

        const deletedRecordIds = (deletedRows || [])
          .map((r: any) => r.record_id)
          .filter((id: string) => 
            !protectedEmpIds.has(String(id)) &&
            !activeContractIds.has(String(id)) &&
            !activePaymentIds.has(String(id)) &&
            !activeItemIds.has(String(id)) &&
            !activeRepIds.has(String(id)) &&
            !activeFundIds.has(String(id)) &&
            !activeListIds.has(String(id)) &&
            !activeEmpIds.has(String(id))
          );

        const hasFileDbContracts = (fileDb.get("contracts") || []).length > 0;
        const hasFileDbPayments = (fileDb.get("payments") || []).length > 0;
        if (contracts.length > 0 || payments.length > 0 || (!hasFileDbContracts && !hasFileDbPayments)) {
          return res.json({
            success: true,
            syncVersion: globalSyncVersion,
            serverTimestamp: new Date().toISOString(),
            contracts,
            customers: customersRows || [],
            payments,
            inventory,
            reps,
            funds,
            customerLists,
            employees,
            fundTransactions,
            employeeTransactions,
            paymentConflicts,
            appointments,
            deletedRecordIds,
          });
        }
        console.warn("[Sync/All] PostgreSQL returned 0 contracts & 0 payments while FileDB has data; serving FileDB fallback.");
      }

      if (!isPgConfigured() && !res.locals?.upstreamAttempted && !isUpstreamInCooldown()) {
        await syncFromUpstreamServer(false).catch(() => {});
      }

      // Fallback
      const fallbackLists = (fileDb.get("customer_lists") || []).map(mapCustomerListRow).sort(compareEntitiesByOrderIndex);
      const fallbackContracts = assignListOrderedRecordNumbers(fileDb.get("contracts") || [], fallbackLists);
      res.json({
        success: true,
        syncVersion: globalSyncVersion,
        serverTimestamp: new Date().toISOString(),
        contracts: fallbackContracts,
        customers: fileDb.get("customers") || [],
        payments: fileDb.get("payments") || [],
        inventory: fileDb.get("inventory_items") || fileDb.get("inventory") || [],
        reps: preserveRealRepCodes(fileDb.get("reps") || []),
        funds: (fileDb.get("cash_funds") || fileDb.get("funds") || []).map(mapFundRow).sort(compareEntitiesByOrderIndex),
        customerLists: fallbackLists,
        employees: fileDb.get("employees") || [],
        fundTransactions: fileDb.get("fund_transactions") || [],
        employeeTransactions: fileDb.get("employee_transactions") || [],
        paymentConflicts: fileDb.get("payment_conflicts") || [],
        appointments: fileDb.get("appointments") || [],
        deletedRecordIds: [],
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/sync/batch", async (req, res) => {
    try {
      const actions = Array.isArray(req.body?.actions) ? req.body.actions : (Array.isArray(req.body) ? req.body : []);
      if (actions.length === 0) {
        return res.json({ success: true, processedIds: [], totalCount: 0 });
      }

      // 1. Bulk lookup all deleted records in a single query
      const candidateIds = actions.map((a: any) => a?.payload?.id || (typeof a?.payload === 'string' ? a.payload : null)).filter(Boolean);
      let deletedSet = new Set<string>();
      if (candidateIds.length > 0) {
        const deletedRows = await executePg(
          `SELECT record_id FROM deleted_records WHERE record_id = ANY($1)`,
          [candidateIds]
        ).catch(() => []);
        if (Array.isArray(deletedRows)) {
          deletedSet = new Set(deletedRows.map((r: any) => r.record_id));
        }
      }

      const processedIds: string[] = [];
      const affectedContractIds = new Set<string>();
      const batchTouchedFundIds = new Set<string>();
      const pendingBatchContractNotifications: any[] = [];

      // Partition actions into Payments, Contracts, Deletes, and Others for maximum batch speed
      const paymentActions: any[] = [];
      const contractActions: any[] = [];
      const otherActions: any[] = [];

      for (const act of actions) {
        const targetId = act?.payload?.id || (typeof act?.payload === 'string' ? act?.payload : null);
        const isDelete = act?.type?.startsWith('DELETE_');

        // If previously deleted entity (and NOT a new creation/payment), mark as processed and skip
        const isPaymentCreate = act?.type === 'CREATE_PAYMENT' || act?.type === 'RECORD_PAYMENT' || act?.type === 'ADD_PAYMENT';
        if (!isDelete && !isPaymentCreate && targetId && deletedSet.has(targetId)) {
          if (act?.id) processedIds.push(act.id);
          continue;
        }

        if (isPaymentCreate) {
          // If payment was previously erroneously recorded in deletedSet, unblock it
          if (targetId && deletedSet.has(targetId)) {
            deletedSet.delete(targetId);
          }
          paymentActions.push(act);
        } else if (act?.type === 'CREATE_CONTRACT' || act?.type === 'ADD_SALE') {
          contractActions.push(act);
        } else {
          otherActions.push(act);
        }
      }

      // 2. High-Performance Bulk Upsert for Contracts FIRST so newly created offline contracts exist before their payments are inserted
      if (contractActions.length > 0) {
        const batchRecNums = await allocateBatchRecordNumbers(
          contractActions
            .map((act) => act?.payload)
            .filter((c: any) => c && c.id)
            .map((c: any) => ({ id: String(c.id), preferred: c.recordNumber ?? c.record_number }))
        );
        const contractFileBatch: any[] = [];
        const contractRows = contractActions.map((act) => {
          const c = act.payload || {};
          if (c.id && (String(c.id).startsWith('pay_') || String(c.id).startsWith('ft_') || String(c.id).startsWith('emptx_') || String(c.id).startsWith('conflict_'))) {
            return null;
          }
          const totalPrice = Number(c.totalPrice ?? c.total_price) || 0;
          const adv = Number(c.advancePayment ?? c.advance_payment) || 0;
          const paid = Number(c.totalPaid ?? c.total_paid) || 0;
          const rem = Math.max(0, totalPrice - adv - paid);
          const daily = Number(c.dailyInstallment ?? c.daily_installment) || 0;
          const stat = rem <= 0 ? 'completed' : (c.status || 'active');
          const recNum = batchRecNums.get(String(c.id)) || (Number(c.recordNumber ?? c.record_number) || 1);

          if (c.id) affectedContractIds.add(c.id);

          contractFileBatch.push({
            ...c,
            recordNumber: recNum,
            totalPrice,
            advancePayment: adv,
            totalPaid: paid,
            remainingBalance: rem,
            dailyInstallment: daily,
            status: stat,
          });

          return {
            id: String(c.id),
            record_number: recNum,
            customer_name: String(c.customerName ?? c.customer_name ?? ''),
            customer_phone: String(c.customerPhone ?? c.customer_phone ?? ''),
            customer_address: c.customerAddress ?? c.customer_address ?? null,
            item_id: c.itemId ?? c.item_id ?? null,
            item_name: String(c.itemName ?? c.item_name ?? ''),
            item_quantity: Number(c.itemQuantity ?? c.item_quantity) || 1,
            purchase_price: Number(c.purchasePrice ?? c.purchase_price) || 0,
            list_id: c.listId ?? c.list_id ?? null,
            list_name: c.listName ?? c.list_name ?? null,
            total_price: totalPrice,
            advance_payment: adv,
            remaining_balance: rem,
            daily_installment: daily,
            start_date: String(c.startDate ?? c.start_date ?? new Date().toISOString().split('T')[0]),
            notes: c.notes ?? null,
            status: stat,
            last_payment_date: c.lastPaymentDate ?? c.last_payment_date ?? null,
            total_paid: paid,
            rep_name: c.repName ?? c.rep_name ?? null,
            created_at: String(c.createdAt ?? c.created_at ?? new Date().toISOString()),
            completed_at: c.completedAt ?? c.completed_at ?? null,
            updated_at: c.updatedAt ?? c.updated_at ?? new Date().toISOString(),
            is_edited: Boolean(c.isEdited ?? c.is_edited),
          };
        }).filter((r): r is NonNullable<typeof r> => Boolean(r && r.id));

        if (contractFileBatch.length > 0) {
          try {
            fileDb.upsertMany("contracts", contractFileBatch);
          } catch {}
        }

        const uniqueContractRowsMap = new Map<string, any>();
        for (const row of contractRows) {
          if (row && row.id) {
            uniqueContractRowsMap.set(row.id, row);
          }
        }
        const dedupedContractRows = Array.from(uniqueContractRowsMap.values());

        if (dedupedContractRows.length > 0) {
          let existingContractSet = new Set<string>(
            (fileDb.get<any>("contracts") || []).map((x: any) => String(x?.id || ''))
          );
          if (isPgConfigured()) {
            const cIds = dedupedContractRows.map((r) => r.id);
            const exRows = await executePg(`SELECT id FROM sales WHERE id = ANY($1)`, [cIds]).catch(() => []);
            if (Array.isArray(exRows)) {
              existingContractSet = new Set(exRows.map((x: any) => String(x.id)));
            }
          }
          const newlyInsertedContracts = dedupedContractRows.filter((r) => !existingContractSet.has(r.id));

          try {
            if (isPgConfigured()) {
              await executePgStrict(`
                INSERT INTO sales (
                  id, record_number, customer_name, customer_phone, customer_address,
                  item_id, item_name, item_quantity, purchase_price,
                  list_id, list_name, total_price, advance_payment,
                  remaining_balance, daily_installment, start_date, notes,
                  status, last_payment_date, total_paid, rep_name,
                  created_at, completed_at, updated_at, is_edited
                )
                SELECT
                  x.id, x.record_number, x.customer_name, x.customer_phone, x.customer_address,
                  x.item_id, x.item_name, COALESCE(x.item_quantity, 1), COALESCE(x.purchase_price, 0),
                  x.list_id, x.list_name, COALESCE(x.total_price, 0), COALESCE(x.advance_payment, 0),
                  COALESCE(x.remaining_balance, 0), COALESCE(x.daily_installment, 0), COALESCE(x.start_date, NOW()::date::text), x.notes,
                  COALESCE(x.status, 'active'), x.last_payment_date, COALESCE(x.total_paid, 0), x.rep_name,
                  COALESCE(x.created_at, NOW()::text), x.completed_at, x.updated_at, COALESCE(x.is_edited, false)
                FROM jsonb_to_recordset($1::jsonb) AS x(
                  id text, record_number integer, customer_name text, customer_phone text, customer_address text,
                  item_id text, item_name text, item_quantity integer, purchase_price double precision,
                  list_id text, list_name text, total_price double precision, advance_payment double precision,
                  remaining_balance double precision, daily_installment double precision, start_date text, notes text,
                  status text, last_payment_date text, total_paid double precision, rep_name text,
                  created_at text, completed_at text, updated_at text, is_edited boolean
                )
                ON CONFLICT (id) DO UPDATE SET
                  record_number = COALESCE(NULLIF(sales.record_number, 0), EXCLUDED.record_number),
                  customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), sales.customer_name),
                  customer_phone = COALESCE(NULLIF(EXCLUDED.customer_phone, ''), sales.customer_phone),
                  customer_address = COALESCE(EXCLUDED.customer_address, sales.customer_address),
                  item_id = COALESCE(EXCLUDED.item_id, sales.item_id),
                  item_name = COALESCE(NULLIF(EXCLUDED.item_name, ''), sales.item_name),
                  item_quantity = CASE WHEN EXCLUDED.item_quantity > 0 THEN EXCLUDED.item_quantity ELSE sales.item_quantity END,
                  purchase_price = CASE WHEN EXCLUDED.purchase_price > 0 THEN EXCLUDED.purchase_price ELSE sales.purchase_price END,
                  list_id = COALESCE(EXCLUDED.list_id, sales.list_id),
                  list_name = COALESCE(EXCLUDED.list_name, sales.list_name),
                  total_price = CASE WHEN EXCLUDED.total_price > 0 THEN EXCLUDED.total_price ELSE sales.total_price END,
                  advance_payment = CASE WHEN EXCLUDED.advance_payment > 0 THEN EXCLUDED.advance_payment ELSE sales.advance_payment END,
                  remaining_balance = EXCLUDED.remaining_balance,
                  daily_installment = CASE WHEN EXCLUDED.daily_installment > 0 THEN EXCLUDED.daily_installment ELSE sales.daily_installment END,
                  start_date = COALESCE(NULLIF(EXCLUDED.start_date, ''), sales.start_date),
                  notes = COALESCE(EXCLUDED.notes, sales.notes),
                  status = EXCLUDED.status,
                  last_payment_date = COALESCE(EXCLUDED.last_payment_date, sales.last_payment_date),
                  total_paid = EXCLUDED.total_paid,
                  rep_name = COALESCE(NULLIF(EXCLUDED.rep_name, ''), sales.rep_name),
                  completed_at = CASE WHEN EXCLUDED.status = 'completed' THEN COALESCE(NULLIF(sales.completed_at, ''), NULLIF(EXCLUDED.completed_at, '')) ELSE NULL END,
                  updated_at = EXCLUDED.updated_at,
                  is_edited = EXCLUDED.is_edited
              `, [JSON.stringify(dedupedContractRows)]);
              await executePg(
                `DELETE FROM deleted_records WHERE record_id = ANY($1)`,
                [dedupedContractRows.map((r) => r.id)]
              ).catch(() => {});
            }

            if (newlyInsertedContracts.length > 0) {
              for (const row of newlyInsertedContracts.slice(0, 15)) {
                pendingBatchContractNotifications.push(row);
              }
            }

            for (const act of contractActions) {
              if (act?.id) processedIds.push(act.id);
            }
          } catch (bulkContractErr) {
            console.warn('[Batch Sync] Bulk contract upsert error, running per-item fallback:', bulkContractErr);
            for (const act of contractActions) {
              try {
                const ok = await processSingleSyncAction(act, true);
                if (ok && act?.id) processedIds.push(act.id);
              } catch (e) {}
            }
          }
        }
      }

      // 3. High-Performance Bulk Upsert for Payments (jsonb_to_recordset in 1 single SQL statement)
      if (paymentActions.length > 0) {
        const cachedLists = fileDb.get<any>("customer_lists") || [];
        const cachedFunds = fileDb.get<any>("cash_funds") || fileDb.get<any>("funds") || [];
        const cachedContracts = fileDb.get<any>("contracts") || [];
        const validFundIds = new Set<string>(cachedFunds.map((f: any) => String(f?.id || '')).filter(Boolean));
        const listFundById = new Map<string, string>();
        const listFundByNorm = new Map<string, string>();
        for (const l of cachedLists) {
          const lf = l?.fundId || l?.fund_id;
          if (lf && l?.id) listFundById.set(String(l.id), String(lf));
          if (lf && l?.name) listFundByNorm.set(normalizeEntityName(l.name), String(lf));
        }
        const contractListById = new Map<string, string>();
        const contractListByNormName = new Map<string, string>();
        for (const c of cachedContracts) {
          const lId = c?.listId || c?.list_id;
          const lName = c?.listName || c?.list_name;
          const resolvedFromList = (lId && listFundById.get(String(lId))) || (lName && listFundByNorm.get(normalizeEntityName(lName))) || '';
          if (resolvedFromList && c?.id) contractListById.set(String(c.id), resolvedFromList);
          if (resolvedFromList && c?.customerName) contractListByNormName.set(normalizeEntityName(c.customerName), resolvedFromList);
        }
        const defaultFundId = cachedFunds.length > 0 ? String(cachedFunds[0].id) : null;

        const missingContractIds = new Set<string>();
        const paymentFileBatch: any[] = [];
        const paymentRows = paymentActions.map((act) => {
          const p = act.payload || {};
          const amt = Number(p.amount ?? p.amountPaid ?? p.amount_paid) || 0;
          if (!p.id || amt <= 0) return null;
          const cId = p.contractId ?? p.contract_id ?? '';
          const cName = p.customerName ?? p.customer_name ?? '';
          const pDate = p.paymentDate ?? p.payment_date ?? new Date().toISOString().split('T')[0];
          const pNote = p.note ?? p.notes ?? '';
          const rName = p.repName ?? p.rep_name ?? '';
          const rawFId = p.fundId ?? p.fund_id ?? null;
          let resolvedFId: string | null = null;
          if (rawFId && validFundIds.has(String(rawFId))) {
            resolvedFId = String(rawFId);
          } else if (rawFId && listFundById.has(String(rawFId))) {
            resolvedFId = listFundById.get(String(rawFId))!;
          } else if (cId && contractListById.has(String(cId))) {
            resolvedFId = contractListById.get(String(cId))!;
          } else if (cName && contractListByNormName.has(normalizeEntityName(cName))) {
            resolvedFId = contractListByNormName.get(normalizeEntityName(cName))!;
          } else if (cId) {
            missingContractIds.add(String(cId));
          }
          const cAt = p.createdAt ?? p.created_at ?? new Date().toISOString();
          const isEd = Boolean(p.isEdited ?? p.is_edited);
          const pLat = p.latitude != null && Number(p.latitude) !== 0 && !isNaN(Number(p.latitude)) ? Number(p.latitude) : null;
          const pLng = p.longitude != null && Number(p.longitude) !== 0 && !isNaN(Number(p.longitude)) ? Number(p.longitude) : null;

          if (cId) affectedContractIds.add(cId);

          paymentFileBatch.push({
            id: p.id,
            contractId: cId,
            customerName: cName,
            amount: amt,
            amountPaid: amt,
            paymentDate: pDate,
            note: pNote,
            repName: rName,
            fundId: resolvedFId || rawFId || defaultFundId,
            ...(pLat != null && pLng != null ? { latitude: pLat, longitude: pLng } : {}),
            createdAt: cAt,
            isEdited: isEd,
          });

          return {
            id: String(p.id),
            contract_id: String(cId),
            customer_name: String(cName),
            amount: amt,
            amount_paid: amt,
            payment_date: String(pDate),
            note: String(pNote),
            rep_name: String(rName),
            fund_id: resolvedFId || (rawFId ? String(rawFId) : null),
            latitude: pLat,
            longitude: pLng,
            created_at: String(cAt),
            is_edited: isEd,
          };
        }).filter((r): r is NonNullable<typeof r> => Boolean(r && r.id));

        // Batch resolve any missing contract -> fund_id in a single PG query
        if (missingContractIds.size > 0 && isPgConfigured()) {
          const pgResolved = await executePg(
            `SELECT s.id, cl.fund_id
             FROM sales s
             JOIN customer_lists cl ON (s.list_id = cl.id OR LOWER(TRIM(s.list_name)) = LOWER(TRIM(cl.name)))
             WHERE s.id = ANY($1) AND cl.fund_id IS NOT NULL AND cl.fund_id != ''`,
            [Array.from(missingContractIds)]
          ).catch(() => []);
          const pgFundMap = new Map<string, string>();
          if (Array.isArray(pgResolved)) {
            for (const row of pgResolved) {
              if (row?.id && row?.fund_id) pgFundMap.set(String(row.id), String(row.fund_id));
            }
          }
          for (const row of paymentRows) {
            if (!row.fund_id && row.contract_id && pgFundMap.has(row.contract_id)) {
              row.fund_id = pgFundMap.get(row.contract_id)!;
            }
            if (!row.fund_id && defaultFundId) {
              row.fund_id = defaultFundId;
            }
          }
          for (const fRow of paymentFileBatch) {
            if ((!fRow.fundId || !validFundIds.has(String(fRow.fundId))) && fRow.contractId && pgFundMap.has(String(fRow.contractId))) {
              fRow.fundId = pgFundMap.get(String(fRow.contractId))!;
            } else if (!fRow.fundId && defaultFundId) {
              fRow.fundId = defaultFundId;
            }
          }
        } else {
          for (const row of paymentRows) {
            if (!row.fund_id && defaultFundId) row.fund_id = defaultFundId;
          }
        }

        if (paymentFileBatch.length > 0) {
          try {
            fileDb.upsertMany("payments", paymentFileBatch);
          } catch {}
        }

        const uniquePaymentRowsMap = new Map<string, any>();
        for (const row of paymentRows) {
          if (row && row.id) {
            uniquePaymentRowsMap.set(row.id, row);
          }
        }
        const dedupedPaymentRows = Array.from(uniquePaymentRowsMap.values());

        if (dedupedPaymentRows.length === 0) {
          console.warn('[Batch Sync] Skipping invalid zero-amount/missing-id payment actions:', paymentActions.length);
          for (const act of paymentActions) {
            if (act?.id) processedIds.push(act.id);
          }
        } else if (dedupedPaymentRows.length > 0) {
          try {
            if (isPgConfigured()) {
              const hasPaymentCoords = dedupedPaymentRows.some((r) => r.latitude != null && r.longitude != null);
              if (hasPaymentCoords) {
                await ensureLocationSchemaInPg();
              }
              await executePgStrict(`
                INSERT INTO payments (
                  id, contract_id, customer_name, amount, amount_paid,
                  payment_date, note, rep_name, fund_id, created_at, is_edited, latitude, longitude
                )
                SELECT
                  x.id,
                  x.contract_id,
                  x.customer_name,
                  COALESCE(x.amount, 0),
                  COALESCE(x.amount_paid, x.amount, 0),
                  x.payment_date,
                  x.note,
                  x.rep_name,
                  x.fund_id,
                  COALESCE(x.created_at, NOW()::text),
                  COALESCE(x.is_edited, false),
                  x.latitude,
                  x.longitude
                FROM jsonb_to_recordset($1::jsonb) AS x(
                  id text,
                  contract_id text,
                  customer_name text,
                  amount double precision,
                  amount_paid double precision,
                  payment_date text,
                  note text,
                  rep_name text,
                  fund_id text,
                  created_at text,
                  is_edited boolean,
                  latitude double precision,
                  longitude double precision
                )
                ON CONFLICT (id) DO UPDATE SET
                  contract_id = COALESCE(NULLIF(EXCLUDED.contract_id, ''), payments.contract_id),
                  customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), payments.customer_name),
                  amount = EXCLUDED.amount,
                  amount_paid = EXCLUDED.amount_paid,
                  payment_date = COALESCE(NULLIF(EXCLUDED.payment_date, ''), payments.payment_date),
                  note = COALESCE(EXCLUDED.note, payments.note),
                  rep_name = COALESCE(NULLIF(EXCLUDED.rep_name, ''), payments.rep_name),
                  fund_id = COALESCE(EXCLUDED.fund_id, payments.fund_id),
                  is_edited = EXCLUDED.is_edited,
                  latitude = COALESCE(EXCLUDED.latitude, payments.latitude),
                  longitude = COALESCE(EXCLUDED.longitude, payments.longitude)
              `, [JSON.stringify(dedupedPaymentRows)]);

              // Clear any mistaken tombstones on re-uploaded payments + propagate any missing contract GPS in parallel
              const gpsUpdates = dedupedPaymentRows.filter((r) => r.contract_id && r.latitude != null && r.longitude != null);
              const gpsPromise = gpsUpdates.length > 0
                ? executePg(`
                    WITH coords AS (
                      SELECT DISTINCT ON (x.contract_id) x.contract_id, x.latitude, x.longitude
                      FROM jsonb_to_recordset($1::jsonb) AS x(contract_id text, latitude double precision, longitude double precision)
                    )
                    UPDATE sales s
                    SET latitude = coords.latitude,
                        longitude = coords.longitude,
                        location_updated_at = NOW()::text,
                        location_cleared_at = NULL
                    FROM coords
                    WHERE s.id = coords.contract_id AND (s.latitude IS NULL OR s.latitude = 0)
                  `, [JSON.stringify(gpsUpdates)]).catch(() => {})
                : Promise.resolve();

              await Promise.all([
                executePg(
                  `DELETE FROM deleted_records WHERE record_id = ANY($1)`,
                  [dedupedPaymentRows.map((r) => r.id)]
                ).catch(() => {}),
                gpsPromise,
              ]);
            }

            // Bulk upsert corresponding fund_transactions in 1 single SQL query + 1 fileDb batch
            const touchedFundIds = new Set<string>();
            const fundTxRows: any[] = [];
            const fundTxFileRows: any[] = [];
            for (const row of dedupedPaymentRows) {
              const targetFundId = row.fund_id || defaultFundId;
              if (row.amount > 0 && targetFundId) {
                touchedFundIds.add(targetFundId);
                const ftId = `ft_pay_${row.id}`;
                const note = `تسديد قسط زبون: ${row.customer_name || ''}`;
                let createdIso = new Date().toISOString();
                try {
                  if (row.payment_date) {
                    const parsed = new Date(row.payment_date);
                    if (!isNaN(parsed.getTime())) createdIso = parsed.toISOString();
                  }
                } catch {}
                fundTxRows.push({
                  id: ftId,
                  fund_id: targetFundId,
                  amount: row.amount,
                  note,
                  rep_name: row.rep_name || '',
                  created_at: createdIso,
                });
                fundTxFileRows.push({
                  id: ftId,
                  fundId: targetFundId,
                  type: 'installment',
                  amount: row.amount,
                  note,
                  repName: row.rep_name || '',
                  createdAt: createdIso,
                });
              }
            }

            if (fundTxRows.length > 0) {
              await executePg(`
                INSERT INTO fund_transactions (id, fund_id, type, amount, note, rep_name, created_at)
                SELECT x.id, x.fund_id, 'installment', x.amount, x.note, x.rep_name, x.created_at
                FROM jsonb_to_recordset($1::jsonb) AS x(
                  id text, fund_id text, amount double precision, note text, rep_name text, created_at text
                )
                ON CONFLICT (id) DO UPDATE SET
                  amount = EXCLUDED.amount,
                  fund_id = EXCLUDED.fund_id,
                  note = EXCLUDED.note,
                  rep_name = EXCLUDED.rep_name,
                  created_at = EXCLUDED.created_at
              `, [JSON.stringify(fundTxRows)]).catch(() => {});
              try {
                fileDb.upsertMany("fund_transactions", fundTxFileRows);
              } catch {}
              // Defer fund balance recomputation to run concurrently with final contract balance step
              touchedFundIds.forEach((fId) => batchTouchedFundIds.add(fId));
            }

            for (const act of paymentActions) {
              if (act?.id) processedIds.push(act.id);
            }
          } catch (bulkPayErr) {
            console.warn('[Batch Sync] Bulk payment upsert error, running per-item fallback:', bulkPayErr);
            for (const act of paymentActions) {
              try {
                const ok = await processSingleSyncAction(act, true);
                if (ok && act?.id) processedIds.push(act.id);
              } catch (e) {}
            }
          }
        }
      }

      // 4. Process remaining actions concurrently in conflict-free batches (preserving order per target entity ID)
      if (otherActions.length > 0) {
        const OTHER_CHUNK = 6;
        let idx = 0;
        while (idx < otherActions.length) {
          const batchSlice: any[] = [];
          const seenTargets = new Set<string>();
          while (idx < otherActions.length && batchSlice.length < OTHER_CHUNK) {
            const act = otherActions[idx];
            const targetKey = String(act?.payload?.id || act?.payload?.contractId || (typeof act?.payload === 'string' ? act.payload : act?.id || idx));
            if (seenTargets.has(targetKey)) break;
            seenTargets.add(targetKey);
            batchSlice.push(act);
            idx++;
          }
          await Promise.all(
            batchSlice.map(async (act) => {
              try {
                if (act?.type === 'DELETE_PAYMENT') {
                  const pContractId = act.payload?.contractId || act.payload?.contract_id;
                  if (pContractId) affectedContractIds.add(pContractId);
                }
                const ok = await processSingleSyncAction(act, true);
                if (ok && act?.id) {
                  processedIds.push(act.id);
                }
                if (act?.type === 'UPDATE_PAYMENT' || act?.type === 'DELETE_PAYMENT') {
                  const fId = act.payload?.fundId || act.payload?.fund_id;
                  if (fId) batchTouchedFundIds.add(String(fId));
                }
              } catch (actErr) {
                console.warn('[Batch Sync] Other action error:', act?.id, actErr);
              }
            })
          );
        }
      }

      // 5. Run targeted contract balance update & fund balance recalculation concurrently
      const postTasks: Promise<any>[] = [];
      if (affectedContractIds.size > 0) {
        const cIds = Array.from(affectedContractIds).filter(Boolean);
        postTasks.push(updateSpecificContractBalancesOnly(cIds).catch(() => {}));
      }
      if (batchTouchedFundIds.size > 0) {
        postTasks.push(recalculateFundBalancesForIds(Array.from(batchTouchedFundIds)).catch(() => {}));
      }
      if (postTasks.length > 0) {
        await Promise.all(postTasks);
      }

      const needsCustomerSync =
        affectedContractIds.size > 0 ||
        otherActions.some((a: any) => String(a?.type || '').includes('CONTRACT') || String(a?.type || '').includes('CUSTOMER'));
      const needsResequence =
        contractActions.length > 0 ||
        otherActions.some((a: any) => {
          const t = String(a?.type || '');
          return t.includes('CONTRACT') || t.includes('CUSTOMER_LIST');
        });
      if (needsCustomerSync || needsResequence) {
        scheduleBackgroundHousekeeping({ syncCustomers: needsCustomerSync, resequence: needsResequence });
      }

      bumpSyncVersion();
      res.json({ success: true, processedIds, totalCount: actions.length });

      if (pendingBatchContractNotifications.length > 0) {
        void Promise.all(
          pendingBatchContractNotifications.map(async (row) => {
            const cListId = await resolvePushListId(row.id, row.customer_name, row.list_id, row.list_name);
            const priceFmt = Number(row.total_price || 0).toLocaleString('en-US');
            const instFmt = Number(row.daily_installment || 0).toLocaleString('en-US');
            return broadcastPushNotification({
              title: '🛍️ إشعار مبيع جديد',
              body: `"${row.customer_name || 'زبون'}" - القسط: ${instFmt} د.ع - بقيمة (${priceFmt} د.ع) - ${row.item_name || 'مادة'} (${row.rep_name || 'المندوب'})`,
              tag: `sale_${row.id}`,
              type: 'sale',
              listId: cListId,
            }).catch(() => {});
          })
        ).catch(() => {});
      }
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Reconcile and audit all client local datasets against PostgreSQL to ensure 0 missing records (Optimized Bulk)
  app.post("/api/sync/reconcile", async (req, res) => {
    try {
      const payload = req.body || {};
      let totalInserted = 0;
      const affectedContractIds = new Set<string>();

      // 0. Process any deleted IDs in bulk with strict safety guard
      if (Array.isArray(payload.deletedIds) && payload.deletedIds.length > 0) {
        const rawDelIds = payload.deletedIds.filter(Boolean);
        if (rawDelIds.length > 0) {
          const protectedEmpIds = new Set([
            'rep-1', 'rep-2', 'rep-emp-rep-1', 'rep-emp-rep-2',
            'rep-emp-rep_1786620296205_ae0e2', 'rep-emp-rep_1787351248238_bgr70',
            'rep-emp-rep_1787351289887_620kg', 'rep-emp-rep_1787351318939_bysbs',
            'rep-emp-rep_1787351361675_xp56x', 'rep-emp-rep_1787351151276_4k6lg'
          ]);

          const delIds = rawDelIds.filter((id: string) => !protectedEmpIds.has(String(id)));

          if (delIds.length > 0) {
            const contractDelIds = delIds.filter((id: string) => String(id).startsWith('contract_') || String(id).startsWith('sale_'));
            const paymentDelIds = delIds.filter((id: string) => String(id).startsWith('pay_') || String(id).startsWith('payment_'));
            const apptDelIds = delIds.filter((id: string) => String(id).startsWith('appt_') || String(id).startsWith('appointment_'));
            const itemDelIds = delIds.filter((id: string) => String(id).startsWith('item_') || String(id).startsWith('inv_'));
            const fundDelIds = delIds.filter((id: string) => String(id).startsWith('fund_'));
            const listDelIds = delIds.filter((id: string) => String(id).startsWith('list_'));
            const empDelIds = delIds.filter((id: string) => String(id).startsWith('emp_') && !protectedEmpIds.has(String(id)));

            if (contractDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'sales' ON CONFLICT (record_id) DO NOTHING`, [contractDelIds]).catch(() => {});
              if (isPgConfigured()) {
                await executePg(`DELETE FROM sales WHERE id = ANY($1)`, [contractDelIds]).catch(() => {});
              }
              for (const dId of contractDelIds) {
                fileDb.delete("contracts", dId);
              }
            }

            if (paymentDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'payments' ON CONFLICT (record_id) DO NOTHING`, [paymentDelIds]).catch(() => {});
              if (isPgConfigured()) {
                await executePg(`DELETE FROM payments WHERE id = ANY($1)`, [paymentDelIds]).catch(() => {});
                await executePg(`DELETE FROM fund_transactions WHERE id = ANY(SELECT 'ft_pay_' || unnest($1::text[]))`, [paymentDelIds]).catch(() => {});
              }
              for (const dId of paymentDelIds) {
                fileDb.delete("payments", dId);
                fileDb.delete("fund_transactions", `ft_pay_${dId}`);
              }
            }

            if (apptDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'appointments' ON CONFLICT (record_id) DO NOTHING`, [apptDelIds]).catch(() => {});
              if (isPgConfigured()) {
                await executePg(`DELETE FROM appointments WHERE id = ANY($1)`, [apptDelIds]).catch(() => {});
              }
              for (const dId of apptDelIds) {
                fileDb.delete("appointments", dId);
              }
            }

            if (itemDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'inventory' ON CONFLICT (record_id) DO NOTHING`, [itemDelIds]).catch(() => {});
              await executePg(`DELETE FROM inventory_items WHERE id = ANY($1)`, [itemDelIds]).catch(() => {});
              for (const dId of itemDelIds) fileDb.delete("inventory_items", dId);
            }
            if (fundDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'cash_funds' ON CONFLICT (record_id) DO NOTHING`, [fundDelIds]).catch(() => {});
              await executePg(`DELETE FROM cash_funds WHERE id = ANY($1)`, [fundDelIds]).catch(() => {});
              for (const dId of fundDelIds) {
                fileDb.delete("cash_funds", dId);
                fileDb.delete("funds", dId);
              }
            }
            if (listDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'customer_lists' ON CONFLICT (record_id) DO NOTHING`, [listDelIds]).catch(() => {});
              await executePg(`DELETE FROM customer_lists WHERE id = ANY($1)`, [listDelIds]).catch(() => {});
              for (const dId of listDelIds) fileDb.delete("customer_lists", dId);
            }
            if (empDelIds.length > 0) {
              await executePg(`INSERT INTO deleted_records (record_id, table_name) SELECT unnest($1::text[]), 'employees' ON CONFLICT (record_id) DO NOTHING`, [empDelIds]).catch(() => {});
              await executePg(`DELETE FROM employees WHERE id = ANY($1)`, [empDelIds]).catch(() => {});
              for (const dId of empDelIds) fileDb.delete("employees", dId);
            }

            await recalculateAllFundBalancesInPg().catch(() => {});
          }
        }
      }

      // Helper to process arrays in parallel chunks
      const processBulk = async (items: any[], type: string) => {
        if (!Array.isArray(items) || items.length === 0) return;
        const CHUNK = 20;
        for (let i = 0; i < items.length; i += CHUNK) {
          const slice = items.slice(i, i + CHUNK);
          await Promise.all(
            slice.map(async (item) => {
              if (!item?.id) return;
              const ok = await processSingleSyncAction({ type, payload: item }, true);
              if (ok) {
                const relatedContractId = item?.contractId || item?.contract_id || (type.includes('CONTRACT') ? item?.id : null);
                if (relatedContractId) affectedContractIds.add(relatedContractId);
                totalInserted++;
              }
            })
          );
        }
      };

      const incomingContracts = Array.isArray(payload.contracts) ? payload.contracts : [];
      const existingServerContracts = fileDb.get<any>("contracts") || [];
      const isIncomingDemoOnly =
        incomingContracts.length <= 2 &&
        incomingContracts.every((c: any) => c?.id === "contract-1" || c?.id === "contract-2");
      if (!(isIncomingDemoOnly && existingServerContracts.length > 2)) {
        await processBulk(incomingContracts, 'CREATE_CONTRACT');
      }
      await processBulk(payload.payments, 'CREATE_PAYMENT');
      await processBulk(payload.inventory, 'CREATE_INVENTORY');
      await processBulk(payload.reps, 'CREATE_REP');
      await processBulk(payload.funds, 'CREATE_FUND');
      await processBulk(payload.customer_lists, 'CREATE_CUSTOMER_LIST');
      await processBulk(payload.employees, 'CREATE_EMPLOYEE');
      await processBulk(payload.fund_transactions, 'CREATE_FUND_TRANSACTION');
      await processBulk(payload.employee_transactions, 'CREATE_EMPLOYEE_TRANSACTION');
      await processBulk(payload.appointments, 'CREATE_APPOINTMENT');

      // Batch recalculate contract balances once for all touched contracts
      if (affectedContractIds.size > 0) {
        const cIds = Array.from(affectedContractIds).filter(Boolean);
        await executePg(`
          UPDATE sales c
          SET
            total_paid = LEAST(GREATEST(0, c.total_price - c.advance_payment), COALESCE(p.sum_paid, 0)),
            remaining_balance = GREATEST(0, c.total_price - c.advance_payment - COALESCE(p.sum_paid, 0)),
            status = CASE
              WHEN (c.total_price - c.advance_payment - COALESCE(p.sum_paid, 0)) <= 0 THEN 'completed'
              ELSE 'active'
            END
          FROM (
            SELECT TRIM(contract_id) AS contract_id, SUM(${pgPaymentAmtExpr('payments')}) as sum_paid
            FROM payments
            WHERE TRIM(COALESCE(contract_id, '')) = ANY($1)
              AND ${pgPaymentAmtExpr('payments')} > 0
              AND NOT EXISTS (SELECT 1 FROM deleted_records dr WHERE dr.record_id = payments.id AND dr.table_name = 'payments')
            GROUP BY TRIM(contract_id)
          ) p
          WHERE TRIM(c.id) = p.contract_id AND c.id = ANY($1)
        `, [cIds]).catch(() => {});
      }

      await syncContractBalancesInPgAndFileDb().catch(() => {});
      await recalculateAllFundBalancesInPg().catch(() => {});
      await syncCustomersTableInPg().catch(() => {});
      await resequenceRecordNumbersInPgAndFileDb();
      bumpSyncVersion();

      res.json({ success: true, totalInserted, message: 'Reconciliation complete' });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Verify and audit matching between client local datasets and PostgreSQL
  // Returns which records are missing on the server, ensuring 100% data fidelity
  app.post("/api/sync/verify-match", async (req, res) => {
    try {
      const payload = req.body || {};
      const clientContractIds: string[] = Array.isArray(payload.contractIds) ? payload.contractIds.filter(Boolean).map(String) : [];
      const clientPaymentIds: string[] = Array.isArray(payload.paymentIds) ? payload.paymentIds.filter(Boolean).map(String) : [];
      const clientInventoryIds: string[] = Array.isArray(payload.inventoryIds) ? payload.inventoryIds.filter(Boolean).map(String) : [];
      const clientRepIds: string[] = Array.isArray(payload.repIds) ? payload.repIds.filter(Boolean).map(String) : [];
      const clientFundIds: string[] = Array.isArray(payload.fundIds) ? payload.fundIds.filter(Boolean).map(String) : [];
      const clientCustomerListIds: string[] = Array.isArray(payload.customerListIds) ? payload.customerListIds.filter(Boolean).map(String) : [];
      const clientEmployeeIds: string[] = Array.isArray(payload.employeeIds) ? payload.employeeIds.filter(Boolean).map(String) : [];
      const clientAppointmentIds: string[] = Array.isArray(payload.appointmentIds) ? payload.appointmentIds.filter(Boolean).map(String) : [];
      const clientFundTxIds: string[] = Array.isArray(payload.fundTxIds) ? payload.fundTxIds.filter(Boolean).map(String) : [];
      const clientEmployeeTxIds: string[] = Array.isArray(payload.employeeTxIds) ? payload.employeeTxIds.filter(Boolean).map(String) : [];
      const clientCustomerIds: string[] = Array.isArray(payload.customerIds) ? payload.customerIds.filter(Boolean).map(String) : [];
      const clientPaymentConflictIds: string[] = Array.isArray(payload.paymentConflictIds) ? payload.paymentConflictIds.filter(Boolean).map(String) : [];

      // Query PostgreSQL to find which IDs exist
      const [
        existingContracts,
        existingPayments,
        existingInventory,
        existingReps,
        existingFunds,
        existingCustomerLists,
        existingEmployees,
        existingAppointments,
        existingFundTxs,
        existingEmployeeTxs,
        existingCustomers,
        existingPaymentConflicts,
        deletedRecordsRows,
      ] = await Promise.all([
        clientContractIds.length > 0
          ? executePg(`SELECT id FROM sales WHERE id = ANY($1)`, [clientContractIds]).catch(() => [])
          : Promise.resolve([]),
        clientPaymentIds.length > 0
          ? executePg(`SELECT id FROM payments WHERE id = ANY($1)`, [clientPaymentIds]).catch(() => [])
          : Promise.resolve([]),
        clientInventoryIds.length > 0
          ? executePg(`SELECT id FROM inventory_items WHERE id = ANY($1)`, [clientInventoryIds]).catch(() => [])
          : Promise.resolve([]),
        clientRepIds.length > 0
          ? executePg(`SELECT id FROM reps WHERE id = ANY($1)`, [clientRepIds]).catch(() => [])
          : Promise.resolve([]),
        clientFundIds.length > 0
          ? executePg(`SELECT id FROM cash_funds WHERE id = ANY($1)`, [clientFundIds]).catch(() => [])
          : Promise.resolve([]),
        clientCustomerListIds.length > 0
          ? executePg(`SELECT id FROM customer_lists WHERE id = ANY($1)`, [clientCustomerListIds]).catch(() => [])
          : Promise.resolve([]),
        clientEmployeeIds.length > 0
          ? executePg(`SELECT id FROM employees WHERE id = ANY($1)`, [clientEmployeeIds]).catch(() => [])
          : Promise.resolve([]),
        clientAppointmentIds.length > 0
          ? executePg(`SELECT id FROM appointments WHERE id = ANY($1)`, [clientAppointmentIds]).catch(() => [])
          : Promise.resolve([]),
        clientFundTxIds.length > 0
          ? executePg(`SELECT id FROM fund_transactions WHERE id = ANY($1)`, [clientFundTxIds]).catch(() => [])
          : Promise.resolve([]),
        clientEmployeeTxIds.length > 0
          ? executePg(`SELECT id FROM employee_transactions WHERE id = ANY($1)`, [clientEmployeeTxIds]).catch(() => [])
          : Promise.resolve([]),
        clientCustomerIds.length > 0
          ? executePg(`SELECT id FROM customers WHERE id = ANY($1)`, [clientCustomerIds]).catch(() => [])
          : Promise.resolve([]),
        clientPaymentConflictIds.length > 0
          ? executePg(`SELECT id FROM payment_conflicts WHERE id = ANY($1)`, [clientPaymentConflictIds]).catch(() => [])
          : Promise.resolve([]),
        executePg(`SELECT record_id FROM deleted_records`).catch(() => []),
      ]);

      const deletedSet = new Set((deletedRecordsRows || []).map((r: any) => String(r.record_id)));

      const foundContractSet = new Set((existingContracts || []).map((r: any) => String(r.id)));
      const foundPaymentSet = new Set((existingPayments || []).map((r: any) => String(r.id)));
      const foundInventorySet = new Set((existingInventory || []).map((r: any) => String(r.id)));
      const foundRepSet = new Set((existingReps || []).map((r: any) => String(r.id)));
      const foundFundSet = new Set((existingFunds || []).map((r: any) => String(r.id)));
      const foundCustomerListSet = new Set((existingCustomerLists || []).map((r: any) => String(r.id)));
      const foundEmployeeSet = new Set((existingEmployees || []).map((r: any) => String(r.id)));
      const foundAppointmentSet = new Set((existingAppointments || []).map((r: any) => String(r.id)));
      const foundFundTxSet = new Set((existingFundTxs || []).map((r: any) => String(r.id)));
      const foundEmployeeTxSet = new Set((existingEmployeeTxs || []).map((r: any) => String(r.id)));
      const foundCustomerSet = new Set((existingCustomers || []).map((r: any) => String(r.id)));
      const foundPaymentConflictSet = new Set((existingPaymentConflicts || []).map((r: any) => String(r.id)));

      // Check fileDb backup as well if pg was temporarily cold
      const fileDbContracts = new Set((fileDb.get<any>("contracts") || []).map((c: any) => String(c.id)));
      const fileDbPayments = new Set((fileDb.get<any>("payments") || []).map((p: any) => String(p.id)));
      const fileDbInventory = new Set((fileDb.get<any>("inventory_items") || fileDb.get<any>("inventory") || []).map((i: any) => String(i.id)));
      const fileDbReps = new Set((fileDb.get<any>("reps") || []).map((r: any) => String(r.id)));
      const fileDbFunds = new Set((fileDb.get<any>("cash_funds") || fileDb.get<any>("funds") || []).map((f: any) => String(f.id)));
      const fileDbCustomerLists = new Set((fileDb.get<any>("customer_lists") || []).map((cl: any) => String(cl.id)));
      const fileDbEmployees = new Set((fileDb.get<any>("employees") || []).map((e: any) => String(e.id)));
      const fileDbAppointments = new Set((fileDb.get<any>("appointments") || []).map((a: any) => String(a.id)));
      const fileDbFundTxs = new Set((fileDb.get<any>("fund_transactions") || []).map((ft: any) => String(ft.id)));
      const fileDbEmployeeTxs = new Set((fileDb.get<any>("employee_transactions") || []).map((et: any) => String(et.id)));
      const fileDbCustomers = new Set((fileDb.get<any>("customers") || []).map((cu: any) => String(cu.id)));
      const fileDbPaymentConflicts = new Set((fileDb.get<any>("payment_conflicts") || []).map((pc: any) => String(pc.id)));

      for (const id of clientContractIds) {
        if (!foundContractSet.has(id) && fileDbContracts.has(id)) {
          foundContractSet.add(id);
        }
      }
      for (const id of clientPaymentIds) {
        if (!foundPaymentSet.has(id) && fileDbPayments.has(id)) {
          foundPaymentSet.add(id);
        }
      }
      for (const id of clientInventoryIds) {
        if (!foundInventorySet.has(id) && fileDbInventory.has(id)) {
          foundInventorySet.add(id);
        }
      }
      for (const id of clientRepIds) {
        if (!foundRepSet.has(id) && fileDbReps.has(id)) {
          foundRepSet.add(id);
        }
      }
      for (const id of clientFundIds) {
        if (!foundFundSet.has(id) && fileDbFunds.has(id)) {
          foundFundSet.add(id);
        }
      }
      for (const id of clientCustomerListIds) {
        if (!foundCustomerListSet.has(id) && fileDbCustomerLists.has(id)) {
          foundCustomerListSet.add(id);
        }
      }
      for (const id of clientEmployeeIds) {
        if (!foundEmployeeSet.has(id) && fileDbEmployees.has(id)) {
          foundEmployeeSet.add(id);
        }
      }
      for (const id of clientAppointmentIds) {
        if (!foundAppointmentSet.has(id) && fileDbAppointments.has(id)) {
          foundAppointmentSet.add(id);
        }
      }
      for (const id of clientFundTxIds) {
        if (!foundFundTxSet.has(id) && fileDbFundTxs.has(id)) {
          foundFundTxSet.add(id);
        }
      }
      for (const id of clientEmployeeTxIds) {
        if (!foundEmployeeTxSet.has(id) && fileDbEmployeeTxs.has(id)) {
          foundEmployeeTxSet.add(id);
        }
      }
      for (const id of clientCustomerIds) {
        if (!foundCustomerSet.has(id) && fileDbCustomers.has(id)) {
          foundCustomerSet.add(id);
        }
      }
      for (const id of clientPaymentConflictIds) {
        if (!foundPaymentConflictSet.has(id) && fileDbPaymentConflicts.has(id)) {
          foundPaymentConflictSet.add(id);
        }
      }

      // Filter out deleted records so they don't count as missing
      const missingContractIds = clientContractIds.filter((id) => !foundContractSet.has(id) && !deletedSet.has(id));
      const missingPaymentIds = clientPaymentIds.filter((id) => !foundPaymentSet.has(id) && !deletedSet.has(id));
      const missingInventoryIds = clientInventoryIds.filter((id) => !foundInventorySet.has(id) && !deletedSet.has(id));
      const missingRepIds = clientRepIds.filter((id) => !foundRepSet.has(id) && !deletedSet.has(id));
      const missingFundIds = clientFundIds.filter((id) => !foundFundSet.has(id) && !deletedSet.has(id));
      const missingCustomerListIds = clientCustomerListIds.filter((id) => !foundCustomerListSet.has(id) && !deletedSet.has(id));
      const missingEmployeeIds = clientEmployeeIds.filter((id) => !foundEmployeeSet.has(id) && !deletedSet.has(id));
      const missingAppointmentIds = clientAppointmentIds.filter((id) => !foundAppointmentSet.has(id) && !deletedSet.has(id));
      const missingFundTxIds = clientFundTxIds.filter((id) => !foundFundTxSet.has(id) && !deletedSet.has(id));
      const missingEmployeeTxIds = clientEmployeeTxIds.filter((id) => !foundEmployeeTxSet.has(id) && !deletedSet.has(id));
      const missingCustomerIds = clientCustomerIds.filter((id) => !foundCustomerSet.has(id) && !deletedSet.has(id));
      const missingPaymentConflictIds = clientPaymentConflictIds.filter((id) => !foundPaymentConflictSet.has(id) && !deletedSet.has(id));

      const totalMissing =
        missingContractIds.length +
        missingPaymentIds.length +
        missingInventoryIds.length +
        missingRepIds.length +
        missingFundIds.length +
        missingCustomerListIds.length +
        missingEmployeeIds.length +
        missingAppointmentIds.length +
        missingFundTxIds.length +
        missingEmployeeTxIds.length +
        missingCustomerIds.length +
        missingPaymentConflictIds.length;

      const matched = totalMissing === 0;

      // Query total active count on the server to detect if other reps added or removed records
      const clientCustomerCount = payload.customerCount != null ? Number(payload.customerCount) : null;
      let serverContractCount = Math.max(foundContractSet.size, fileDbContracts.size);
      let serverCustomerCount = 0;
      let serverPaymentCount = Math.max(foundPaymentSet.size, fileDbPayments.size);
      try {
        const [cCountRes, pCountRes] = await Promise.all([
          executePg(`
            SELECT
              COUNT(*)::int AS count,
              COUNT(DISTINCT ${pgNormName('customer_name')})::int AS customer_count
            FROM sales
            WHERE ${pgActiveSalesWhere('sales')}
          `).catch(() => []),
          executePg(`
            SELECT COUNT(*)::int as count
            FROM payments p
            WHERE ${pgActivePaymentsWhere('p')}
          `).catch(() => []),
        ]);
        if (cCountRes?.[0]?.count !== undefined) serverContractCount = Number(cCountRes[0].count);
        if (cCountRes?.[0]?.customer_count !== undefined) serverCustomerCount = Number(cCountRes[0].customer_count);
        if (pCountRes?.[0]?.count !== undefined) serverPaymentCount = Number(pCountRes[0].count);
      } catch (cntErr) {}

      const hasNewServerData =
        serverContractCount !== clientContractIds.length ||
        foundContractSet.size !== serverContractCount ||
        serverPaymentCount !== clientPaymentIds.length ||
        foundPaymentSet.size !== serverPaymentCount ||
        (clientCustomerCount !== null && serverCustomerCount !== clientCustomerCount);

      res.json({
        success: true,
        matched,
        totalMissing,
        missingContractIds,
        missingPaymentIds,
        missingInventoryIds,
        missingRepIds,
        missingFundIds,
        missingCustomerListIds,
        missingEmployeeIds,
        missingAppointmentIds,
        missingFundTxIds,
        missingEmployeeTxIds,
        missingCustomerIds,
        missingPaymentConflictIds,
        confirmedContractCount: foundContractSet.size,
        confirmedPaymentCount: foundPaymentSet.size,
        serverContractCount,
        serverCustomerCount,
        serverPaymentCount,
        hasNewServerData,
        deletedRecordIds: Array.from(deletedSet),
        syncVersion: globalSyncVersion,
        timestamp: Date.now(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message, matched: false });
    }
  });

  app.get("/api/sync/version", async (req, res) => {
    try {
      if (isPgConfigured()) {
        refreshSyncVersionFromPgThrottled();
      } else if (!res.locals?.upstreamAttempted && !isUpstreamInCooldown()) {
        void syncFromUpstreamServer(false).catch(() => {});
      }
    } catch (e) {}
    res.json({
      success: true,
      syncVersion: globalSyncVersion,
      upstreamConnected,
      timestamp: Date.now(),
    });
  });

  registerUpdatesRoutes(app);

  app.post("/api/sync/beacon", async (req, res) => {
    try {
      let actions: any[] = [];
      if (Buffer.isBuffer(req.body)) {
        try {
          const parsed = JSON.parse(req.body.toString('utf8'));
          actions = Array.isArray(parsed?.actions) ? parsed.actions : (Array.isArray(parsed) ? parsed : []);
        } catch (e) {}
      } else if (typeof req.body === 'string') {
        try {
          const parsed = JSON.parse(req.body);
          actions = Array.isArray(parsed?.actions) ? parsed.actions : (Array.isArray(parsed) ? parsed : []);
        } catch (e) {}
      } else if (req.body && typeof req.body === 'object') {
        actions = Array.isArray(req.body?.actions) ? req.body.actions : (Array.isArray(req.body) ? req.body : []);
      }

      if (actions.length === 0) {
        return res.json({ success: true, count: 0, processedIds: [] });
      }

      // 1. Bulk lookup all deleted records in a single query
      const candidateIds = actions.map((a: any) => a?.payload?.id || (typeof a?.payload === 'string' ? a.payload : null)).filter(Boolean);
      let deletedSet = new Set<string>();
      if (candidateIds.length > 0) {
        const deletedRows = await executePg(
          `SELECT record_id FROM deleted_records WHERE record_id = ANY($1)`,
          [candidateIds]
        ).catch(() => []);
        if (Array.isArray(deletedRows)) {
          deletedSet = new Set(deletedRows.map((r: any) => r.record_id));
        }
      }

      const affectedContractIds = new Set<string>();
      const processedIds: string[] = [];

      // Partition actions into Payments, Contracts, Deletes, and Others for maximum batch speed
      const paymentActions: any[] = [];
      const contractActions: any[] = [];
      const otherActions: any[] = [];

      for (const act of actions) {
        const targetId = act?.payload?.id || (typeof act?.payload === 'string' ? act?.payload : null);
        const isDelete = act?.type?.startsWith('DELETE_');

        const isPaymentCreate = act?.type === 'CREATE_PAYMENT' || act?.type === 'RECORD_PAYMENT' || act?.type === 'ADD_PAYMENT';
        if (!isDelete && !isPaymentCreate && targetId && deletedSet.has(targetId)) {
          if (act?.id) processedIds.push(act.id);
          continue;
        }

        if (isPaymentCreate || act?.type === 'UPDATE_PAYMENT') {
          if (isPaymentCreate && targetId && deletedSet.has(targetId)) {
            deletedSet.delete(targetId);
          }
          paymentActions.push(act);
        } else if (act?.type === 'CREATE_CONTRACT' || act?.type === 'ADD_SALE') {
          contractActions.push(act);
        } else {
          otherActions.push(act);
        }
      }

      // 2. High-Performance Bulk Upsert for Contracts FIRST so newly created offline contracts exist before their payments
      if (contractActions.length > 0) {
        const batchRecNums = await allocateBatchRecordNumbers(
          contractActions
            .map((act) => act?.payload)
            .filter((c: any) => c && c.id)
            .map((c: any) => ({ id: String(c.id), preferred: c.recordNumber ?? c.record_number }))
        );
        const contractRows = contractActions.map((act) => {
          const c = act.payload || {};
          if (c.id && (String(c.id).startsWith('pay_') || String(c.id).startsWith('ft_') || String(c.id).startsWith('emptx_') || String(c.id).startsWith('conflict_'))) {
            return null;
          }
          const totalPrice = Number(c.totalPrice ?? c.total_price) || 0;
          const adv = Number(c.advancePayment ?? c.advance_payment) || 0;
          const paid = Number(c.totalPaid ?? c.total_paid) || 0;
          const rem = Math.max(0, totalPrice - adv - paid);
          const daily = Number(c.dailyInstallment ?? c.daily_installment) || 0;
          const stat = rem <= 0 ? 'completed' : (c.status || 'active');
          const recNum = batchRecNums.get(String(c.id)) || (Number(c.recordNumber ?? c.record_number) || 1);

          if (c.id) affectedContractIds.add(c.id);

          try {
            fileDb.upsert("contracts", {
              ...c,
              recordNumber: recNum,
              totalPrice,
              advancePayment: adv,
              totalPaid: paid,
              remainingBalance: rem,
              dailyInstallment: daily,
              status: stat,
            });
          } catch (e) {}

          return {
            id: String(c.id),
            record_number: recNum,
            customer_name: String(c.customerName ?? c.customer_name ?? ''),
            customer_phone: String(c.customerPhone ?? c.customer_phone ?? ''),
            customer_address: c.customerAddress ?? c.customer_address ?? null,
            item_id: c.itemId ?? c.item_id ?? null,
            item_name: String(c.itemName ?? c.item_name ?? ''),
            item_quantity: Number(c.itemQuantity ?? c.item_quantity) || 1,
            purchase_price: Number(c.purchasePrice ?? c.purchase_price) || 0,
            list_id: c.listId ?? c.list_id ?? null,
            list_name: c.listName ?? c.list_name ?? null,
            total_price: totalPrice,
            advance_payment: adv,
            remaining_balance: rem,
            daily_installment: daily,
            start_date: String(c.startDate ?? c.start_date ?? new Date().toISOString().split('T')[0]),
            notes: c.notes ?? null,
            status: stat,
            last_payment_date: c.lastPaymentDate ?? c.last_payment_date ?? null,
            total_paid: paid,
            rep_name: c.repName ?? c.rep_name ?? null,
            created_at: String(c.createdAt ?? c.created_at ?? new Date().toISOString()),
            completed_at: c.completedAt ?? c.completed_at ?? null,
            updated_at: c.updatedAt ?? c.updated_at ?? new Date().toISOString(),
            is_edited: Boolean(c.isEdited ?? c.is_edited),
          };
        }).filter((r): r is NonNullable<typeof r> => Boolean(r && r.id));

        const uniqueContractRowsMap = new Map<string, any>();
        for (const row of contractRows) {
          if (row && row.id) {
            uniqueContractRowsMap.set(row.id, row);
          }
        }
        const dedupedContractRows = Array.from(uniqueContractRowsMap.values());

        if (dedupedContractRows.length > 0) {
          let existingContractSet = new Set<string>(
            (fileDb.get<any>("contracts") || []).map((x: any) => String(x?.id || ''))
          );
          if (isPgConfigured()) {
            const cIds = dedupedContractRows.map((r) => r.id);
            const exRows = await executePg(`SELECT id FROM sales WHERE id = ANY($1)`, [cIds]).catch(() => []);
            if (Array.isArray(exRows)) {
              existingContractSet = new Set(exRows.map((x: any) => String(x.id)));
            }
          }
          const newlyInsertedContracts = dedupedContractRows.filter((r) => !existingContractSet.has(r.id));

          try {
            if (isPgConfigured()) {
              await executePgStrict(`
                INSERT INTO sales (
                  id, record_number, customer_name, customer_phone, customer_address,
                  item_id, item_name, item_quantity, purchase_price,
                  list_id, list_name, total_price, advance_payment,
                  remaining_balance, daily_installment, start_date, notes,
                  status, last_payment_date, total_paid, rep_name,
                  created_at, completed_at, updated_at, is_edited
                )
                SELECT
                  x.id, x.record_number, x.customer_name, x.customer_phone, x.customer_address,
                  x.item_id, x.item_name, COALESCE(x.item_quantity, 1), COALESCE(x.purchase_price, 0),
                  x.list_id, x.list_name, COALESCE(x.total_price, 0), COALESCE(x.advance_payment, 0),
                  COALESCE(x.remaining_balance, 0), COALESCE(x.daily_installment, 0), COALESCE(x.start_date, NOW()::date::text), x.notes,
                  COALESCE(x.status, 'active'), x.last_payment_date, COALESCE(x.total_paid, 0), x.rep_name,
                  COALESCE(x.created_at, NOW()::text), x.completed_at, x.updated_at, COALESCE(x.is_edited, false)
                FROM jsonb_to_recordset($1::jsonb) AS x(
                  id text, record_number integer, customer_name text, customer_phone text, customer_address text,
                  item_id text, item_name text, item_quantity integer, purchase_price double precision,
                  list_id text, list_name text, total_price double precision, advance_payment double precision,
                  remaining_balance double precision, daily_installment double precision, start_date text, notes text,
                  status text, last_payment_date text, total_paid double precision, rep_name text,
                  created_at text, completed_at text, updated_at text, is_edited boolean
                )
                ON CONFLICT (id) DO UPDATE SET
                  record_number = COALESCE(NULLIF(sales.record_number, 0), EXCLUDED.record_number),
                  customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), sales.customer_name),
                  customer_phone = COALESCE(NULLIF(EXCLUDED.customer_phone, ''), sales.customer_phone),
                  customer_address = COALESCE(EXCLUDED.customer_address, sales.customer_address),
                  item_id = COALESCE(EXCLUDED.item_id, sales.item_id),
                  item_name = COALESCE(NULLIF(EXCLUDED.item_name, ''), sales.item_name),
                  item_quantity = CASE WHEN EXCLUDED.item_quantity > 0 THEN EXCLUDED.item_quantity ELSE sales.item_quantity END,
                  purchase_price = CASE WHEN EXCLUDED.purchase_price > 0 THEN EXCLUDED.purchase_price ELSE sales.purchase_price END,
                  list_id = COALESCE(EXCLUDED.list_id, sales.list_id),
                  list_name = COALESCE(EXCLUDED.list_name, sales.list_name),
                  total_price = CASE WHEN EXCLUDED.total_price > 0 THEN EXCLUDED.total_price ELSE sales.total_price END,
                  advance_payment = CASE WHEN EXCLUDED.advance_payment > 0 THEN EXCLUDED.advance_payment ELSE sales.advance_payment END,
                  remaining_balance = EXCLUDED.remaining_balance,
                  daily_installment = CASE WHEN EXCLUDED.daily_installment > 0 THEN EXCLUDED.daily_installment ELSE sales.daily_installment END,
                  start_date = COALESCE(NULLIF(EXCLUDED.start_date, ''), sales.start_date),
                  notes = COALESCE(EXCLUDED.notes, sales.notes),
                  status = EXCLUDED.status,
                  last_payment_date = COALESCE(EXCLUDED.last_payment_date, sales.last_payment_date),
                  total_paid = EXCLUDED.total_paid,
                  rep_name = COALESCE(NULLIF(EXCLUDED.rep_name, ''), sales.rep_name),
                  completed_at = CASE WHEN EXCLUDED.status = 'completed' THEN COALESCE(NULLIF(sales.completed_at, ''), NULLIF(EXCLUDED.completed_at, '')) ELSE NULL END,
                  updated_at = EXCLUDED.updated_at,
                  is_edited = EXCLUDED.is_edited
              `, [JSON.stringify(dedupedContractRows)]);
              await executePg(
                `DELETE FROM deleted_records WHERE record_id = ANY($1)`,
                [dedupedContractRows.map((r) => r.id)]
              ).catch(() => {});
            }

            for (const row of newlyInsertedContracts.slice(0, 15)) {
              const cListId = await resolvePushListId(row.id, row.customer_name, row.list_id, row.list_name);
              const priceFmt = Number(row.total_price || 0).toLocaleString('en-US');
              const instFmt = Number(row.daily_installment || 0).toLocaleString('en-US');
              broadcastPushNotification({
                title: '🛍️ إشعار مبيع جديد',
                body: `"${row.customer_name || 'زبون'}" - القسط: ${instFmt} د.ع - بقيمة (${priceFmt} د.ع) - ${row.item_name || 'مادة'} (${row.rep_name || 'المندوب'})`,
                tag: `sale_${row.id}`,
                type: 'sale',
                listId: cListId,
              }).catch(() => {});
            }

            for (const act of contractActions) {
              if (act?.id) processedIds.push(act.id);
            }
            await syncCustomersTableInPg().catch(() => {});
          } catch (bulkContractErr) {
            console.warn('[Beacon Sync] Bulk contract upsert error, running fallback:', bulkContractErr);
            for (const act of contractActions) {
              try {
                const ok = await processSingleSyncAction(act, true);
                if (ok && act?.id) processedIds.push(act.id);
              } catch (e) {}
            }
          }
        }
      }

      // 3. High-Performance Bulk Upsert for Payments (jsonb_to_recordset in 1 single SQL statement)
      if (paymentActions.length > 0) {
        const paymentRows = paymentActions.map((act) => {
          const p = act.payload || {};
          const amt = Number(p.amount ?? p.amountPaid ?? p.amount_paid) || 0;
          if (!p.id || amt <= 0) return null;
          const cId = p.contractId ?? p.contract_id ?? '';
          const cName = p.customerName ?? p.customer_name ?? '';
          const pDate = p.paymentDate ?? p.payment_date ?? new Date().toISOString().split('T')[0];
          const pNote = p.note ?? p.notes ?? '';
          const rName = p.repName ?? p.rep_name ?? '';
          const fId = p.fundId ?? p.fund_id ?? null;
          const cAt = p.createdAt ?? p.created_at ?? new Date().toISOString();
          const isEd = Boolean(p.isEdited ?? p.is_edited);

          if (cId) affectedContractIds.add(cId);

          try {
            fileDb.upsert("payments", {
              id: p.id,
              contractId: cId,
              customerName: cName,
              amount: amt,
              amountPaid: amt,
              paymentDate: pDate,
              note: pNote,
              repName: rName,
              fundId: fId,
              createdAt: cAt,
              isEdited: isEd,
            });
          } catch (e) {}

          return {
            id: String(p.id),
            contract_id: String(cId),
            customer_name: String(cName),
            amount: amt,
            amount_paid: amt,
            payment_date: String(pDate),
            note: String(pNote),
            rep_name: String(rName),
            fund_id: fId ? String(fId) : null,
            created_at: String(cAt),
            is_edited: isEd,
          };
        }).filter((r): r is NonNullable<typeof r> => Boolean(r && r.id));

        const uniquePaymentRowsMap = new Map<string, any>();
        for (const row of paymentRows) {
          if (row && row.id) {
            uniquePaymentRowsMap.set(row.id, row);
          }
        }
        const dedupedPaymentRows = Array.from(uniquePaymentRowsMap.values());

        if (dedupedPaymentRows.length === 0) {
          console.warn('[Beacon Sync] Skipping invalid zero-amount/missing-id payment actions:', paymentActions.length);
          for (const act of paymentActions) {
            if (act?.id) processedIds.push(act.id);
          }
        } else {
          try {
            if (isPgConfigured()) {
              await executePgStrict(`
                INSERT INTO payments (
                  id, contract_id, customer_name, amount, amount_paid,
                  payment_date, note, rep_name, fund_id, created_at, is_edited
                )
                SELECT
                  x.id,
                  x.contract_id,
                  x.customer_name,
                  COALESCE(x.amount, 0),
                  COALESCE(x.amount_paid, x.amount, 0),
                  x.payment_date,
                  x.note,
                  x.rep_name,
                  x.fund_id,
                  COALESCE(x.created_at, NOW()::text),
                  COALESCE(x.is_edited, false)
                FROM jsonb_to_recordset($1::jsonb) AS x(
                  id text,
                  contract_id text,
                  customer_name text,
                  amount double precision,
                  amount_paid double precision,
                  payment_date text,
                  note text,
                  rep_name text,
                  fund_id text,
                  created_at text,
                  is_edited boolean
                )
                ON CONFLICT (id) DO UPDATE SET
                  contract_id = COALESCE(NULLIF(EXCLUDED.contract_id, ''), payments.contract_id),
                  customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), payments.customer_name),
                  amount = EXCLUDED.amount,
                  amount_paid = EXCLUDED.amount_paid,
                  payment_date = COALESCE(NULLIF(EXCLUDED.payment_date, ''), payments.payment_date),
                  note = COALESCE(EXCLUDED.note, payments.note),
                  rep_name = COALESCE(NULLIF(EXCLUDED.rep_name, ''), payments.rep_name),
                  fund_id = COALESCE(EXCLUDED.fund_id, payments.fund_id),
                  is_edited = EXCLUDED.is_edited
              `, [JSON.stringify(dedupedPaymentRows)]);
              await executePg(
                `DELETE FROM deleted_records WHERE record_id = ANY($1)`,
                [dedupedPaymentRows.map((r) => r.id)]
              ).catch(() => {});
            }

            for (const row of dedupedPaymentRows) {
              if (row.amount > 0) {
                const targetFundId = await resolveFundIdForPayment(row.fund_id, row.contract_id);
                if (targetFundId) {
                  await recordPaymentFundAdjustment(
                    row.id,
                    targetFundId,
                    row.amount,
                    row.customer_name || '',
                    row.rep_name || '',
                    row.payment_date || '',
                    false
                  ).catch(() => {});
                }
              }
            }

            for (const act of paymentActions) {
              if (act?.id) processedIds.push(act.id);
            }
          } catch (bulkPayErr) {
            console.warn('[Beacon Sync] Bulk payment upsert error, running fallback:', bulkPayErr);
            for (const act of paymentActions) {
              try {
                const ok = await processSingleSyncAction(act, true);
                if (ok && act?.id) processedIds.push(act.id);
              } catch (e) {}
            }
          }
        }
      }

      // 4. Process other actions
      if (otherActions.length > 0) {
        for (const act of otherActions) {
          try {
            const ok = await processSingleSyncAction(act, true);
            if (ok && act?.id) processedIds.push(act.id);
            const relatedContractId = act?.payload?.contractId || act?.payload?.contract_id || (act?.type?.includes('CONTRACT') ? act?.payload?.id : null);
            if (relatedContractId) affectedContractIds.add(relatedContractId);
          } catch (actErr) {
            console.warn('Beacon action item warning:', act?.id, actErr);
          }
        }
      }

      if (affectedContractIds.size > 0) {
        const cIds = Array.from(affectedContractIds).filter(Boolean);
        try {
          await executePg(`
            UPDATE sales c
            SET
              total_paid = LEAST(GREATEST(0, c.total_price - c.advance_payment), COALESCE(p.sum_paid, 0)),
              remaining_balance = GREATEST(0, c.total_price - c.advance_payment - COALESCE(p.sum_paid, 0)),
              status = CASE
                WHEN (c.total_price - c.advance_payment - COALESCE(p.sum_paid, 0)) <= 0 THEN 'completed'
                ELSE 'active'
              END
            FROM (
              SELECT contract_id, SUM(amount_paid) as sum_paid
              FROM payments
              WHERE contract_id = ANY($1)
              GROUP BY contract_id
            ) p
            WHERE c.id = p.contract_id AND c.id = ANY($1)
          `, [cIds]).catch(() => {});

          await executePg(`
            UPDATE sales
            SET
              total_paid = 0,
              remaining_balance = GREATEST(0, total_price - advance_payment),
              status = CASE WHEN (total_price - advance_payment) <= 0 THEN 'completed' ELSE 'active' END
            WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM payments WHERE contract_id = sales.id)
          `, [cIds]).catch(() => {});
        } catch (balErr) {}
      }

      if (
        contractActions.length > 0 ||
        otherActions.some((a: any) => {
          const t = String(a?.type || '');
          return t.includes('CONTRACT') || t.includes('CUSTOMER_LIST');
        })
      ) {
        await resequenceRecordNumbersInPgAndFileDb();
      }

      bumpSyncVersion();
      res.json({ success: true, count: processedIds.length, processedIds });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  server.on("error", (err: any) => {
    if (err.code === "EADDRINUSE") {
      console.warn(`Port ${PORT} in use, exiting cleanly for supervisor restart.`);
      process.exit(1);
    } else {
      console.error("Server error:", err);
    }
  });

  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    server.close(() => process.exit(0));
  });
}

startServer();
