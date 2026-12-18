import * as pdfjs from "./pdf.min.mjs";
import { isPhoneLayout, spreadStart, pagesFor, adjacentPosition, progressPercent, lastVisiblePage } from "./reader-model.js";
import { installPageSwipe } from "./swipe.js";

pdfjs.GlobalWorkerOptions.workerSrc = "/assets/pdf.worker.min.mjs";
// The server owns the import ceiling, so it can be raised without rebuilding the app.
let maxPdfBytes = 200 * 1024 * 1024;
const formatBytes = (bytes) => {
  const megabytes = bytes / (1024 * 1024);
  return megabytes >= 1024 ? `${Math.round(megabytes / 1024)} GB` : `${Math.round(megabytes)} MB`;
};
const $ = (selector) => document.querySelector(selector);
const dialog = $("#import-dialog");
const status = $("#import-status");
const coverDialog = $("#cover-dialog");
let legacyDbPromise;
let currentBook = null;
let currentPdf = null;
let currentPage = 1;
let renderVersion = 0;
let renderingTasks = new Set();
let pageCache = new Map();
let turnInProgress = false;
let coverBook = null;
let swipePreview = null;
let previewVersion = 0;
let busy = false;
let saveTimer;
let toastTimer;
let pendingProgress = null;
let progressQueue = Promise.resolve();
let serverLibraryId = null;
let immersiveDismissed = false;

function legacyDatabaseRequest(mode, operation) {
  if (!legacyDbPromise) legacyDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open("readroom-library", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("books", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return legacyDbPromise.then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction("books", mode);
    const request = operation(transaction.objectStore("books"));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error || request.error);
    transaction.onabort = () => reject(transaction.error || new Error("Storage was interrupted."));
  }));
}

class LibraryRequestError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
async function libraryRequest(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new LibraryRequestError(body.error || "Could not reach your server library.", response.status);
  }
  return response;
}
async function libraryJson(url, options = {}) {
  const response = await libraryRequest(url, options);
  return response.status === 204 ? null : response.json();
}
const bookUrl = (id) => `/api/books/${encodeURIComponent(id)}`;
function applyPdfLimit(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  maxPdfBytes = bytes;
  const hint = $("#file-limit");
  if (hint) hint.textContent = `PDF ONLY · UP TO ${formatBytes(bytes)}`;
}

const getBooks = async () => {
  const library = await libraryJson("/api/books");
  serverLibraryId = library.libraryId;
  applyPdfLimit(library.maxPdfBytes);
  return library.books;
};
const deleteBook = (id) => libraryJson(bookUrl(id), { method: "DELETE" });
async function putBookBytes(url, blob, type) {
  return libraryJson(url, { method: "PUT", headers: { "Content-Type": type }, body: blob });
}
async function imageBlob(source) {
  const response = await fetch(source);
  if (!response.ok) throw new Error("Could not read the cover image.");
  return response.blob();
}
async function addBookToServer(book) {
  const base = bookUrl(book.id);
  try {
    await putBookBytes(`${base}/file`, book.blob, "application/pdf");
    if (book.cover) await putBookBytes(`${base}/cover`, await imageBlob(book.cover), "image/jpeg");
    if (book.customCover) await putBookBytes(`${base}/custom-cover`, await imageBlob(book.customCover), "image/jpeg");
    const metadata = { title: book.title, pageCount: book.pageCount, lastPage: book.lastPage, lastVisiblePage: book.lastVisiblePage, lastReadAt: book.lastReadAt, addedAt: book.addedAt, hasCustomCover: Boolean(book.customCover) };
    return await libraryJson(base, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(metadata) });
  } catch (error) {
    if (error.status === 409) {
      try { return await libraryJson(base); } catch { /* The upload may still be in progress. */ }
    }
    throw error;
  }
}
function scheduleProgress(book, onlyIfUnread = false) {
  pendingProgress = { id: book.id, lastPage: book.lastPage, lastVisiblePage: book.lastVisiblePage, onlyIfUnread };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushProgress, 200);
}
function flushProgress() {
  clearTimeout(saveTimer);
  if (pendingProgress) {
    const update = pendingProgress;
    pendingProgress = null;
    progressQueue = progressQueue.then(() => libraryJson(`${bookUrl(update.id)}/progress`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(update) }))
      .catch(() => notify("Could not save your reading position to the server."));
  }
  return progressQueue;
}

async function migrateLegacyBooks(serverBooks) {
  let oldBooks;
  try { oldBooks = await legacyDatabaseRequest("readonly", (store) => store.getAll()); }
  catch { return; }
  const libraryId = serverLibraryId;
  if (!libraryId) return;
  const remaining = oldBooks.filter((book) => !book.migratedLibraryIds?.includes(libraryId) && book.blob);
  if (!remaining.length) return;
  notify("Moving your existing books to the server…");
  const existing = new Set(serverBooks.map((book) => book.id));
  let moved = 0;
  let failed = 0;
  for (const book of remaining) {
    try {
      if (!existing.has(book.id)) { await addBookToServer(book); moved++; }
      await legacyDatabaseRequest("readwrite", (store) => store.put({ ...book, migratedLibraryIds: [...new Set([...(book.migratedLibraryIds || []), libraryId])] }));
    } catch (error) {
      if (error.status === 410) {
        await legacyDatabaseRequest("readwrite", (store) => store.put({ ...book, migratedLibraryIds: [...new Set([...(book.migratedLibraryIds || []), libraryId])] })).catch(() => {});
      } else { failed++; }
    }
  }
  await renderLibrary();
  if (failed) notify("Some existing books could not be moved. Refresh this device to retry; the original copies are still here.");
  else if (moved) notify(`${moved} ${moved === 1 ? "book is" : "books are"} now on your server.`);
}

