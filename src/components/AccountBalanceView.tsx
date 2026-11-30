import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, X } from 'lucide-react';
import {
  addAccountAndOpeningBalance,
  deleteBankAccount,
  fetchBalances,
  getCachedBalances,
  getSelectedBalanceDateLocal,
  renameBankAccount,
  saveAllOpeningBalances,
  saveOpeningBalance as saveOpeningBalanceToBalances,
  seedDefaultAccountsToBalances,
  setSelectedBalanceDateLocal,
  subscribeBalances,
} from '../services/balanceService';
import { createDefaultBossReportMonth } from '../services/bossReportService';
import { BankAccountRow, BossReportMonthData } from '../types/bossReport';
import { ClientInvoice } from '../types/clientInvoice';
import { InvestmentAsset } from '../types/investment';
import { OpexItem } from '../types/opex';
import { PurchaseOrder } from '../types/po';
import { ProjectionManualItem } from '../types/projectionManualItem';
import {
  addMonthsToKey,
  computeBalanceAccountDetails,
  computeBossReportViewModel,
  formatBossMonthFullLabel,
  normalizeMonthKeyYYYYMM,
} from '../utils/bossReportCalc';
import { formatIDR, getTodayISODate, normalizeToIsoDate } from '../utils/format';
import { AccountBalanceTableCard } from './AccountBalanceTableCard';
import { PeriodeSelector } from './PeriodeSelector';

interface AccountBalanceViewProps {
  orders: PurchaseOrder[];
  clientInvoices: ClientInvoice[];
  opexItems?: OpexItem[];
  investments?: InvestmentAsset[];
  projectionManualItems?: ProjectionManualItem[];
  bossReportMonths: Record<string, BossReportMonthData>;
  selectedMonthKey?: string;
  cutoffPeriod?: string;
  onChangeMonthKey?: (monthKey: string) => void;
  onSaveBossReportMonth?: (monthData: BossReportMonthData) => Promise<void>;
  onBackToProjection: () => void;
  onGoToBalance: () => void;
  isLoading: boolean;
  canEdit?: boolean;
}

function formatSignedCurrency(amount: number): string {
  const abs = formatIDR(Math.abs(amount));
  return amount < 0 ? `-Rp ${abs}` : `Rp ${abs}`;
}

