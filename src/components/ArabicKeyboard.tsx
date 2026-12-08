import React, { useState, useEffect } from 'react';
import { Delete, CornerDownLeft, Sparkles, Eraser } from 'lucide-react';

export type VirtualKeyboardMode = 'text' | 'numeric';

interface ArabicKeyboardProps {
  mode?: VirtualKeyboardMode;
  inputKey?: number;
  onInsert: (char: string) => void;
  onBackspace: () => void;
  onClear?: () => void;
  onDone?: () => void;
  lang?: string;
}

export const ArabicKeyboard: React.FC<ArabicKeyboardProps> = ({
  mode = 'text',
  inputKey = 0,
  onInsert,
  onBackspace,
  onClear,
  onDone,
}) => {
  const [textSubMode, setTextSubMode] = useState<'ar' | 'ar_shift' | 'num' | 'en'>('ar');

  // Reset to primary Arabic letters whenever switching back to text mode or focusing a new input
  useEffect(() => {
    setTextSubMode('ar');
  }, [mode, inputKey]);

  const arabicKeysNormal = [
    ['ض', 'ص', 'ث', 'ق', 'ف', 'غ', 'ع', 'ه', 'خ', 'ح', 'ج', 'د'],
    ['ش', 'س', 'ي', 'ب', 'ل', 'ا', 'ت', 'ن', 'م', 'ك', 'ط'],
    ['ئ', 'ء', 'ؤ', 'ر', 'لا', 'ى', 'ة', 'و', 'ز', 'ظ', 'ذ']
  ];

  const arabicKeysShift = [
    ['أ', 'إ', 'آ', 'َ', 'ً', 'ُ', 'ٌ', 'ِ', 'ٍ', 'ْ', 'ّ', 'ـ'],
    ['،', '؛', '؟', '!', '/', '-', ':', '(', ')', '+', '='],
    ['«', '»', '"', "'", '.', '_', '*', '%', '@', '#', '÷']
  ];

  const textNumKeys = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'],
    ['.', ',', '?', '!', "'", '_', '+', '=', '%', '#']
  ];

  const englishKeys = [
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['z', 'x', 'c', 'v', 'b', 'n', 'm', '.', '-']
  ];

  const preventFocusLoss = (e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
  };

  if (mode === 'numeric') {
    const numericRows = [
      ['1', '2', '3'],
      ['4', '5', '6'],
      ['7', '8', '9'],
    ];

    return (
      <div
        dir="rtl"
        className="w-full bg-slate-900/98 backdrop-blur-md border-t border-slate-700/90 p-2 sm:p-2.5 select-none shadow-2xl flex flex-col gap-2 pb-safe"
      >
        {/* Top action row */}
        <div className="flex items-center justify-between px-1 max-w-md mx-auto w-full">
          <div className="flex items-center gap-1.5 text-[11px] text-amber-300 font-bold px-2.5 py-0.5 rounded-lg bg-amber-950/60 border border-amber-700/60">
            <Sparkles className="w-3 h-3" />
            <span>لوحة الأرقام فقط</span>
          </div>
          {onDone && (
            <button
              type="button"
              tabIndex={-1}
              onMouseDown={preventFocusLoss}
              onClick={onDone}
              className="px-3.5 py-1 bg-teal-600 hover:bg-teal-700 text-white rounded-xl text-xs font-black shadow-md flex items-center gap-1 cursor-pointer active:scale-95 transition-transform"
            >
              <span>تم</span>
              <CornerDownLeft className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Strict Numbers-Only Dialer Pad */}
        <div dir="ltr" className="flex flex-col gap-1.5 w-full max-w-md mx-auto">
          {numericRows.map((row, rIdx) => (
            <div key={rIdx} className="grid grid-cols-3 gap-1.5">
              {row.map((digit) => (
                <button
                  key={digit}
                  type="button"
                  tabIndex={-1}
                  onMouseDown={preventFocusLoss}
                  onClick={() => onInsert(digit)}
                  className="h-11 sm:h-12 bg-slate-800 hover:bg-slate-700 active:bg-teal-600 text-white font-black text-xl rounded-xl border border-slate-700/70 shadow-xs flex items-center justify-center cursor-pointer transition-colors font-mono"
                >
                  {digit}
                </button>
              ))}
            </div>
          ))}

          {/* Bottom row: Clear | 0 | Backspace */}
          <div className="grid grid-cols-3 gap-1.5">
            <button
              type="button"
              tabIndex={-1}
              onMouseDown={preventFocusLoss}
              onClick={() => (onClear ? onClear() : onBackspace())}
              className="h-11 sm:h-12 bg-slate-800/90 hover:bg-slate-700 active:bg-rose-800 text-amber-300 font-extrabold text-xs rounded-xl border border-slate-700/70 shadow-xs flex items-center justify-center gap-1 cursor-pointer transition-colors"
            >
              <Eraser className="w-4 h-4" />
              <span>مسح</span>
            </button>

            <button
              type="button"
              tabIndex={-1}
              onMouseDown={preventFocusLoss}
              onClick={() => onInsert('0')}
              className="h-11 sm:h-12 bg-slate-800 hover:bg-slate-700 active:bg-teal-600 text-white font-black text-xl rounded-xl border border-slate-700/70 shadow-xs flex items-center justify-center cursor-pointer transition-colors font-mono"
            >
              0
            </button>

            <button
              type="button"
              tabIndex={-1}
              onMouseDown={preventFocusLoss}
              onClick={onBackspace}
              className="h-11 sm:h-12 bg-rose-950/75 hover:bg-rose-900 active:scale-95 border border-rose-800/80 text-rose-300 rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors"
              title="مسح رقم"
            >
              <Delete className="w-5 h-5" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  const currentRows =
    textSubMode === 'num'
      ? textNumKeys
      : textSubMode === 'ar_shift'
      ? arabicKeysShift
      : textSubMode === 'en'
      ? englishKeys
      : arabicKeysNormal;

  return (
    <div
      dir="rtl"
      className="w-full bg-slate-900/98 backdrop-blur-md border-t border-slate-700/90 p-1.5 sm:p-2 select-none shadow-2xl flex flex-col gap-1.5 pb-safe"
    >
      {/* Top action row */}
      <div className="flex items-center justify-between px-1 max-w-2xl mx-auto w-full">
        <div className="flex items-center gap-1 text-[10px] text-teal-400 font-bold px-2 py-0.5 rounded-lg bg-teal-950/60 border border-teal-800/60">
          <Sparkles className="w-3 h-3" />
          <span>لوحة المفاتيح العربية للكرار</span>
        </div>
        {onDone && (
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={preventFocusLoss}
            onClick={onDone}
            className="px-3 py-1 bg-teal-600 hover:bg-teal-700 text-white rounded-xl text-xs font-black shadow-md flex items-center gap-1 cursor-pointer active:scale-95 transition-transform"
          >
            <span>تم</span>
            <CornerDownLeft className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Keyboard rows */}
      <div dir={textSubMode === 'en' || textSubMode === 'num' ? 'ltr' : 'rtl'} className="flex flex-col gap-1.5 w-full max-w-2xl mx-auto">
        {currentRows.map((row, rIdx) => (
          <div key={rIdx} className="flex items-center justify-center gap-1 sm:gap-1.5 w-full">
            {row.map((keyChar, kIdx) => (
              <button
                key={`${textSubMode}_${rIdx}_${kIdx}`}
                type="button"
                tabIndex={-1}
                onMouseDown={preventFocusLoss}
                onClick={() => onInsert(keyChar)}
                className="flex-1 min-w-[26px] sm:min-w-[34px] h-10 sm:h-11 bg-slate-800 hover:bg-slate-700 active:bg-teal-600 text-slate-100 font-black text-sm sm:text-base rounded-xl border border-slate-700/60 shadow-xs flex items-center justify-center cursor-pointer transition-colors"
              >
                {keyChar}
              </button>
            ))}
          </div>
        ))}

        {/* Bottom control row */}
        <div dir="rtl" className="flex items-center justify-center gap-1 sm:gap-1.5 w-full">
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={preventFocusLoss}
            onClick={() => setTextSubMode(textSubMode === 'num' ? 'ar' : 'num')}
            className={`px-2.5 sm:px-4 h-10 sm:h-11 font-bold text-xs sm:text-sm rounded-xl border border-slate-700/60 shadow-xs flex items-center justify-center cursor-pointer transition-colors ${
              textSubMode === 'num'
                ? 'bg-teal-600 text-white'
                : 'bg-slate-800 hover:bg-slate-700 text-teal-400'
            }`}
          >
            {textSubMode === 'num' ? 'عربي' : '123'}
          </button>

          <button
            type="button"
            tabIndex={-1}
            onMouseDown={preventFocusLoss}
            onClick={() => setTextSubMode(textSubMode === 'ar_shift' ? 'ar' : 'ar_shift')}
            className={`px-2 sm:px-3.5 h-10 sm:h-11 font-bold text-[11px] sm:text-xs rounded-xl border border-slate-700/60 shadow-xs flex items-center justify-center cursor-pointer transition-colors ${
              textSubMode === 'ar_shift'
                ? 'bg-teal-600 text-white'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
            }`}
          >
            أ إ آ / رموز
          </button>

          <button
            type="button"
            tabIndex={-1}
            onMouseDown={preventFocusLoss}
            onClick={() => setTextSubMode(textSubMode === 'en' ? 'ar' : 'en')}
            className={`px-2.5 sm:px-3 h-10 sm:h-11 font-bold text-xs rounded-xl border border-slate-700/60 shadow-xs flex items-center justify-center cursor-pointer transition-colors ${
              textSubMode === 'en'
                ? 'bg-indigo-600 text-white'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
            }`}
          >
            {textSubMode === 'en' ? 'ع' : 'EN'}
          </button>

          <button
            type="button"
            tabIndex={-1}
            onMouseDown={preventFocusLoss}
            onClick={() => onInsert(' ')}
            className="flex-[2.5] h-10 sm:h-11 bg-slate-800 hover:bg-slate-700 active:bg-slate-600 text-slate-300 font-bold text-xs sm:text-sm rounded-xl border border-slate-700/60 shadow-xs flex items-center justify-center cursor-pointer transition-colors"
          >
            مسافة
          </button>

          <button
            type="button"
            tabIndex={-1}
            onMouseDown={preventFocusLoss}
            onClick={onBackspace}
            className="flex-1 min-w-[42px] h-10 sm:h-11 bg-rose-950/75 hover:bg-rose-900 active:scale-95 border border-rose-800/80 text-rose-300 rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors"
            title="مسح حرف"
          >
            <Delete className="w-5 h-5" />
          </button>
        </div>
      </div>
    </div>
  );
};