function notify(message) {
  const toast = $("#toast");
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}
function showStatus(message = "", error = false) {
  status.hidden = !message;
  status.textContent = message;
  status.classList.toggle("error", error);
}
function setBusy(value) {
  busy = value;
  $("#file-input").disabled = value;
  $(".submit-link").disabled = value;
  $(".submit-link").style.opacity = value ? ".6" : "";
}
function selectTab(tab) {
  const link = tab === "link";
  $("#tab-file").setAttribute("aria-selected", String(!link));
  $("#tab-link").setAttribute("aria-selected", String(link));
  $("#panel-file").hidden = link;
  $("#panel-link").hidden = !link;
  showStatus();
  if (link && dialog.open) $("#pdf-url").focus();
}
function openImport(tab = "file") {
  selectTab(tab);
  if (!dialog.open) dialog.showModal();
  if (tab === "link") $("#pdf-url").focus();
}
function safeFilename(value) {
  return (value || "Untitled book").replace(/[\\/:*?"<>|\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 140) || "Untitled book";
}
function titleFromName(name) {
  return safeFilename(name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " "));
}
function createBookId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // randomUUID requires HTTPS; getRandomValues also works for a LAN HTTP server.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "MADE FOR IPAD";
  if (/iPhone|iPod/i.test(ua)) return "MADE FOR IPHONE";
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "MADE FOR ANDROID" : "MADE FOR YOUR TABLET";
  return "MADE FOR YOUR DESKTOP";
}
function isPhone() {
  return isPhoneLayout(innerWidth, innerHeight, navigator.userAgent, matchMedia("(pointer: coarse)").matches);
}
function isSinglePage() {
  return isPhone() || (innerWidth < 1000 && innerHeight > innerWidth);
}
function setMobileImmersive(enabled, rerender = true) {
  $("#reader-view").classList.toggle("reader-immersive", enabled);
  $("#exit-immersive").hidden = !enabled;
  if (rerender && currentPdf) renderPages();
}
function friendlyError(error) {
  if (error?.name === "PasswordException") return "This PDF is password-protected. Please use an unlocked copy.";
  if (error?.name === "QuotaExceededError") return "This device is out of browser storage. Free up space and try again.";
  return error?.message || "Something went wrong. Please try another PDF.";
}

async function renderLibrary() {
  try {
    const books = (await getBooks()).sort((a, b) => b.addedAt - a.addedAt);
    $("#book-count").textContent = books.length;
    $("#hero-add-label").textContent = books.length ? "Add another book" : "Add your first book";
    $("#tab-count").textContent = books.length;
    $("#book-count-label").textContent = books.length === 1 ? "BOOK" : "BOOKS";
    $("#empty-shelf").hidden = books.length > 0;
    const grid = $("#books-grid");
    grid.replaceChildren();
    for (const book of books) {
      const card = document.createElement("article");
      card.className = "book-card";
      const cover = document.createElement("button");
      cover.className = "book-cover";
      cover.setAttribute("aria-label", `Read ${book.title}`);
      if (book.customCover || book.cover) {
        const image = document.createElement("img");
        image.src = book.customCover || book.cover;
        image.alt = "";
        cover.append(image);
      } else {
        const placeholder = document.createElement("span");
        placeholder.className = "book-placeholder";
        placeholder.textContent = book.title;
        cover.append(placeholder);
      }
      cover.addEventListener("click", () => openBook(book));
      const info = document.createElement("div");
      info.className = "book-card-info";
      const text = document.createElement("div");
      const title = document.createElement("h3");
      title.className = "book-card-title";
      title.textContent = book.title;
      const meta = document.createElement("p");
      meta.className = "book-meta";
      const position = document.createElement("span");
      position.textContent = book.customCover && book.lastPage === 0 ? `Cover · ${book.pageCount} pages` : `Page ${Math.max(1, book.lastPage || 1)} of ${book.pageCount}`;
      const progress = progressPercent(book.lastVisiblePage ?? book.lastPage, book.pageCount, Boolean(book.lastReadAt || book.lastPage > 1));
      const percentage = document.createElement("span");
      percentage.textContent = `${progress}%`;
      meta.append(position, percentage);
      text.append(title);
      const actions = document.createElement("div");
      actions.className = "book-card-actions";
      const editCover = document.createElement("button");
      editCover.className = "cover-action";
      editCover.textContent = "Cover";
      editCover.setAttribute("aria-label", `Choose cover for ${book.title}`);
      editCover.addEventListener("click", () => openCoverEditor(book));
      const remove = document.createElement("button");
      remove.className = "delete-book";
      remove.setAttribute("aria-label", `Remove ${book.title} from your shelf`);
      remove.innerHTML = '<svg><use href="#i-trash"/></svg>';
      remove.addEventListener("click", async () => {
        if (!confirm(`Remove “${book.title}” from your bookshelf?`)) return;
        try { await deleteBook(book.id); await renderLibrary(); notify("Book removed from your shelf."); }
        catch (error) { notify(friendlyError(error)); }
      });
      actions.append(editCover, remove);
      info.append(text, actions);
      const track = document.createElement("div");
      track.className = "book-progress";
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", `Reading progress for ${book.title}`);
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", "100");
      track.setAttribute("aria-valuenow", String(progress));
      const fill = document.createElement("div");
      fill.className = "book-progress-fill";
      fill.style.width = `${progress}%`;
      track.append(fill);
      card.append(cover, info, meta, track);
      grid.append(card);
    }
    return books;
  } catch { notify("Your server library is unavailable. Check that ReadRoom is running and try again."); return null; }
}

