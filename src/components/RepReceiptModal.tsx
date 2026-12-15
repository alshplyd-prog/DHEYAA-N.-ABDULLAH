import React, { useEffect, useState } from 'react';
import { X, ExternalLink, Download, Copy, FileText, Share2, Printer, CheckCircle } from 'lucide-react';
import { numberToArabicWords } from '../lib/tafqeet';
import jsPDF from 'jspdf';
import {
  openUniversalPdfPrintWindow,
  getSavedPrinterConfig,
  ensureBluetoothEnabled,
  buildEscPosBitmapBytesFromCanvas,
  printCustomEscPosViaBluetooth,
  Platform,
} from '../lib/bluetoothPrinter';
import { registerBackHandler } from '../lib/backButtonManager';

export interface RepSummaryItem {
  repName: string;
  paymentsCount: number;
  totalCollected: number;
}

export interface RepPaymentDetailItem {
  customerName: string;
  amount: number;
  dateStr: string;
  timeStr?: string;
  note?: string;
}

export interface RepReceiptData {
  shopTitle?: string;
  repName: string;
  repRole?: string;
  listName?: string;
  fromDateStr: string;
  toDateStr: string;
  paymentsCount: number;
  totalCollected: number;
  amountInWords?: string;
  printedBy?: string;
  dateStr: string;
  timeStr: string;
  isAllRepsSummary?: boolean;
  allRepsSummaryList?: RepSummaryItem[];
  paymentsList?: RepPaymentDetailItem[];
}

interface RepReceiptModalProps {
  receipt: RepReceiptData | null;
  isOpen: boolean;
  onClose: () => void;
  autoTriggerPrint?: boolean;
}

function getCleanPaymentNote(note?: string): string {
  if (!note) return '';
  const trimmed = note.trim();
  if (
    !trimmed ||
    trimmed.includes('قسط يومي') ||
    trimmed === 'تسديد قسط' ||
    trimmed === 'Daily installment payment'
  ) {
    return '';
  }
  return trimmed;
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let currentLine = '';

  for (const word of words) {
    const testLine = currentLine ? `${currentLine} ${word}` : word;
    if (ctx.measureText(testLine).width <= maxWidth) {
      currentLine = testLine;
    } else {
      if (currentLine) lines.push(currentLine);
      currentLine = word;
    }
  }
  if (currentLine) lines.push(currentLine);
  return lines;
}

function fitSingleLineFontSize(
  ctx: CanvasRenderingContext2D,
  textLeft: string,
  textRight: string,
  maxTotalWidth: number,
  startSize: number = 14,
  minSize: number = 10
): number {
  for (let size = startSize; size >= minSize; size -= 0.5) {
    ctx.font = `bold ${size}px system-ui, Arial, sans-serif`;
    const totalW = ctx.measureText(textLeft).width + ctx.measureText(textRight).width;
    if (totalW <= maxTotalWidth) {
      return size;
    }
  }
  return minSize;
}

/**
 * Format plain text for clipboard & RawBT Intent
 * - Summary mode (no paymentsList): اسم الجابي، من تاريخ إلى تاريخ بسطر واحد، إجمالي التحصيلات، تاريخ الطباعة
 * - Detailed mode (with paymentsList): اسم الجابي، من تاريخ إلى تاريخ بسطر واحد، كل التسديدات، المجموع بالنهاية، تحته تاريخ الطباعة
 */
export function formatRepReceiptAsPlainText(receipt: RepReceiptData): string {
  const hasPayments = Boolean(receipt.paymentsList && receipt.paymentsList.length > 0);
  const hasAllReps = Boolean(receipt.isAllRepsSummary && receipt.allRepsSummaryList && receipt.allRepsSummaryList.length > 0);
  const amountWords = receipt.amountInWords || numberToArabicWords(receipt.totalCollected);
  const totalMoney = `${Number(receipt.totalCollected || 0).toLocaleString('en-US')} د.ع`;
  const count = receipt.paymentsCount || receipt.paymentsList?.length || 0;

  if (hasAllReps && receipt.allRepsSummaryList) {
    const repsLines = receipt.allRepsSummaryList
      .map(
        (r, idx) =>
          `${idx + 1}. ${r.repName} (${r.paymentsCount} تسديد) : ${Number(r.totalCollected || 0).toLocaleString('en-US')} د.ع`
      )
      .join('\n--------------------------------\n');

    return `كشف تحصيلات الجباة
================================
من: ${receipt.fromDateStr}  إلى: ${receipt.toDateStr}
================================
${repsLines}
================================
المجموع (${count} تسديد): ${totalMoney}
(${amountWords})
تاريخ الطباعة: ${receipt.dateStr} - ${receipt.timeStr}
\n\n\n\n\n`;
  }

  if (!hasPayments) {
    return `وصل تسديدات
================================
اسم الجابي: ${receipt.repName}
من: ${receipt.fromDateStr}  إلى: ${receipt.toDateStr}
================================
إجمالي التحصيلات: ${totalMoney}
تاريخ الطباعة: ${receipt.dateStr} - ${receipt.timeStr}
\n\n\n\n\n`;
  }

  const paymentsText = receipt.paymentsList!
    .map((p, idx) => {
      const cleanNote = getCleanPaymentNote(p.note);
      const line1 = `${idx + 1}. ${p.customerName} : ${Number(p.amount || 0).toLocaleString('en-US')} د.ع`;
      const line2 = cleanNote ? `   ملاحظة: ${cleanNote}` : '';
      return [line1, line2].filter(Boolean).join('\n');
    })
    .join('\n--------------------------------\n');

  return `وصل تسديد
================================
اسم الجابي: ${receipt.repName}
من: ${receipt.fromDateStr}  إلى: ${receipt.toDateStr}
================================
${paymentsText}
================================
المجموع (${count} تسديد): ${totalMoney}
(${amountWords})
تاريخ الطباعة: ${receipt.dateStr} - ${receipt.timeStr}
\n\n\n\n\n`;
}

