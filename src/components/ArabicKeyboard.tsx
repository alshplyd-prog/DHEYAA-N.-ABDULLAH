import React, { useState } from 'react';
import { Delete, CornerDownLeft, Sparkles } from 'lucide-react';

interface ArabicKeyboardProps {
  onInsert: (char: string) => void;
  onBackspace: () => void;
  onDone?: () => void;
  lang?: string;
}

export const ArabicKeyboard: React.FC<ArabicKeyboardProps> = ({
  onInsert,
  onBackspace,
  onDone,
}) => {
  const [isNumMode, setIsNumMode] = useState(false);
  const [isShift, setIsShift] = useState(false);

  const arabicKeysNormal = [
    ['ض', 'ص', 'ث', 'ق', 'ف', 'غ', 'ع', 'ه', 'خ', 'ح', 'ج', 'د'],
    ['ش', 'س', 'ي', 'ب', 'ل', 'ا', 'ت', 'ن', 'م', 'ك', 'ط'],
    ['ئ', 'ء', 'ؤ', 'ر', 'لا', 'ى', 'ة', 'و', 'ز', 'ظ']
  ];

  const arabicKeysShift = [
    ['َ', 'ً', 'ُ', 'ٌ', 'ِ', 'ٍ', '~', 'ْ', '}', '{', '¢', '£'],
    ['،', ';', '«', '»', '÷', '×', '؛', '؟', ':', '@', '#'],
    ['(', ')', '[', ']', '_', '-', '+', '=', '%', '*']
  ];

  const numKeys = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'],
    ['.', ',', '?', '!', "'", '_', '+', '=', '%', '#']
  ];

  const currentRows = isNumMode ? numKeys : (isShift ? arabicKeysShift : arabicKeysNormal);

  return (
    <div className="w-full bg-slate-900/95 backdrop-blur-md border-t border-slate-800 p-1.5 sm:p-2 select-none z-50 shadow-2xl flex flex-col gap-1.5 pb-safe">
      {/* Top action row */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-1 text-[10px] text-teal-400 font-bold px-2 py-0.5 rounded-lg bg-teal-950/60 border border-teal-800/60">
          <Sparkles className="w-3 h-3 animate-spin" />
          <span>لوحة المفاتيح العربية للكرار</span>
        </div>
        {onDone && (
          <button
            type="button"
            onClick={onDone}
            className="px-3 py-1 bg-teal-600 hover:bg-teal-700 text-white rounded-xl text-xs font-black shadow-md flex items-center gap-1 cursor-pointer active:scale-95 transition-transform"
          >
            <span>تم</span>
            <CornerDownLeft className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Keyboard rows */}
      <div className="flex flex-col gap-1.5 w-full max-w-2xl mx-auto">
        {currentRows.map((row, rIdx) => (
          <div key={rIdx} className="flex items-center justify-center gap-1 sm:gap-1.5 w-full">
            {row.map((keyChar, kIdx) => (
              <button
                key={kIdx}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onInsert(keyChar)}
                className="flex-1 min-w-[28px] sm:min-w-[36px] h-10 sm:h-12 bg-slate-800 hover:bg-slate-700 active:bg-teal-600 text-slate-100 font-black text-sm sm:text-base rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors"
              >
                {keyChar}
              </button>
            ))}
          </div>
        ))}

        {/* Bottom control row */}
        <div className="flex items-center justify-center gap-1.5 w-full">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setIsNumMode(!isNumMode)}
            className="px-3 sm:px-5 h-10 sm:h-12 bg-slate-800 hover:bg-slate-700 text-teal-400 font-bold text-xs sm:text-sm rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors"
          >
            {isNumMode ? 'أبجدية' : '123'}
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setIsShift(!isShift)}
            className={`px-3 sm:px-5 h-10 sm:h-12 font-bold text-xs sm:text-sm rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors ${
              isShift ? 'bg-teal-600 text-white' : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
            }`}
          >
             رموز
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onInsert(' ')}
            className="flex-[3] h-10 sm:h-12 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs sm:text-sm rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors"
          >
            مسافة (Space)
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onBackspace}
            className="flex-1 min-w-[44px] h-10 sm:h-12 bg-rose-950/70 hover:bg-rose-900 border border-rose-800/80 text-rose-300 rounded-xl shadow-xs flex items-center justify-center cursor-pointer transition-colors active:scale-95"
            title="مسح حرف"
          >
            <Delete className="w-5 h-5" />
          </button>
        </div>
      </div>
    </div>
  );
};