function openCoverEditor(book) {
  coverBook = book;
  $("#cover-book-name").textContent = book.title;
  $("#cover-preview-image").src = book.customCover || book.cover || "";
  $("#cover-reset").hidden = !book.customCover;
  $("#cover-input").value = "";
  $("#cover-status").hidden = true;
  coverDialog.showModal();
}

async function prepareCoverImage(file) {
  if (!file || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new Error("Choose a JPG, PNG, or WebP image.");
  if (file.size > 12 * 1024 * 1024) throw new Error("Choose an image smaller than 12 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error("That image could not be opened.")); image.src = url; });
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 60000000) throw new Error("That image is too large to use as a cover.");
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.88);
  } finally { URL.revokeObjectURL(url); }
}

async function updateCover(file) {
  if (!coverBook || !file) return;
  const message = $("#cover-status");
  message.hidden = false;
  message.classList.remove("error");
  message.textContent = "Preparing your cover…";
  try {
    const customCover = await prepareCoverImage(file);
    const updated = await putBookBytes(`${bookUrl(coverBook.id)}/custom-cover`, await imageBlob(customCover), "image/jpeg");
    coverDialog.close();
    await renderLibrary();
    notify(`Cover updated for “${updated.title}”.`);
  } catch (error) { message.textContent = friendlyError(error); message.classList.add("error"); }
  finally { $("#cover-input").value = ""; }
}

async function resetCover() {
  if (!coverBook) return;
  try {
    await libraryJson(`${bookUrl(coverBook.id)}/custom-cover`, { method: "DELETE" });
    coverDialog.close();
    await renderLibrary();
    notify("Original PDF cover restored.");
  } catch (error) {
    const message = $("#cover-status");
    message.hidden = false;
    message.classList.add("error");
    message.textContent = friendlyError(error);
  }
}

async function createCover(pdf) {
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 1 });
  const scaled = page.getViewport({ scale: Math.min(1, 400 / viewport.width) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(scaled.width);
  canvas.height = Math.ceil(scaled.height);
  await page.render({ canvasContext: canvas.getContext("2d"), canvas, viewport: scaled }).promise;
  return canvas.toDataURL("image/jpeg", 0.78);
}

async function importBlob(blob, name) {
  if (blob.size > maxPdfBytes) throw new Error(`That PDF is larger than the ${formatBytes(maxPdfBytes)} limit.`);
  if (!blob.size) throw new Error("This file is empty. Choose a PDF with pages.");
  const signature = new TextDecoder().decode(await blob.slice(0, 1024).arrayBuffer());
  if (!signature.includes("%PDF-")) throw new Error("That file does not appear to be a PDF.");
  const data = new Uint8Array(await blob.arrayBuffer());
  const loading = pdfjs.getDocument({ data, isEvalSupported: false });
  let pdf;
  try {
    pdf = await loading.promise;
    showStatus("Making a cover and saving your book to the server…");
    const cover = await createCover(pdf);
    const book = { id: createBookId(), title: titleFromName(name), blob, cover, pageCount: pdf.numPages, lastPage: 1, addedAt: Date.now() };
    return await addBookToServer(book);
  } finally { if (pdf) await pdf.destroy(); else await loading.destroy(); }
}

async function handleFile(file) {
  if (!file || busy) return;
  setBusy(true);
  showStatus("Opening your PDF…");
  try {
    const book = await importBlob(file, file.name || "Untitled book.pdf");
    dialog.close();
    $("#file-input").value = "";
    await renderLibrary();
    notify(`“${book.title}” is on your shelf.`);
  } catch (error) { showStatus(friendlyError(error), true); }
  finally { setBusy(false); }
}

async function handleLink(event) {
  event.preventDefault();
  if (busy) return;
  const input = $("#pdf-url").value.trim();
  let url;
  try { url = new URL(input); } catch { showStatus("Enter a valid link to a PDF.", true); return; }
  setBusy(true);
  showStatus("Fetching your PDF. This can take a moment…");
  try {
    const response = await fetch("/api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: url.href }) });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Could not fetch that PDF. Try importing a downloaded copy.");
    }
    const blob = await response.blob();
    showStatus("Opening your PDF…");
    let name = url.pathname.split("/").filter(Boolean).pop() || "Imported book.pdf";
    try { name = decodeURIComponent(name); } catch { /* keep the original filename */ }
    const book = await importBlob(blob, name);
    dialog.close();
    $("#pdf-url").value = "";
    await renderLibrary();
    notify(`“${book.title}” is on your shelf.`);
  } catch (error) { showStatus(friendlyError(error), true); }
  finally { setBusy(false); }
}

async function openBook(book) {
  try {
    notify("Opening your book…");
    pageCache.clear();
    const [fresh, fileResponse] = await Promise.all([libraryJson(bookUrl(book.id)), libraryRequest(`${bookUrl(book.id)}/file`)]);
    const blob = await fileResponse.blob();
    book = { ...fresh, blob };
    currentBook = book;
    const data = new Uint8Array(await blob.arrayBuffer());
    currentPdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
    const minimum = book.customCover ? 0 : 1;
    currentPage = Math.max(minimum, Math.min(Number.isFinite(book.lastPage) ? book.lastPage : 1, currentPdf.numPages));
    book.lastVisiblePage = lastVisiblePage(currentPage, currentPdf.numPages, isSinglePage(), Boolean(book.customCover));
    if (!book.lastReadAt) {
      book.lastReadAt = Date.now();
      scheduleProgress(book, true);
    }
    $("#library-view").hidden = true;
    $("#reader-view").hidden = false;
    document.body.classList.add("reader-open");
    immersiveDismissed = false;
    setMobileImmersive(isPhone(), false);
    $("#reader-book-title").textContent = book.title;
    $("#page-total").textContent = currentPdf.numPages;
    $("#page-slider").max = currentPdf.numPages;
    $("#page-number").max = currentPdf.numPages;
    $("#toast").hidden = true;
    await renderPages();
  } catch (error) {
    currentBook = null;
    currentPdf = null;
    notify(friendlyError(error));
  }
}

