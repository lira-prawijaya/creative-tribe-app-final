import * as XLSX from 'xlsx';
import { BossReportMonthData } from '../types/bossReport';
import { ClientInvoice } from '../types/clientInvoice';
import { INVESTMENT_PAYMENT_METHODS, InvestmentAsset } from '../types/investment';
import { PO_STATUS_META, PurchaseOrder } from '../types/po';
import {
  formatBossMonthFullLabel,
  getEffectiveInvestmentRemainingPrincipal,
} from './bossReportCalc';
import {
  getClientInvoiceEffectiveStatus,
  isClientInvoiceOverdue,
  resolveClientInvoiceGrossNominal,
  resolveClientInvoiceNominal,
} from './clientInvoiceFormat';
import {
  formatPaymentTermsLabel,
  getEffectiveDueDate,
  getRemainingDays,
  getTodayISODate,
  getVendorPOEffectiveCostAmount,
  hasVendorInvoice,
  normalizeToIsoDate,
} from './format';
import {
  buildInvestmentSchedule,
  computeAnnuityMonthlyInstallment,
  computeInvestmentPortfolioTotals,
  getEffectiveAssetEndDate,
} from './investmentCalc';

export function formatDateDDMMYYYY(rawDate?: string): string {
  const iso = normalizeToIsoDate(rawDate);
  if (!iso) return '-';
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '-';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function formatExportFilenameTimestamp(date: Date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}_${hh}${min}`;
}

const CURRENCY_FORMAT = '"Rp "#,##0';

const HEADER_CELL_STYLE = {
  font: { bold: true, color: { rgb: '14532D' } },
  fill: { patternType: 'solid', fgColor: { rgb: 'DCFCE7' } },
};

const BOLD_CELL_STYLE = {
  font: { bold: true },
};

const TOTAL_CELL_STYLE = {
  font: { bold: true },
  fill: { patternType: 'solid', fgColor: { rgb: 'F1F5F9' } },
};

function estimateCellCharWidth(value: string | number | undefined, isCurrency: boolean): number {
  if (typeof value === 'number') {
    const formatted = Math.round(value).toLocaleString('en-US');
    return isCurrency ? formatted.length + 4 : formatted.length;
  }
  return String(value ?? '').length;
}

function finalizeSheetFormatting(
  ws: XLSX.WorkSheet,
  aoa: Array<Array<string | number>>,
  options: {
    headerRowIndex: number;
    totalRowIndex?: number;
    currencyColIndices: number[];
    skipRow0AutoWidth?: boolean;
  }
): void {
  const { headerRowIndex, totalRowIndex, currencyColIndices, skipRow0AutoWidth = true } = options;
  const currencySet = new Set(currencyColIndices);
  const colCount = aoa.reduce((max, row) => Math.max(max, row.length), 0);

  const cols: XLSX.ColInfo[] = [];
  for (let c = 0; c < colCount; c += 1) {
    let maxLen = 10;
    for (let r = 0; r < aoa.length; r += 1) {
      if (skipRow0AutoWidth && r === 0) continue;
      const val = aoa[r]?.[c];
      const len = estimateCellCharWidth(val, currencySet.has(c) && r > headerRowIndex);
      if (len > maxLen) maxLen = len;
    }
    cols.push({ wch: Math.min(54, Math.max(10, maxLen + 4)) });
  }
  ws['!cols'] = cols;

  // Title row bold
  const titleCell = ws[XLSX.utils.encode_cell({ r: 0, c: 0 })] as
    | (XLSX.CellObject & { s?: unknown })
    | undefined;
  if (titleCell) {
    titleCell.s = BOLD_CELL_STYLE;
  }

  // Header row bold + light green fill
  for (let c = 0; c < colCount; c += 1) {
    const ref = XLSX.utils.encode_cell({ r: headerRowIndex, c });
    const cell = ws[ref] as (XLSX.CellObject & { s?: unknown }) | undefined;
    if (cell) {
      cell.s = HEADER_CELL_STYLE;
    }
  }

  // Currency number format on data + total rows
  for (let r = headerRowIndex + 1; r < aoa.length; r += 1) {
    const isTotalRow = totalRowIndex !== undefined && r === totalRowIndex;
    for (let c = 0; c < colCount; c += 1) {
      const ref = XLSX.utils.encode_cell({ r, c });
      const cell = ws[ref] as (XLSX.CellObject & { s?: unknown }) | undefined;
      if (!cell) continue;
      if (currencySet.has(c) && typeof cell.v === 'number') {
        cell.t = 'n';
        cell.z = CURRENCY_FORMAT;
      }
      if (isTotalRow) {
        cell.s = TOTAL_CELL_STYLE;
      }
    }
  }
}

function formatClientTermsForExcel(inv: ClientInvoice): string {
  if (inv.status === 'Draft') return '-';
  if (inv.paymentTermsMode === 'MANUAL') return 'Custom';
  if (typeof inv.paymentTermsDays === 'number' && Number.isFinite(inv.paymentTermsDays)) {
    return `NET ${inv.paymentTermsDays}`;
  }
  return '-';
}

function formatClientSisaHariForExcel(inv: ClientInvoice): string {
  const eff = getClientInvoiceEffectiveStatus(inv);
  if (eff === 'Void') return 'VOID / DIREVISI';
  if (eff === 'Paid') {
    return inv.paidDate ? `LUNAS (${formatDateDDMMYYYY(inv.paidDate)})` : 'LUNAS';
  }
  if (eff === 'Reschedule') return '-';
  if (eff === 'Draft') return 'Belum dikirim';
  const remDays = inv.dueDate ? getRemainingDays(inv.dueDate) : null;
  if (remDays === null) return '-';
  if (remDays < 0) return `OVERDUE / TELAT ${Math.abs(remDays)} Hari`;
  if (remDays === 0) return 'Jatuh Tempo Hari Ini';
  if (remDays <= 7) return `Sisa ${remDays} hari`;
  return `${remDays} hari lagi`;
}

function formatClientStatusForExcel(inv: ClientInvoice): string {
  const eff = getClientInvoiceEffectiveStatus(inv);
  if (eff === 'Void') return 'VOID / DIREVISI';
  if (eff === 'Paid') return 'PAID';
  if (eff === 'Reschedule') {
    return inv.rescheduledToMonth
      ? `DIPENDING KE ${formatBossMonthFullLabel(inv.rescheduledToMonth)}`
      : 'DIPENDING';
  }
  if (eff === 'Draft') return 'DRAFT';
  if (isClientInvoiceOverdue(inv)) return 'OVERDUE';
  return 'SENT / UNPAID';
}

export function exportClientInvoicesToExcel(invoices: ClientInvoice[]): void {
  const todayISO = getTodayISODate();
  const timestamp = formatExportFilenameTimestamp();

  const aoa: Array<Array<string | number>> = [
    [`Laporan Invoice Client - PT Kreatif Kebanggaan Bangsa - Export ${formatDateDDMMYYYY(todayISO)}`],
    [],
    [
      'No. Invoice',
      'Client',
      'Project',
      'Tgl Invoice',
      'Tgl Kirim',
      'Terms',
      'Jatuh Tempo',
      'Total',
      'Gross',
      'Sisa Hari',
      'Status',
    ],
  ];

  let totalNetSum = 0;
  let totalGrossSum = 0;

  for (const inv of invoices) {
    const eff = getClientInvoiceEffectiveStatus(inv);
    const isPending = eff === 'Reschedule';
    const netAmount = isPending ? 0 : resolveClientInvoiceNominal(inv);
    const grossAmount = isPending ? 0 : resolveClientInvoiceGrossNominal(inv);
    totalNetSum += netAmount;
    totalGrossSum += grossAmount;

    const sentISO = inv.sentDate || (inv.status !== 'Draft' ? todayISO : '');
    const sentLabel = sentISO ? formatDateDDMMYYYY(sentISO) : 'Belum dikirim';
    const projectLabel = inv.projectNumber
      ? `${inv.projectName} (${inv.projectNumber})`
      : inv.projectName;

    aoa.push([
      inv.invoiceNumber,
      inv.clientName,
      projectLabel,
      formatDateDDMMYYYY(inv.invoiceDate),
      sentLabel,
      formatClientTermsForExcel(inv),
      inv.dueDate ? formatDateDDMMYYYY(inv.dueDate) : '-',
      netAmount,
      grossAmount,
      formatClientSisaHariForExcel(inv),
      formatClientStatusForExcel(inv),
    ]);
  }

  const totalRowIndex = aoa.length;
  aoa.push(['TOTAL', '', '', '', '', '', '', totalNetSum, totalGrossSum, '', '']);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  finalizeSheetFormatting(ws, aoa, {
    headerRowIndex: 2,
    totalRowIndex,
    currencyColIndices: [7, 8],
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Invoice Client');
  XLSX.writeFile(wb, `Invoice_Client_${timestamp}.xlsx`);
}

function formatPOSisaHariForExcel(po: PurchaseOrder): string {
  if (po.status === 'Paid') return 'LUNAS';
  if (!hasVendorInvoice(po)) return '-';
  const effectiveDueDate = getEffectiveDueDate(po);
  const remainingDays = getRemainingDays(effectiveDueDate);
  if (remainingDays === null) return '-';
  if (remainingDays < 0) return `OVERDUE / TELAT ${Math.abs(remainingDays)} Hari`;
  if (remainingDays <= 7) {
    return `Jatuh Tempo Sebentar Lagi (${remainingDays === 0 ? 'Hari Ini' : `${remainingDays} hr`})`;
  }
  return `${remainingDays} hari lagi`;
}

function formatPOStatusForExcel(po: PurchaseOrder): string {
  if (po.status === 'Reschedule') {
    return po.rescheduledToMonth
      ? `DIPENDING KE ${formatBossMonthFullLabel(po.rescheduledToMonth)}`
      : 'DIPENDING';
  }
  if (po.status === 'Invoiced' && po.revisionSubStatus) {
    if (po.revisionSubStatus === 'Menunggu Konfirmasi') return 'MENUNGGU KONFIRMASI';
    if (po.revisionSubStatus === 'Menunggu Pembayaran Ulang') return 'MENUNGGU PEMBAYARAN ULANG';
    return 'SUDAH DITAGIH - Revisi';
  }
  return PO_STATUS_META[po.status]?.label ?? po.status;
}

export function exportPurchaseOrdersToExcel(orders: PurchaseOrder[]): void {
  const todayISO = getTodayISODate();
  const timestamp = formatExportFilenameTimestamp();

  const aoa: Array<Array<string | number>> = [
    [`Laporan PO Vendor - PT Kreatif Kebanggaan Bangsa - Export ${formatDateDDMMYYYY(todayISO)}`],
    [],
    [
      'No. PO',
      'Tanggal PO',
      'Vendor',
      'Project',
      'Payment Terms',
      'Tanggal Invoice',
      'Jatuh Tempo',
      'Sisa Hari',
      'Total Amount',
      'Status',
    ],
  ];

  let totalAmountSum = 0;

  for (const po of orders) {
    const isPending = po.status === 'Reschedule';
    const invoiced = hasVendorInvoice(po);
    const effectiveDueDate = getEffectiveDueDate(po);
    const amount = isPending ? 0 : getVendorPOEffectiveCostAmount(po);
    totalAmountSum += amount;

    const projectLabel = po.projectNumber
      ? `${po.projectName} (${po.projectNumber})`
      : po.projectName;

    aoa.push([
      po.poNumber,
      formatDateDDMMYYYY(po.poDate),
      po.vendorName,
      projectLabel,
      invoiced ? formatPaymentTermsLabel(po.paymentTermsDays, po.paymentTermsMode) : '-',
      invoiced && po.invoiceDate ? formatDateDDMMYYYY(po.invoiceDate) : '-',
      invoiced && effectiveDueDate ? formatDateDDMMYYYY(effectiveDueDate) : '-',
      formatPOSisaHariForExcel(po),
      amount,
      formatPOStatusForExcel(po),
    ]);
  }

  const totalRowIndex = aoa.length;
  aoa.push(['TOTAL', '', '', '', '', '', '', '', totalAmountSum, '']);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  finalizeSheetFormatting(ws, aoa, {
    headerRowIndex: 2,
    totalRowIndex,
    currencyColIndices: [8],
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'PO Vendor');
  XLSX.writeFile(wb, `PO_Vendor_${timestamp}.xlsx`);
}

function getInvestmentMonthlyBungaForExcel(asset: InvestmentAsset): number {
  if (asset.interestInputType === 'PERCENT') {
    const monthlyRate = Math.max(0, Number(asset.monthlyInterestRate) || 0) / 100;
    return Math.round(Math.max(0, Number(asset.principalAmount) || 0) * monthlyRate);
  }
  if (asset.paymentMethod === 'FULL_BALLOON') {
    const tenor = Math.max(1, Math.round(Number(asset.tenorMonths) || 1));
    return Math.round(Math.max(0, Number(asset.monthlyInterestAmount) || 0) / tenor);
  }
  if (asset.paymentMethod === 'ANUITAS') {
    if ((asset.monthlyInstallment || 0) > 0) {
      return Math.round(asset.monthlyInstallment);
    }
    if ((asset.monthlyInterestRate || 0) > 0) {
      return computeAnnuityMonthlyInstallment({
        principalAmount: asset.principalAmount,
        monthlyInterestRate: asset.monthlyInterestRate,
        tenorMonths: asset.tenorMonths,
      });
    }
    const fixedPokok =
      asset.principalAmount > 0
        ? Math.round(asset.principalAmount / Math.max(1, asset.tenorMonths || 1))
        : Math.round(asset.fixedPrincipalPerMonth || 0);
    const month1Bunga = Math.max(0, Math.round(Number(asset.monthlyInterestAmount) || 0));
    return fixedPokok + month1Bunga;
  }
  return Math.max(0, Math.round(Number(asset.monthlyInterestAmount) || 0));
}

export function exportInvestmentsToExcel(params: {
  assets: InvestmentAsset[];
  bossReportMonths?: Record<string, BossReportMonthData>;
  cutoffDateOverride?: string;
  todayISO?: string;
}): void {
  const {
    assets,
    bossReportMonths,
    cutoffDateOverride,
    todayISO = getTodayISODate(),
  } = params;
  const timestamp = formatExportFilenameTimestamp();

  // Sheet 1: Ringkasan Kontrak
  const summaryAoa: Array<Array<string | number>> = [
    [`Laporan Investment - PT Kreatif Kebanggaan Bangsa - Export ${formatDateDDMMYYYY(todayISO)}`],
    [],
    [
      'Kontrak',
      'Investor',
      'Nilai Pinjaman',
      'Bunga / Bulan',
      'Metode',
      'Tenor',
      'Jatuh Tempo',
      'Total Pembayaran',
      'Total Dibayar',
      'Sisa',
      'Status',
    ],
  ];

  let sumPinjaman = 0;
  let sumBungaBulan = 0;
  let sumTotalPembayaran = 0;
  let sumTotalDibayar = 0;
  let sumSisa = 0;

  interface ScheduleExportEntry {
    kontrak: string;
    investor: string;
    cicilanKe: string | number;
    dueISO: string;
    installmentOrder: number;
    pokok: number;
    bunga: number;
    totalCicilan: number;
    statusCicilan: string;
  }

  const scheduleEntries: ScheduleExportEntry[] = [];

  for (const asset of assets) {
    const kontrakLabel = asset.contractNumber?.trim() || '-';
    const principal = Math.max(0, Math.round(Number(asset.principalAmount) || 0));
    const monthlyBunga = getInvestmentMonthlyBungaForExcel(asset);
    const methodMeta = INVESTMENT_PAYMENT_METHODS.find((m) => m.value === asset.paymentMethod);
    const methodLabel = methodMeta ? methodMeta.label : asset.paymentMethod;
    const endISO = getEffectiveAssetEndDate(asset);

    const schedule = buildInvestmentSchedule(asset, {
      todayISO,
      cutoffDateOverride,
    });
    const portfolioTotals = computeInvestmentPortfolioTotals(asset, {
      todayISO,
      cutoffDateOverride,
    });
    const effectiveRemPrincipal = getEffectiveInvestmentRemainingPrincipal(
      asset,
      bossReportMonths,
      { todayISO }
    );

    const totalPembayaran = portfolioTotals.totalPayableFullTenor;
    const projectionPrincipalPaidDelta = Math.max(
      0,
      portfolioTotals.remainingPrincipal - effectiveRemPrincipal
    );
    const totalDibayar =
      asset.status === 'Lunas'
        ? totalPembayaran
        : Math.min(totalPembayaran, portfolioTotals.paidTotal + projectionPrincipalPaidDelta);
    const sisa = Math.max(0, totalPembayaran - totalDibayar);

    const statusLabel =
      asset.status === 'Lunas' || effectiveRemPrincipal === 0
        ? 'Lunas'
        : asset.status === 'Ditunda'
        ? 'Ditunda'
        : endISO && endISO < todayISO && effectiveRemPrincipal > 0
        ? 'Jatuh Tempo'
        : 'Aktif';

    sumPinjaman += principal;
    sumBungaBulan += monthlyBunga;
    sumTotalPembayaran += totalPembayaran;
    sumTotalDibayar += totalDibayar;
    sumSisa += sisa;

    summaryAoa.push([
      kontrakLabel,
      asset.name,
      principal,
      monthlyBunga,
      methodLabel,
      `${asset.tenorMonths} Bulan`,
      formatDateDDMMYYYY(endISO),
      totalPembayaran,
      totalDibayar,
      sisa,
      statusLabel,
    ]);

    for (const row of schedule) {
      const cicilanKe: string | number = row.isBonusOnlyRow
        ? 'Bonus'
        : row.isMaturityRow
        ? 'Akhir Tenor'
        : row.installmentNumber;
      const bungaValue = row.isLate ? row.lateFeeAmount : row.interestPaid;
      const isRowLunas = asset.status === 'Lunas' || row.isPaid;

      scheduleEntries.push({
        kontrak: kontrakLabel,
        investor: asset.name,
        cicilanKe,
        dueISO: row.dueISO,
        installmentOrder: row.isBonusOnlyRow ? 9999 : row.isMaturityRow ? 9998 : row.installmentNumber,
        pokok: row.principalPaid,
        bunga: bungaValue,
        totalCicilan: row.totalInstallmentWithLateFee,
        statusCicilan: isRowLunas ? 'Lunas' : 'Belum',
      });
    }
  }

  const summaryTotalRowIndex = summaryAoa.length;
  summaryAoa.push([
    'TOTAL',
    '',
    sumPinjaman,
    sumBungaBulan,
    '',
    '',
    '',
    sumTotalPembayaran,
    sumTotalDibayar,
    sumSisa,
    '',
  ]);

  const wsSummary = XLSX.utils.aoa_to_sheet(summaryAoa);
  finalizeSheetFormatting(wsSummary, summaryAoa, {
    headerRowIndex: 2,
    totalRowIndex: summaryTotalRowIndex,
    currencyColIndices: [2, 3, 7, 8, 9],
  });

  // Sheet 2: Jadwal Cicilan (sorted per Kontrak, then per Tgl Jatuh Tempo Cicilan)
  scheduleEntries.sort((a, b) => {
    const kCmp = a.kontrak.localeCompare(b.kontrak);
    if (kCmp !== 0) return kCmp;
    const dCmp = a.dueISO.localeCompare(b.dueISO);
    if (dCmp !== 0) return dCmp;
    return a.installmentOrder - b.installmentOrder;
  });

  const scheduleAoa: Array<Array<string | number>> = [
    [`Jadwal Cicilan Investment - PT Kreatif Kebanggaan Bangsa - Export ${formatDateDDMMYYYY(todayISO)}`],
    [],
    [
      'Kontrak',
      'Investor',
      'Cicilan Ke-',
      'Jatuh Tempo Cicilan',
      'Pokok',
      'Bunga',
      'Total Cicilan',
      'Status Cicilan',
    ],
  ];

  let sumSchedulePokok = 0;
  let sumScheduleBunga = 0;
  let sumScheduleTotal = 0;

  for (const item of scheduleEntries) {
    sumSchedulePokok += item.pokok;
    sumScheduleBunga += item.bunga;
    sumScheduleTotal += item.totalCicilan;

    scheduleAoa.push([
      item.kontrak,
      item.investor,
      item.cicilanKe,
      formatDateDDMMYYYY(item.dueISO),
      item.pokok,
      item.bunga,
      item.totalCicilan,
      item.statusCicilan,
    ]);
  }

  const scheduleTotalRowIndex = scheduleAoa.length;
  scheduleAoa.push([
    'TOTAL',
    '',
    '',
    '',
    sumSchedulePokok,
    sumScheduleBunga,
    sumScheduleTotal,
    '',
  ]);

  const wsSchedule = XLSX.utils.aoa_to_sheet(scheduleAoa);
  finalizeSheetFormatting(wsSchedule, scheduleAoa, {
    headerRowIndex: 2,
    totalRowIndex: scheduleTotalRowIndex,
    currencyColIndices: [4, 5, 6],
  });

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Ringkasan Kontrak');
  XLSX.utils.book_append_sheet(wb, wsSchedule, 'Jadwal Cicilan');
  XLSX.writeFile(wb, `Investment_${timestamp}.xlsx`);
}
