import { normalizeEntityName } from './nameHelpers';

export interface ListLike {
  id?: string;
  name?: string;
  orderIndex?: number | null;
  order_index?: number | null;
  createdAt?: string | Date | null;
  created_at?: string | Date | null;
}

export interface ContractLike {
  id?: string;
  recordNumber?: number | null;
  record_number?: number | null;
  customerName?: string | null;
  customer_name?: string | null;
  listId?: string | null;
  list_id?: string | null;
  listName?: string | null;
  list_name?: string | null;
  createdAt?: string | Date | null;
  created_at?: string | Date | null;
}

function compareAscStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function parseTimestampMs(val: unknown): number | null {
  if (val == null) return null;
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const s = String(val).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function compareCreatedAtNullsLast(aVal: unknown, bVal: unknown): number {
  const aStr = aVal == null ? '' : String(aVal).trim();
  const bStr = bVal == null ? '' : String(bVal).trim();
  if (!aStr && !bStr) return 0;
  if (!aStr) return 1;
  if (!bStr) return -1;

  const aMs = parseTimestampMs(aVal);
  const bMs = parseTimestampMs(bVal);
  if (aMs !== null && bMs !== null && aMs !== bMs) {
    return aMs - bMs;
  }
  return compareAscStrings(aStr, bStr);
}

export function sortListsCanonical<T extends ListLike>(lists: T[]): T[] {
  const valid = (Array.isArray(lists) ? lists : []).filter((l) => {
    if (!l || !l.id) return false;
    const idStr = String(l.id);
    if (/^(pay_|contract_|emp_|item_|fundtx_)/.test(idStr)) return false;
    const nm = String(l.name ?? '').trim();
    if (!nm || nm === 'قائمة بدون اسم') return false;
    return true;
  });

  return [...valid].sort((a, b) => {
    const oA = Number(a?.orderIndex ?? a?.order_index ?? 0);
    const oB = Number(b?.orderIndex ?? b?.order_index ?? 0);
    if (oA !== oB) return oA - oB;
    const tCmp = compareCreatedAtNullsLast(a?.createdAt ?? a?.created_at, b?.createdAt ?? b?.created_at);
    if (tCmp !== 0) return tCmp;
    return compareAscStrings(String(a?.id ?? ''), String(b?.id ?? ''));
  });
}

function isValidContractLike(c: ContractLike | null | undefined): boolean {
  if (!c || !c.id) return false;
  const idStr = String(c.id);
  if (/^(pay_|fund_|emp_|item_|ft_|emptx_|conflict_)/.test(idStr)) return false;
  const custName = String(c.customerName ?? c.customer_name ?? '').trim();
  return custName.length > 0;
}

/**
 * Computes deterministic, gap-free sequential record numbers ordered by list order:
 * - List 1 contracts: 1 .. N1 (ordered chronologically within List 1)
 * - List 2 contracts: N1 + 1 .. N1 + N2
 * - ...
 * - Any unlisted contracts follow after the last list.
 *
 * Adding to an earlier list shifts subsequent lists up (+1).
 * Deleting any customer shifts subsequent sequences down (-1).
 */
export function computeListOrderedRecordNumberMap(
  contracts: ContractLike[],
  customerLists: ListLike[]
): Map<string, number> {
  const sortedLists = sortListsCanonical(customerLists);
  const listRankById = new Map<string, number>();
  const listRankByName = new Map<string, number>();

  let nextRank = 0;
  for (const list of sortedLists) {
    const lid = String(list.id || '').trim();
    const normListName = normalizeEntityName(list.name);
    let rank: number;
    if (normListName && listRankByName.has(normListName)) {
      rank = listRankByName.get(normListName)!;
    } else {
      rank = nextRank++;
      if (normListName) {
        listRankByName.set(normListName, rank);
      }
    }
    if (lid) {
      listRankById.set(lid, rank);
    }
  }

  const getListRank = (c: ContractLike): number => {
    const lid = String(c?.listId ?? c?.list_id ?? '').trim();
    if (lid && listRankById.has(lid)) {
      return listRankById.get(lid)!;
    }
    const normListName = normalizeEntityName(c?.listName ?? c?.list_name);
    if (normListName && listRankByName.has(normListName)) {
      return listRankByName.get(normListName)!;
    }
    return 999999;
  };

  const validContracts = (Array.isArray(contracts) ? contracts : []).filter(isValidContractLike);
  const sortedForNumbering = [...validContracts].sort((a, b) => {
    const rankDiff = getListRank(a) - getListRank(b);
    if (rankDiff !== 0) return rankDiff;
    const tCmp = compareCreatedAtNullsLast(a?.createdAt ?? a?.created_at, b?.createdAt ?? b?.created_at);
    if (tCmp !== 0) return tCmp;
    return compareAscStrings(String(a?.id ?? ''), String(b?.id ?? ''));
  });

  const result = new Map<string, number>();
  sortedForNumbering.forEach((c, idx) => {
    if (c.id) {
      result.set(String(c.id), idx + 1);
    }
  });
  return result;
}

/**
 * Returns a new array preserving the input order while updating each contract's
 * `recordNumber` to match the canonical list-ordered sequence (1..N).
 */
export function assignListOrderedRecordNumbers<T extends ContractLike>(
  contracts: T[],
  customerLists: ListLike[]
): T[] {
  if (!Array.isArray(contracts) || contracts.length === 0) return contracts || [];
  const recMap = computeListOrderedRecordNumberMap(contracts, customerLists);
  return contracts.map((c) => {
    if (!c || !c.id) return c;
    const assigned = recMap.get(String(c.id));
    if (assigned === undefined) return c;
    if (c.recordNumber === assigned && (c.record_number === undefined || c.record_number === assigned)) {
      return c;
    }
    const updated: T = { ...c, recordNumber: assigned };
    if ('record_number' in updated) {
      (updated as any).record_number = assigned;
    }
    return updated;
  });
}
