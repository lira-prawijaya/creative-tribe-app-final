import {
  extractSupabaseErrorMessage,
  isUuid,
  requireSupabaseClient,
  supabase,
} from '../lib/supabaseClient';
import { BankAccountRow, DEFAULT_BANK_ACCOUNT_NAMES } from '../types/bossReport';
import { getTodayISODate, normalizeToIsoDate } from '../utils/format';

const BALANCES_TABLE = 'balances';
const SELECTED_DATE_STORAGE_KEY = 'kkb_selected_balance_as_of_date_v1';

export interface BalancesFetchResult {
  accounts: BankAccountRow[];
  hasSavedBalances: boolean;
}

export interface BalancesStoreSnapshot {
  accounts: BankAccountRow[] | null;
  lastAsOfDate: string;
}

type BalancesListener = (snapshot: BalancesStoreSnapshot) => void;
const listeners = new Set<BalancesListener>();

let storeSnapshot: BalancesStoreSnapshot = {
  accounts: null,
  lastAsOfDate: getSelectedBalanceDateLocal(),
};

let lastNotifiedSignature: string | null = null;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener(storeSnapshot);
  }
}

export function getSelectedBalanceDateLocal(): string {
  if (typeof window === 'undefined') return getTodayISODate();
  try {
    const raw = window.localStorage.getItem(SELECTED_DATE_STORAGE_KEY);
    return normalizeToIsoDate(raw) ?? getTodayISODate();
  } catch {
    return getTodayISODate();
  }
}

export function setSelectedBalanceDateLocal(asOfDate: string): string {
  const clean = normalizeToIsoDate(asOfDate) ?? getTodayISODate();
  if (storeSnapshot.lastAsOfDate !== clean) {
    storeSnapshot = {
      ...storeSnapshot,
      lastAsOfDate: clean,
    };
    lastNotifiedSignature = JSON.stringify(storeSnapshot);
    notifyListeners();
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(SELECTED_DATE_STORAGE_KEY, clean);
    } catch {
      // Ignore storage errors
    }
  }
  return clean;
}

export function getCachedBalances(): BankAccountRow[] | null {
  return storeSnapshot.accounts;
}

export function subscribeBalances(listener: BalancesListener): () => void {
  listeners.add(listener);
  listener(storeSnapshot);
  return () => {
    listeners.delete(listener);
  };
}

interface RawBalanceRow {
  id: string;
  account_name: string | null;
  amount: number | string | null;
}

function mapRawRowsToBankAccounts(rows: RawBalanceRow[]): BankAccountRow[] {
  return rows.map((row, idx) => {
    const num = Number(row.amount ?? 0);
    const safeBalance = Number.isFinite(num) ? Math.round(num) : 0;
    const accountName = String(row.account_name ?? '').trim() || `Rekening ${idx + 1}`;
    return {
      id: String(row.id),
      name: accountName,
      balance: safeBalance,
      ...(idx === 0 ? { isPrimary: true } : {}),
    };
  });
}

/**
 * Single Source of Truth:
 * SELECT id, account_name, amount FROM balances WHERE deleted_at IS NULL
 * Tidak memakai filter date / month / account_id karena kolom tersebut tidak ada di tabel balances.
 */
let inFlightFetchBalances: Promise<BalancesFetchResult> | null = null;

export async function fetchBalances(): Promise<BalancesFetchResult> {
  if (!supabase) {
    throw new Error(
      'Supabase belum dikonfigurasi. Pastikan VITE_SUPABASE_URL dan VITE_SUPABASE_ANON_KEY sudah diisi.'
    );
  }

  if (inFlightFetchBalances) {
    return inFlightFetchBalances;
  }

  inFlightFetchBalances = (async () => {
    const client = requireSupabaseClient();
    const { data, error } = await client
      .from(BALANCES_TABLE)
      .select('id, account_name, amount')
      .is('deleted_at', null)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('[Supabase][balances] select error:', error);
      throw new Error(extractSupabaseErrorMessage(error));
    }

    const rows = (data ?? []) as RawBalanceRow[];
    const accounts = mapRawRowsToBankAccounts(rows);

    const nextSnapshot: BalancesStoreSnapshot = {
      ...storeSnapshot,
      accounts,
    };
    const nextSignature = JSON.stringify(nextSnapshot);
    if (nextSignature !== lastNotifiedSignature) {
      lastNotifiedSignature = nextSignature;
      storeSnapshot = nextSnapshot;
      notifyListeners();
    }

    return {
      accounts: storeSnapshot.accounts ?? accounts,
      hasSavedBalances: accounts.length > 0,
    };
  })().finally(() => {
    inFlightFetchBalances = null;
  });

  return inFlightFetchBalances;
}

