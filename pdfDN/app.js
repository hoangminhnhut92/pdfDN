"use strict";
const $ = (id) => document.getElementById(id);
const PDFJS_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.6.82/build/pdf.min.mjs";
const PDFJS_WORKER = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.6.82/build/pdf.worker.min.mjs";
const PDFLIB_URL = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm";

/*
  Luồng xử lý dữ liệu gọn:
  Mỗi phần tử trong window.pdfDocs lưu nguyên gốc:
  { name, file, buffer, objectUrl, pageCount, thumbUrl, processed }
  - Không ghi đè file/buffer gốc bằng ảnh preview.
  - Khi mở xem full: dùng bản gốc sắc nét (render HiDPI + nút "Mở tab gốc" dùng URL.createObjectURL(file) mở bằng trình xem Chrome).
  - Khi Tách/Ghép ở bước sau: truyền thẳng doc.buffer vào pdf-lib.
*/
window.pdfDocs = [];
let selectedIndex = -1;
let activeMenu = null;
let pdfjsLib = null;
let pdfLibMod = null;
let viewerZoom = 100;
let viewerDoc = null;
let viewerObserver = null;
let viewerPdfProxy = null;

const MENU_CONFIG = [
  { key: "image", btn: "btn-image", input: "input-image", isTop: true },
  { key: "delete", btn: "btn-delete", input: "input-delete", isTop: true },
  { key: "split", btn: "btn-split", input: "input-split", isTop: false },
  { key: "merge", btn: "btn-merge", input: null, isTop: false },
];

async function getPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import(PDFJS_URL);
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  return pdfjsLib;
}

async function getPdfLib() {
  if (pdfLibMod) return pdfLibMod;
  pdfLibMod = await import(PDFLIB_URL);
  return pdfLibMod;
}

async function renderPdfPageToCanvas(pdf, pageNum, scale = 1) {
  const page = await pdf.getPage(pageNum);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vp = page.getViewport({ scale: scale * dpr });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  canvas.dataset.cssWidth = String(Math.round(vp.width / dpr));
  await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
  return canvas;
}

async function inspectPdf(buffer) {
  const lib = await getPdfJs();
  const pdf = await lib.getDocument({ data: buffer.slice(0) }).promise;
  try {
    const canvas = await renderPdfPageToCanvas(pdf, 1, 0.45);
    const thumbUrl = canvas.toDataURL("image/jpeg", 0.88);
    canvas.width = 0;
    canvas.height = 0;
    return { pageCount: pdf.numPages, thumbUrl };
  } finally {
    pdf.destroy?.().catch?.(() => {});
  }
}

