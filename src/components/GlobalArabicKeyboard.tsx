import React, { useState, useEffect } from 'react';
import { ArabicKeyboard } from './ArabicKeyboard';
import { Capacitor } from '@capacitor/core';

export const GlobalArabicKeyboard: React.FC = () => {
  const [activeInput, setActiveInput] = useState<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const isMobileDevice = Capacitor.isNativePlatform() || window.innerWidth < 768 || 'ontouchstart' in window;
    if (!isMobileDevice) return;

    const handleFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
        !(target as HTMLInputElement).readOnly &&
        !(target as HTMLInputElement).disabled &&
        (target as HTMLInputElement).type !== 'checkbox' &&
        (target as HTMLInputElement).type !== 'radio' &&
        (target as HTMLInputElement).type !== 'submit' &&
        (target as HTMLInputElement).type !== 'button' &&
        (target as HTMLInputElement).type !== 'file' &&
        (target as HTMLInputElement).type !== 'range' &&
        (target as HTMLInputElement).type !== 'color'
      ) {
        const inputElem = target as HTMLInputElement | HTMLTextAreaElement;
        inputElem.setAttribute('inputmode', 'none');
        setActiveInput(inputElem);
        setIsVisible(true);
      }
    };

    const handleFocusOut = (e: FocusEvent) => {
      setTimeout(() => {
        const active = document.activeElement;
        const keyboardEl = document.getElementById('global-arabic-keyboard-container');
        if (
          active &&
          keyboardEl &&
          (keyboardEl.contains(active) || keyboardEl === active)
        ) {
          return;
        }
        if (!active || (active.tagName !== 'INPUT' && active.tagName !== 'TEXTAREA')) {
          setIsVisible(false);
          setActiveInput(null);
        }
      }, 150);
    };

    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);

    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  if (!isVisible || !activeInput) return null;

  const updateInputValue = (newVal: string, newCursorPos: number) => {
    if (!activeInput) return;
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;
    const nativeTextAreaValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    )?.set;

    const setter = activeInput.tagName === 'TEXTAREA' ? nativeTextAreaValueSetter : nativeInputValueSetter;
    if (setter) {
      setter.call(activeInput, newVal);
    } else {
      activeInput.value = newVal;
    }

    activeInput.selectionStart = activeInput.selectionEnd = newCursorPos;

    activeInput.dispatchEvent(new Event('input', { bubbles: true }));
    activeInput.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const handleInsert = (char: string) => {
    if (!activeInput) return;
    const start = activeInput.selectionStart ?? activeInput.value.length;
    const end = activeInput.selectionEnd ?? activeInput.value.length;
    const val = activeInput.value;
    const newVal = val.substring(0, start) + char + val.substring(end);
    updateInputValue(newVal, start + char.length);
  };

  const handleBackspace = () => {
    if (!activeInput) return;
    const start = activeInput.selectionStart ?? activeInput.value.length;
    const end = activeInput.selectionEnd ?? activeInput.value.length;
    const val = activeInput.value;

    if (start !== end) {
      const newVal = val.substring(0, start) + val.substring(end);
      updateInputValue(newVal, start);
    } else if (start > 0) {
      const newVal = val.substring(0, start - 1) + val.substring(start);
      updateInputValue(newVal, start - 1);
    }
  };

  const handleDone = () => {
    if (activeInput) {
      activeInput.blur();
    }
    setIsVisible(false);
    setActiveInput(null);
  };

  return (
    <div
      id="global-arabic-keyboard-container"
      className="fixed bottom-0 left-0 right-0 z-50 bg-slate-950/95 shadow-2xl border-t border-slate-800"
    >
      <ArabicKeyboard
        onInsert={handleInsert}
        onBackspace={handleBackspace}
        onDone={handleDone}
      />
    </div>
  );
};