function displayedPosition() {
  return isSinglePage() ? currentPage : spreadStart(currentPage, Boolean(currentBook?.customCover));
}
function canMove(delta) {
  if (!currentPdf || turnInProgress) return false;
  return adjacentPosition(currentPage, currentPdf.numPages, isSinglePage(), Boolean(currentBook.customCover), delta) !== displayedPosition();
}
function updateReaderControls() {
  const displayed = displayedPosition();
  const isCover = displayed === 0;
  $("#reader-layout-label").textContent = isSinglePage() ? "SINGLE PAGE" : "TWO-PAGE VIEW";
  $("#page-slider").min = currentBook.customCover ? 0 : 1;
  $("#page-slider").value = displayed;
  $("#page-label").textContent = isCover ? "COVER" : "PAGE";
  $("#page-number").hidden = isCover;
  $("#page-total-label").hidden = isCover;
  $("#page-number").value = isCover ? 1 : displayed;
  $("#prev-page").disabled = !canMove(-1);
  $("#next-page").disabled = !canMove(1);
}

async function cachedPage(pdf, number, width, height) {
  const ratio = Math.min(2, devicePixelRatio || 1);
  const key = `${number}:${Math.round(width)}:${Math.round(height)}:${ratio}`;
  if (pageCache.has(key)) {
    const hit = pageCache.get(key);
    pageCache.delete(key);
    pageCache.set(key, hit);
    return hit;
  }
  const pending = (async () => {
    const page = await pdf.getPage(number);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: ratio * Math.min(width / base.width, height / base.height) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.style.width = `${viewport.width / ratio}px`;
    canvas.style.height = `${viewport.height / ratio}px`;
    const task = page.render({ canvasContext: canvas.getContext("2d"), canvas, viewport });
    renderingTasks.add(task);
    try { await task.promise; } finally { renderingTasks.delete(task); }
    return canvas;
  })();
  pageCache.set(key, pending);
  while (pageCache.size > 8) pageCache.delete(pageCache.keys().next().value);
  try { return await pending; } catch (error) { if (pageCache.get(key) === pending) pageCache.delete(key); throw error; }
}

async function buildSpread(pdf, book, page, frame) {
  const numbers = pagesFor(page, pdf.numPages, isSinglePage(), Boolean(book.customCover));
  const reference = await pdf.getPage(numbers.find((number) => number > 0) || 1);
  const base = reference.getViewport({ scale: 1 });
  const height = Math.max(50, Math.min(frame.clientHeight, frame.clientWidth / numbers.length * base.height / base.width, 1000));
  const width = height * base.width / base.height;
  const spread = document.createElement("div");
  spread.className = "page-spread";
  const holders = numbers.map((number, index) => {
    const holder = document.createElement("div");
    holder.className = `page ${numbers.length === 1 || index === 1 ? "page-right" : "page-left"}${number === null ? " page-empty" : ""}`;
    holder.style.width = `${width}px`;
    holder.style.height = `${height}px`;
    spread.append(holder);
    return holder;
  });
  await Promise.all(numbers.map(async (number, index) => {
    if (number === null) return;
    if (number === 0) {
      const image = new Image();
      image.alt = "Custom cover";
      image.draggable = false;
      image.src = book.customCover;
      if (image.decode) await image.decode().catch(() => {});
      holders[index].append(image);
      return;
    }
    const original = await cachedPage(pdf, number, width, height);
    const canvas = document.createElement("canvas");
    canvas.width = original.width;
    canvas.height = original.height;
    canvas.style.width = original.style.width;
    canvas.style.height = original.style.height;
    canvas.setAttribute("aria-label", `Page ${number}`);
    canvas.getContext("2d").drawImage(original, 0, 0);
    holders[index].append(canvas);
  }));
  return { spread, width, height };
}

function prefetchNearby(pdf, book, page, width, height) {
  const single = isSinglePage();
  const hasCover = Boolean(book.customCover);
  const adjacent = [-1, 1].map((direction) => adjacentPosition(page, pdf.numPages, single, hasCover, direction));
  const numbers = new Set(adjacent.flatMap((position) => pagesFor(position, pdf.numPages, single, hasCover)).filter((number) => number > 0));
  setTimeout(async () => {
    if (currentPdf !== pdf) return;
    for (const number of numbers) {
      if (currentPdf !== pdf) return;
      await cachedPage(pdf, number, width, height).catch(() => {});
    }
  }, 50);
}

function pageLeaf(spread, direction) {
  if (!spread) return null;
  const pages = spread.querySelectorAll(".page");
  return pages.length === 1 ? pages[0] : direction > 0 ? pages[pages.length - 1] : pages[0];
}

function clearSwipePreview() {
  ++previewVersion;
  swipePreview?.spread.remove();
  swipePreview = null;
}