export const AccountBalanceView: React.FC<AccountBalanceViewProps> = ({
  orders,
  clientInvoices,
  opexItems = [],
  investments = [],
  projectionManualItems = [],
  bossReportMonths,
  selectedMonthKey: controlledMonthKey,
  cutoffPeriod: controlledCutoffPeriod,
  onChangeMonthKey,
  onBackToProjection,
  onGoToBalance,
  isLoading,
  canEdit = true,
}) => {
  const defaultMonthKey = useMemo(() => getTodayISODate().slice(0, 7), []);
  const cutoffPeriod = useMemo(
    () => normalizeMonthKeyYYYYMM(controlledCutoffPeriod ?? defaultMonthKey),
    [controlledCutoffPeriod, defaultMonthKey]
  );
  const [localMonthKey, setLocalMonthKey] = useState<string>(
    controlledMonthKey ?? defaultMonthKey
  );
  const selectedMonthKey = controlledMonthKey ?? localMonthKey;
  const setSelectedMonthKey = (nextMonthKey: string) => {
    setLocalMonthKey(nextMonthKey);
    onChangeMonthKey?.(nextMonthKey);
  };

  const [asOfDate, setAsOfDate] = useState<string>(() => getSelectedBalanceDateLocal());
  const [liveAccounts, setLiveAccounts] = useState<BankAccountRow[] | null>(
    () => getCachedBalances()
  );
  const [loadingBalances, setLoadingBalances] = useState<boolean>(false);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToast({ type, text });
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 5500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const baseMonthData: BossReportMonthData = useMemo(
    () => bossReportMonths[selectedMonthKey] ?? createDefaultBossReportMonth(selectedMonthKey),
    [bossReportMonths, selectedMonthKey]
  );

  const hasLiveAccountsRef = useRef(liveAccounts !== null);
  hasLiveAccountsRef.current = liveAccounts !== null;

  const loadBalancesFromSupabase = useCallback(async () => {
    if (!hasLiveAccountsRef.current) {
      setLoadingBalances(true);
    }
    try {
      const res = await fetchBalances();
      setLiveAccounts(res.accounts);
      setErrorMsg(null);
      return res;
    } catch (err) {
      console.error('[AccountBalanceView] Gagal memuat tabel balances:', err);
      const message = err instanceof Error ? err.message : String(err);
      const fullErr = `Gagal: ${message}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      return null;
    } finally {
      setLoadingBalances(false);
    }
  }, [showToast]);

  useEffect(() => {
    const unsub = subscribeBalances((snapshot) => {
      if (snapshot.accounts !== null) {
        setLiveAccounts(snapshot.accounts);
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    void loadBalancesFromSupabase();
  }, [loadBalancesFromSupabase]);

  const effectiveMonthData: BossReportMonthData = useMemo(() => {
    // Sumber data tunggal: tabel `balances` (jika 0 records -> list kosong [])
    const accountsToUse = liveAccounts ?? [];
    const sum = accountsToUse.reduce(
      (s, a) => s + (Number.isFinite(a.balance) ? a.balance : 0),
      0
    );
    const { manualOpeningBalance: _ignored, ...rest } = baseMonthData;
    void _ignored;
    return {
      ...rest,
      asOfDate,
      accounts: accountsToUse,
      // Pastikan saat total saldo di tabel balances = 0, tidak menimpa dari bulan lalu
      ...(sum === 0 ? { manualOpeningBalance: 0 } : {}),
    };
  }, [baseMonthData, liveAccounts, asOfDate]);

  const viewModel = useMemo(
    () =>
      computeBossReportViewModel(
        selectedMonthKey,
        effectiveMonthData,
        orders,
        clientInvoices,
        opexItems,
        investments,
        bossReportMonths,
        { cutoffPeriod, projectionManualItems }
      ),
    [
      selectedMonthKey,
      effectiveMonthData,
      orders,
      clientInvoices,
      opexItems,
      investments,
      bossReportMonths,
      cutoffPeriod,
      projectionManualItems,
    ]
  );

  const balanceAccounts = useMemo(
    () => computeBalanceAccountDetails(viewModel),
    [viewModel]
  );

  const handleUpdateAsOfDate = async (nextDate: string): Promise<boolean> => {
    const cleanDate = normalizeToIsoDate(nextDate);
    if (!cleanDate) {
      const msg = 'Format tanggal saldo rekening tidak valid.';
      setErrorMsg(`Gagal: ${msg}`);
      showToast('error', `Gagal: ${msg}`);
      throw new Error(msg);
    }

    try {
      setErrorMsg(null);
      setSelectedBalanceDateLocal(cleanDate);
      setAsOfDate(cleanDate);
      // Tabel balances tidak memiliki kolom date: tetap SELECT tanpa filter tanggal
      const res = await fetchBalances();
      setLiveAccounts(res.accounts);
      setFeedback(`Label tanggal diubah ke Per ${cleanDate} (menampilkan saldo terbaru dari balances).`);
      showToast('success', 'Tanggal tampilan berhasil diperbarui.');
      window.setTimeout(() => setFeedback(null), 3500);
      return true;
    } catch (err) {
      console.error('[AccountBalanceView] handleUpdateAsOfDate error:', err);
      const errMsg = err instanceof Error ? err.message : String(err);
      const fullErr = `Gagal: ${errMsg}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      throw new Error(fullErr);
    }
  };

  const saveOpeningBalance = async (
    accId: string,
    nextBalance: number
  ): Promise<boolean> => {
    if (!canEdit) return false;
    const targetAcc = balanceAccounts.find((a) => a.id === accId);
    if (!targetAcc) {
      const fullErr = 'Gagal: Rekening tidak ditemukan di daftar balances.';
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      throw new Error(fullErr);
    }

    try {
      setErrorMsg(null);
      const refreshed = await saveOpeningBalanceToBalances({
        accountId: accId,
        accountName: targetAcc.name,
        openingBalance: nextBalance,
      });
      setLiveAccounts(refreshed.accounts);
      const msg = `Saldo Awal ${targetAcc.name} berhasil disimpan.`;
      setFeedback(msg);
      showToast('success', msg);
      window.setTimeout(() => setFeedback(null), 3500);
      return true;
    } catch (error) {
      console.error('[AccountBalanceView] saveOpeningBalance error:', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const fullErr = `Gagal: ${errMsg}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      throw new Error(fullErr);
    }
  };

  const handleSaveOpeningBalance = async (
    accId: string,
    patch: Partial<Pick<BankAccountRow, 'name' | 'balance'>>
  ): Promise<boolean> => {
    if (!canEdit) return false;

    if (patch.balance !== undefined) {
      return saveOpeningBalance(accId, patch.balance);
    }

    if (patch.name !== undefined) {
      const targetAcc = balanceAccounts.find((a) => a.id === accId);
      const oldName = targetAcc?.name ?? '';
      try {
        setErrorMsg(null);
        const refreshed = await renameBankAccount({
          accountId: accId,
          oldName,
          newName: patch.name,
        });
        setLiveAccounts(refreshed.accounts);
        const msg = 'Nama rekening berhasil diperbarui.';
        setFeedback(msg);
        showToast('success', msg);
        window.setTimeout(() => setFeedback(null), 3500);
        return true;
      } catch (error) {
        console.error('[AccountBalanceView] renameBankAccount error:', error);
        const errMsg = error instanceof Error ? error.message : String(error);
        const fullErr = `Gagal: ${errMsg}`;
        setErrorMsg(fullErr);
        showToast('error', fullErr);
        throw new Error(fullErr);
      }
    }

    return false;
  };

  const handleAddAccount = async (
    name: string,
    balance: number
  ): Promise<boolean> => {
    if (!canEdit) return false;
    const trimmedName = name.trim();
    if (!trimmedName) {
      const msg = 'Gagal: Nama rekening wajib diisi.';
      setErrorMsg(msg);
      showToast('error', msg);
      throw new Error(msg);
    }

    try {
      setErrorMsg(null);
      const refreshed = await addAccountAndOpeningBalance({
        name: trimmedName,
        openingBalance: balance,
      });
      setLiveAccounts(refreshed.accounts);
      const msg = `Rekening "${trimmedName}" berhasil ditambahkan.`;
      setFeedback(msg);
      showToast('success', msg);
      window.setTimeout(() => setFeedback(null), 3500);
      return true;
    } catch (error) {
      console.error('[AccountBalanceView] handleAddAccount error:', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const fullErr = `Gagal: ${errMsg}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      throw new Error(fullErr);
    }
  };

  const handleSeedDefaultAccounts = async (): Promise<boolean> => {
    if (!canEdit) return false;
    try {
      setErrorMsg(null);
      const refreshed = await seedDefaultAccountsToBalances();
      setLiveAccounts(refreshed.accounts);
      const msg = '5 rekening default berhasil disimpan ke tabel balances.';
      setFeedback(msg);
      showToast('success', msg);
      window.setTimeout(() => setFeedback(null), 3500);
      return true;
    } catch (error) {
      console.error('[AccountBalanceView] handleSeedDefaultAccounts error:', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const fullErr = `Gagal: ${errMsg}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      throw new Error(fullErr);
    }
  };

  const handleDeleteAccount = async (accId: string): Promise<boolean> => {
    if (!canEdit) return false;
    const targetAcc = balanceAccounts.find((a) => a.id === accId);
    try {
      setErrorMsg(null);
      const refreshed = await deleteBankAccount({
        accountId: accId,
        accountName: targetAcc?.name ?? '',
      });
      setLiveAccounts(refreshed.accounts);
      const msg = 'Rekening berhasil dihapus.';
      setFeedback(msg);
      showToast('success', msg);
      window.setTimeout(() => setFeedback(null), 3500);
      return true;
    } catch (error) {
      console.error('[AccountBalanceView] handleDeleteAccount error:', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const fullErr = `Gagal: ${errMsg}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
      throw new Error(fullErr);
    }
  };

  const handleCopyPreviousMonth = async () => {
    if (!canEdit) return;
    const prevKey = addMonthsToKey(selectedMonthKey, -1);
    const prevMonth = bossReportMonths[prevKey];
    const prevLabel = formatBossMonthFullLabel(prevKey);

    const prevVm = computeBossReportViewModel(
      prevKey,
      prevMonth ?? createDefaultBossReportMonth(prevKey),
      orders,
      clientInvoices,
      opexItems,
      investments,
      bossReportMonths
    );
    const prevEndingAccounts = computeBalanceAccountDetails(prevVm);
    const prevEndingRealisasi = prevVm.endingBalanceRealisasi;

    if (!prevMonth && prevEndingRealisasi === 0) {
      setFeedback(`Belum ada data saldo rekening di ${prevLabel} untuk disalin.`);
      window.setTimeout(() => setFeedback(null), 4000);
      return;
    }

    const copiedAccounts: BankAccountRow[] =
      prevEndingAccounts.length > 0
        ? prevEndingAccounts.map((acc) => ({
            id: acc.id,
            name: acc.name,
            balance: acc.endingBalance,
            ...(acc.isPrimary ? { isPrimary: true } : {}),
          }))
        : (liveAccounts ?? []).map((acc, idx) => ({
            ...acc,
            balance: idx === 0 ? prevEndingRealisasi : 0,
          }));

    if (copiedAccounts.length === 0) {
      const msg = 'Gagal: Belum ada rekening di tabel balances. Tambahkan rekening terlebih dahulu.';
      setErrorMsg(msg);
      showToast('error', msg);
      return;
    }

    try {
      setErrorMsg(null);
      const refreshed = await saveAllOpeningBalances(copiedAccounts);
      setLiveAccounts(refreshed.accounts);
      const msg = `Saldo Akhir ${prevLabel} (${formatSignedCurrency(
        prevEndingRealisasi
      )}) disalin ke tabel balances.`;
      setFeedback(msg);
      showToast('success', msg);
      window.setTimeout(() => setFeedback(null), 4500);
    } catch (error) {
      console.error('[AccountBalanceView] handleCopyPreviousMonth error:', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const fullErr = `Gagal: ${errMsg}`;
      setErrorMsg(fullErr);
      showToast('error', fullErr);
    }
  };

  const showInitialSkeleton =
    (isLoading &&
      orders.length === 0 &&
      clientInvoices.length === 0 &&
      opexItems.length === 0 &&
      investments.length === 0 &&
      liveAccounts === null) ||
    (loadingBalances && liveAccounts === null);

  if (showInitialSkeleton) {
    return (
      <div className="space-y-4">
        <div className="h-14 bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="h-80 bg-white border border-slate-200 rounded-xl animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Compact Period Bar */}
      <div className="bg-white border border-slate-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <PeriodeSelector
          monthKey={selectedMonthKey}
          onChangeMonthKey={setSelectedMonthKey}
          ariaLabelPrefix="saldo rekening"
        />

        {canEdit && (
          <button
            type="button"
            onClick={() => void handleCopyPreviousMonth()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            title="Salin Saldo Akhir bulan lalu menjadi Saldo Awal per rekening"
          >
            <Copy className="w-3.5 h-3.5" />
            Copy Bulan Lalu
          </button>
        )}
      </div>

      {feedback && (
        <div className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-2.5 text-xs text-blue-900 flex items-center justify-between gap-2">
          <span>{feedback}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="font-semibold hover:underline shrink-0 cursor-pointer"
          >
            Tutup
          </button>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 rounded-xl px-4 py-2.5 text-xs text-red-700 flex items-center justify-between gap-2"
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="font-semibold hover:underline shrink-0 cursor-pointer"
          >
            Tutup
          </button>
        </div>
      )}

      <AccountBalanceTableCard
        asOfDate={asOfDate}
        accounts={balanceAccounts}
        totalOpeningBalance={viewModel.saldoAwal}
        totalEndingBalance={viewModel.endingBalanceRealisasi}
        isBossMode={!canEdit}
        onUpdateAsOfDate={handleUpdateAsOfDate}
        onUpdateAccount={handleSaveOpeningBalance}
        onAddAccount={handleAddAccount}
        onDeleteAccount={handleDeleteAccount}
        onSeedDefaultAccounts={handleSeedDefaultAccounts}
        onBackToProjection={onBackToProjection}
        onGoToBalance={onGoToBalance}
      />

      {toast && (
        <div className="fixed bottom-5 right-5 z-[60] max-w-md pointer-events-auto">
          <div
            role="status"
            className={`flex items-start gap-2.5 px-4 py-3 rounded-xl shadow-lg border text-xs font-semibold ${
              toast.type === 'success'
                ? 'bg-emerald-900 text-white border-emerald-700'
                : 'bg-red-700 text-white border-red-600'
            }`}
          >
            {toast.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-red-200 shrink-0 mt-0.5" />
            )}
            <span className="flex-1 leading-relaxed break-words">{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Tutup notifikasi"
              className="p-0.5 rounded hover:bg-white/15 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
