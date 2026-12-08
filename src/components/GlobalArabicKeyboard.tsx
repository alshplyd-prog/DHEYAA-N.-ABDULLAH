import React, { useState, useEffect, useRef, useCallback } from 'react';
import { ArabicKeyboard, VirtualKeyboardMode } from './ArabicKeyboard';
import { Capacitor } from '@capacitor/core';
import { registerBackHandler } from '../lib/backButtonManager';

type EditableElement = HTMLInputElement | HTMLTextAreaElement;

const IGNORED_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'submit',
  'button',
  'file',
  'range',
  'color',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
  'hidden',
  'image',
  'reset',
]);

function isMobileEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    Capacitor.isNativePlatform() ||
    window.innerWidth < 1024 ||
    'ontouchstart' in window ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  );
}

function callNativeHideSoftKeyboard(): void {
  try {
    const w = window as any;
    const bridge = w.AndroidInterface || w.AndroidPrinter || w.Android || w.AndroidBridge;
    if (bridge && typeof bridge.hideSoftKeyboard === 'function') {
      bridge.hideSoftKeyboard();
    }
  } catch {}
}

function isEligibleInput(target: EventTarget | null): target is EditableElement {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;

  const el = target as EditableElement;
  if (el.disabled) return false;
  if (el.dataset.noVirtualKeyboard === 'true') return false;

  // Respect inputs that were explicitly marked readOnly in JSX (e.g. LoginView PIN display, AddPaymentModal amount box)
  if (el.readOnly && el.dataset.vkManaged !== 'true') return false;

  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (IGNORED_INPUT_TYPES.has(type)) return false;
  }

  return true;
}

function preserveAndDetectMode(el: EditableElement): VirtualKeyboardMode {
  if (!el.hasAttribute('data-orig-inputmode')) {
    el.setAttribute('data-orig-inputmode', el.getAttribute('inputmode') || '');
  }
  const origInputMode = (el.getAttribute('data-orig-inputmode') || '').toLowerCase();
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  const pattern = el.getAttribute('pattern') || '';

  if (
    type === 'number' ||
    type === 'tel' ||
    origInputMode === 'numeric' ||
    origInputMode === 'decimal' ||
    origInputMode === 'tel' ||
    pattern === '[0-9]*' ||
    el.dataset.keyboardMode === 'numeric'
  ) {
    return 'numeric';
  }
  return 'text';
}

function prepareManagedInput(el: EditableElement): VirtualKeyboardMode {
  const mode = preserveAndDetectMode(el);
  el.dataset.vkManaged = 'true';
  if (el.getAttribute('inputmode') !== 'none') {
    el.setAttribute('inputmode', 'none');
  }
  if (!el.readOnly) {
    el.readOnly = true;
    el.setAttribute('readonly', 'readonly');
  }
  return mode;
}

function scanAndPrepareAllInputs(root: ParentNode = document): void {
  try {
    const nodes = root.querySelectorAll('input, textarea');
    nodes.forEach((node) => {
      if (isEligibleInput(node)) {
        prepareManagedInput(node);
      }
    });
  } catch {}
}

function getSelectionSafe(el: EditableElement): { start: number; end: number; supported: boolean } {
  const val = el.value || '';
  if (el.tagName === 'TEXTAREA') {
    return {
      start: el.selectionStart ?? val.length,
      end: el.selectionEnd ?? val.length,
      supported: true,
    };
  }
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  if (type === 'text' || type === 'search' || type === 'url' || type === 'tel' || type === 'password') {
    try {
      return {
        start: el.selectionStart ?? val.length,
        end: el.selectionEnd ?? val.length,
        supported: true,
      };
    } catch {
      return { start: val.length, end: val.length, supported: false };
    }
  }
  return { start: val.length, end: val.length, supported: false };
}