async function showSwipePreview(direction) {
  if (!canMove(direction)) return;
  const token = ++previewVersion;
  const pdf = currentPdf;
  const book = currentBook;
  const page = adjacentPosition(currentPage, pdf.numPages, isSinglePage(), Boolean(book.customCover), direction);
  try {
    const prepared = await buildSpread(pdf, book, page, $("#book-frame"));
    if (token !== previewVersion || currentPdf !== pdf || !canMove(direction)) return;
    prepared.spread.classList.add("swipe-preview");
    prepared.spread.setAttribute("aria-hidden", "true");
    prepared.spread.style.zIndex = "0";
    $("#book-frame").prepend(prepared.spread);
    swipePreview = { ...prepared, page, direction };
  } catch { /* The normal turn will report an error if this page cannot render. */ }
}

function takeSwipePreview(page, direction) {
  const preview = swipePreview;
  swipePreview = null;
  ++previewVersion;
  if (!preview) return null;
  if (preview.page !== page || preview.direction !== direction) { preview.spread.remove(); return null; }
  preview.spread.classList.remove("swipe-preview");
  preview.spread.removeAttribute("aria-hidden");
  return preview;
}

async function renderPages(direction = "", draggedLeaf = null) {
  if (!currentPdf) return;
  const version = ++renderVersion;
  const pdf = currentPdf;
  const book = currentBook;
  const page = currentPage;
  const frame = $("#book-frame");
  try {
    const prepared = direction ? takeSwipePreview(page, direction === "forward" ? 1 : -1) : (clearSwipePreview(), null);
    const { spread, width, height } = prepared || await buildSpread(pdf, book, page, frame);
    if (version !== renderVersion || currentPdf !== pdf) return;
    const old = frame.querySelector("#page-spread");
    for (const stale of frame.querySelectorAll(".page-spread:not(#page-spread)")) if (stale !== spread) stale.remove();
    if (old) { old.removeAttribute("id"); old.setAttribute("aria-hidden", "true"); old.style.zIndex = "2"; }
    spread.id = "page-spread";
    spread.style.zIndex = "1";
    frame.append(spread);
    updateReaderControls();
    const leaf = draggedLeaf?.isConnected ? draggedLeaf : pageLeaf(old, direction === "forward" ? 1 : -1);
    if (direction && old?.children.length && leaf && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      leaf.style.transformOrigin = direction === "forward" ? "left center" : "right center";
      const from = leaf.style.transform || "rotateY(0deg)";
      const to = `rotateY(${direction === "forward" ? -88 : 88}deg)`;
      const turn = leaf.animate([{ transform: from, opacity: Number(leaf.style.opacity || 1) }, { transform: to, opacity: .45 }], { duration: 260, easing: "cubic-bezier(.2,.65,.3,1)", fill: "forwards" });
      const fade = old.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: .45 }, { opacity: 0, offset: 1 }], { duration: 260, easing: "ease-out", fill: "forwards" });
      await Promise.allSettled([turn.finished, fade.finished]);
    }
    old?.remove();
    if (version === renderVersion && currentPdf === pdf) prefetchNearby(pdf, book, page, width, height);
  } catch (error) {
    if (version === renderVersion && error.name !== "RenderingCancelledException") notify(friendlyError(error));
    if (draggedLeaf) { draggedLeaf.style.transform = ""; draggedLeaf.style.opacity = ""; draggedLeaf.style.transformOrigin = ""; }
  } finally {
    if (version === renderVersion) { turnInProgress = false; if (currentPdf) updateReaderControls(); }
  }
}
function setPage(page, direction = "", leaf = null) {
  if (!currentPdf || (turnInProgress && direction)) return;
  const minimum = currentBook.customCover ? 0 : 1;
  currentPage = Math.max(minimum, Math.min(currentPdf.numPages, Number.isFinite(page) ? Math.trunc(page) : minimum));
  if (!isSinglePage()) currentPage = spreadStart(currentPage, Boolean(currentBook.customCover));
  turnInProgress = Boolean(direction);
  renderPages(direction, leaf);
  currentBook.lastPage = currentPage;
  currentBook.lastVisiblePage = lastVisiblePage(currentPage, currentPdf.numPages, isSinglePage(), Boolean(currentBook.customCover));
  currentBook.lastReadAt = Date.now();
  scheduleProgress(currentBook);
}
function movePage(delta, leaf = null) {
  if (!canMove(delta)) return;
  const page = adjacentPosition(currentPage, currentPdf.numPages, isSinglePage(), Boolean(currentBook.customCover), delta);
  setPage(page, delta > 0 ? "forward" : "backward", leaf);
}
async function closeBook() {
  ++renderVersion;
  for (const task of renderingTasks) task.cancel();
  renderingTasks.clear();
  pageCache.clear();
  clearSwipePreview();
  turnInProgress = false;
  await flushProgress();
  if (currentPdf) await currentPdf.destroy();
  currentPdf = null;
  currentBook = null;
  $("#reader-view").hidden = true;
  setMobileImmersive(false, false);
  document.body.classList.remove("reader-open");
  $("#library-view").hidden = false;
  const spread = document.createElement("div");
  spread.id = "page-spread";
  spread.className = "page-spread";
  $("#book-frame").replaceChildren(spread);
  $(".download-menu").open = false;
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  await renderLibrary();
}
function saveFile(blob, name) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function toBase64(bytes) {
  let result = "";
  for (let i = 0; i < bytes.length; i += 0x8000) result += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(result);
}