/* ===== Phân tích chuỗi trang kiểu máy in (vd: 1,3-5 -> [1,3,4,5]) ===== */
function parsePageRanges(raw, maxPage) {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    return Array.from({ length: maxPage }, (_, i) => i + 1);
  }
  const set = new Set();
  for (const part of cleaned.split(",")) {
    if (!part) continue;
    if (part.includes("-")) {
      const [aStr, bStr] = part.split("-");
      const start = Number(aStr);
      const end = Number(bStr);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > maxPage) {
        return null;
      }
      for (let p = start; p <= end; p++) set.add(p);
    } else {
      const p = Number(part);
      if (!Number.isInteger(p) || p < 1 || p > maxPage) return null;
      set.add(p);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/* ===== Phân tích các nhóm trang để tách PDF (vd: 2,3-7,8-34) ===== */
function parseSplitGroups(raw, maxPage) {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    return [{
      label: `1-${maxPage}`,
      pages: Array.from({ length: maxPage }, (_, i) => i + 1),
    }];
  }
  const groups = [];
  for (const part of cleaned.split(",")) {
    if (!part) continue;
    if (part.includes("-")) {
      const pieces = part.split("-");
      if (pieces.length !== 2) return null;
      const start = Number(pieces[0]);
      const end = Number(pieces[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > maxPage) {
        return null;
      }
      const pages = [];
      for (let p = start; p <= end; p++) pages.push(p);
      groups.push({ label: `${start}-${end}`, pages });
    } else {
      const p = Number(part);
      if (!Number.isInteger(p) || p < 1 || p > maxPage) return null;
      groups.push({ label: `${p}`, pages: [p] });
    }
  }
  return groups.length ? groups : null;
}

/* ===== Trạng thái 6 nút ===== */
function syncButtonStates() {
  const docs = window.pdfDocs;
  const current = docs[selectedIndex];
  const isImage = current?.kind === "image";
  const pdfCount = docs.filter((d) => d.kind !== "image").length;
  const multiPages = !!current && !isImage && current.pageCount > 1;
  const hasExportable = docs.some((d) => d.processed || d.kind === "image");

  $("btn-import").disabled = false;
  $("btn-image").disabled = !current || isImage;
  $("btn-delete").disabled = !multiPages;
  $("btn-split").disabled = !multiPages;
  $("btn-merge").disabled = isImage || pdfCount < 2;
  $("btn-export").disabled = !hasExportable;

  if (activeMenu) {
    const cfg = MENU_CONFIG.find((m) => m.key === activeMenu);
    if (cfg && $(cfg.btn).disabled) activeMenu = null;
  }
}

/* ===== Nhập file (chỉ nhận PDF, giữ nguyên File & ArrayBuffer gốc) ===== */
async function handleFiles(files) {
  const valid = [...files].filter(
    (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
  );
  if (!valid.length) return;
  $("status").textContent = "Đang đọc file PDF…";

  for (const file of valid) {
    const buffer = await file.arrayBuffer();
    const objectUrl = URL.createObjectURL(file);
    const info = await inspectPdf(buffer);
    window.pdfDocs.push({
      kind: "pdf",
      name: file.name,
      file,
      buffer,
      objectUrl,
      pageCount: info.pageCount,
      thumbUrl: info.thumbUrl,
      processed: false,
    });
  }

  if (window.pdfDocs.length && selectedIndex < 0) selectedIndex = 0;
  $("status").textContent = `Đã tải ${window.pdfDocs.length} file PDF`;
  renderList();
}

/* ===== Hiển thị danh sách + kéo thả đổi chỗ ===== */
let dragIdx = -1;

function renderList() {
  const ul = $("file-list");
  ul.replaceChildren();

  window.pdfDocs.forEach((doc, idx) => {
    const li = document.createElement("li");
    li.className = "pdf-card" + (idx === selectedIndex ? " selected" : "");
    li.dataset.index = idx;

    const img = document.createElement("img");
    img.className = "pdf-thumb";
    img.src = doc.kind === "image" ? doc.imageUrl : doc.thumbUrl;
    img.alt = doc.name;
    img.draggable = false;

    const full = document.createElement("button");
    full.type = "button";
    full.className = "card-btn card-full";
    full.textContent = "⤢";
    full.title = "Xem full màn hình";
    full.addEventListener("click", (e) => {
      e.stopPropagation();
      selectedIndex = idx;
      openViewer(doc);
    });

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "card-btn card-remove";
    rm.textContent = "✕";
    rm.title = "Xóa file";
    rm.addEventListener("click", (e) => {
      e.stopPropagation();
      if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
      if (doc.imageUrl) URL.revokeObjectURL(doc.imageUrl);
      window.pdfDocs.splice(idx, 1);
      if (selectedIndex >= window.pdfDocs.length) selectedIndex = window.pdfDocs.length - 1;
      $("status").textContent = window.pdfDocs.length ? `Đã tải ${window.pdfDocs.length} file` : "Sẵn sàng";
      renderList();
    });

    const badge = document.createElement("div");
    badge.className = "pdf-badge";
    badge.textContent = doc.name;
    badge.title = doc.name;

    li.addEventListener("click", () => {
      selectedIndex = idx;
      renderList();
    });

    li.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      e.stopPropagation();
      selectedIndex = idx;
      openViewer(doc);
    });

    // Nhấn giữ để kéo thả đổi thứ tự mượt (ghost 60fps + hoán vị DOM trực tiếp)
    let holdTimer = null;
    let dragging = false;
    let ghost = null;
    let offsetX = 0;
    let offsetY = 0;
    let rafId = 0;
    let pendingX = 0;
    let pendingY = 0;
    let currentCard = li;

    const cleanupDrag = () => {
      clearTimeout(holdTimer);
      holdTimer = null;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (ghost) {
        ghost.remove();
        ghost = null;
      }
      ul.querySelectorAll(".pdf-card.dragging, .pdf-card.drop-target").forEach((el) => {
        el.classList.remove("dragging", "drop-target");
      });
      if (dragging) {
        dragging = false;
        dragIdx = -1;
        window.removeEventListener("pointermove", onDocMove);
        window.removeEventListener("pointerup", onDocUp);
        window.removeEventListener("pointercancel", onDocUp);
        renderList();
      }
    };

    const moveCardInDom = (fromIdx, toIdx) => {
      if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
      const [moved] = window.pdfDocs.splice(fromIdx, 1);
      window.pdfDocs.splice(toIdx, 0, moved);
      selectedIndex = toIdx;
      dragIdx = toIdx;

      const cards = [...ul.children];
      const movingEl = cards[fromIdx];
      if (!movingEl) return;
      if (toIdx >= cards.length - 1) {
        ul.appendChild(movingEl);
      } else {
        const refEl = cards[toIdx > fromIdx ? toIdx + 1 : toIdx];
        ul.insertBefore(movingEl, refEl);
      }
      [...ul.children].forEach((el, i) => {
        el.dataset.index = String(i);
        el.classList.toggle("selected", i === selectedIndex);
      });
      currentCard = movingEl;
    };

    const onDocMove = (ev) => {
      if (!dragging) return;
      pendingX = ev.clientX;
      pendingY = ev.clientY;
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (!ghost) return;
          ghost.style.transform = `translate3d(${Math.round(pendingX - offsetX)}px, ${Math.round(pendingY - offsetY)}px, 0) scale(1.05)`;
          const cards = [...ul.querySelectorAll(".pdf-card")];
          cards.forEach((el) => el.classList.remove("drop-target"));
          for (const el of cards) {
            if (el === currentCard) continue;
            const r = el.getBoundingClientRect();
            if (pendingX >= r.left && pendingX <= r.right && pendingY >= r.top && pendingY <= r.bottom) {
              const toIdx = Number(el.dataset.index);
              if (!Number.isNaN(toIdx) && toIdx !== dragIdx) {
                el.classList.add("drop-target");
                moveCardInDom(dragIdx, toIdx);
              }
              break;
            }
          }
        });
      }
    };

    const onDocUp = () => cleanupDrag();

    li.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button") || e.button > 0) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = li.getBoundingClientRect();
      offsetX = startX - rect.left;
      offsetY = startY - rect.top;

      const cancelBeforeHold = () => {
        clearTimeout(holdTimer);
        holdTimer = null;
        window.removeEventListener("pointerup", cancelBeforeHold);
        window.removeEventListener("pointercancel", cancelBeforeHold);
      };
      window.addEventListener("pointerup", cancelBeforeHold, { once: true });
      window.addEventListener("pointercancel", cancelBeforeHold, { once: true });

      holdTimer = setTimeout(() => {
        dragging = true;
        dragIdx = Number(currentCard.dataset.index);
        currentCard.classList.add("dragging");

        ghost = currentCard.cloneNode(true);
        ghost.className = "drag-ghost";
        ghost.style.width = `${rect.width}px`;
        ghost.style.height = `${rect.height}px`;
        ghost.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0) scale(1.05)`;
        document.body.appendChild(ghost);

        window.addEventListener("pointermove", onDocMove, { passive: true });
        window.addEventListener("pointerup", onDocUp, { once: true });
        window.addEventListener("pointercancel", onDocUp, { once: true });
      }, 140);
    });

    li.append(img, full, rm, badge);
    if (doc.kind === "image") {
      const tag = document.createElement("span");
      tag.className = "img-badge";
      tag.textContent = "PNG";
      li.append(tag);
    }
    ul.append(li);
  });

  const hasFiles = window.pdfDocs.length > 0;
  ul.hidden = !hasFiles;
  $("empty").hidden = hasFiles;
  $("stage").classList.toggle("blank", !hasFiles);
  syncButtonStates();
  renderMenus();
}

/* ===== Chuyển PDF sang ảnh (PNG độ phân giải cao nhất có thể) ===== */
async function convertSelectedPdfToImages(rawRange) {
  const idx = selectedIndex;
  const doc = window.pdfDocs[idx];
  if (!doc || doc.kind === "image") return;

  const pages = parsePageRanges(rawRange, doc.pageCount);
  if (!pages || !pages.length) {
    $("status").textContent = `Dải trang không hợp lệ (1-${doc.pageCount})`;
    $("input-image").focus();
    return;
  }

  const label = rawRange.trim() || `1-${doc.pageCount}`;
  const baseName = doc.name.replace(/\.pdf$/i, "");
  $("status").textContent = `Đang chuyển ${pages.length} trang sang ảnh…`;

  const lib = await getPdfJs();
  const pdf = await lib.getDocument({ data: doc.buffer.slice(0) }).promise;
  viewerPdfProxy = pdf;
  const imageItems = [];

  // Chống văng RAM: ước lượng tổng pixel và chia lô nếu vượt ngưỡng an toàn (~180M px)
  const SAFE_TOTAL_PIXELS = 180_000_000;
  const BATCH_SIZE = 6;
  let estTotalPx = 0;
  const pageScales = [];

  for (const p of pages) {
    const page = await pdf.getPage(p);
    const rawVp = page.getViewport({ scale: 1 });
    const maxDim = Math.max(rawVp.width, rawVp.height);
    const scale = Math.min(4, Math.max(1, 4096 / maxDim));
    const w = Math.round(rawVp.width * scale);
    const h = Math.round(rawVp.height * scale);
    estTotalPx += w * h;
    pageScales.push({ p, page, scale, w, h });
  }

  if (estTotalPx > SAFE_TOTAL_PIXELS) {
    $("status").textContent = `Tổng pixel lớn (${Math.round(estTotalPx / 1e6)}M px) — đang chia lô để chống văng RAM…`;
    await new Promise((r) => setTimeout(r, 40));
  }

  for (let i = 0; i < pageScales.length; i++) {
    const { p, page, scale, w, h } = pageScales[i];
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");

    const renderTask = page.render({ canvasContext: ctx, viewport: vp });
    await renderTask.promise;

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    const imageUrl = URL.createObjectURL(blob);

    // Giải phóng bộ nhớ canvas ngay sau khi xuất blob
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup?.();

    imageItems.push({
      kind: "image",
      name: `${baseName} ${p}.png`,
      blob,
      imageUrl,
      width: w,
      height: h,
      processed: true,
    });

    if ((i + 1) % BATCH_SIZE === 0 && i + 1 < pageScales.length) {
      $("status").textContent = `Đã xử lý ${i + 1}/${pageScales.length} trang (nghỉ lô giải phóng RAM)…`;
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  pdf.cleanup?.();

  if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
  window.pdfDocs.splice(idx, 1, ...imageItems);
  selectedIndex = idx;
  activeMenu = null;
  $("input-image").value = "";
  $("status").textContent = `Đã chuyển thành ${imageItems.length} ảnh (${label})`;
  renderList();
}

/* ===== Xóa trang PDF (dùng pdf-lib, giữ nguyên tên gốc, thay thế file cũ) ===== */
async function deleteSelectedPdfPages(rawRange) {
  const idx = selectedIndex;
  const doc = window.pdfDocs[idx];
  if (!doc || doc.kind === "image") return;

  const trimmed = rawRange.trim();
  if (!trimmed) {
    $("status").textContent = `Hãy nhập trang cần xóa (vd: 1,3-5 trong 1-${doc.pageCount})`;
    $("input-delete").focus();
    return;
  }

  const toDelete = parsePageRanges(trimmed, doc.pageCount);
  if (!toDelete || !toDelete.length) {
    $("status").textContent = `Dải trang không hợp lệ (1-${doc.pageCount})`;
    $("input-delete").focus();
    return;
  }

  if (toDelete.length >= doc.pageCount) {
    $("status").textContent = "Không thể xóa toàn bộ trang của file PDF";
    $("input-delete").focus();
    return;
  }

  $("status").textContent = `Đang xóa ${toDelete.length} trang…`;

  const { PDFDocument } = await getPdfLib();
  const srcPdf = await PDFDocument.load(doc.buffer);
  const newPdf = await PDFDocument.create();

  const deleteSet = new Set(toDelete);
  const keepIndices = [];
  for (let p = 1; p <= doc.pageCount; p++) {
    if (!deleteSet.has(p)) keepIndices.push(p - 1);
  }

  const copiedPages = await newPdf.copyPages(srcPdf, keepIndices);
  copiedPages.forEach((page) => newPdf.addPage(page));

  const newBytes = await newPdf.save();
  const newBuffer = newBytes.buffer.slice(newBytes.byteOffset, newBytes.byteOffset + newBytes.byteLength);
  const newFile = new File([newBytes], doc.name, { type: "application/pdf" });
  const newObjectUrl = URL.createObjectURL(newFile);
  const info = await inspectPdf(newBuffer);

  if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);

  window.pdfDocs[idx] = {
    kind: "pdf",
    name: doc.name,
    file: newFile,
    buffer: newBuffer,
    objectUrl: newObjectUrl,
    pageCount: info.pageCount,
    thumbUrl: info.thumbUrl,
    processed: true,
  };

  activeMenu = null;
  $("input-delete").value = "";
  $("status").textContent = `Đã xóa trang ${trimmed} — còn ${info.pageCount} trang`;
  renderList();
}

/* ===== Tách PDF thành nhiều file theo từng nhóm trang (tên giống Chuyển ảnh) ===== */
async function splitSelectedPdf(rawRange) {
  const idx = selectedIndex;
  const doc = window.pdfDocs[idx];
  if (!doc || doc.kind === "image") return;

  const trimmed = rawRange.trim();
  if (!trimmed) {
    $("status").textContent = `Hãy nhập nhóm trang cần tách (vd: 1,3-5 trong 1-${doc.pageCount})`;
    $("input-split").focus();
    return;
  }

  const groups = parseSplitGroups(trimmed, doc.pageCount);
  if (!groups) {
    $("status").textContent = `Dải trang không hợp lệ (1-${doc.pageCount})`;
    $("input-split").focus();
    return;
  }

  $("status").textContent = `Đang tách thành ${groups.length} file PDF…`;

  const { PDFDocument } = await getPdfLib();
  const srcPdf = await PDFDocument.load(doc.buffer);
  const baseName = doc.name.replace(/\.pdf$/i, "");
  const splitItems = [];

  for (const group of groups) {
    const newPdf = await PDFDocument.create();
    const indices = group.pages.map((p) => p - 1);
    const copiedPages = await newPdf.copyPages(srcPdf, indices);
    copiedPages.forEach((page) => newPdf.addPage(page));

    const newBytes = await newPdf.save();
    const newBuffer = newBytes.buffer.slice(newBytes.byteOffset, newBytes.byteOffset + newBytes.byteLength);
    const outName = `${baseName} ${group.label}.pdf`;
    const newFile = new File([newBytes], outName, { type: "application/pdf" });
    const newObjectUrl = URL.createObjectURL(newFile);
    const info = await inspectPdf(newBuffer);

    splitItems.push({
      kind: "pdf",
      name: outName,
      file: newFile,
      buffer: newBuffer,
      objectUrl: newObjectUrl,
      pageCount: info.pageCount,
      thumbUrl: info.thumbUrl,
      processed: true,
    });
  }

  if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
  window.pdfDocs.splice(idx, 1, ...splitItems);
  selectedIndex = idx;
  activeMenu = null;
  $("input-split").value = "";
  $("status").textContent = `Đã tách thành ${splitItems.length} file PDF`;
  renderList();
}

/* ===== Ghép PDF theo đúng thứ tự trên Khung làm việc (bỏ qua PNG) ===== */
async function mergeAllPdfs() {
  const pdfEntries = window.pdfDocs
    .map((doc, idx) => ({ doc, idx }))
    .filter(({ doc }) => doc.kind !== "image");

  if (pdfEntries.length < 2) {
    $("status").textContent = "Cần ít nhất 2 file PDF để ghép";
    activeMenu = null;
    renderMenus();
    return;
  }

  $("status").textContent = `Đang ghép ${pdfEntries.length} file PDF…`;

  const { PDFDocument } = await getPdfLib();
  const mergedPdf = await PDFDocument.create();

  for (const { doc } of pdfEntries) {
    const srcPdf = await PDFDocument.load(doc.buffer);
    const copiedPages = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
    copiedPages.forEach((page) => mergedPdf.addPage(page));
  }

  const newBytes = await mergedPdf.save();
  const newBuffer = newBytes.buffer.slice(newBytes.byteOffset, newBytes.byteOffset + newBytes.byteLength);
  const outName = "File ghép.pdf";
  const newFile = new File([newBytes], outName, { type: "application/pdf" });
  const newObjectUrl = URL.createObjectURL(newFile);
  const info = await inspectPdf(newBuffer);

  // Giữ lại các file PNG (bỏ qua khi ghép), thay các file PDF đã ghép bằng 1 file "File ghép.pdf"
  const firstPdfIdx = pdfEntries[0].idx;
  const mergedDoc = {
    kind: "pdf",
    name: outName,
    file: newFile,
    buffer: newBuffer,
    objectUrl: newObjectUrl,
    pageCount: info.pageCount,
    thumbUrl: info.thumbUrl,
    processed: true,
  };

  pdfEntries.forEach(({ doc }) => {
    if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
  });

  const nextDocs = [];
  let inserted = false;
  window.pdfDocs.forEach((doc, i) => {
    if (doc.kind === "image") {
      nextDocs.push(doc);
    } else if (!inserted) {
      nextDocs.push(mergedDoc);
      inserted = true;
    }
  });

  window.pdfDocs = nextDocs;
  selectedIndex = window.pdfDocs.indexOf(mergedDoc);
  activeMenu = null;
  $("status").textContent = `Đã ghép ${pdfEntries.length} file thành "${outName}" (${info.pageCount} trang)`;
  renderList();
}

/* ===== Chế độ xem full màn hình (hỗ trợ cả PDF và Ảnh) + đồng bộ cuộn Thumbnail ===== */
function setActiveThumb(pageNum) {
  const thumbs = $("viewer-thumbs");
  const all = thumbs.querySelectorAll(".v-thumb");
  all.forEach((el) => {
    const active = Number(el.dataset.page) === pageNum;
    el.classList.toggle("active", active);
    if (active) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
}

async function openViewer(doc) {
  viewerDoc = doc;
  viewerZoom = 100;
  $("zoom-input").value = "100";
  $("viewer").hidden = false;

  const thumbs = $("viewer-thumbs");
  const main = $("viewer-main");
  thumbs.replaceChildren();
  main.replaceChildren();
  if (viewerObserver) viewerObserver.disconnect();
  if (viewerPdfProxy) {
    viewerPdfProxy.destroy?.().catch?.(() => {});
    viewerPdfProxy = null;
  }

  if (doc.kind === "image") {
    $("viewer").classList.add("is-image");
    $("viewer-native-btn").hidden = true;
    const wrap = document.createElement("div");
    wrap.className = "v-image-wrap";
    const img = document.createElement("img");
    img.className = "v-image";
    img.src = doc.imageUrl;
    img.alt = doc.name;
    const availW = Math.max(200, window.innerWidth - 48);
    const availH = Math.max(200, window.innerHeight - 130);
    const natW = doc.width || availW;
    const natH = doc.height || availH;
    const fitScale = Math.min(availW / natW, availH / natH, 1);
    const baseW = Math.round(natW * fitScale);
    img.dataset.baseWidth = String(baseW);
    img.style.width = `${baseW}px`;
    wrap.append(img);
    main.append(wrap);
    return;
  }

  $("viewer").classList.remove("is-image");
  $("viewer-native-btn").hidden = false;
  const lib = await getPdfJs();
  const pdf = await lib.getDocument({ data: doc.buffer.slice(0) }).promise;

  viewerObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((e) => e.isIntersecting)
        .sort((a, b) => b.intersectionRatio - a.intersectionRatio);
      if (visible.length) {
        setActiveThumb(Number(visible[0].target.dataset.page));
      }
    },
    { root: main, threshold: [0.25, 0.5, 0.75] }
  );

  for (let p = 1; p <= pdf.numPages; p++) {
    const tCanvas = await renderPdfPageToCanvas(pdf, p, 0.22);
    const tBtn = document.createElement("button");
    tBtn.type = "button";
    tBtn.className = "v-thumb" + (p === 1 ? " active" : "");
    tBtn.dataset.page = String(p);
    tBtn.innerHTML = `<img src="${tCanvas.toDataURL("image/jpeg", 0.85)}" alt="Trang ${p} / ${pdf.numPages}" /><span>${p} / ${pdf.numPages}</span>`;

    const fCanvas = await renderPdfPageToCanvas(pdf, p, 1.5);
    fCanvas.className = "v-page";
    fCanvas.dataset.page = String(p);
    const baseW = Number(fCanvas.dataset.cssWidth);
    fCanvas.style.width = `${Math.round(baseW * (viewerZoom / 100))}px`;

    tBtn.addEventListener("click", () => {
      setActiveThumb(p);
      fCanvas.scrollIntoView({ behavior: "smooth", block: "start" });
      tBtn.focus({ preventScroll: true });
    });

    tBtn.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const nextPage = e.key === "ArrowDown"
        ? Math.min(pdf.numPages, p + 1)
        : Math.max(1, p - 1);
      if (nextPage === p) return;
      const nextBtn = thumbs.querySelector(`.v-thumb[data-page="${nextPage}"]`);
      const nextCanvas = main.querySelector(`.v-page[data-page="${nextPage}"]`);
      setActiveThumb(nextPage);
      if (nextCanvas) nextCanvas.scrollIntoView({ behavior: "auto", block: "start" });
      if (nextBtn) nextBtn.focus({ preventScroll: true });
    });

    thumbs.append(tBtn);
    main.append(fCanvas);
    viewerObserver.observe(fCanvas);
  }
}

function applyZoom(val) {
  const main = $("viewer-main");
  const prevZoom = viewerZoom;
  const nextZoom = Math.min(300, Math.max(40, Math.round(val)));
  if (nextZoom === prevZoom) return;

  const ratio = nextZoom / prevZoom;
  const prevScrollTop = main.scrollTop;
  const prevScrollLeft = main.scrollLeft;
  const centerOffsetY = prevScrollTop + main.clientHeight / 2;
  const centerOffsetX = prevScrollLeft + main.clientWidth / 2;

  viewerZoom = nextZoom;
  $("zoom-input").value = String(viewerZoom);

  main.querySelectorAll(".v-page").forEach((c) => {
    const baseW = Number(c.dataset.cssWidth);
    c.style.width = `${Math.round(baseW * (viewerZoom / 100))}px`;
  });

  main.querySelectorAll(".v-image").forEach((img) => {
    const baseW = Number(img.dataset.baseWidth);
    img.style.width = `${Math.round(baseW * (viewerZoom / 100))}px`;
  });

  main.scrollTop = Math.max(0, centerOffsetY * ratio - main.clientHeight / 2);
  main.scrollLeft = Math.max(0, centerOffsetX * ratio - main.clientWidth / 2);
}

function closeViewer() {
  if (viewerObserver) {
    viewerObserver.disconnect();
    viewerObserver = null;
  }
  if (viewerPdfProxy) {
    viewerPdfProxy.destroy?.().catch?.(() => {});
    viewerPdfProxy = null;
  }
  $("viewer-thumbs").querySelectorAll("canvas").forEach((c) => { c.width = 0; c.height = 0; });
  $("viewer-main").querySelectorAll("canvas").forEach((c) => { c.width = 0; c.height = 0; });
  $("viewer-thumbs").replaceChildren();
  $("viewer-main").replaceChildren();
  $("viewer").hidden = true;
  $("viewer").classList.remove("is-image");
  viewerDoc = null;
}

$("viewer-close").addEventListener("click", closeViewer);
$("viewer-native-btn").addEventListener("click", () => {
  if (viewerDoc?.objectUrl) window.open(viewerDoc.objectUrl, "_blank", "noopener");
});
$("zoom-in").addEventListener("click", () => applyZoom(viewerZoom + 15));
$("zoom-out").addEventListener("click", () => applyZoom(viewerZoom - 15));
$("zoom-input").addEventListener("change", (e) => applyZoom(Number(e.target.value) || 100));

$("viewer-main").addEventListener("wheel", (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  e.stopPropagation();
  applyZoom(viewerZoom + (e.deltaY < 0 ? 10 : -10));
}, { passive: false });

window.addEventListener("wheel", (e) => {
  if (!$("viewer").hidden && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
  }
}, { passive: false });

let pinchStartDist = 0;
let pinchStartZoom = 100;
$("viewer-main").addEventListener("touchstart", (e) => {
  if (e.touches.length === 2) {
    pinchStartDist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    pinchStartZoom = viewerZoom;
  }
}, { passive: true });
$("viewer-main").addEventListener("touchmove", (e) => {
  if (e.touches.length === 2 && pinchStartDist) {
    const dist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    applyZoom(pinchStartZoom * (dist / pinchStartDist));
  }
}, { passive: true });

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("viewer").hidden) {
      closeViewer();
      return;
    }
    if (activeMenu === "image" || activeMenu === "delete" || activeMenu === "split" || activeMenu === "merge") {
      activeMenu = null;
      renderMenus();
    }
    return;
  }
  if (e.key === "Enter" && $("viewer").hidden) {
    if (activeMenu === "image") {
      e.preventDefault();
      convertSelectedPdfToImages($("input-image").value);
    } else if (activeMenu === "delete") {
      e.preventDefault();
      deleteSelectedPdfPages($("input-delete").value);
    } else if (activeMenu === "split") {
      e.preventDefault();
      splitSelectedPdf($("input-split").value);
    } else if (activeMenu === "merge") {
      e.preventDefault();
      mergeAllPdfs();
    }
  }
});

document.addEventListener("click", (e) => {
  if (activeMenu !== "image" && activeMenu !== "delete" && activeMenu !== "split" && activeMenu !== "merge") return;
  if (!$("viewer").hidden) return;
  const keepSelector = activeMenu === "image"
    ? "#btn-image, #input-image, #viewer"
    : activeMenu === "delete"
      ? "#btn-delete, #input-delete, #viewer"
      : activeMenu === "split"
        ? "#btn-split, #input-split, #viewer"
        : "#btn-merge, #viewer";
  if (e.target.closest(keepSelector)) return;
  // Ngoại lệ duy nhất: bấm vào chính file PDF đang chọn (hoặc nút xem full trên file đó)
  const card = e.target.closest(".pdf-card");
  if (card && Number(card.dataset.index) === selectedIndex && !e.target.closest(".card-remove")) {
    return;
  }
  activeMenu = null;
  renderMenus();
});

/* ===== Chỉ cho phép nhập số, dấu "," và dấu "-" ở ô Chuyển ảnh, Xóa trang & Tách PDF ===== */
["input-image", "input-delete", "input-split"].forEach((id) => {
  $(id).addEventListener("input", (e) => {
    const filtered = e.target.value.replace(/[^0-9,-]/g, "");
    if (e.target.value !== filtered) e.target.value = filtered;
  });
});

/* ===== Sự kiện nhập file & menu ===== */
$("stage").addEventListener("click", () => { if (!window.pdfDocs.length) $("file-input").click(); });
$("btn-import").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", (e) => { handleFiles(e.target.files); e.target.value = ""; });
["dragover", "drop"].forEach((ev) => window.addEventListener(ev, (e) => e.preventDefault()));
$("stage").addEventListener("drop", (e) => handleFiles(e.dataTransfer.files));

function renderMenus() {
  const tools = $("tools");
  let openTop = false;
  for (const item of MENU_CONFIG) {
    const isOpen = activeMenu === item.key && !$(item.btn).disabled;
    $(item.btn).classList.toggle("active", isOpen);
    $(item.btn).setAttribute("aria-expanded", isOpen);
    if (item.input) $(item.input).hidden = !isOpen;
    if (item.key === "image") {
      if (isOpen) {
        $(item.btn).textContent = "Xác nhận chuyển";
        $(item.btn).classList.remove("dark");
        $(item.btn).classList.add("blue");
      } else {
        $(item.btn).textContent = "Chuyển ảnh";
        $(item.btn).classList.remove("blue");
        $(item.btn).classList.add("dark");
      }
    }
    if (item.key === "delete") {
      if (isOpen) {
        $(item.btn).textContent = "Xác nhận xóa";
        $(item.btn).classList.remove("dark");
        $(item.btn).classList.add("blue");
      } else {
        $(item.btn).textContent = "Xóa trang";
        $(item.btn).classList.remove("blue");
        $(item.btn).classList.add("dark");
      }
    }
    if (item.key === "split") {
      if (isOpen) {
        $(item.btn).textContent = "Xác nhận tách";
        $(item.btn).classList.remove("dark");
        $(item.btn).classList.add("blue");
      } else {
        $(item.btn).textContent = "Tách PDF";
        $(item.btn).classList.remove("blue");
        $(item.btn).classList.add("dark");
      }
    }
    if (item.key === "merge") {
      if (isOpen) {
        $(item.btn).textContent = "Xác nhận ghép";
        $(item.btn).classList.remove("dark");
        $(item.btn).classList.add("blue");
      } else {
        $(item.btn).textContent = "Ghép PDF";
        $(item.btn).classList.remove("blue");
        $(item.btn).classList.add("dark");
      }
    }
    if (isOpen && item.isTop) openTop = true;
  }
  tools.classList.toggle("open", activeMenu !== null && activeMenu !== "merge");
  tools.classList.toggle("open-top", openTop);
}

for (const item of MENU_CONFIG) {
  $(item.btn).addEventListener("click", async () => {
    if ($(item.btn).disabled) return;
    if (item.key === "image" && activeMenu === "image") {
      await convertSelectedPdfToImages($("input-image").value);
      return;
    }
    if (item.key === "delete" && activeMenu === "delete") {
      await deleteSelectedPdfPages($("input-delete").value);
      return;
    }
    if (item.key === "split" && activeMenu === "split") {
      await splitSelectedPdf($("input-split").value);
      return;
    }
    if (item.key === "merge" && activeMenu === "merge") {
      await mergeAllPdfs();
      return;
    }
    activeMenu = activeMenu === item.key ? null : item.key;
    renderMenus();
    if (activeMenu === item.key && item.input) $(item.input).focus();
  });
}

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  $("theme").textContent = `Giao diện: ${dark ? "Tối" : "Sáng"}`;
}
setTheme(document.documentElement.dataset.theme === "dark");
$("theme").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  setTheme(dark);
  try { localStorage.setItem("pdfdn-theme", dark ? "dark" : "light"); } catch {}
});

/* ===== Xuất file (hỗ trợ cả PDF đã xử lý và Ảnh PNG đã chuyển) ===== */
async function deliverFiles(items) {
  if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: items })) {
    try {
      await navigator.share({ files: items });
      return;
    } catch (err) {
      if (err.name === "AbortError") return;
    }
  }
  for (const file of items) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    await new Promise((r) => setTimeout(r, 250));
  }
}

$("btn-export").addEventListener("click", async () => {
  if ($("btn-export").disabled) return;
  const ready = window.pdfDocs.filter((d) => d.processed && (d.buffer || d.blob));
  if (!ready.length) return;
  $("status").textContent = "Đang xuất file…";
  const files = ready.map((d) =>
    d.kind === "image"
      ? new File([d.blob], d.name, { type: "image/png" })
      : new File([d.buffer], d.name, { type: "application/pdf" })
  );
  await deliverFiles(files);
  $("status").textContent = "Sẵn sàng";
});

renderList();

window.addEventListener("pagehide", () => {
  if (viewerPdfProxy) {
    viewerPdfProxy.destroy?.().catch?.(() => {});
    viewerPdfProxy = null;
  }
  for (const doc of window.pdfDocs) {
    if (doc.objectUrl) URL.revokeObjectURL(doc.objectUrl);
    if (doc.imageUrl) URL.revokeObjectURL(doc.imageUrl);
  }
});