/**
 * Opens dedicated 57mm thermal print window
 * - Summary mode (without viewing payments): اسم الجابي، من تاريخ إلى تاريخ بسطر واحد، إجمالي التحصيلات، تاريخ الطباعة
 * - Detailed mode (inside rep details "وصل تسديد"): 57mm strip with اسم الجابي، من تاريخ إلى تاريخ بسطر واحد، كل التسديدات، المجموع، وتحته تاريخ الطباعة
 */
export function openRepReceiptThermalPrintWindow(receipt: RepReceiptData) {
  const hasPayments = Boolean(receipt.paymentsList && receipt.paymentsList.length > 0);
  const hasAllReps = Boolean(receipt.isAllRepsSummary && receipt.allRepsSummaryList && receipt.allRepsSummaryList.length > 0);
  const amountWords = receipt.amountInWords || numberToArabicWords(receipt.totalCollected);
  const totalMoney = `${Number(receipt.totalCollected || 0).toLocaleString('en-US')} د.ع`;
  const count = receipt.paymentsCount || receipt.paymentsList?.length || 0;

  let bodyRowsHtml = '';
  if (hasAllReps && receipt.allRepsSummaryList) {
    const repsRows = receipt.allRepsSummaryList
      .map(
        (r, idx) => `
        <div style="padding: 4px 0; border-bottom: 1px dashed #cbd5e1; display: flex; justify-content: space-between; align-items: baseline; gap: 4px;">
          <span style="color: #0f172a; font-size: 11px; font-weight: 900; flex: 1; min-width: 0; word-break: break-word;">${idx + 1}. ${r.repName} (${r.paymentsCount})</span>
          <span style="color: #047857; font-size: 12px; font-weight: 900; direction: ltr; white-space: nowrap; flex-shrink: 0;">${Number(r.totalCollected || 0).toLocaleString('en-US')} د.ع</span>
        </div>`
      )
      .join('');

    bodyRowsHtml = `
      <div style="margin-bottom: 6px;">
        <div style="background: #f1f5f9; padding: 3px 5px; border-radius: 4px; font-size: 10.5px; font-weight: 900; color: #1e293b; display: flex; justify-content: space-between; margin-bottom: 2px;">
          <span>الجابي</span>
          <span>التحصيل</span>
        </div>
        ${repsRows}
      </div>
    `;
  } else if (hasPayments && receipt.paymentsList) {
    const paymentsRowsHtml = receipt.paymentsList
      .map((p, idx) => {
        const cleanNote = getCleanPaymentNote(p.note);
        return `
        <div style="padding: 4px 0; border-bottom: 1px dashed #cbd5e1;">
          <div style="display: flex; justify-content: space-between; align-items: baseline; gap: 4px; font-weight: 900;">
            <span style="color: #0f172a; font-size: 11px; flex: 1; min-width: 0; word-break: keep-all; overflow-wrap: break-word; line-height: 1.25;">${idx + 1}. ${p.customerName}</span>
            <span style="color: #047857; font-size: 12px; font-weight: 900; direction: ltr; white-space: nowrap; flex-shrink: 0;">${Number(p.amount || 0).toLocaleString('en-US')} د.ع</span>
          </div>
          ${cleanNote ? `<div style="color: #334155; font-size: 9.5px; font-weight: 700; margin-top: 2px; white-space: normal; word-break: keep-all; overflow-wrap: break-word;">${cleanNote}</div>` : ''}
        </div>
      `;
      })
      .join('');

    bodyRowsHtml = `
      <div style="margin-bottom: 6px;">
        <div style="background: #f1f5f9; padding: 3px 5px; border-radius: 4px; font-size: 10.5px; font-weight: 900; color: #1e293b; display: flex; justify-content: space-between; margin-bottom: 2px;">
          <span>الزبون</span>
          <span>المبلغ</span>
        </div>
        ${paymentsRowsHtml}
      </div>
    `;
  }

  const titleText = hasAllReps
    ? 'كشف تحصيلات الجباة'
    : hasPayments
    ? 'وصل تسديد'
    : 'وصل تسديدات';

  const totalLabel = hasPayments || hasAllReps ? 'المجموع:' : 'إجمالي التحصيلات:';

  const htmlContent = `
    <div style="width: 100%; max-width: 57mm; margin: 0 auto; padding: 1mm 0.5mm; font-family: system-ui, -apple-system, 'Noto Sans Arabic', Tahoma, sans-serif; direction: rtl; text-align: right; color: #000; box-sizing: border-box; font-size: 11px; line-height: 1.35;">
      <div style="background: #ffffff; border: 2px solid #000000; border-radius: 7px; padding: 6px 5px; box-sizing: border-box;">
        <!-- Title -->
        <div style="text-align: center; font-size: 16px; font-weight: 900; color: #000; padding-bottom: 4px; margin-bottom: 5px; border-bottom: 2px solid #000;">
          ${titleText}
        </div>

        ${
          !hasAllReps
            ? `
        <!-- Collector Name: اسم الجابي (Full-width horizontal row so it never wraps letter-by-letter vertically) -->
        <div style="width: 100%; display: block; margin-bottom: 5px; font-size: 12px; font-weight: 900; border-bottom: 1px dashed #94a3b8; padding-bottom: 4px; text-align: right; line-height: 1.45; white-space: normal; writing-mode: horizontal-tb; box-sizing: border-box;">
          <span style="color: #334155; font-weight: 800;">اسم الجابي: </span>
          <span style="color: #000; font-size: 13.5px; font-weight: 900; word-break: keep-all; overflow-wrap: break-word; writing-mode: horizontal-tb;">${receipt.repName}</span>
        </div>
        `
            : ''
        }

        <!-- Date Range Packed on ONE Single Line: من تاريخ إلى تاريخ -->
        <div style="background: #f8fafc; border: 1.5px solid #cbd5e1; border-radius: 5px; padding: 4px 5px; margin-bottom: 6px; font-size: 10px; font-weight: 900; color: #0f172a; display: flex; align-items: center; justify-content: space-between; gap: 3px; white-space: nowrap; flex-wrap: nowrap; overflow: hidden;">
          <span style="white-space: nowrap;">من: <span dir="ltr" style="font-weight: 900;">${receipt.fromDateStr}</span></span>
          <span style="color: #94a3b8;">|</span>
          <span style="white-space: nowrap;">إلى: <span dir="ltr" style="font-weight: 900;">${receipt.toDateStr}</span></span>
        </div>

        <!-- Detailed Payments List (only in Detailed Mode) -->
        ${bodyRowsHtml}

        <!-- Total Box at the end -->
        <div style="background: #e6f9f0; border: 2px solid #059669; border-radius: 7px; padding: 6px 5px; text-align: center; margin-top: 4px;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 2px;">
            <span style="font-size: 12px; font-weight: 900; color: #064e3b;">${totalLabel}</span>
            ${
              hasPayments || hasAllReps
                ? `<span style="font-size: 10px; font-weight: 900; color: #047857; background: #a7f3d0; padding: 1px 5px; border-radius: 4px; white-space: nowrap;">${count} تسديد</span>`
                : ''
            }
          </div>
          <div style="font-size: 20px; font-weight: 900; color: #047857; direction: ltr; margin: 2px 0; line-height: 1.15;">
            ${totalMoney}
          </div>
          ${
            hasPayments || hasAllReps
              ? `<div style="font-size: 10px; font-weight: 800; color: #065f46; line-height: 1.25;">(${amountWords})</div>`
              : ''
          }
        </div>
      </div>

      <!-- Print Timestamp directly underneath -->
      <div style="text-align: center; font-size: 10px; font-weight: 800; color: #475569; margin-top: 5px; direction: rtl;">
        تاريخ الطباعة: <span dir="ltr">${receipt.dateStr} - ${receipt.timeStr}</span>
      </div>
    </div>
  `;

  openUniversalPdfPrintWindow(
    htmlContent,
    true,
    `${titleText} - ${receipt.repName}`,
    undefined,
    57
  );
}

function drawCanvasRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  if (w < 2 * r) r = w / 2;
  if (h < 2 * r) r = h / 2;
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Builds 57mm thermal HTML5 Canvas (384px ESC/POS width):
 * - Summary mode (no paymentsList): اسم الجابي، من تاريخ إلى تاريخ بسطر واحد، إجمالي التحصيلات، تاريخ الطباعة
 * - Detailed mode (with paymentsList): اسم الجابي، من تاريخ إلى تاريخ بسطر واحد، كل التسديدات، المجموع، تحته تاريخ الطباعة
 */
export function buildRepReceiptCanvas(receipt: RepReceiptData): HTMLCanvasElement {
  const width = 384; // 57mm-58mm 203DPI thermal bitmap width
  const hasPayments = Boolean(receipt.paymentsList && receipt.paymentsList.length > 0);
  const hasAllReps = Boolean(receipt.isAllRepsSummary && receipt.allRepsSummaryList && receipt.allRepsSummaryList.length > 0);
  const payments = receipt.paymentsList || [];
  const allReps = receipt.allRepsSummaryList || [];
  const count = receipt.paymentsCount || payments.length;

  const amountWords = receipt.amountInWords || numberToArabicWords(receipt.totalCollected);
  const totalMoney = `${Number(receipt.totalCollected || 0).toLocaleString('en-US')} د.ع`;

  // Measurement canvas pass so lines never overlap or clip
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = width;
  measureCanvas.height = 100;
  const mCtx = measureCanvas.getContext('2d')!;

  interface PreparedPaymentLayout {
    nameLines: string[];
    amountText: string;
    subtitle: string;
    rowHeight: number;
  }

  const preparedPayments: PreparedPaymentLayout[] = [];
  if (hasPayments) {
    payments.forEach((p, idx) => {
      const amountText = `${Number(p.amount || 0).toLocaleString('en-US')} د.ع`;
      mCtx.font = 'bold 18px system-ui, Arial, sans-serif';
      const amountW = mCtx.measureText(amountText).width;
      const maxCustW = Math.max(130, 332 - amountW - 14);

      mCtx.font = 'bold 16px system-ui, Arial, sans-serif';
      const nameLines = wrapTextLines(mCtx, `${idx + 1}. ${p.customerName}`, maxCustW);

      const cleanNote = getCleanPaymentNote(p.note);
      const subtitle = cleanNote;

      const nameBlockH = Math.max(24, nameLines.length * 22);
      const rowHeight = cleanNote ? nameBlockH + 26 : nameBlockH + 10; // compact height without date/time row
      preparedPayments.push({ nameLines, amountText, subtitle, rowHeight });
    });
  }

  interface PreparedRepSummaryLayout {
    nameLines: string[];
    amountText: string;
    rowHeight: number;
  }
  const preparedReps: PreparedRepSummaryLayout[] = [];
  if (hasAllReps) {
    allReps.forEach((r, idx) => {
      const amountText = `${Number(r.totalCollected || 0).toLocaleString('en-US')} د.ع`;
      mCtx.font = 'bold 17px system-ui, Arial, sans-serif';
      const amountW = mCtx.measureText(amountText).width;
      const maxNameW = Math.max(130, 332 - amountW - 14);

      mCtx.font = 'bold 15px system-ui, Arial, sans-serif';
      const nameLines = wrapTextLines(mCtx, `${idx + 1}. ${r.repName} (${r.paymentsCount})`, maxNameW);
      const rowHeight = Math.max(24, nameLines.length * 20) + 12;
      preparedReps.push({ nameLines, amountText, rowHeight });
    });
  }

  mCtx.font = 'bold 13px system-ui, Arial, sans-serif';
  const wordsLines = (hasPayments || hasAllReps) ? wrapTextLines(mCtx, `(${amountWords})`, 324) : [];

  const headerSectionH = hasAllReps ? 112 : 148;
  const listHeaderH = (hasPayments || hasAllReps) ? 36 : 0;
  const itemsTotalH =
    preparedPayments.reduce((sum, item) => sum + item.rowHeight, 0) +
    preparedReps.reduce((sum, item) => sum + item.rowHeight, 0);
  const totalBoxH = (hasPayments || hasAllReps)
    ? 78 + wordsLines.length * 18
    : 82;
  const outerBoxHeight = headerSectionH + listHeaderH + itemsTotalH + totalBoxH + 14;
  const totalHeight = 8 + outerBoxHeight + 162; // 8 top margin + box + footer (22px) + 1.75cm (140 dots / 17.5mm) roll margin

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = totalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  // White background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, totalHeight);

  // Outer frame
  drawCanvasRoundRect(ctx, 8, 8, 368, outerBoxHeight, 10);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  const titleText = hasAllReps
    ? 'كشف تحصيلات الجباة'
    : hasPayments
    ? 'وصل تسديد'
    : 'وصل تسديدات';

  // Title
  ctx.textAlign = 'center';
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 24px system-ui, Arial, sans-serif';
  ctx.fillText(titleText, 192, 38);

  // Title divider
  ctx.beginPath();
  ctx.moveTo(18, 50);
  ctx.lineTo(366, 50);
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 2;
  ctx.stroke();

  let cursorY = 58;

  if (!hasAllReps) {
    // اسم الجابي
    ctx.textAlign = 'right';
    ctx.fillStyle = '#334155';
    ctx.font = 'bold 16px system-ui, Arial, sans-serif';
    const labelText = 'اسم الجابي:';
    const labelWidth = ctx.measureText(labelText).width;
    ctx.fillText(labelText, 354, cursorY + 22);

    // Auto-scale Rep Name font smoothly so it fits horizontally cleanly without compression
    const maxNameWidth = Math.max(120, 354 - labelWidth - 36);
    let nameFontSize = 20;
    for (let sz = 20; sz >= 13; sz -= 1) {
      ctx.font = `bold ${sz}px system-ui, Arial, sans-serif`;
      if (ctx.measureText(receipt.repName).width <= maxNameWidth) {
        nameFontSize = sz;
        break;
      }
      nameFontSize = sz;
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = '#000000';
    ctx.font = `bold ${nameFontSize}px system-ui, Arial, sans-serif`;
    ctx.fillText(receipt.repName, 26, cursorY + 22, maxNameWidth);

    cursorY += 36;
  }

  // Date Range Box: من تاريخ إلى تاريخ على سطر واحد
  drawCanvasRoundRect(ctx, 18, cursorY, 348, 38, 7);
  ctx.fillStyle = '#f8fafc';
  ctx.fill();
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const fromTxt = `من: ${receipt.fromDateStr}`;
  const toTxt = `إلى: ${receipt.toDateStr}`;
  const fittedDateSize = fitSingleLineFontSize(ctx, fromTxt, toTxt, 316, 14, 10);

  ctx.fillStyle = '#0f172a';
  ctx.font = `bold ${fittedDateSize}px system-ui, Arial, sans-serif`;
  ctx.textAlign = 'right';
  ctx.fillText(fromTxt, 354, cursorY + 24);
  ctx.textAlign = 'left';
  ctx.fillText(toTxt, 28, cursorY + 24);

  cursorY += 48;

  // Render All-Reps Summary Rows if applicable
  if (hasAllReps) {
    drawCanvasRoundRect(ctx, 18, cursorY, 348, 28, 6);
    ctx.fillStyle = '#f1f5f9';
    ctx.fill();

    ctx.fillStyle = '#1e293b';
    ctx.font = 'bold 15px system-ui, Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('الجابي', 354, cursorY + 20);
    ctx.textAlign = 'left';
    ctx.fillText('التحصيل', 28, cursorY + 20);
    cursorY += 34;

    preparedReps.forEach((item) => {
      ctx.textAlign = 'left';
      ctx.fillStyle = '#047857';
      ctx.font = 'bold 17px system-ui, Arial, sans-serif';
      ctx.fillText(item.amountText, 28, cursorY + 18);

      ctx.textAlign = 'right';
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 15px system-ui, Arial, sans-serif';
      item.nameLines.forEach((line, lIdx) => {
        ctx.fillText(line, 354, cursorY + 18 + lIdx * 20);
      });

      ctx.beginPath();
      ctx.moveTo(18, cursorY + item.rowHeight - 4);
      ctx.lineTo(366, cursorY + item.rowHeight - 4);
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.stroke();

      cursorY += item.rowHeight;
    });
  }

  // Render Itemized Payments List (Detailed Mode)
  if (hasPayments) {
    drawCanvasRoundRect(ctx, 18, cursorY, 348, 28, 6);
    ctx.fillStyle = '#f1f5f9';
    ctx.fill();

    ctx.fillStyle = '#1e293b';
    ctx.font = 'bold 15px system-ui, Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('الزبون', 354, cursorY + 20);
    ctx.textAlign = 'left';
    ctx.fillText('المبلغ', 28, cursorY + 20);

    cursorY += 34;

    preparedPayments.forEach((item) => {
      // Amount on left
      ctx.textAlign = 'left';
      ctx.fillStyle = '#047857';
      ctx.font = 'bold 18px system-ui, Arial, sans-serif';
      ctx.fillText(item.amountText, 28, cursorY + 18);

      // Customer name wrapped cleanly on right
      ctx.textAlign = 'right';
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 16px system-ui, Arial, sans-serif';
      item.nameLines.forEach((line, lIdx) => {
        ctx.fillText(line, 354, cursorY + 18 + lIdx * 22);
      });

      if (item.subtitle) {
        const subY = cursorY + Math.max(24, item.nameLines.length * 22) + 12;
        ctx.textAlign = 'right';
        ctx.fillStyle = '#475569';
        ctx.font = 'bold 12px system-ui, Arial, sans-serif';
        ctx.fillText(item.subtitle, 354, subY, 326);
      }

      ctx.beginPath();
      ctx.moveTo(18, cursorY + item.rowHeight - 5);
      ctx.lineTo(366, cursorY + item.rowHeight - 5);
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.stroke();

      cursorY += item.rowHeight;
    });
  }

  // Total Box at the end
  cursorY += 4;
  drawCanvasRoundRect(ctx, 18, cursorY, 348, totalBoxH, 9);
  ctx.fillStyle = '#e6f9f0';
  ctx.fill();
  ctx.strokeStyle = '#059669';
  ctx.lineWidth = 2.5;
  ctx.stroke();

  const totalLabel = (hasPayments || hasAllReps) ? 'المجموع:' : 'إجمالي التحصيلات:';
  ctx.textAlign = 'right';
  ctx.fillStyle = '#064e3b';
  ctx.font = 'bold 17px system-ui, Arial, sans-serif';
  ctx.fillText(totalLabel, 354, cursorY + 25);

  if (hasPayments || hasAllReps) {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#047857';
    ctx.font = 'bold 14px system-ui, Arial, sans-serif';
    ctx.fillText(`${count} تسديد`, 28, cursorY + 25);
  }

  // Large bold total amount
  ctx.textAlign = 'center';
  ctx.fillStyle = '#047857';
  ctx.font = 'bold 28px system-ui, Arial, sans-serif';
  ctx.fillText(totalMoney, 192, cursorY + 60);

  // Amount in words in detailed/all-reps mode
  if (wordsLines.length > 0) {
    ctx.fillStyle = '#065f46';
    ctx.font = 'bold 13px system-ui, Arial, sans-serif';
    wordsLines.forEach((wLine, wIdx) => {
      ctx.fillText(wLine, 192, cursorY + 84 + wIdx * 18);
    });
  }

  // Print timestamp directly underneath outer box
  const footerY = 8 + outerBoxHeight + 22;
  ctx.fillStyle = '#475569';
  ctx.font = 'bold 12px system-ui, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`تاريخ الطباعة: ${receipt.dateStr} - ${receipt.timeStr}`, 192, footerY);

  return canvas;
}

let repPrintRequestSeq = 0;

/**
 * Direct Print Rep Receipt: Instantly sends receipt to printer without intermediate steps
 */
export async function directPrintRepReceipt(
  receipt: RepReceiptData,
  onProgress?: (status: string) => void
): Promise<{ success: boolean; message?: string }> {
  const currentSeq = ++repPrintRequestSeq;
  const config = getSavedPrinterConfig();
  const printerDisplayName = config.deviceName || config.deviceId || 'طابعة البلوتوث المباشرة';

  // 0. Dedicated RawBT Mode
  if (config.printMethod === 'rawbt') {
    if (onProgress) {
      onProgress('جاري إرسال الوصل للطباعة المباشرة عبر تطبيق RawBT...');
    }
    try {
      sendRepReceiptToRawBTDirectly(receipt);
      return { success: true, message: 'تم إرسال الوصل للطباعة المباشرة عبر تطبيق RawBT' };
    } catch (e) {
      console.warn('RawBT rep receipt failed:', e);
    }
  }

  // 1. Direct Bluetooth ESC/POS Mode
  if (config.printMethod === 'direct_bluetooth') {
    if (onProgress) {
      onProgress(`جاري فحص البلوتوث والاتصال المباشر بالطابعة (${printerDisplayName})...`);
    }
    await ensureBluetoothEnabled(onProgress);
    if (currentSeq !== repPrintRequestSeq) {
      return { success: false, message: 'تم استبدال طلب الطباعة بطلب أحدث' };
    }

    const canvas = buildRepReceiptCanvas(receipt);
    const escPosBytes = buildEscPosBitmapBytesFromCanvas(canvas);
    const fallbackText = formatRepReceiptAsPlainText(receipt);

    const res = await printCustomEscPosViaBluetooth(escPosBytes, fallbackText, onProgress);
    if (currentSeq !== repPrintRequestSeq) {
      return { success: false, message: 'تم استبدال طلب الطباعة بطلب أحدث' };
    }
    if (res.success) return res;

    // Direct RawBT Intent fallback on Android
    if (Platform.isAndroid || Platform.isAPK) {
      try {
        sendRepReceiptToRawBTDirectly(receipt);
        return { success: true, message: 'تم إرسال الوصل للطباعة المباشرة عبر تطبيق RawBT' };
      } catch (e) {
        console.warn('RawBT direct failed:', e);
      }
    }
  }

  if (currentSeq !== repPrintRequestSeq) {
    return { success: false, message: 'تم استبدال طلب الطباعة بطلب أحدث' };
  }

  // 2. Direct 57mm Thermal Print Window
  openRepReceiptThermalPrintWindow(receipt);
  return { success: true, message: 'تم إرسال الوصل للطباعة بنجاح' };
}

export function sendRepReceiptToRawBTDirectly(receipt: RepReceiptData) {
  const textReceipt = formatRepReceiptAsPlainText(receipt);

  const androidBridge = (window as any).AndroidPrinter || (window as any).AndroidInterface || (window as any).Android;
  if (androidBridge && typeof androidBridge.printRawBT === 'function') {
    try {
      const ok = androidBridge.printRawBT(textReceipt);
      if (ok) return;
    } catch (e) {
      console.warn('Native Android printRawBT error:', e);
    }
  }

  const rawbtIntentUrl = `intent:#Intent;scheme=rawbt;package=ru.a404m.rawbt;S.text=${encodeURIComponent(textReceipt)};end;`;

  try {
    window.location.href = rawbtIntentUrl;
  } catch (e) {}

  try {
    const link = document.createElement('a');
    link.href = rawbtIntentUrl;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      try {
        if (document.body.contains(link)) document.body.removeChild(link);
      } catch (e) {}
    }, 400);
  } catch (e) {}
}