// Stringified into the exported HTML; it has no dependency on ReadRoom's server.
async function offlineReader(payload) {
  const decode = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const byId = (id) => document.getElementById(id);
  try {
    const libraryUrl = URL.createObjectURL(new Blob([decode(payload.library)], { type: "text/javascript" }));
    const workerUrl = URL.createObjectURL(new Blob([decode(payload.worker)], { type: "text/javascript" }));
    const library = await import(libraryUrl);
    library.GlobalWorkerOptions.workerSrc = workerUrl;
    const pdf = await library.getDocument({ data: decode(payload.pdf), isEvalSupported: false }).promise;
    const hasCover = Boolean(payload.cover);
    let pageNumber = Math.max(hasCover ? 0 : 1, Math.min(Number.isFinite(payload.page) ? payload.page : 1, pdf.numPages));
    let generation = 0;
    let turning = false;
    let immersiveDismissed = false;
    const cache = new Map();
    const frame = byId("pages");
    const phone = () => isPhoneLayout(innerWidth, innerHeight, navigator.userAgent, matchMedia("(pointer: coarse)").matches);
    const single = () => phone() || (innerWidth < 1000 && innerHeight > innerWidth);
    const displayed = () => single() ? pageNumber : spreadStart(pageNumber, hasCover);
    const canMove = (direction) => !turning && adjacentPosition(pageNumber, pdf.numPages, single(), hasCover, direction) !== displayed();
    const leafFor = (spread, direction) => {
      const pages = spread?.querySelectorAll(".page") || [];
      return pages.length === 1 ? pages[0] : direction > 0 ? pages[pages.length - 1] : pages[0];
    };
    function controls() {
      const current = displayed();
      byId("count").textContent = current === 0 ? `COVER · ${pdf.numPages} PAGES` : `PAGE ${current} OF ${pdf.numPages}`;
      byId("slider").min = hasCover ? 0 : 1;
      byId("slider").max = pdf.numPages;
      byId("slider").value = current;
      byId("previous").disabled = !canMove(-1);
      byId("next").disabled = !canMove(1);
    }
    async function raster(number, width, height) {
      const ratio = Math.min(devicePixelRatio || 1, 2);
      const key = `${number}:${Math.round(width)}:${Math.round(height)}:${ratio}`;
      if (cache.has(key)) return cache.get(key);
      const pending = (async () => {
        const page = await pdf.getPage(number);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(width / base.width, height / base.height) * ratio });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        canvas.style.width = `${viewport.width / ratio}px`; canvas.style.height = `${viewport.height / ratio}px`;
        await page.render({ canvasContext: canvas.getContext("2d"), canvas, viewport }).promise;
        return canvas;
      })();
      cache.set(key, pending);
      while (cache.size > 8) cache.delete(cache.keys().next().value);
      try { return await pending; } catch (error) { cache.delete(key); throw error; }
    }
    async function update(direction = 0, draggedLeaf = null) {
      const version = ++generation;
      const current = pageNumber;
      const numbers = pagesFor(current, pdf.numPages, single(), hasCover);
      try {
        const first = await pdf.getPage(numbers.find((number) => number > 0) || 1);
        if (version !== generation) return;
        const viewport = first.getViewport({ scale: 1 });
        const height = Math.min(frame.clientHeight, (frame.clientWidth / numbers.length) * viewport.height / viewport.width);
        const width = height * viewport.width / viewport.height;
        const layer = document.createElement("div");
        layer.className = "offline-spread";
        const holders = numbers.map((number, index) => {
          const holder = document.createElement("div");
          holder.className = `page ${numbers.length === 1 || index ? "right" : "left"}`;
          holder.style.width = `${width}px`; holder.style.height = `${height}px`;
          layer.append(holder);
          return holder;
        });
        await Promise.all(numbers.map(async (number, index) => {
          if (number === null) return;
          if (number === 0) {
            const image = new Image(); image.alt = "Custom cover"; image.draggable = false; image.src = payload.cover;
            if (image.decode) await image.decode().catch(() => {});
            holders[index].append(image);
            return;
          }
          const original = await raster(number, width, height);
          const canvas = document.createElement("canvas");
          canvas.width = original.width; canvas.height = original.height;
          canvas.style.width = original.style.width; canvas.style.height = original.style.height;
          canvas.setAttribute("aria-label", `Page ${number}`);
          canvas.getContext("2d").drawImage(original, 0, 0);
          holders[index].append(canvas);
        }));
        if (version !== generation) return;
        const old = frame.querySelector(".offline-spread.current");
        frame.querySelectorAll(".offline-spread:not(.current)").forEach((item) => item.remove());
        if (old) { old.classList.remove("current"); old.style.zIndex = "2"; old.setAttribute("aria-hidden", "true"); }
        layer.classList.add("current"); layer.style.zIndex = "1"; frame.append(layer);
        controls();
        const leaf = draggedLeaf?.isConnected ? draggedLeaf : leafFor(old, direction);
        if (direction && leaf && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
          leaf.style.transformOrigin = direction > 0 ? "left center" : "right center";
          const turn = leaf.animate([{ transform: leaf.style.transform || "rotateY(0deg)", opacity: Number(leaf.style.opacity || 1) }, { transform: `rotateY(${direction > 0 ? -88 : 88}deg)`, opacity: .45 }], { duration: 260, easing: "cubic-bezier(.2,.65,.3,1)", fill: "forwards" });
          const fade = old.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: .45 }, { opacity: 0, offset: 1 }], { duration: 260, easing: "ease-out", fill: "forwards" });
          await Promise.allSettled([turn.finished, fade.finished]);
        }
        old?.remove();
        if (version !== generation) return;
        const positions = [-1, 1].map((delta) => adjacentPosition(current, pdf.numPages, single(), hasCover, delta));
        const nearby = new Set(positions.flatMap((position) => pagesFor(position, pdf.numPages, single(), hasCover)).filter((number) => number > 0));
        setTimeout(async () => { for (const number of nearby) await raster(number, width, height).catch(() => {}); }, 50);
      } catch (error) {
        byId("message").textContent = error.message;
        byId("message").classList.add("error");
        if (draggedLeaf) { draggedLeaf.style.transform = ""; draggedLeaf.style.opacity = ""; }
      } finally {
        if (version === generation) { turning = false; controls(); }
      }
    }
    function move(delta, leaf = null) {
      if (!canMove(delta)) return;
      pageNumber = adjacentPosition(pageNumber, pdf.numPages, single(), hasCover, delta);
      turning = true;
      update(delta, leaf);
    }
    function setImmersive(enabled, rerender = true) {
      document.body.classList.toggle("immersive", enabled);
      byId("exit-immersive").hidden = !enabled;
      byId("enter-immersive").hidden = enabled || !phone();
      if (rerender) update();
    }
    byId("title").textContent = payload.title;
    byId("message").textContent = "Your book is ready to read, even offline.";
    byId("previous").onclick = () => move(-1);
    byId("next").onclick = () => move(1);
    byId("slider").oninput = (event) => { pageNumber = Number(event.target.value); update(); };
    byId("exit-immersive").onclick = () => { immersiveDismissed = true; setImmersive(false); byId("enter-immersive").focus(); };
    byId("enter-immersive").onclick = () => { immersiveDismissed = false; setImmersive(true); byId("exit-immersive").focus(); };
    document.addEventListener("keydown", (event) => { if (event.key === "ArrowRight") move(1); if (event.key === "ArrowLeft") move(-1); });
    installPageSwipe(frame, { canTurn: canMove, getLeaf: (direction) => leafFor(frame.querySelector(".offline-spread.current"), direction), turn: move });
    let resize;
    addEventListener("resize", () => { clearTimeout(resize); resize = setTimeout(() => { setImmersive(phone() && !immersiveDismissed, false); update(); }, 100); });
    setImmersive(phone(), false);
    update();
  } catch (error) { byId("message").textContent = `Could not open this book: ${error.message}`; }
}