/**
 * UPSERT Saldo Awal berdasarkan account_name (atau id):
 * - Jika account_name sudah ada di balances (deleted_at IS NULL) -> UPDATE amount = nominal baru, updated_at = now()
 * - Jika belum ada -> INSERT (account_name, amount)
 */
export async function saveOpeningBalance(params: {
  accountId?: string;
  accountName: string;
  openingBalance: number;
}): Promise<BalancesFetchResult> {
  const cleanName = params.accountName.trim();
  if (!cleanName) {
    throw new Error('Nama rekening tidak boleh kosong.');
  }

  const safeAmount = Number.isFinite(params.openingBalance)
    ? Math.round(params.openingBalance)
    : 0;
  const nowIso = new Date().toISOString();
  const client = requireSupabaseClient();

  let existingId: string | null = null;

  if (params.accountId && isUuid(params.accountId)) {
    const { data: byIdRows, error: byIdErr } = await client
      .from(BALANCES_TABLE)
      .select('id, account_name')
      .eq('id', params.accountId)
      .is('deleted_at', null)
      .limit(1);

    if (byIdErr) {
      console.error('[Supabase][balances] select by id error:', byIdErr);
      throw new Error(extractSupabaseErrorMessage(byIdErr));
    }
    if (byIdRows && byIdRows.length > 0) {
      existingId = String((byIdRows[0] as { id: string }).id);
    }
  }

  if (!existingId) {
    const { data: byNameRows, error: byNameErr } = await client
      .from(BALANCES_TABLE)
      .select('id, account_name')
      .eq('account_name', cleanName)
      .is('deleted_at', null)
      .limit(1);

    if (byNameErr) {
      console.error('[Supabase][balances] select by account_name error:', byNameErr);
      throw new Error(extractSupabaseErrorMessage(byNameErr));
    }
    if (byNameRows && byNameRows.length > 0) {
      existingId = String((byNameRows[0] as { id: string }).id);
    }
  }

  if (existingId) {
    const { data: updatedData, error: updateErr } = await client
      .from(BALANCES_TABLE)
      .update({
        amount: safeAmount,
        updated_at: nowIso,
      })
      .eq('id', existingId)
      .is('deleted_at', null)
      .select('id, account_name, amount');

    if (updateErr) {
      console.error('[Supabase][balances] update amount error:', updateErr);
      throw new Error(extractSupabaseErrorMessage(updateErr));
    }
    if (!updatedData || updatedData.length === 0) {
      const rlsErr = new Error(
        '0 baris terupdate di tabel balances. Periksa RLS policy UPDATE pada tabel balances di Supabase.'
      );
      console.error('[Supabase][balances]', rlsErr);
      throw rlsErr;
    }
  } else {
    const { data: insertedData, error: insertErr } = await client
      .from(BALANCES_TABLE)
      .insert([
        {
          account_name: cleanName,
          amount: safeAmount,
        },
      ])
      .select('id, account_name, amount');

    if (insertErr) {
      console.error('[Supabase][balances] insert balance error:', insertErr);
      throw new Error(extractSupabaseErrorMessage(insertErr));
    }
    if (!insertedData || insertedData.length === 0) {
      const rlsErr = new Error(
        '0 baris tersimpan di tabel balances. Periksa RLS policy INSERT pada tabel balances di Supabase.'
      );
      console.error('[Supabase][balances]', rlsErr);
      throw rlsErr;
    }
  }

  return fetchBalances();
}

export async function saveAllOpeningBalances(
  accounts: BankAccountRow[]
): Promise<BalancesFetchResult> {
  for (const acc of accounts) {
    await saveOpeningBalance({
      accountId: acc.id,
      accountName: acc.name,
      openingBalance: acc.balance,
    });
  }
  return fetchBalances();
}

export async function addAccountAndOpeningBalance(params: {
  name: string;
  openingBalance: number;
}): Promise<BalancesFetchResult> {
  const cleanName = params.name.trim();
  if (!cleanName) {
    throw new Error('Nama rekening wajib diisi.');
  }

  const safeAmount = Number.isFinite(params.openingBalance)
    ? Math.round(params.openingBalance)
    : 0;
  const client = requireSupabaseClient();

  const { data: dupRows, error: dupErr } = await client
    .from(BALANCES_TABLE)
    .select('id, account_name')
    .eq('account_name', cleanName)
    .is('deleted_at', null)
    .limit(1);

  if (dupErr) {
    console.error('[Supabase][balances] check duplicate account_name error:', dupErr);
    throw new Error(extractSupabaseErrorMessage(dupErr));
  }
  if (dupRows && dupRows.length > 0) {
    throw new Error(`Rekening "${cleanName}" sudah ada di tabel balances.`);
  }

  const { data: insertedData, error: insertErr } = await client
    .from(BALANCES_TABLE)
    .insert([
      {
        account_name: cleanName,
        amount: safeAmount,
      },
    ])
    .select('id, account_name, amount');

  if (insertErr) {
    console.error('[Supabase][balances] add account insert error:', insertErr);
    throw new Error(extractSupabaseErrorMessage(insertErr));
  }
  if (!insertedData || insertedData.length === 0) {
    const rlsErr = new Error(
      '0 baris tersimpan di tabel balances. Periksa RLS policy INSERT pada tabel balances di Supabase.'
    );
    console.error('[Supabase][balances]', rlsErr);
    throw rlsErr;
  }

  return fetchBalances();
}