export function downloadRepReceiptPdf(receipt: RepReceiptData) {
  try {
    const canvas = buildRepReceiptCanvas(receipt);
    const canvasDataUrl = canvas.toDataURL('image/png');
    const pdfWidthMm = 57; // Exact 57mm thermal strip width
    const pdfHeightMm = Math.max(45, Math.round(pdfWidthMm * (canvas.height / canvas.width)));

    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: [pdfWidthMm, pdfHeightMm],
      compress: false,
    });

    pdf.addImage(canvasDataUrl, 'PNG', 0, 0, pdfWidthMm, pdfHeightMm);
    const title = `وصل_تسديد_${receipt.repName}`;
    pdf.save(`${title}_${receipt.dateStr}.pdf`);
  } catch (err) {
    console.error('Error downloading rep receipt PDF:', err);
  }
}

export function downloadRepReceiptImage(receipt: RepReceiptData) {
  try {
    const canvas = buildRepReceiptCanvas(receipt);
    const dataUrl = canvas.toDataURL('image/png');
    const link = document.createElement('a');
    const title = `وصل_تسديد_${receipt.repName}`;
    link.download = `${title}_${receipt.dateStr}.png`;
    link.href = dataUrl;
    link.click();
  } catch (err) {
    console.error('Error downloading image:', err);
  }
}

