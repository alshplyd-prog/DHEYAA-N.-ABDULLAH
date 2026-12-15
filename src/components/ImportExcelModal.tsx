import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  X,
  Upload,
  FileSpreadsheet,
  Download,
  CheckCircle2,
  AlertTriangle,
  Layers,
  Calendar,
  Trash2,
  RefreshCw,
} from 'lucide-react';
import { CustomerList, Language, SalesRepresentative } from '../types';
import {
  parseExcelOrCsvFile,
  mapRawRowsToImportPreview,
  downloadImportTemplate,
  ParsedImportFileResult,
  ParsedImportRow,
} from '../lib/excelImportHelper';
import { getLocalDateString } from '../lib/dateUtils';

interface ImportExcelModalProps {
  isOpen: boolean;
  onClose: () => void;
  lang: Language;
  customerLists: CustomerList[];
  defaultListId?: string;
  currentRep: SalesRepresentative | null;
  onConfirmImport: (payload: {
    rows: ParsedImportRow[];
    listId: string;
    listName: string;
  }) => Promise<void>;
}

export const ImportExcelModal: React.FC<ImportExcelModalProps> = ({
  isOpen,
  onClose,
  lang,
  customerLists,
  defaultListId,
  currentRep,
  onConfirmImport,
}) => {
  const isAr = lang === 'ar';
  const fileInputRef = useRef<HTMLInputElement>(null);

  const accessibleLists = useMemo(() => {
    if (!currentRep || currentRep.role === 'admin' || !Array.isArray(currentRep.allowedListIds) || currentRep.allowedListIds.includes('all')) {
      return customerLists;
    }
    const filtered = customerLists.filter((l) => currentRep.allowedListIds?.includes(l.id));
    return filtered.length > 0 ? filtered : customerLists;
  }, [customerLists, currentRep]);

  const [targetListId, setTargetListId] = useState<string>('');
  const [parsedFile, setParsedFile] = useState<ParsedImportFileResult | null>(null);
  const [skipFirstRow, setSkipFirstRow] = useState<boolean>(true);
  const [parseError, setParseError] = useState<string | null>(null);
  const [isReadingFile, setIsReadingFile] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const todayStr = getLocalDateString();

  useEffect(() => {
    if (isOpen) {
      const preferredId =
        defaultListId && defaultListId !== 'all' && accessibleLists.some((l) => l.id === defaultListId)
          ? defaultListId
          : (accessibleLists[0]?.id || '');
      setTargetListId(preferredId);
      setParsedFile(null);
      setParseError(null);
      setIsReadingFile(false);
      setIsImporting(false);
      setIsDragging(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  }, [isOpen, defaultListId, accessibleLists]);

  const previewRows = useMemo(() => {
    if (!parsedFile) return [];
    return mapRawRowsToImportPreview(parsedFile.rawRows, skipFirstRow);
  }, [parsedFile, skipFirstRow]);

  const validRows = useMemo(() => previewRows.filter((r) => r.isValid), [previewRows]);
  const invalidRowsCount = previewRows.length - validRows.length;

  const totals = useMemo(() => {
    return validRows.reduce(
      (acc, r) => {
        acc.totalSales += r.totalPrice;
        acc.totalPaid += r.paidAmount;
        acc.totalRemaining += r.remainingBalance;
        if (r.paidAmount > 0) acc.withFirstPaymentCount++;
        return acc;
      },
      { totalSales: 0, totalPaid: 0, totalRemaining: 0, withFirstPaymentCount: 0 }
    );
  }, [validRows]);

  if (!isOpen) return null;

  const handleSelectedFile = async (file: File | null | undefined) => {
    if (!file) return;
    setParseError(null);
    setIsReadingFile(true);
    try {
      const result = await parseExcelOrCsvFile(file);
      if (!result.rawRows || result.rawRows.length === 0) {
        setParsedFile(null);
        setParseError(
          isAr
            ? 'الملف فارغ أو لا يحتوي على صفوف صالحة للقراءة.'
            : 'The selected file is empty or contains no readable rows.'
        );
        return;
      }
      setParsedFile(result);
      setSkipFirstRow(result.detectedHasHeader);
    } catch (err: any) {
      console.error('Excel/CSV parse error:', err);
      setParsedFile(null);
      setParseError(
        isAr
          ? 'تعذر قراءة الملف. تأكد أنه بصيغة Excel (.xlsx / .xls) أو CSV صحيحة.'
          : 'Failed to parse file. Please upload a valid Excel or CSV file.'
      );
    } finally {
      setIsReadingFile(false);
    }
  };

  const handleConfirm = async () => {
    if (validRows.length === 0 || isImporting) return;
    setIsImporting(true);
    setParseError(null);
    try {
      const selectedList = accessibleLists.find((l) => l.id === targetListId);
      await onConfirmImport({
        rows: validRows,
        listId: selectedList?.id || targetListId || '',
        listName: selectedList?.name || '',
      });
      onClose();
    } catch (err: any) {
      console.error('Import confirmation error:', err);
      setParseError(
        err?.message ||
          (isAr ? 'حدث خطأ أثناء حفظ البيانات المستوردة.' : 'Error saving imported rows.')
      );
    } finally {
      setIsImporting(false);
    }
  };

  const resetFile = () => {
    setParsedFile(null);
    setParseError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-4 bg-slate-900/75 backdrop-blur-xs animate-in fade-in duration-150 dir-rtl">
      <div className="bg-white dark:bg-slate-800 rounded-none sm:rounded-3xl shadow-2xl border-0 sm:border border-slate-200 dark:border-slate-700 w-full h-[100dvh] sm:h-auto max-w-full sm:max-w-4xl max-h-[100dvh] sm:max-h-[92vh] flex flex-col overflow-hidden text-right">
        {/* Header */}
        <div className="px-4 py-3.5 bg-gradient-to-r from-emerald-600 to-teal-600 text-white flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-xl bg-white/20 shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-black truncate">
                {isAr ? 'استيراد الزبائن من ملف Excel أو CSV' : 'Import Customers from Excel / CSV'}
              </h2>
              <p className="text-[11px] text-emerald-100 font-semibold truncate">
                {isAr
                  ? 'إدراج جماعي مع تسجيل الواصل كدفعة أولى بتاريخ اليوم وحساب الباقي تلقائياً'
                  : 'Bulk import with today first payment & auto remaining calculation'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            className="p-1.5 rounded-xl hover:bg-white/20 text-white transition-colors cursor-pointer disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-5 space-y-4">
          {/* Exact Column Guide */}
          <div className="p-3 rounded-2xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-black text-slate-800 dark:text-slate-100">
                {isAr ? 'ترتيب الأعمدة المطلوب داخل الملف (من اليمين لليسار):' : 'Required Column Order:'}
              </span>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  onClick={() => downloadImportTemplate('xlsx')}
                  className="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:hover:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[11px] font-black inline-flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isAr ? 'نموذج Excel' : 'Excel Template'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => downloadImportTemplate('csv')}
                  className="px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 dark:bg-sky-950/60 dark:hover:bg-sky-900/60 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 text-[11px] font-black inline-flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isAr ? 'نموذج CSV' : 'CSV Template'}</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5 text-center">
              {[
                { num: '1', label: isAr ? 'الاسم' : 'Name' },
                { num: '2', label: isAr ? 'الرقم' : 'Phone' },
                { num: '3', label: isAr ? 'القسط' : 'Installment' },
                { num: '4', label: isAr ? 'نوع المادة' : 'Item' },
                { num: '5', label: isAr ? 'سعر البيع' : 'Total Price' },
                { num: '6', label: isAr ? 'الواصل' : 'Paid Today' },
              ].map((col) => (
                <div
                  key={col.num}
                  className="px-2 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-2xs"
                >
                  <div className="text-[10px] font-black text-teal-600 dark:text-teal-400">
                    {isAr ? `عمود ${col.num}` : `Col ${col.num}`}
                  </div>
                  <div className="text-[11px] font-extrabold text-slate-800 dark:text-slate-100 truncate">
                    {col.label}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-bold text-slate-600 dark:text-slate-300 pt-0.5">
              <span className="inline-flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-teal-600" />
                {isAr
                  ? `تاريخ الدفعة الأولى (الواصل): ${todayStr}`
                  : `First payment date: ${todayStr}`}
              </span>
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="w-3.5 h-3.5" />
                {isAr
                  ? 'الباقي يحسب تلقائياً = سعر البيع − الواصل'
                  : 'Remaining = Total Price − Paid'}
              </span>
            </div>
          </div>

          {/* Target List Selector + Skip Header Option */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-black text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-teal-600" />
                <span>{isAr ? 'القائمة المستهدفة لإضافة الزبائن:' : 'Target Customer List:'}</span>
              </label>
              <select
                value={targetListId}
                onChange={(e) => setTargetListId(e.target.value)}
                disabled={isImporting}
                className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 text-xs font-bold focus:outline-none focus:border-teal-500"
              >
                {accessibleLists.length === 0 ? (
                  <option value="">{isAr ? 'القائمة الافتراضية' : 'Default List'}</option>
                ) : (
                  accessibleLists.map((list) => (
                    <option key={list.id} value={list.id}>
                      {list.name}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="flex items-end">
              <label className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 cursor-pointer select-none">
                <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
                  {isAr ? 'تخطي الصف الأول (صف العناوين)' : 'Skip first row (headers)'}
                </span>
                <input
                  type="checkbox"
                  checked={skipFirstRow}
                  onChange={(e) => setSkipFirstRow(e.target.checked)}
                  disabled={isImporting}
                  className="w-4 h-4 accent-teal-600 rounded cursor-pointer"
                />
              </label>
            </div>
          </div>

          {/* File Upload Dropzone */}
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls,.csv,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              handleSelectedFile(f);
            }}
          />

          {!parsedFile ? (
            <div
              onClick={() => !isReadingFile && fileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const f = e.dataTransfer?.files?.[0];
                handleSelectedFile(f);
              }}
              className={`border-2 border-dashed rounded-2xl p-6 sm:p-8 text-center cursor-pointer transition-all ${
                isDragging
                  ? 'border-teal-500 bg-teal-50/70 dark:bg-teal-950/40 scale-[0.99]'
                  : 'border-slate-300 dark:border-slate-600 hover:border-teal-500 hover:bg-slate-50 dark:hover:bg-slate-900/40'
              }`}
            >
              {isReadingFile ? (
                <div className="flex flex-col items-center gap-2 text-teal-600 dark:text-teal-400">
                  <RefreshCw className="w-8 h-8 animate-spin" />
                  <span className="text-xs font-black">
                    {isAr ? 'جاري قراءة وتحليل الملف...' : 'Reading and parsing file...'}
                  </span>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <div className="w-12 h-12 rounded-2xl bg-teal-100 dark:bg-teal-950/70 text-teal-600 dark:text-teal-300 flex items-center justify-center">
                    <Upload className="w-6 h-6" />
                  </div>
                  <div className="text-sm font-black text-slate-800 dark:text-slate-100">
                    {isAr ? 'اضغط لاختيار ملف Excel أو CSV' : 'Click to select Excel or CSV file'}
                  </div>
                  <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {isAr
                      ? 'يدعم صيغ .xlsx و .xls و .csv (بما فيها ملفات Excel العربية)'
                      : 'Supports .xlsx, .xls, and .csv files'}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {/* Selected File Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-teal-50 dark:bg-teal-950/40 border border-teal-200 dark:border-teal-800">
                <div className="flex items-center gap-2 min-w-0">
                  <FileSpreadsheet className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
                  <span className="text-xs font-black text-teal-900 dark:text-teal-100 truncate">
                    {parsedFile.fileName}
                  </span>
                  <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-white dark:bg-slate-800 text-teal-700 dark:text-teal-300 border border-teal-200 dark:border-teal-700">
                    {validRows.length} {isAr ? 'زبون جاهز' : 'valid rows'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isImporting}
                    className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-bold cursor-pointer"
                  >
                    {isAr ? 'تغيير الملف' : 'Change File'}
                  </button>
                  <button
                    type="button"
                    onClick={resetFile}
                    disabled={isImporting}
                    className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-100 dark:hover:bg-rose-950/60 cursor-pointer"
                    title={isAr ? 'إزالة الملف' : 'Clear file'}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Totals Summary */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700">
                  <div className="text-[10px] font-bold text-slate-500 dark:text-slate-400">
                    {isAr ? 'عدد الزبائن الصالحين' : 'Valid Customers'}
                  </div>
                  <div className="text-sm font-black text-slate-900 dark:text-white">
                    {validRows.length}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/60">
                  <div className="text-[10px] font-bold text-indigo-700 dark:text-indigo-300">
                    {isAr ? 'إجمالي سعر البيع' : 'Total Sales'}
                  </div>
                  <div className="text-sm font-black text-indigo-900 dark:text-indigo-100">
                    {totals.totalSales.toLocaleString('en-US')} {isAr ? 'د.ع' : 'IQD'}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/60">
                  <div className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                    {isAr ? `الواصل (دفعة ${todayStr})` : `Paid (${todayStr})`}
                  </div>
                  <div className="text-sm font-black text-emerald-900 dark:text-emerald-100">
                    {totals.totalPaid.toLocaleString('en-US')} {isAr ? 'د.ع' : 'IQD'}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60">
                  <div className="text-[10px] font-bold text-amber-700 dark:text-amber-300">
                    {isAr ? 'الباقي المحسوب تلقائياً' : 'Auto Remaining'}
                  </div>
                  <div className="text-sm font-black text-amber-900 dark:text-amber-100">
                    {totals.totalRemaining.toLocaleString('en-US')} {isAr ? 'د.ع' : 'IQD'}
                  </div>
                </div>
              </div>

              {invalidRowsCount > 0 && (
                <div className="px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 text-xs font-bold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
                  <span>
                    {isAr
                      ? `يوجد ${invalidRowsCount} صف بدون اسم زبون وسيتم تجاهله تلقائياً عند الاستيراد.`
                      : `${invalidRowsCount} row(s) missing customer name will be skipped.`}
                  </span>
                </div>
              )}

              {/* Preview Table */}
              <div className="border border-slate-200 dark:border-slate-700 rounded-2xl overflow-hidden">
                <div className="max-h-64 overflow-auto">
                  <table className="w-full text-[11px] sm:text-xs text-right border-collapse">
                    <thead className="bg-slate-100 dark:bg-slate-900 sticky top-0 z-10 text-slate-700 dark:text-slate-200 font-black">
                      <tr>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">#</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'الاسم' : 'Name'}</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'الرقم' : 'Phone'}</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'القسط' : 'Installment'}</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'نوع المادة' : 'Item'}</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'سعر البيع' : 'Price'}</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'الواصل (اليوم)' : 'Paid'}</th>
                        <th className="px-2.5 py-2 border-b border-slate-200 dark:border-slate-700">{isAr ? 'الباقي' : 'Remaining'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                      {previewRows.map((row) => (
                        <tr
                          key={row.rowNumber}
                          className={
                            !row.isValid
                              ? 'bg-rose-50/70 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300'
                              : row.hasExcessWarning
                              ? 'bg-amber-50/60 dark:bg-amber-950/20'
                              : 'hover:bg-slate-50 dark:hover:bg-slate-900/40'
                          }
                        >
                          <td className="px-2.5 py-2 font-bold text-slate-400">{row.rowNumber}</td>
                          <td className="px-2.5 py-2 font-black text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {row.customerName || (
                              <span className="text-rose-600 text-[10px]">({row.errorReason})</span>
                            )}
                          </td>
                          <td className="px-2.5 py-2 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap dir-ltr text-right">
                            {row.customerPhone || '—'}
                          </td>
                          <td className="px-2.5 py-2 font-bold whitespace-nowrap">
                            {row.dailyInstallment.toLocaleString('en-US')}
                          </td>
                          <td className="px-2.5 py-2 font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {row.itemName || '—'}
                          </td>
                          <td className="px-2.5 py-2 font-black text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                            {row.totalPrice.toLocaleString('en-US')}
                          </td>
                          <td className="px-2.5 py-2 font-black text-emerald-700 dark:text-emerald-300 whitespace-nowrap">
                            {row.paidAmount.toLocaleString('en-US')}
                          </td>
                          <td className="px-2.5 py-2 font-black text-amber-700 dark:text-amber-300 whitespace-nowrap">
                            {row.remainingBalance.toLocaleString('en-US')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {parseError && (
            <div className="px-3 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{parseError}</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 bg-slate-50 dark:bg-slate-900/80 border-t border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            className="px-4 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-800 dark:text-slate-100 text-xs font-black cursor-pointer transition-colors disabled:opacity-50"
          >
            {isAr ? 'إلغاء' : 'Cancel'}
          </button>

          <button
            type="button"
            onClick={handleConfirm}
            disabled={validRows.length === 0 || isImporting || isReadingFile}
            className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs sm:text-sm font-black inline-flex items-center gap-2 shadow-md cursor-pointer transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isImporting ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>{isAr ? 'جاري الاستيراد والحفظ...' : 'Importing...'}</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {isAr
                    ? `تأكيد واستيراد (${validRows.length} زبون)`
                    : `Confirm Import (${validRows.length})`}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
