import * as pdfjs from "./pdf.min.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = "/assets/pdf.worker.min.mjs";
const MAX_BYTES = 32 * 1024 * 1024;
const $ = (selector) => document.querySelector(selector);
const dialog = $("#import-dialog");
const status = $("#import-status");
const dbPromise = new Promise((resolve, reject) => {
  const request = indexedDB.open("readroom-library", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("books", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
let currentBook = null;
let currentPdf = null;
let currentPage = 1;
let renderVersion = 0;
let renderTasks = [];
let busy = false;
let saveTimer;
let toastTimer;

function databaseRequest(mode, operation) {
  return dbPromise.then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction("books", mode);
    const request = operation(transaction.objectStore("books"));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error || request.error);
    transaction.onabort = () => reject(transaction.error || new Error("Storage was interrupted."));
  }));
}
const getBooks = () => databaseRequest("readonly", (store) => store.getAll());
const saveBook = (book) => databaseRequest("readwrite", (store) => store.put(book));
const deleteBook = (id) => databaseRequest("readwrite", (store) => store.delete(id));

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
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return "MADE FOR IPAD";
  if (/iPhone|iPod/i.test(ua)) return "MADE FOR IPHONE";
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? "MADE FOR ANDROID" : "MADE FOR YOUR TABLET";
  return "MADE FOR YOUR DESKTOP";
}
function isSinglePage() {
  return innerWidth <= 650 || (innerWidth < 1000 && innerHeight > innerWidth);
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
      if (book.cover) {
        const image = document.createElement("img");
        image.src = book.cover;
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
      meta.textContent = book.lastPage > 1 ? `Page ${book.lastPage} of ${book.pageCount}` : `${book.pageCount} pages`;
      text.append(title, meta);
      const remove = document.createElement("button");
      remove.className = "delete-book";
      remove.setAttribute("aria-label", `Remove ${book.title} from your shelf`);
      remove.innerHTML = '<svg><use href="#i-trash"/></svg>';
      remove.addEventListener("click", async () => {
        if (!confirm(`Remove “${book.title}” from your bookshelf?`)) return;
        try { await deleteBook(book.id); await renderLibrary(); notify("Book removed from your shelf."); }
        catch (error) { notify(friendlyError(error)); }
      });
      info.append(text, remove);
      card.append(cover, info);
      grid.append(card);
    }
  } catch { notify("Your bookshelf is unavailable. Enable browser storage and try again."); }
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
  if (blob.size > MAX_BYTES) throw new Error("That PDF is larger than the 32 MB limit.");
  if (!blob.size) throw new Error("This file is empty. Choose a PDF with pages.");
  const signature = new TextDecoder().decode(await blob.slice(0, 1024).arrayBuffer());
  if (!signature.includes("%PDF-")) throw new Error("That file does not appear to be a PDF.");
  const data = new Uint8Array(await blob.arrayBuffer());
  const loading = pdfjs.getDocument({ data, isEvalSupported: false });
  let pdf;
  try {
    pdf = await loading.promise;
    showStatus("Making a cover and adding your book…");
    const cover = await createCover(pdf);
    const book = { id: crypto.randomUUID(), title: titleFromName(name), blob, cover, pageCount: pdf.numPages, lastPage: 1, addedAt: Date.now() };
    await saveBook(book);
    return book;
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
    currentBook = book;
    const data = new Uint8Array(await book.blob.arrayBuffer());
    currentPdf = await pdfjs.getDocument({ data, isEvalSupported: false }).promise;
    currentPage = Math.max(1, Math.min(book.lastPage || 1, currentPdf.numPages));
    $("#library-view").hidden = true;
    $("#reader-view").hidden = false;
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

function spreadStart(page) { return page <= 1 ? 1 : page % 2 ? page - 1 : page; }
function spreadPages() {
  if (isSinglePage()) return [currentPage];
  const first = spreadStart(currentPage);
  return first === 1 ? [null, 1] : [first, first + 1 <= currentPdf.numPages ? first + 1 : null];
}
async function renderPages(direction = "") {
  if (!currentPdf) return;
  const version = ++renderVersion;
  for (const task of renderTasks) task.cancel();
  renderTasks = [];
  const pages = spreadPages();
  const numbers = pages.filter(Boolean);
  const reference = await currentPdf.getPage(numbers[0]);
  if (version !== renderVersion) return;
  const frame = $("#book-frame");
  const base = reference.getViewport({ scale: 1 });
  const maxWidth = frame.clientWidth / pages.length;
  const height = Math.max(50, Math.min(frame.clientHeight, maxWidth * base.height / base.width, 1000));
  const width = height * base.width / base.height;
  const spread = $("#page-spread");
  spread.replaceChildren();
  spread.className = `page-spread${direction ? ` turn-${direction}` : ""}`;
  $("#reader-layout-label").textContent = isSinglePage() ? "SINGLE PAGE" : "TWO-PAGE VIEW";
  $("#page-slider").value = currentPage;
  $("#page-number").value = currentPage;
  $("#prev-page").disabled = currentPage <= 1;
  $("#next-page").disabled = isSinglePage() ? currentPage >= currentPdf.numPages : currentPage === 1 ? currentPdf.numPages <= 1 : spreadStart(currentPage) + 1 >= currentPdf.numPages;
  const render = pages.map(async (number, index) => {
    const el = document.createElement("div");
    el.className = `page ${pages.length === 1 || index === 1 ? "page-right" : "page-left"}${number ? "" : " page-empty"}`;
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
    spread.append(el);
    if (!number) return;
    const page = number === numbers[0] ? reference : await currentPdf.getPage(number);
    if (version !== renderVersion) return;
    const one = page.getViewport({ scale: 1 });
    const scale = Math.min(2, devicePixelRatio || 1) * Math.min(width / one.width, height / one.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.style.width = `${viewport.width / Math.min(2, devicePixelRatio || 1)}px`;
    canvas.style.height = `${viewport.height / Math.min(2, devicePixelRatio || 1)}px`;
    canvas.setAttribute("aria-label", `Page ${number}`);
    el.append(canvas);
    const task = page.render({ canvasContext: canvas.getContext("2d"), canvas, viewport });
    renderTasks.push(task);
    try { await task.promise; } catch (error) { if (error.name !== "RenderingCancelledException") throw error; }
  });
  try { await Promise.all(render); } catch (error) { notify(friendlyError(error)); }
}
function setPage(page, direction = "") {
  if (!currentPdf) return;
  currentPage = Math.max(1, Math.min(currentPdf.numPages, Math.trunc(page)));
  if (!isSinglePage()) currentPage = spreadStart(currentPage);
  renderPages(direction);
  currentBook.lastPage = currentPage;
  const book = currentBook;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveBook(book).catch(() => notify("Could not save your reading position.")), 200);
}
function movePage(delta) {
  if (!currentPdf) return;
  let page;
  if (isSinglePage()) page = currentPage + delta;
  else if (delta > 0) page = currentPage === 1 ? 2 : spreadStart(currentPage) + 2;
  else page = currentPage <= 2 ? 1 : spreadStart(currentPage) - 2;
  if (delta > 0 && $("#next-page").disabled || delta < 0 && $("#prev-page").disabled) return;
  setPage(page, delta > 0 ? "forward" : "backward");
}
async function closeBook() {
  ++renderVersion;
  for (const task of renderTasks) task.cancel();
  renderTasks = [];
  clearTimeout(saveTimer);
  if (currentBook) await saveBook(currentBook).catch(() => notify("Could not save your reading position."));
  if (currentPdf) await currentPdf.destroy();
  currentPdf = null;
  currentBook = null;
  $("#reader-view").hidden = true;
  $("#library-view").hidden = false;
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
    let pageNumber = Math.max(1, Math.min(payload.page || 1, pdf.numPages));
    let generation = 0;
    let tasks = [];
    const single = () => innerWidth <= 650 || (innerWidth < 1000 && innerHeight > innerWidth);
    const spreadStart = (page) => page <= 1 ? 1 : page % 2 ? page - 1 : page;
    function update() {
      const version = ++generation;
      tasks.forEach((task) => task.cancel()); tasks = [];
      const current = single() ? pageNumber : spreadStart(pageNumber);
      const numbers = single() ? [current] : current === 1 ? [null, 1] : [current, current + 1 <= pdf.numPages ? current + 1 : null];
      const frame = byId("pages");
      frame.replaceChildren();
      byId("count").textContent = `PAGE ${current} OF ${pdf.numPages}`;
      byId("slider").max = pdf.numPages;
      byId("slider").value = current;
      byId("previous").disabled = current <= 1;
      byId("next").disabled = single() ? current >= pdf.numPages : current === 1 ? pdf.numPages <= 1 : current + 1 >= pdf.numPages;
      pdf.getPage(numbers.find(Boolean)).then(async (first) => {
        if (version !== generation) return;
        const viewport = first.getViewport({ scale: 1 });
        const height = Math.min(frame.clientHeight, (frame.clientWidth / numbers.length) * viewport.height / viewport.width);
        const width = height * viewport.width / viewport.height;
        await Promise.all(numbers.map(async (number, index) => {
          const holder = document.createElement("div");
          holder.className = `page ${index ? "right" : "left"}`;
          holder.style.width = `${width}px`; holder.style.height = `${height}px`;
          frame.append(holder);
          if (!number) return;
          const page = number === numbers.find(Boolean) ? first : await pdf.getPage(number);
          if (version !== generation) return;
          const base = page.getViewport({ scale: 1 });
          const ratio = Math.min(devicePixelRatio || 1, 2);
          const scaled = page.getViewport({ scale: Math.min(width / base.width, height / base.height) * ratio });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(scaled.width); canvas.height = Math.ceil(scaled.height);
          canvas.style.width = `${scaled.width / ratio}px`; canvas.style.height = `${scaled.height / ratio}px`;
          holder.append(canvas);
          const task = page.render({ canvasContext: canvas.getContext("2d"), canvas, viewport: scaled });
          tasks.push(task);
          try { await task.promise; } catch (error) { if (error.name !== "RenderingCancelledException") throw error; }
        }));
      }).catch((error) => { byId("message").textContent = error.message; });
    }
    function move(delta) {
      if (delta > 0 && byId("next").disabled || delta < 0 && byId("previous").disabled) return;
      const current = single() ? pageNumber : spreadStart(pageNumber);
      pageNumber = single() ? current + delta : delta > 0 ? (current === 1 ? 2 : current + 2) : (current <= 2 ? 1 : current - 2);
      byId("pages").className = delta > 0 ? "turn-forward" : "turn-backward";
      update();
    }
    byId("title").textContent = payload.title;
    byId("message").textContent = "Your book is ready to read, even offline.";
    byId("previous").onclick = () => move(-1);
    byId("next").onclick = () => move(1);
    byId("slider").oninput = (event) => { pageNumber = Number(event.target.value); update(); };
    document.addEventListener("keydown", (event) => { if (event.key === "ArrowRight") move(1); if (event.key === "ArrowLeft") move(-1); });
    let startX = 0;
    byId("pages").addEventListener("touchstart", (event) => { startX = event.changedTouches[0].clientX; }, { passive: true });
    byId("pages").addEventListener("touchend", (event) => { const delta = event.changedTouches[0].clientX - startX; if (Math.abs(delta) > 50) move(delta < 0 ? 1 : -1); }, { passive: true });
    let resize;
    addEventListener("resize", () => { clearTimeout(resize); resize = setTimeout(update, 100); });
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
    const [library, worker, pdf] = await Promise.all([
      fetch("/assets/pdf.min.mjs").then((r) => { if (!r.ok) throw new Error("Could not prepare the reader."); return r.arrayBuffer(); }),
      fetch("/assets/pdf.worker.min.mjs").then((r) => { if (!r.ok) throw new Error("Could not prepare the reader."); return r.arrayBuffer(); }),
      book.blob.arrayBuffer(),
    ]);
    const payload = JSON.stringify({ title: book.title, page: currentPage, library: toBase64(new Uint8Array(library)), worker: toBase64(new Uint8Array(worker)), pdf: toBase64(new Uint8Array(pdf)) }).replace(/</g, "\\u003c");
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ReadRoom flipbook</title><style>
      *{box-sizing:border-box}body{margin:0;color:#203c2f;background:#e9ece3;font:14px system-ui,sans-serif}header{height:66px;padding:0 5vw;background:#fbfcf8;display:flex;align-items:center;justify-content:space-between;gap:15px}header strong{font:23px Georgia,serif}header span{color:#a0755c;font-size:10px;letter-spacing:1px}main{height:calc(100dvh - 130px);padding:20px;display:flex;align-items:center;justify-content:center;gap:20px}#pages{height:100%;width:min(82vw,1040px);display:flex;align-items:center;justify-content:center;perspective:1800px}.page{display:flex;align-items:center;justify-content:center;background:#fbfaf5;box-shadow:0 15px 32px #263c2c22;transform-origin:center}.page canvas{display:block;max-width:100%;max-height:100%}.left{transform-origin:right}.right{transform-origin:left}.turn-forward .right{animation:f .4s ease}.turn-backward .left{animation:b .4s ease}@keyframes f{from{transform:rotateY(-70deg);opacity:.5}}@keyframes b{from{transform:rotateY(70deg);opacity:.5}}button{border:1px solid #c7d3c6;background:#f8faf5;border-radius:50%;width:38px;height:38px;color:#45614d;font-size:24px;cursor:pointer;flex:none}button:disabled{opacity:.3}footer{height:64px;display:flex;align-items:center;gap:15px;padding:0 8vw;background:#fbfcf8;color:#71877a;font-size:10px;letter-spacing:1px}footer input{flex:1;accent-color:#6c9073}#message{position:absolute;top:72px;left:5vw;color:#8c9e90;font-size:10px}@media(max-width:650px){main{padding:30px 5px 12px;gap:5px}#pages{width:calc(100% - 65px)}button{width:28px;height:28px;font-size:18px}header strong{font-size:18px}}
      </style></head><body><header><strong id="title"></strong><span>READROOM · OFFLINE</span></header><div id="message">Opening your book…</div><main><button id="previous" aria-label="Previous page">‹</button><div id="pages"></div><button id="next" aria-label="Next page">›</button></main><footer><input type="range" id="slider" min="1" value="1" aria-label="Choose page"><span id="count"></span></footer><script type="module">(${offlineReader.toString()})(${payload});</scr` + `ipt></body></html>`;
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
$("#fullscreen-button").addEventListener("click", () => { if (document.fullscreenElement) document.exitFullscreen(); else $("#reader-view").requestFullscreen?.(); });
document.addEventListener("keydown", (event) => {
  if (!currentPdf || /INPUT|TEXTAREA/.test(event.target.tagName)) return;
  if (event.key === "ArrowRight") { event.preventDefault(); movePage(1); }
  if (event.key === "ArrowLeft") { event.preventDefault(); movePage(-1); }
});
let touchStartX = 0;
$("#book-frame").addEventListener("touchstart", (event) => { touchStartX = event.changedTouches[0].clientX; }, { passive: true });
$("#book-frame").addEventListener("touchend", (event) => { const delta = event.changedTouches[0].clientX - touchStartX; if (Math.abs(delta) > 50) movePage(delta < 0 ? 1 : -1); }, { passive: true });
let resizeTimer;
addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (currentPdf) renderPages(); }, 120); });
renderLibrary();
