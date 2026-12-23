import { jsPDF } from 'jspdf';
import { toPng } from 'html-to-image';
import html2canvas from 'html2canvas';

const A4_WIDTH_MM = 210;
const A4_HEIGHT_MM = 297;
const A4_MARGIN_MM = 8;
const A4_CONTENT_WIDTH_MM = A4_WIDTH_MM - A4_MARGIN_MM * 2; // 194mm
const A4_CONTENT_HEIGHT_MM = A4_HEIGHT_MM - A4_MARGIN_MM * 2; // 281mm
const A4_RENDER_WIDTH_PX = 794; // ~210mm at 96dpi

/**
 * Ensures all fonts and images within a document / container are loaded.
 */
async function waitForAssets(container: HTMLElement, targetDoc: Document = document): Promise<void> {
  // 1. Wait for stylesheets inside target document (important for print iframe)
  const links = Array.from(targetDoc.querySelectorAll('link[rel="stylesheet"]')) as HTMLLinkElement[];
  const pendingLinks = links.filter((link) => !link.sheet);
  if (pendingLinks.length > 0) {
    await Promise.all(
      pendingLinks.map(
        (link) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3000);
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            link.addEventListener('load', done, { once: true });
            link.addEventListener('error', done, { once: true });
          })
      )
    );
  }

  // 2. Wait for fonts
  if (targetDoc.fonts && targetDoc.fonts.ready) {
    try {
      await Promise.race([
        targetDoc.fonts.ready,
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
    } catch (e) {
      console.warn('Font loading check timed out or failed:', e);
    }
  }

  // 3. Wait for all <img> tags inside container
  const images = Array.from(container.querySelectorAll('img'));
  const pendingImages = images.filter((img) => !img.complete || img.naturalWidth === 0);

  if (pendingImages.length > 0) {
    await Promise.all(
      pendingImages.map(
        (img) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2000);
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
          })
      )
    );
  }
}

/**
 * Waits two animation frames so layout and styles settle completely.
 */
async function waitForPaint(win: Window = window): Promise<void> {
  await new Promise<void>((resolve) => {
    win.requestAnimationFrame(() => {
      win.requestAnimationFrame(() => resolve());
    });
  });
}

/**
 * Reads all active CSS rules from document.styleSheets and inlines them directly
 * so an isolated print iframe never prints unstyled HTML due to relative paths
 * or slow stylesheet loading in about:blank.
 */
