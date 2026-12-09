import React, { useEffect, useState } from 'react';
import { Download, ShieldAlert, X } from 'lucide-react';
import { AppUpdaterService, type ApkUpdaterUiState } from '../services/updaterService';

export const ApkUpdateNotice: React.FC = () => {
  const [state, setState] = useState<ApkUpdaterUiState>(() => AppUpdaterService.getUiState());

  useEffect(() => {
    return AppUpdaterService.subscribe(setState);
  }, []);

  if (state.dismissed || (state.status !== 'ready' && state.status !== 'needs_permission')) {
    return null;
  }

  const isPermissionNeeded = state.status === 'needs_permission';

  return (
    <div
      dir="rtl"
      className="fixed bottom-4 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9950] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl p-4 animate-in fade-in slide-in-from-bottom-3 duration-200"
    >
      <div className="flex items-start gap-3">
        <div
          className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
            isPermissionNeeded
              ? 'bg-amber-100 text-amber-600 dark:bg-amber-900/40 dark:text-amber-400'
              : 'bg-teal-100 text-teal-600 dark:bg-teal-900/40 dark:text-teal-400'
          }`}
        >
          {isPermissionNeeded ? <ShieldAlert className="w-5 h-5" /> : <Download className="w-5 h-5" />}
        </div>

        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white truncate">
              {isPermissionNeeded
                ? `مطلوب صلاحية التثبيت${state.version ? ` (v${state.version})` : ''}`
                : `التحديث جاهز للتثبيت${state.version ? ` (v${state.version})` : ''}`}
            </h3>
            <button
              type="button"
              onClick={() => AppUpdaterService.dismissNotice()}
              className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700"
              aria-label="إغلاق"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            {isPermissionNeeded
              ? 'تم تحميل التحديث الجديد. فعّل خيار السماح بتثبيت التطبيقات من هذا المصدر ثم عد للتطبيق لإكمال التحديث تلقائياً.'
              : 'تم تحميل الإصدار الجديد من التطبيق بنجاح وهو جاهز للتثبيت.'}
          </p>

          {state.notes && (
            <p className="mt-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-900/60 rounded-lg px-2.5 py-1.5 line-clamp-2">
              {state.notes}
            </p>
          )}

          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                isPermissionNeeded
                  ? AppUpdaterService.openInstallPermissionSettings()
                  : AppUpdaterService.installReadyApk()
              }
              className={`flex-1 py-2 px-3 rounded-xl text-xs font-extrabold text-white shadow-sm transition-colors ${
                isPermissionNeeded
                  ? 'bg-amber-600 hover:bg-amber-700'
                  : 'bg-teal-600 hover:bg-teal-700'
              }`}
            >
              {isPermissionNeeded ? 'السماح بالتثبيت الآن' : 'تثبيت التحديث الآن'}
            </button>
            <button
              type="button"
              onClick={() => AppUpdaterService.dismissNotice()}
              className="py-2 px-3 rounded-xl text-xs font-bold text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors"
            >
              لاحقاً
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