async function exportFlipbook() {
  if (!currentBook) return;
  const book = currentBook;
  const button = $("#download-flipbook");
  button.disabled = true;
  notify("Preparing your offline flipbook…");
  try {
    const [library, worker, pdf, cover] = await Promise.all([
      fetch("/assets/pdf.min.mjs").then((r) => { if (!r.ok) throw new Error("Could not prepare the reader."); return r.arrayBuffer(); }),
      fetch("/assets/pdf.worker.min.mjs").then((r) => { if (!r.ok) throw new Error("Could not prepare the reader."); return r.arrayBuffer(); }),
      book.blob.arrayBuffer(),
      book.customCover ? libraryRequest(book.customCover).then((r) => r.arrayBuffer()) : null,
    ]);
    const coverData = cover ? `data:image/jpeg;base64,${toBase64(new Uint8Array(cover))}` : null;
    const payload = JSON.stringify({ title: book.title, page: currentPage, cover: coverData, library: toBase64(new Uint8Array(library)), worker: toBase64(new Uint8Array(worker)), pdf: toBase64(new Uint8Array(pdf)) }).replace(/</g, "\\u003c");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReadRoom flipbook</title><style>
      *{box-sizing:border-box}body{margin:0;color:#203c2f;background:#e9ece3;font:14px system-ui,sans-serif}header{height:66px;padding:0 5vw;background:#fbfcf8;display:flex;align-items:center;justify-content:space-between;gap:15px}header strong{font:23px Georgia,serif}header span{color:#a0755c;font-size:10px;letter-spacing:1px}main{height:calc(100dvh - 130px);padding:20px;display:flex;align-items:center;justify-content:center;gap:20px}#pages{position:relative;isolation:isolate;height:100%;width:min(82vw,1040px);perspective:1800px;touch-action:pan-y pinch-zoom}.offline-spread{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;transform-style:preserve-3d}.page{display:flex;align-items:center;justify-content:center;background:#fbfaf5;box-shadow:0 15px 32px #263c2c22;backface-visibility:hidden;will-change:transform,opacity}.page canvas,.page img{display:block;max-width:100%;max-height:100%}.page img{width:100%;height:100%;object-fit:contain}.left{transform-origin:right}.right{transform-origin:left}.is-swiping{cursor:grabbing;user-select:none}button{border:1px solid #c7d3c6;background:#f8faf5;border-radius:50%;width:38px;height:38px;color:#45614d;font-size:24px;cursor:pointer;flex:none}button:disabled{opacity:.3}footer{height:64px;display:flex;align-items:center;gap:15px;padding:0 8vw;background:#fbfcf8;color:#71877a;font-size:10px;letter-spacing:1px}footer input{flex:1;accent-color:#6c9073}#message{position:absolute;top:72px;left:5vw;color:#8c9e90;font-size:10px}@media(max-width:650px){main{padding:30px 5px 12px;gap:5px}#pages{width:calc(100% - 65px)}button{width:28px;height:28px;font-size:18px}header strong{font-size:18px}}
      [hidden]{display:none!important}.immersive-control{width:auto;height:40px;padding:0 13px;border-radius:20px;font:700 11px system-ui,sans-serif}.immersive #exit-immersive{position:fixed;top:max(10px,env(safe-area-inset-top));right:max(10px,env(safe-area-inset-right));z-index:4;background:rgba(251,252,248,.92);box-shadow:0 3px 12px #263c2c1a}.immersive{overflow:hidden;overscroll-behavior:none}.immersive header,.immersive footer,.immersive #message:not(.error){display:none}.immersive main{height:100vh;height:100dvh;padding:0;gap:0;overflow:hidden}.immersive #pages{width:100%;height:100%;touch-action:pinch-zoom}.immersive #previous,.immersive #next{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%)}.immersive #previous:focus-visible,.immersive #next:focus-visible{clip-path:none;width:44px;height:44px;top:50%;z-index:4}.immersive #previous:focus-visible{left:12px}.immersive #next:focus-visible{right:12px}.immersive #message.error{z-index:5;background:#fbfcf8;padding:10px}
      </style></head><body><header><strong id="title"></strong><span>READROOM · OFFLINE</span><button class="immersive-control" id="enter-immersive" aria-label="Enter full screen" hidden>Full screen</button></header><button class="immersive-control" id="exit-immersive" aria-label="Exit full screen" hidden>Exit full screen</button><div id="message">Opening your book…</div><main><button id="previous" aria-label="Previous page">‹</button><div id="pages"></div><button id="next" aria-label="Next page">›</button></main><footer><input type="range" id="slider" min="1" value="1" aria-label="Choose page"><span id="count"></span></footer><script type="module">const isPhoneLayout = ${isPhoneLayout.toString()}; const spreadStart = ${spreadStart.toString()}; const pagesFor = ${pagesFor.toString()}; const adjacentPosition = ${adjacentPosition.toString()}; const installPageSwipe = ${installPageSwipe.toString()}; (${offlineReader.toString()})(${payload});</scr` + `ipt></body></html>`;
    saveFile(new Blob([html], { type: "text/html;charset=utf-8" }), `${safeFilename(book.title)} - ReadRoom.html`);
    $(".download-menu").open = false;
    notify("Flipbook downloaded. Open the HTML file in a browser to read offline.");
  } catch (error) { notify(friendlyError(error)); }
  finally { button.disabled = false; }
}

$("#device-name").textContent = deviceName();
document.querySelectorAll("[data-open-import]").forEach((button) => button.addEventListener("click", () => openImport()));
$("#open-link").addEventListener("click", () => openImport("link"));
$("[data-close-dialog]").addEventListener("click", () => { if (!busy) dialog.close(); });
dialog.addEventListener("cancel", (event) => { if (busy) event.preventDefault(); });
$("#tab-file").addEventListener("click", () => selectTab("file"));
$("#tab-link").addEventListener("click", () => selectTab("link"));
$("#cover-close").addEventListener("click", () => coverDialog.close());
$("#cover-choose").addEventListener("click", () => $("#cover-input").click());
$("#cover-input").addEventListener("change", (event) => updateCover(event.target.files[0]));
$("#cover-reset").addEventListener("click", resetCover);
$("#file-input").addEventListener("change", (event) => handleFile(event.target.files[0]));
$("#link-form").addEventListener("submit", handleLink);
const dropZone = $("#drop-zone");
for (const type of ["dragenter", "dragover"]) dropZone.addEventListener(type, (event) => { event.preventDefault(); dropZone.classList.add("dragging"); });
for (const type of ["dragleave", "drop"]) dropZone.addEventListener(type, (event) => { event.preventDefault(); dropZone.classList.remove("dragging"); });
dropZone.addEventListener("drop", (event) => handleFile(event.dataTransfer.files[0]));
$("#back-to-shelf").addEventListener("click", closeBook);
$("#prev-page").addEventListener("click", () => movePage(-1));
$("#next-page").addEventListener("click", () => movePage(1));
$("#page-slider").addEventListener("input", (event) => setPage(Number(event.target.value)));
$("#page-number").addEventListener("change", (event) => setPage(Number(event.target.value) || 1));
$("#page-number").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); setPage(Number(event.target.value) || 1); event.target.blur(); } });
$("#download-pdf").addEventListener("click", () => { if (!currentBook) return; saveFile(currentBook.blob, `${safeFilename(currentBook.title)}.pdf`); $(".download-menu").open = false; });
$("#download-flipbook").addEventListener("click", exportFlipbook);
$("#fullscreen-button").addEventListener("click", () => {
  if (isPhone()) {
    immersiveDismissed = false;
    setMobileImmersive(true);
    $("#exit-immersive").focus();
  } else if (document.fullscreenElement) document.exitFullscreen();
  else $("#reader-view").requestFullscreen?.();
});
$("#exit-immersive").addEventListener("click", () => {
  immersiveDismissed = true;
  setMobileImmersive(false);
  $("#fullscreen-button").focus();
});
document.addEventListener("keydown", (event) => {
  if (!currentPdf || /INPUT|TEXTAREA/.test(event.target.tagName)) return;
  if (event.key === "ArrowRight") { event.preventDefault(); movePage(1); }
  if (event.key === "ArrowLeft") { event.preventDefault(); movePage(-1); }
});
installPageSwipe($("#book-frame"), {
  canTurn: canMove,
  getLeaf: (direction) => pageLeaf($("#page-spread"), direction),
  turn: movePage,
  showPreview: showSwipePreview,
  clearPreview: clearSwipePreview,
});
let resizeTimer;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => {
  if (!currentPdf) return;
  setMobileImmersive(isPhone() && !immersiveDismissed, false);
  renderPages();
}, 120); });
$("#refresh-shelf").addEventListener("click", () => renderLibrary());
addEventListener("focus", () => { if (!currentPdf && !dialog.open && !coverDialog.open) renderLibrary(); });
renderLibrary().then((books) => { if (books) migrateLegacyBooks(books); });