export async function seedDefaultAccountsToBalances(): Promise<BalancesFetchResult> {
  const client = requireSupabaseClient();
  const { data: existingRows, error: selErr } = await client
    .from(BALANCES_TABLE)
    .select('id, account_name')
    .is('deleted_at', null);

  if (selErr) {
    console.error('[Supabase][balances] seed check error:', selErr);
    throw new Error(extractSupabaseErrorMessage(selErr));
  }

  const existingNames = new Set(
    ((existingRows ?? []) as Array<{ account_name: string | null }>).map((r) =>
      String(r.account_name ?? '').trim().toLowerCase()
    )
  );

  const toInsert = DEFAULT_BANK_ACCOUNT_NAMES.filter(
    (name) => !existingNames.has(name.trim().toLowerCase())
  ).map((name) => ({
    account_name: name,
    amount: 0,
  }));

  if (toInsert.length > 0) {
    const { data: insertedData, error: insertErr } = await client
      .from(BALANCES_TABLE)
      .insert(toInsert)
      .select('id, account_name, amount');

    if (insertErr) {
      console.error('[Supabase][balances] seed default accounts error:', insertErr);
      throw new Error(extractSupabaseErrorMessage(insertErr));
    }
    if (!insertedData || insertedData.length === 0) {
      const rlsErr = new Error(
        '0 baris tersimpan saat mengisi rekening default ke tabel balances. Periksa RLS policy INSERT di Supabase.'
      );
      console.error('[Supabase][balances]', rlsErr);
      throw rlsErr;
    }
  }

  return fetchBalances();
}

export async function renameBankAccount(params: {
  accountId: string;
  oldName: string;
  newName: string;
}): Promise<BalancesFetchResult> {
  const cleanNewName = params.newName.trim();
  if (!cleanNewName) {
    throw new Error('Nama rekening wajib diisi.');
  }

  const nowIso = new Date().toISOString();
  const client = requireSupabaseClient();

  let query = client
    .from(BALANCES_TABLE)
    .update({
      account_name: cleanNewName,
      updated_at: nowIso,
    })
    .is('deleted_at', null);

  if (isUuid(params.accountId)) {
    query = query.eq('id', params.accountId);
  } else {
    query = query.eq('account_name', params.oldName);
  }

  const { data: updatedData, error } = await query.select('id, account_name, amount');
  if (error) {
    console.error('[Supabase][balances] rename account error:', error);
    throw new Error(extractSupabaseErrorMessage(error));
  }
  if (!updatedData || updatedData.length === 0) {
    const rlsErr = new Error(
      '0 baris terupdate saat ubah nama rekening di tabel balances. Periksa RLS policy UPDATE atau data rekening di Supabase.'
    );
    console.error('[Supabase][balances]', rlsErr);
    throw rlsErr;
  }

  return fetchBalances();
}

/**
 * Soft delete: UPDATE balances SET deleted_at = now(), updated_at = now()
 * Tidak melakukan DELETE fisik.
 */
export async function deleteBankAccount(params: {
  accountId: string;
  accountName: string;
  deletedByEmail?: string;
  deletedReason?: string;
}): Promise<BalancesFetchResult> {
  const nowIso = new Date().toISOString();
  const client = requireSupabaseClient();

  const patch: Record<string, unknown> = {
    deleted_at: nowIso,
    updated_at: nowIso,
  };
  if (params.deletedByEmail?.trim()) {
    patch.deleted_by_email = params.deletedByEmail.trim();
  }
  if (params.deletedReason?.trim()) {
    patch.deleted_reason = params.deletedReason.trim();
  }

  let query = client
    .from(BALANCES_TABLE)
    .update(patch)
    .is('deleted_at', null);

  if (isUuid(params.accountId)) {
    query = query.eq('id', params.accountId);
  } else {
    query = query.eq('account_name', params.accountName);
  }

  const { data: deletedData, error } = await query.select('id');
  if (error) {
    console.error('[Supabase][balances] soft delete error:', error);
    throw new Error(extractSupabaseErrorMessage(error));
  }
  if (!deletedData || deletedData.length === 0) {
    const rlsErr = new Error(
      '0 baris terhapus (soft delete) di tabel balances. Periksa RLS policy UPDATE pada tabel balances di Supabase.'
    );
    console.error('[Supabase][balances]', rlsErr);
    throw rlsErr;
  }

  return fetchBalances();
}
