import React, { useEffect, useState } from 'react';
import { CheckCircle2, Download, RefreshCw, ShieldAlert, AlertTriangle } from 'lucide-react';
import { AppUpdaterService, type ApkUpdaterUiState } from '../services/updaterService';
import { registerBackHandler } from '../lib/backButtonManager';

export const ApkUpdateNotice: React.FC = () => {
  const [state, setState] = useState<ApkUpdaterUiState>(() => AppUpdaterService.getUiState());

  useEffect(() => {
    return AppUpdaterService.subscribe(setState);
  }, []);

  const isMandatoryActive =
    state.status === 'downloading' ||
    state.status === 'ready' ||
    state.status === 'needs_permission' ||
    state.status === 'error';

  // Freeze page scroll, block Escape/back keyboard keys, and consume LIFO back stack while mandatory update is active
  useEffect(() => {
    if (!isMandatoryActive) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const unregisterBack = registerBackHandler(() => true);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'BrowserBack') {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      document.body.style.overflow = prevOverflow;
      unregisterBack();
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isMandatoryActive]);

  if (state.status === 'update_success') {
    return (
      <div
        dir="rtl"
        role="alertdialog"
        aria-modal="true"
        className="fixed inset-0 z-[99999] bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4 animate-in fade-in duration-200"
      >
        <div className="w-full max-w-sm bg-white dark:bg-slate-800 border border-emerald-200 dark:border-emerald-700/60 rounded-3xl shadow-2xl p-6 text-center">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-emerald-100 text-emerald-600 dark:bg-emerald-900/40 dark:text-emerald-400 flex items-center justify-center mb-4">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <h3 className="text-lg font-black text-slate-900 dark:text-white">
            {state.successTitle || 'تحديث جديد'}
          </h3>
          <p className="mt-2 text-sm font-bold text-slate-600 dark:text-slate-300 leading-relaxed">
            {state.successMessage || 'تم تحديث التطبيق بنجاح'}
          </p>
          <button
            type="button"
            onClick={() => AppUpdaterService.dismissSuccessNotice()}
            className="mt-5 w-full py-3 px-4 rounded-2xl text-sm font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] transition-all shadow-md"
          >
            حسناً
          </button>
        </div>
      </div>
    );
  }

  if (!isMandatoryActive) {
    return null;
  }

  const isDownloading = state.status === 'downloading';
  const isPermissionNeeded = state.status === 'needs_permission';
  const isError = state.status === 'error';
  const progressValue =
    typeof state.progress === 'number' && Number.isFinite(state.progress)
      ? Math.max(0, Math.min(100, state.progress))
      : 0;

  return (
    <div
      dir="rtl"
      role="dialog"
      aria-modal="true"
      onClick={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      className="fixed inset-0 z-[99999] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4 select-none touch-none"
    >
      <div className="w-full max-w-md bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-3xl shadow-2xl p-6">
        <div className="flex flex-col items-center text-center">
          <div
            className={`w-16 h-16 rounded-2xl flex items-center justify-center mb-4 shadow-inner ${
              isPermissionNeeded
                ? 'bg-amber-100 text-amber-600 dark:bg-amber-900/40 dark:text-amber-400'
                : isError
                  ? 'bg-rose-100 text-rose-600 dark:bg-rose-900/40 dark:text-rose-400'
                  : 'bg-teal-100 text-teal-600 dark:bg-teal-900/40 dark:text-teal-400'
            }`}
          >
            {isPermissionNeeded ? (
              <ShieldAlert className="w-8 h-8" />
            ) : isError ? (
              <AlertTriangle className="w-8 h-8" />
            ) : isDownloading ? (
              <RefreshCw className="w-8 h-8 animate-spin" />
            ) : (
              <Download className="w-8 h-8" />
            )}
          </div>

          <h2 className="text-lg font-black text-slate-900 dark:text-white">
            {isPermissionNeeded
              ? 'مطلوب صلاحية تثبيت التحديث'
              : isError
                ? 'تعذر تحميل التحديث'
                : isDownloading
                  ? 'جاري تحميل التحديث الإجباري'
                  : 'يتوفر تحديث إجباري للتطبيق'}
          </h2>

          <p className="mt-2 text-xs sm:text-sm font-semibold text-slate-600 dark:text-slate-300 leading-relaxed">
            {isPermissionNeeded
              ? 'تم تحميل التحديث الجديد بنجاح. يجب تفعيل خيار السماح بتثبيت التطبيقات من هذا المصدر ثم العودة للتطبيق لإكمال التثبيت.'
              : isError
                ? state.errorMessage || 'تعذر تحميل ملف التحديث، يرجى المحاولة مرة أخرى.'
                : isDownloading
                  ? 'يرجى الانتظار لحين اكتمال تحميل ملف التحديث، لا يمكن متابعة العمل قبل تثبيت التحديث.'
                  : 'تم تجهيز التحديث الجديد وهو جاهز الآن. يجب تثبيت التحديث لمتابعة استخدام التطبيق.'}
          </p>

          {state.notes && (
            <div className="mt-3 w-full text-right bg-slate-50 dark:bg-slate-900/70 border border-slate-200/80 dark:border-slate-700 rounded-2xl px-3.5 py-2.5">
              <p className="text-[11px] font-extrabold text-slate-500 dark:text-slate-400 mb-1">
                ما الجديد في التحديث:
              </p>
              <p className="text-xs font-medium text-slate-700 dark:text-slate-200 leading-relaxed whitespace-pre-line">
                {state.notes}
              </p>
            </div>
          )}

          {isDownloading && (
            <div className="mt-4 w-full">
              <div className="flex items-center justify-between text-xs font-extrabold text-teal-700 dark:text-teal-300 mb-1.5">
                <span>جاري التحميل...</span>
                <span>{progressValue}%</span>
              </div>
              <div className="w-full h-3 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
                <div
                  className="h-full bg-teal-600 dark:bg-teal-500 rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(6, progressValue)}%` }}
                />
              </div>
            </div>
          )}

          {!isDownloading && (
            <div className="mt-5 w-full">
              <button
                type="button"
                onClick={() => {
                  if (isPermissionNeeded) {
                    AppUpdaterService.openInstallPermissionSettings();
                  } else if (isError) {
                    AppUpdaterService.retryDownload();
                  } else {
                    void AppUpdaterService.installReadyApk();
                  }
                }}
                className={`w-full py-3.5 px-4 rounded-2xl text-sm font-black text-white shadow-lg active:scale-[0.99] transition-all ${
                  isPermissionNeeded
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : isError
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : 'bg-teal-600 hover:bg-teal-700'
                }`}
              >
                {isPermissionNeeded
                  ? 'السماح بالتثبيت الآن'
                  : isError
                    ? 'إعادة تحميل التحديث'
                    : 'تثبيت التحديث الآن'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