export const GlobalArabicKeyboard: React.FC = () => {
  const activeInputRef = useRef<EditableElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [keyboardMode, setKeyboardMode] = useState<VirtualKeyboardMode>('text');
  const [inputKey, setInputKey] = useState(0);

  useEffect(() => {
    if (!isMobileEnvironment()) return;

    // Immediately lock all existing inputs against the OS keyboard
    scanAndPrepareAllInputs(document);

    // Watch DOM for dynamically mounted modals/inputs so autoFocus or immediate taps never open the phone keyboard
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          m.addedNodes.forEach((added) => {
            if (added instanceof HTMLElement) {
              if (isEligibleInput(added)) {
                prepareManagedInput(added);
              } else {
                scanAndPrepareAllInputs(added);
              }
            }
          });
        }
      }
    });

    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }

    const handlePointerOrTouchStart = (e: Event) => {
      if (!isEligibleInput(e.target)) return;
      prepareManagedInput(e.target);
      callNativeHideSoftKeyboard();
    };

    const handleFocusIn = (e: FocusEvent) => {
      if (!isEligibleInput(e.target)) {
        const keyboardEl = document.getElementById('global-arabic-keyboard-container');
        if (keyboardEl && e.target instanceof Node && keyboardEl.contains(e.target)) {
          return;
        }
        return;
      }

      const inputElem = e.target;
      const mode = prepareManagedInput(inputElem);
      callNativeHideSoftKeyboard();

      const isDifferentInput = activeInputRef.current !== inputElem;
      activeInputRef.current = inputElem;
      setKeyboardMode(mode);
      if (isDifferentInput) {
        setInputKey((k) => k + 1);
      }
      setIsVisible(true);

      setTimeout(() => {
        if (activeInputRef.current === inputElem && inputElem.isConnected) {
          callNativeHideSoftKeyboard();
          try {
            inputElem.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch {}
        }
      }, 80);
    };

    const handleFocusOut = (e: FocusEvent) => {
      const related = e.relatedTarget as HTMLElement | null;
      const keyboardEl = document.getElementById('global-arabic-keyboard-container');
      if (related && keyboardEl && (keyboardEl.contains(related) || keyboardEl === related)) {
        return;
      }

      setTimeout(() => {
        const active = document.activeElement;
        const kb = document.getElementById('global-arabic-keyboard-container');
        if (active && kb && (kb.contains(active) || kb === active)) {
          return;
        }
        if (isEligibleInput(active)) {
          return;
        }
        activeInputRef.current = null;
        setIsVisible(false);
      }, 150);
    };

    document.addEventListener('touchstart', handlePointerOrTouchStart, { capture: true, passive: true });
    document.addEventListener('pointerdown', handlePointerOrTouchStart, { capture: true, passive: true });
    document.addEventListener('focusin', handleFocusIn, { capture: true });
    document.addEventListener('focusout', handleFocusOut, { capture: true });

    return () => {
      observer.disconnect();
      document.removeEventListener('touchstart', handlePointerOrTouchStart, { capture: true });
      document.removeEventListener('pointerdown', handlePointerOrTouchStart, { capture: true });
      document.removeEventListener('focusin', handleFocusIn, { capture: true });
      document.removeEventListener('focusout', handleFocusOut, { capture: true });
    };
  }, []);

  const updateInputValue = useCallback((el: EditableElement, newVal: string, newCursorPos: number, selectionSupported: boolean) => {
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;
    const nativeTextAreaValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      'value'
    )?.set;

    const setter = el.tagName === 'TEXTAREA' ? nativeTextAreaValueSetter : nativeInputValueSetter;
    if (setter) {
      setter.call(el, newVal);
    } else {
      el.value = newVal;
    }

    if (selectionSupported) {
      try {
        el.selectionStart = el.selectionEnd = newCursorPos;
      } catch {}
    }

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, []);

  const handleInsert = useCallback((char: string) => {
    const el = activeInputRef.current;
    if (!el || !el.isConnected) {
      activeInputRef.current = null;
      setIsVisible(false);
      return;
    }

    const { start, end, supported } = getSelectionSafe(el);
    const val = el.value || '';
    const maxLenAttr = el.getAttribute('maxlength');
    const maxLen = maxLenAttr ? parseInt(maxLenAttr, 10) : -1;

    const newVal = supported
      ? val.substring(0, start) + char + val.substring(end)
      : val + char;

    if (maxLen > 0 && newVal.length > maxLen) {
      return;
    }

    const newCursor = supported ? start + char.length : newVal.length;
    updateInputValue(el, newVal, newCursor, supported);
  }, [updateInputValue]);

  const handleBackspace = useCallback(() => {
    const el = activeInputRef.current;
    if (!el || !el.isConnected) {
      activeInputRef.current = null;
      setIsVisible(false);
      return;
    }

    const { start, end, supported } = getSelectionSafe(el);
    const val = el.value || '';

    if (supported) {
      if (start !== end) {
        const newVal = val.substring(0, start) + val.substring(end);
        updateInputValue(el, newVal, start, true);
      } else if (start > 0) {
        const newVal = val.substring(0, start - 1) + val.substring(start);
        updateInputValue(el, newVal, start - 1, true);
      }
    } else if (val.length > 0) {
      const newVal = val.slice(0, -1);
      updateInputValue(el, newVal, newVal.length, false);
    }
  }, [updateInputValue]);

  const handleClear = useCallback(() => {
    const el = activeInputRef.current;
    if (!el || !el.isConnected) {
      activeInputRef.current = null;
      setIsVisible(false);
      return;
    }
    const { supported } = getSelectionSafe(el);
    updateInputValue(el, '', 0, supported);
  }, [updateInputValue]);

  const handleDone = useCallback(() => {
    const el = activeInputRef.current;
    if (el) {
      try {
        el.blur();
      } catch {}
    }
    callNativeHideSoftKeyboard();
    activeInputRef.current = null;
    setIsVisible(false);
  }, []);

  useEffect(() => {
    if (!isVisible) return;
    return registerBackHandler(() => {
      handleDone();
      return true;
    });
  }, [isVisible, handleDone]);

  if (!isVisible || !activeInputRef.current) return null;

  return (
    <div
      id="global-arabic-keyboard-container"
      className="fixed bottom-0 left-0 right-0 z-[9990] bg-slate-950/95 shadow-2xl border-t border-slate-800"
    >
      <ArabicKeyboard
        mode={keyboardMode}
        inputKey={inputKey}
        onInsert={handleInsert}
        onBackspace={handleBackspace}
        onClear={handleClear}
        onDone={handleDone}
      />
    </div>
  );
};