function collectResolvedStylesHtml(): string {
  const chunks: string[] = [];

  for (const sheet of Array.from(document.styleSheets)) {
    try {
      const rules = sheet.cssRules;
      if (rules && rules.length > 0) {
        const cssText = Array.from(rules)
          .map((rule) => rule.cssText)
          .join('\n');
        chunks.push(`<style>${cssText}</style>`);
        continue;
      }
    } catch {
      // Cross-origin stylesheet — fall through to absolute <link> tag
    }

    if (sheet.href) {
      const safeHref = sheet.href.replace(/"/g, '&quot;');
      chunks.push(`<link rel="stylesheet" href="${safeHref}" />`);
    }
  }

  // Fallback safeguard if document.styleSheets returned nothing
  if (chunks.length === 0) {
    const styleNodes = Array.from(document.querySelectorAll('link[rel="stylesheet"], style'));
    for (const node of styleNodes) {
      if (node instanceof HTMLLinkElement && node.href) {
        const safeHref = node.href.replace(/"/g, '&quot;');
        chunks.push(`<link rel="stylesheet" href="${safeHref}" />`);
      } else {
        chunks.push(node.outerHTML);
      }
    }
  }

  return chunks.join('\n');
}

/**
 * Flattens overflow/scrollbar constraints on a cloned invoice DOM node so
 * all columns and all medicine rows render cleanly inside A4 PDF and print.
 */
function normalizeClonedInvoice(root: HTMLElement, widthPx?: number): void {
  if (widthPx) {
    root.style.width = `${widthPx}px`;
    root.style.maxWidth = `${widthPx}px`;
  } else {
    root.style.width = '100%';
    root.style.maxWidth = 'none';
  }
  root.style.minWidth = '0';
  root.style.margin = '0';
  root.style.boxShadow = 'none';
  root.style.overflow = 'visible';
  root.style.maxHeight = 'none';
  root.style.backgroundColor = '#ffffff';
  root.style.boxSizing = 'border-box';

  const descendants = Array.from(root.querySelectorAll('*'));
  for (const node of descendants) {
    if (!(node instanceof HTMLElement)) continue;

    if (
      node.classList.contains('invoice-table-wrap') ||
      node.classList.contains('overflow-x-auto') ||
      node.classList.contains('overflow-y-auto') ||
      node.classList.contains('overflow-auto')
    ) {
      node.style.overflow = 'visible';
      node.style.overflowX = 'visible';
      node.style.overflowY = 'visible';
      node.style.maxHeight = 'none';
      node.style.width = '100%';
    }

    if (node.classList.contains('invoice-table')) {
      node.style.width = '100%';
      node.style.minWidth = '0';
      node.style.maxWidth = '100%';
      node.style.tableLayout = 'fixed';
      node.style.borderCollapse = 'collapse';
    }
  }
}

/**
 * Robust, isolated Print function for InvoiceTemplate:
 * Inlines all resolved CSS rules directly into a hidden A4-sized iframe
 * so the printed invoice always matches the exact styled preview format.
 */
export async function printInvoice(elementId = 'invoice-printable-root'): Promise<void> {
  const element = document.getElementById(elementId);
  if (!element) {
    throw new Error(`Invoice printable element '#${elementId}' not found.`);
  }

  await waitForAssets(element, document);

  const oldIframe = document.getElementById('__apex_invoice_print_iframe__');
  if (oldIframe) {
    oldIframe.remove();
  }

  // Clone and flatten so no modal scroll/minWidth constraints survive into print
  const clone = element.cloneNode(true) as HTMLElement;
  normalizeClonedInvoice(clone);

  // Give iframe real A4 portrait dimensions so Tailwind responsive & grid rules evaluate accurately
  const iframe = document.createElement('iframe');
  iframe.id = '__apex_invoice_print_iframe__';
  iframe.setAttribute(
    'style',
    `position:fixed;left:-10000px;top:0;width:${A4_RENDER_WIDTH_PX}px;height:1123px;border:0;visibility:hidden;pointer-events:none;`
  );
  document.body.appendChild(iframe);

  const win = iframe.contentWindow;
  const doc = win?.document;
  if (!win || !doc) {
    iframe.remove();
    window.print();
    return;
  }

  const resolvedStylesHtml = collectResolvedStylesHtml();
  const baseHref = window.location.href.replace(/"/g, '&quot;');

  const printOverrideCss = `
    <style>
      @page {
        size: A4 portrait;
        margin: ${A4_MARGIN_MM}mm;
      }
      *, *::before, *::after {
        box-sizing: border-box !important;
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
      html, body {
        width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #ffffff !important;
        color: #0f172a !important;
        overflow: visible !important;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
      }
      .invoice-container {
        width: 100% !important;
        max-width: none !important;
        min-width: 0 !important;
        margin: 0 !important;
        padding: 4mm !important;
        box-shadow: none !important;
        border: 1px solid #94a3b8 !important;
        background: #ffffff !important;
        overflow: visible !important;
      }
      .invoice-table-wrap {
        width: 100% !important;
        overflow: visible !important;
        max-height: none !important;
      }
      .invoice-table {
        width: 100% !important;
        min-width: 0 !important;
        max-width: 100% !important;
        table-layout: fixed !important;
        border-collapse: collapse !important;
      }
      .invoice-table thead {
        display: table-header-group !important;
      }
      .invoice-table tr,
      .invoice-keep-together {
        break-inside: avoid !important;
        page-break-inside: avoid !important;
      }
      .no-print, .print\\:hidden {
        display: none !important;
      }
    </style>
  `;

  doc.open();
  doc.write(`
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <base href="${baseHref}" />
        <title>Tax Invoice - APEX MEDI SALES</title>
        ${resolvedStylesHtml}
        ${printOverrideCss}
      </head>
      <body>
        ${clone.outerHTML}
      </body>
    </html>
  `);
  doc.close();

  await waitForAssets(doc.body, doc);
  await waitForPaint(win);
  await new Promise((r) => setTimeout(r, 180));

  const cleanup = () => {
    const f = document.getElementById('__apex_invoice_print_iframe__');
    if (f) f.remove();
  };

  win.addEventListener('afterprint', cleanup, { once: true });

  try {
    win.focus();
    win.print();
  } catch (err) {
    console.warn('Iframe print failed, falling back to window.print():', err);
    cleanup();
    window.print();
  } finally {
    setTimeout(cleanup, 60000);
  }
}

interface PageMetrics {
  breakPointsPx: number[];
  theadTopPx: number;
  theadBottomPx: number;
  tbodyTopPx: number;
  tbodyBottomPx: number;
}

/**
 * Measures row and block boundaries on the offscreen invoice clone so multi-page
 * PDFs break cleanly between rows/sections instead of slicing text in half.
 */
function measureBlockBoundaries(clone: HTMLElement, scaleToImg: number): PageMetrics {
  const rootTop = clone.getBoundingClientRect().top;
  const breakSet = new Set<number>();

  const rows = Array.from(clone.querySelectorAll('[data-pdf-row="true"]'));
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    breakSet.add(Math.round((rect.bottom - rootTop) * scaleToImg));
  }

  const keeps = Array.from(clone.querySelectorAll('[data-pdf-keep="true"]'));
  for (const block of keeps) {
    const rect = block.getBoundingClientRect();
    breakSet.add(Math.round((rect.top - rootTop) * scaleToImg));
    breakSet.add(Math.round((rect.bottom - rootTop) * scaleToImg));
  }

  const table = clone.querySelector('.invoice-table');
  const thead = table?.querySelector('thead');
  const tbody = table?.querySelector('tbody');

  const theadRect = thead?.getBoundingClientRect();
  const tbodyRect = tbody?.getBoundingClientRect();

  return {
    breakPointsPx: Array.from(breakSet)
      .filter((y) => y > 0)
      .sort((a, b) => a - b),
    theadTopPx: theadRect ? Math.round((theadRect.top - rootTop) * scaleToImg) : 0,
    theadBottomPx: theadRect ? Math.round((theadRect.bottom - rootTop) * scaleToImg) : 0,
    tbodyTopPx: tbodyRect ? Math.round((tbodyRect.top - rootTop) * scaleToImg) : 0,
    tbodyBottomPx: tbodyRect ? Math.round((tbodyRect.bottom - rootTop) * scaleToImg) : 0,
  };
}

/**
 * High-Fidelity Client-Side PDF Generator:
 * Clones the invoice into an isolated offscreen A4 container (outside modal scrollbars),
 * renders it cleanly with zero horizontal scrollbars or clipping, and paginates along
 * row/section boundaries with balanced 8mm A4 margins and repeated table headers.
 */
export async function downloadInvoicePdf(
  elementId = 'invoice-printable-root',
  fileName = 'Invoice.pdf'
): Promise<void> {
  const sourceElement = document.getElementById(elementId);
  if (!sourceElement) {
    throw new Error(`Invoice printable element '#${elementId}' not found.`);
  }

  await waitForAssets(sourceElement, document);

  // Stage an isolated A4-width container completely outside the modal's overflow/scroll context
  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.setAttribute(
    'style',
    `position:fixed;left:-10000px;top:0;width:${A4_RENDER_WIDTH_PX}px;background:#ffffff;overflow:visible;margin:0;padding:0;pointer-events:none;z-index:-1;`
  );

  const clone = sourceElement.cloneNode(true) as HTMLElement;
  const cloneId = '__apex_invoice_pdf_clone__';
  clone.id = cloneId;
  clone.classList.add('invoice-pdf-export');
  normalizeClonedInvoice(clone, A4_RENDER_WIDTH_PX);

  // Ensure any hidden-on-print nodes don't show up in PDF
  clone.querySelectorAll('.no-print, .print\\:hidden').forEach((n) => n.remove());

  stage.appendChild(clone);
  document.body.appendChild(stage);

  try {
    await waitForAssets(clone, document);
    await waitForPaint(window);

    const cloneHeight = Math.ceil(clone.scrollHeight);
    let dataUrl: string;

    try {
      dataUrl = await toPng(clone, {
        width: A4_RENDER_WIDTH_PX,
        height: cloneHeight,
        pixelRatio: 2.5,
        backgroundColor: '#ffffff',
        cacheBust: false,
        style: {
          margin: '0',
          left: '0',
          top: '0',
          position: 'static',
          transform: 'none',
          overflow: 'visible',
        },
        filter: (node) => {
          if (node instanceof HTMLElement && node.classList.contains('no-print')) {
            return false;
          }
          return true;
        },
      });
    } catch (primaryErr: any) {
      console.warn(
        'html-to-image rasterization encountered error, trying html2canvas fallback:',
        primaryErr?.message || primaryErr
      );

      const fallbackCanvas = await html2canvas(clone, {
        scale: 2.5,
        useCORS: true,
        logging: false,
        backgroundColor: '#ffffff',
        width: A4_RENDER_WIDTH_PX,
        height: cloneHeight,
        windowWidth: A4_RENDER_WIDTH_PX,
        onclone: (clonedDoc) => {
          const clonedEl = clonedDoc.getElementById(cloneId);
          if (clonedEl) {
            normalizeClonedInvoice(clonedEl, A4_RENDER_WIDTH_PX);
          }
          // Sanitize any leftover oklch color expressions for html2canvas compatibility
          const styles = clonedDoc.querySelectorAll('style');
          styles.forEach((s) => {
            if (s.textContent && s.textContent.includes('oklch')) {
              s.textContent = s.textContent.replace(/oklch\([^)]+\)/g, '#334155');
            }
          });
        },
      });
      dataUrl = fallbackCanvas.toDataURL('image/png');
    }

    const img = new Image();
    img.src = dataUrl;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed loading rendered invoice image'));
    });

    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4',
      compress: true,
    });

    const imgWidth = img.naturalWidth;
    const imgHeight = img.naturalHeight;
    const maxSliceHeightPx = Math.floor((A4_CONTENT_HEIGHT_MM / A4_CONTENT_WIDTH_MM) * imgWidth);

    // Single-page fast path: crisp exact A4 placement with balanced 8mm margins
    if (imgHeight <= maxSliceHeightPx + 4) {
      const renderedHeightMm = (imgHeight * A4_CONTENT_WIDTH_MM) / imgWidth;
      pdf.addImage(dataUrl, 'PNG', A4_MARGIN_MM, A4_MARGIN_MM, A4_CONTENT_WIDTH_MM, renderedHeightMm, undefined, 'FAST');
      pdf.save(fileName);
      return;
    }

    // Multi-page smart slicing along medicine row & footer section boundaries
    const scaleToImg = imgHeight / Math.max(cloneHeight, 1);
    const metrics = measureBlockBoundaries(clone, scaleToImg);
    const headerHeightPx = Math.max(0, metrics.theadBottomPx - metrics.theadTopPx);

    const sliceCanvas = document.createElement('canvas');
    const sliceCtx = sliceCanvas.getContext('2d');
    if (!sliceCtx) {
      throw new Error('Failed to initialize canvas context for PDF pagination.');
    }

    let cursorPx = 0;
    let pageIndex = 0;

    while (cursorPx < imgHeight - 4) {
      if (pageIndex > 0) {
        pdf.addPage();
      }

      const isTableContinuation =
        pageIndex > 0 &&
        headerHeightPx > 0 &&
        cursorPx > metrics.tbodyTopPx &&
        cursorPx < metrics.tbodyBottomPx;

      const repeatHeaderPx = isTableContinuation ? headerHeightPx : 0;
      const availableBodyPx = Math.max(120, maxSliceHeightPx - repeatHeaderPx);

      let cutPx = imgHeight;
      if (imgHeight - cursorPx > availableBodyPx) {
        // Choose the last clean row/section boundary that fits on this page
        const candidates = metrics.breakPointsPx.filter(
          (bp) => bp > cursorPx + 80 && bp <= cursorPx + availableBodyPx
        );
        cutPx = candidates.length > 0 ? candidates[candidates.length - 1] : cursorPx + availableBodyPx;
      }

      const bodySliceHeightPx = Math.max(1, cutPx - cursorPx);
      const totalSliceHeightPx = repeatHeaderPx + bodySliceHeightPx;

      sliceCanvas.width = imgWidth;
      sliceCanvas.height = totalSliceHeightPx;
      sliceCtx.fillStyle = '#ffffff';
      sliceCtx.fillRect(0, 0, imgWidth, totalSliceHeightPx);

      let destY = 0;
      if (isTableContinuation) {
        sliceCtx.drawImage(
          img,
          0,
          metrics.theadTopPx,
          imgWidth,
          headerHeightPx,
          0,
          0,
          imgWidth,
          headerHeightPx
        );
        destY = headerHeightPx;
      }

      sliceCtx.drawImage(
        img,
        0,
        cursorPx,
        imgWidth,
        bodySliceHeightPx,
        0,
        destY,
        imgWidth,
        bodySliceHeightPx
      );

      // Subtle top/bottom frame stroke on split edges so multi-page invoices stay neatly boxed
      sliceCtx.strokeStyle = '#94a3b8';
      sliceCtx.lineWidth = Math.max(1, Math.round(scaleToImg));
      if (pageIndex > 0) {
        sliceCtx.beginPath();
        sliceCtx.moveTo(0, 0.5);
        sliceCtx.lineTo(imgWidth, 0.5);
        sliceCtx.stroke();
      }
      if (cutPx < imgHeight - 4) {
        sliceCtx.beginPath();
        sliceCtx.moveTo(0, totalSliceHeightPx - 0.5);
        sliceCtx.lineTo(imgWidth, totalSliceHeightPx - 0.5);
        sliceCtx.stroke();
      }

      const sliceDataUrl = sliceCanvas.toDataURL('image/png');
      const sliceHeightMm = (totalSliceHeightPx * A4_CONTENT_WIDTH_MM) / imgWidth;

      pdf.addImage(
        sliceDataUrl,
        'PNG',
        A4_MARGIN_MM,
        A4_MARGIN_MM,
        A4_CONTENT_WIDTH_MM,
        sliceHeightMm,
        undefined,
        'FAST'
      );

      cursorPx = cutPx;
      pageIndex += 1;
    }

    pdf.save(fileName);
  } finally {
    stage.remove();
  }
}
