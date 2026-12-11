import fs from 'fs';
import path from 'path';

const isNode = typeof process !== 'undefined' && process.versions != null && process.versions.node != null;

const DATA_DIR = isNode && typeof process.cwd === 'function' ? path.join(process.cwd(), 'data') : '';

if (isNode && fs.existsSync && !fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {
    // ignore
  }
}

function getFilePath(tableName: string) {
  if (isNode && DATA_DIR) {
    return path.join(DATA_DIR, `${tableName}.json`);
  }
  return `${tableName}.json`;
}

const memoryCache = new Map<string, any[]>();
const lastSerializedCache = new Map<string, string>();
const dirtyTables = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let exitHandlersRegistered = false;

function scheduleDiskFlush(tableName: string, serializedJson?: string) {
  if (!isNode || !fs.promises) return;
  dirtyTables.add(tableName);
  if (serializedJson !== undefined) {
    lastSerializedCache.set(tableName, serializedJson);
  }
  if (!exitHandlersRegistered && typeof process !== 'undefined' && typeof process.on === 'function') {
    exitHandlersRegistered = true;
    const syncFlushAll = () => {
      for (const tbl of Array.from(dirtyTables)) {
        try {
          const rows = memoryCache.get(tbl);
          if (rows && fs.writeFileSync) {
            const payload = JSON.stringify(rows);
            lastSerializedCache.set(tbl, payload);
            fs.writeFileSync(getFilePath(tbl), payload, 'utf-8');
          }
          dirtyTables.delete(tbl);
        } catch {}
      }
    };
    process.once('beforeExit', syncFlushAll);
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const toFlush = Array.from(dirtyTables);
    dirtyTables.clear();
    for (const tbl of toFlush) {
      const rows = memoryCache.get(tbl);
      if (!rows) continue;
      const payload = JSON.stringify(rows);
      lastSerializedCache.set(tbl, payload);
      fs.promises.writeFile(getFilePath(tbl), payload, 'utf-8').catch((e) => {
        console.error(`Error flushing table ${tbl}:`, e);
      });
    }
  }, 150);
}

function loadTable<T = any>(tableName: string): T[] {
  if (memoryCache.has(tableName)) {
    return memoryCache.get(tableName) as T[];
  }
  try {
    if (isNode && fs.existsSync) {
      const file = getFilePath(tableName);
      if (!fs.existsSync(file)) {
        memoryCache.set(tableName, []);
        return [];
      }
      const content = fs.readFileSync(file, 'utf-8');
      const parsed = JSON.parse(content) || [];
      const arr = Array.isArray(parsed) ? parsed : [];
      memoryCache.set(tableName, arr);
      lastSerializedCache.set(tableName, content);
      return arr;
    } else if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(`filedb_${tableName}`);
      const arr = stored ? JSON.parse(stored) : [];
      memoryCache.set(tableName, Array.isArray(arr) ? arr : []);
      return memoryCache.get(tableName) as T[];
    }
  } catch {
    return [];
  }
  return [];
}

function saveTable<T = any>(tableName: string, data: T[]) {
  const arr = Array.isArray(data) ? data : [];
  memoryCache.set(tableName, arr);
  try {
    if (isNode) {
      const serialized = JSON.stringify(arr);
      if (lastSerializedCache.get(tableName) === serialized) {
        return;
      }
      scheduleDiskFlush(tableName, serialized);
    } else if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`filedb_${tableName}`, JSON.stringify(arr));
    }
  } catch (e) {
    console.error(`Error saving table ${tableName}:`, e);
  }
}

export const fileDb = {
  get: <T = any>(tableName: string): T[] => {
    return loadTable<T>(tableName);
  },

  upsert: <T extends { id: string }>(tableName: string, record: T): T => {
    const records = [...loadTable<T>(tableName)];
    const index = records.findIndex((r) => r.id === record.id);
    if (index >= 0) {
      records[index] = { ...records[index], ...record };
    } else {
      records.push(record);
    }
    saveTable(tableName, records);
    return record;
  },

  upsertMany: <T extends { id: string }>(tableName: string, incoming: T[]): void => {
    if (!Array.isArray(incoming) || incoming.length === 0) return;
    const records = [...loadTable<T>(tableName)];
    const idxById = new Map<string, number>();
    for (let i = 0; i < records.length; i++) {
      if (records[i]?.id) idxById.set(String(records[i].id), i);
    }
    for (const rec of incoming) {
      if (!rec?.id) continue;
      const idx = idxById.get(String(rec.id));
      if (idx !== undefined) {
        records[idx] = { ...records[idx], ...rec };
      } else {
        idxById.set(String(rec.id), records.length);
        records.push(rec);
      }
    }
    saveTable(tableName, records);
  },

  update: <T extends { id: string }>(tableName: string, id: string, updates: Partial<T>): boolean => {
    const records = [...loadTable<T>(tableName)];
    const index = records.findIndex((r) => r.id === id);
    if (index >= 0) {
      records[index] = { ...records[index], ...updates };
      saveTable(tableName, records);
      return true;
    }
    return false;
  },

  delete: (tableName: string, id: string): boolean => {
    const records = loadTable<{ id: string }>(tableName);
    const filtered = records.filter((r) => r.id !== id);
    if (filtered.length !== records.length) {
      saveTable(tableName, filtered);
    }
    return true;
  },

  setAll: <T = any>(tableName: string, data: T[]): void => {
    saveTable(tableName, data);
  }
};