export async function shareRepReceiptImage(receipt: RepReceiptData) {
  try {
    const canvas = buildRepReceiptCanvas(receipt);
    const dataUrl = canvas.toDataURL('image/png');
    const title = `وصل_تسديد_${receipt.repName}`;

    if (navigator.share) {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const file = new File([blob], `${title}_${receipt.dateStr}.png`, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: 'وصل تسديد',
          text: `وصل تسديد: ${receipt.repName}`,
        });
        return;
      }
    }
    downloadRepReceiptImage(receipt);
  } catch (err) {
    console.warn('Share rep receipt image cancelled or failed, falling back to download', err);
    downloadRepReceiptImage(receipt);
  }
}

export const RepReceiptModal: React.FC<RepReceiptModalProps> = ({
  receipt,
  isOpen,
  onClose,
  autoTriggerPrint,
}) => {
  const [copied, setCopied] = useState(false);

  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  // Mobile Back Button / Gesture support (LIFO stack)
  useEffect(() => {
    if (!isOpen) return;
    return registerBackHandler(() => {
      onCloseRef.current?.();
      return true;
    });
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && receipt && autoTriggerPrint) {
      setTimeout(() => {
        directPrintRepReceipt(receipt);
      }, 200);
    }
  }, [isOpen, receipt, autoTriggerPrint]);

  if (!isOpen || !receipt) return null;

  const hasPayments = Boolean(receipt.paymentsList && receipt.paymentsList.length > 0);
  const hasAllReps = Boolean(receipt.isAllRepsSummary && receipt.allRepsSummaryList && receipt.allRepsSummaryList.length > 0);
  const amountInWords = receipt.amountInWords || numberToArabicWords(receipt.totalCollected);
  const totalMoney = `${Number(receipt.totalCollected || 0).toLocaleString('en-US')} د.ع`;
  const count = receipt.paymentsCount || receipt.paymentsList?.length || 0;

  const handleCopyText = () => {
    const txt = formatRepReceiptAsPlainText(receipt);
    navigator.clipboard.writeText(txt);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const titleText = hasAllReps
    ? 'كشف تحصيلات الجباة'
    : hasPayments
    ? 'وصل تسديد'
    : 'وصل تسديدات';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-4 bg-slate-900/85 backdrop-blur-md animate-in fade-in duration-200 dir-rtl">
      <div
        className="bg-white dark:bg-slate-900 rounded-none sm:rounded-3xl w-full h-[100dvh] sm:h-auto max-w-full sm:max-w-md shadow-2xl border-0 sm:border border-slate-200 dark:border-slate-800 overflow-hidden flex flex-col max-h-[100dvh] sm:max-h-[94vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-black text-sm">
            <Printer className="w-4 h-4 text-blue-600" />
            <span>{titleText} (57mm)</span>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-full text-slate-400 hover:text-slate-600 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Receipt Body */}
        <div className="p-3 sm:p-4 overflow-y-auto flex-1 bg-slate-100 dark:bg-slate-950 flex items-center justify-center">
          {/* 57mm Strip Simulation */}
          <div className="bg-white text-black p-3 rounded-2xl shadow-md border-2 border-slate-900 w-full max-w-[260px] font-sans select-none">
            {/* Title */}
            <div className="text-center font-black text-lg text-slate-900 pb-1.5 mb-2 border-b-2 border-slate-900">
              {titleText}
            </div>

            {/* Collector Name: اسم الجابي */}
            {!hasAllReps && (
              <div className="py-1.5 border-b border-dashed border-slate-300 text-xs font-black mb-2 text-right leading-relaxed">
                <span className="text-slate-600">اسم الجابي: </span>
                <span className="text-slate-900 font-extrabold text-sm">{receipt.repName}</span>
              </div>
            )}

            {/* Date Range Packed on ONE Single Line: من تاريخ إلى تاريخ */}
            <div className="bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5 mb-2.5 text-[10px] font-black text-slate-800 flex items-center justify-between gap-1 whitespace-nowrap overflow-hidden">
              <span>
                من: <span className="dir-ltr font-black">{receipt.fromDateStr}</span>
              </span>
              <span className="text-slate-400">|</span>
              <span>
                إلى: <span className="dir-ltr font-black">{receipt.toDateStr}</span>
              </span>
            </div>

            {/* All Reps Summary Rows */}
            {hasAllReps && receipt.allRepsSummaryList && (
              <div className="mb-2.5 space-y-1 max-h-56 overflow-y-auto pr-0.5">
                <div className="flex justify-between text-[10px] font-black text-slate-600 pb-1 border-b border-slate-200">
                  <span>الجابي</span>
                  <span>التحصيل</span>
                </div>
                {receipt.allRepsSummaryList.map((r, idx) => (
                  <div key={idx} className="py-1 border-b border-dashed border-slate-200 flex justify-between items-center gap-1">
                    <span className="text-slate-900 font-black text-[11px] truncate">{idx + 1}. {r.repName} ({r.paymentsCount})</span>
                    <span className="text-emerald-700 font-black text-xs dir-ltr shrink-0">{Number(r.totalCollected || 0).toLocaleString('en-US')} د.ع</span>
                  </div>
                ))}
              </div>
            )}

            {/* Itemized Payments List (Detailed Mode) */}
            {hasPayments && receipt.paymentsList && (
              <div className="mb-2.5 space-y-1 max-h-56 overflow-y-auto pr-0.5">
                <div className="flex justify-between text-[10px] font-black text-slate-600 pb-1 border-b border-slate-200">
                  <span>الزبون</span>
                  <span>المبلغ</span>
                </div>
                {receipt.paymentsList.map((p, idx) => {
                  const cleanNote = getCleanPaymentNote(p.note);
                  return (
                    <div key={idx} className="py-1.5 border-b border-dashed border-slate-200 flex flex-col">
                      <div className="flex justify-between items-baseline gap-1">
                        <span className="text-slate-900 font-black text-[11px] min-w-0 flex-1 leading-snug">{idx + 1}. {p.customerName}</span>
                        <span className="text-emerald-700 font-black text-xs dir-ltr whitespace-nowrap shrink-0">{Number(p.amount || 0).toLocaleString('en-US')} د.ع</span>
                      </div>
                      {cleanNote && (
                        <div className="text-[9.5px] font-bold text-slate-600 mt-0.5 truncate">
                          {cleanNote}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Total Box */}
            <div className="bg-emerald-500/10 px-2.5 py-2.5 rounded-xl border-2 border-emerald-500 text-center space-y-0.5">
              <div className="flex justify-between items-center text-xs font-black text-emerald-950">
                <span>{hasPayments || hasAllReps ? 'المجموع:' : 'إجمالي التحصيلات:'}</span>
                {(hasPayments || hasAllReps) && (
                  <span className="text-[10px] font-black bg-emerald-200/80 text-emerald-800 px-1.5 py-0.5 rounded">
                    {count} تسديد
                  </span>
                )}
              </div>
              <div className="text-xl font-black text-emerald-800 dir-ltr my-0.5 leading-tight">
                {totalMoney}
              </div>
              {(hasPayments || hasAllReps) && (
                <div className="text-[10px] font-bold text-emerald-700 leading-tight">
                  ({amountInWords})
                </div>
              )}
            </div>

            {/* Print timestamp directly below */}
            <div className="text-[10px] font-bold text-slate-500 text-center mt-2">
              تاريخ الطباعة: <span className="dir-ltr">{receipt.dateStr} - {receipt.timeStr}</span>
            </div>
          </div>
        </div>

        {/* Action Buttons Sticky Footer */}
        <div className="p-3 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 space-y-2 shrink-0">
          {/* Main Primary Print Button (Direct Instant Print) */}
          <button
            onClick={() => directPrintRepReceipt(receipt)}
            className="w-full py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 active:scale-98 text-white font-black text-xs shadow-md hover:shadow-lg transition-all flex items-center justify-center gap-2 cursor-pointer"
          >
            <Printer className="w-4 h-4 text-blue-100" />
            <span>طباعة مباشرة الآن ⚡</span>
          </button>

          {/* Direct RawBT Intent Button */}
          <button
            onClick={() => sendRepReceiptToRawBTDirectly(receipt)}
            className="w-full py-2 px-3 rounded-lg bg-slate-800 hover:bg-slate-900 active:scale-98 text-white font-bold text-xs shadow transition-all flex items-center justify-center gap-2 cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5 text-slate-300" />
            <span>إرسال نصي لتطبيق RawBT ⚡</span>
          </button>

          {/* Save PDF & Image */}
          <div className="grid grid-cols-2 gap-1.5">
            <button
              onClick={() => downloadRepReceiptPdf(receipt)}
              className="py-1.5 px-2 rounded-lg bg-slate-700 hover:bg-slate-800 text-white font-bold text-[11px] flex items-center justify-center gap-1 shadow transition-all cursor-pointer"
            >
              <FileText className="w-3.5 h-3.5 text-slate-300" />
              <span>تنزيل PDF</span>
            </button>
            <button
              onClick={() => downloadRepReceiptImage(receipt)}
              className="py-1.5 px-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] flex items-center justify-center gap-1 shadow transition-all cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-emerald-100" />
              <span>حفظ صورة PNG</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              onClick={() => shareRepReceiptImage(receipt)}
              className="py-1.5 px-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[11px] flex items-center justify-center gap-1 shadow transition-all cursor-pointer"
            >
              <Share2 className="w-3.5 h-3.5 text-indigo-100" />
              <span>مشاركة الوصل</span>
            </button>
            <button
              onClick={handleCopyText}
              className="py-1.5 px-2 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 font-bold text-[11px] flex items-center justify-center gap-1 hover:bg-slate-300 transition-all cursor-pointer"
            >
              {copied ? <CheckCircle className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5 text-slate-600 dark:text-slate-300" />}
              <span>{copied ? 'تم النسخ' : 'نسخ النص'}</span>
            </button>
          </div>

          <button
            onClick={onClose}
            className="w-full py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 font-bold text-xs hover:bg-slate-200 dark:hover:bg-slate-800 cursor-pointer transition-colors"
          >
            إغلاق
          </button>
        </div>
      </div>
    </div>
  );
};
