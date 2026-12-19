/* Pouch frontend — dependency-free SPA over Pouch's REST API. */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const VERSION = "1.6.0";
const PER_PAGE = 30;

const FILTERS = {
  unread: { title: "Unread", emptyTitle: "The pouch is empty", emptyText: "Save a link to start reading." },
  starred: { title: "Starred", emptyTitle: "No stars yet", emptyText: "Star articles you love to find them here." },
  archive: { title: "Archive", emptyTitle: "Nothing archived", emptyText: "Finished reads land here." },
  all: { title: "All articles", emptyTitle: "Nothing saved yet", emptyText: "Save your first link to get going." },
};

const state = {
  filter: "unread",
  tag: null,
  query: "",
  items: [],
  page: 1,
  pages: 1,
  total: 0,
  loading: false,
  error: false,
  current: null, // entry open in the reader
  aborter: null,
};

/* ---------- Preferences ---------- */

const PREF_KEY = "pouch:prefs";
const defaultPrefs = { theme: "auto", font: "serif", size: 18, lh: 17, measure: 42, autoArchive: true };
let prefs = { ...defaultPrefs };
try {
  prefs = { ...defaultPrefs, ...JSON.parse(localStorage.getItem(PREF_KEY) || "{}") };
} catch { /* corrupted prefs -> defaults */ }

function savePrefs() {
  localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
}

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
systemDark.addEventListener("change", () => { if (prefs.theme === "auto") applyPrefs(); });

function resolvedTheme() {
  if (prefs.theme !== "auto") return prefs.theme;
  return systemDark.matches ? "ink" : "paper";
}

function applyPrefs() {
  const root = document.documentElement;
  const reader = $("#reader");
  const position = reader.scrollTop ? readerProgress() : 0;
  root.dataset.theme = resolvedTheme();
  root.style.setProperty("--reader-font", `var(--font-${prefs.font})`);
  root.style.setProperty("--reader-size", `${prefs.size}px`);
  root.style.setProperty("--reader-lh", (prefs.lh / 10).toFixed(1));
  root.style.setProperty("--measure", `${prefs.measure}rem`);
  const bg = getComputedStyle(root).getPropertyValue("--bg").trim();
  $('meta[name="theme-color"]').setAttribute("content", bg);
  syncPrefControls();
  if (position) reader.scrollTop = position * (reader.scrollHeight - reader.clientHeight);
  if (state.current) paintProgress();
}

function syncPrefControls() {
  $$("[data-theme-pick]").forEach((b) => b.classList.toggle("active", b.dataset.themePick === prefs.theme));
  $$(".pill[data-font]").forEach((b) => b.classList.toggle("active", b.dataset.font === prefs.font));
  $$(".pill[data-measure]").forEach((b) => b.classList.toggle("active", Number(b.dataset.measure) === prefs.measure));
  for (const id of ["sizeRange", "typoSizeRange"]) $(`#${id}`).value = prefs.size;
  for (const id of ["lhRange", "typoLhRange"]) $(`#${id}`).value = prefs.lh;
  $("#typoSizeLabel").textContent = $("#sizeLabel").textContent = `${prefs.size}px`;
  $("#typoLhLabel").textContent = $("#lhLabel").textContent = (prefs.lh / 10).toFixed(1);
  $$(".swatch, .pill").forEach(b => {
    if (b.title) b.ariaLabel = b.title;
    b.setAttribute("aria-pressed", b.classList.contains("active"));
  });
  $("#autoArchiveToggle").checked = prefs.autoArchive;
}

function bindPrefControls() {
  document.addEventListener("click", (e) => {
    const swatch = e.target.closest("[data-theme-pick]");
    if (swatch) { prefs.theme = swatch.dataset.themePick; savePrefs(); applyPrefs(); return; }
    const font = e.target.closest(".pill[data-font]");
    if (font) { prefs.font = font.dataset.font; savePrefs(); applyPrefs(); return; }
    const measure = e.target.closest(".pill[data-measure]");
    if (measure) { prefs.measure = Number(measure.dataset.measure); savePrefs(); applyPrefs(); }
  });
  for (const id of ["sizeRange", "typoSizeRange"]) {
    $(`#${id}`).addEventListener("input", (e) => { prefs.size = Number(e.target.value); savePrefs(); applyPrefs(); });
  }
  for (const id of ["lhRange", "typoLhRange"]) {
    $(`#${id}`).addEventListener("input", (e) => { prefs.lh = Number(e.target.value); savePrefs(); applyPrefs(); });
  }
  $("#autoArchiveToggle").addEventListener("change", (e) => {
    prefs.autoArchive = e.target.checked;
    savePrefs();
    if (prefs.autoArchive) armFinishDetection();
    else disarmFinishDetection();
  });
}

/* ---------- API ---------- */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    ...opts,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data;
}

/* Ask the service worker to keep list headline thumbnails for offline use.
   Article-body images are intentionally never sent to the cache. */
function cacheThumbnails(items) {
  if (!("serviceWorker" in navigator)) return;
  const urls = [...new Set(items.map((it) => it.preview).filter(Boolean))];
  if (!urls.length) return;
  navigator.serviceWorker.ready.then((reg) => {
    const sw = reg.active || navigator.serviceWorker.controller;
    if (!sw) return;
    for (const url of urls) sw.postMessage({ type: "cache-thumb", url });
  }).catch(() => {});
}

/* ---------- Helpers ---------- */

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function timeAgo(iso) {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return "just now";
  const units = [[31536000, "y"], [2592000, "mo"], [604800, "w"], [86400, "d"], [3600, "h"], [60, "m"]];
  for (const [sec, label] of units) {
    if (s >= sec) return `${Math.floor(s / sec)}${label} ago`;
  }
  return "just now";
}

function toast(msg, undo = null) {
  const el = $("#toast");
  const btn = el.querySelector("button");
  el.querySelector("span").textContent = msg;
  btn.hidden = !undo;
  btn.onclick = () => { el.hidden = true; undo(); };
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, undo ? 5000 : 2600);
}

/* Strip scripts/handlers from wallabag content and polish media/links. */
function sanitize(html) {
  const doc = new DOMParser().parseFromString(html || "", "text/html");
  doc.querySelectorAll("script, iframe, object, embed, form, link, meta").forEach((n) => n.remove());
  doc.querySelectorAll("*").forEach((n) => {
    for (const attr of [...n.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) n.removeAttribute(attr.name);
      if ((name === "href" || name === "src") && attr.value.trim().toLowerCase().startsWith("javascript:")) {
        n.removeAttribute(attr.name);
      }
    }
  });
  doc.querySelectorAll("img").forEach((img) => {
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.removeAttribute("width");
    img.removeAttribute("height");
  });
  doc.querySelectorAll("a[href]").forEach((a) => {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
  });
  return doc.body.innerHTML;
}

/* ---------- List ---------- */

function visibleItems() {
  const q = state.query.trim().toLowerCase();
  if (!q) return state.items;
  return state.items.filter((it) =>
    it.title.toLowerCase().includes(q) || it.domain.toLowerCase().includes(q) ||
    it.tags.some((t) => t.toLowerCase().includes(q)));
}

function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

function cardHTML(it) {
  const thumb = it.preview
    ? `<img class="thumb" src="${esc(it.preview)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "";
  const progress = it.progress >= 0.01 && it.progress < PROGRESS_DONE;
  const details = [
    progress ? `<span class="resume">${Math.round(it.progress * 100)}% read</span>` : "",
    it.readingTime > 0 && `<span>${icon("clock")}${it.readingTime} min</span>`,
    it.noteCount > 0 && `<span class="has-notes" aria-label="${it.noteCount} notes">${icon("note")}${it.noteCount}</span>`,
  ].filter(Boolean).join("");
  const compact = !thumb && !details && !it.tags.length;
  const tags = it.tags.slice(0, progress || it.noteCount ? 1 : 2);
  return `<article class="card${it.archived ? " archived" : ""}${compact ? " compact" : ""}" data-id="${it.id}">
    <div class="card-body">
      <div class="card-meta">
        ${it.domain ? `<span class="source">${esc(it.domain)}</span>` : ""}
        ${it.createdAt ? `<time datetime="${esc(it.createdAt)}">${timeAgo(it.createdAt)}</time>` : ""}
      </div>
      <h2 class="card-title"><a href="#/read/${it.id}">${esc(it.title)}</a></h2>
    </div>
    ${thumb}
    <div class="card-foot">
      ${details}
      <div class="card-tags">${tags.map(t => `<button class="chip" data-tag="${esc(t)}">${esc(t)}</button>`).join("")}</div>
      <button class="icon-btn${it.starred ? " on" : ""}" data-action="star" title="${it.starred ? "Unstar" : "Star"}">${icon("star")}</button>
      <button class="icon-btn" data-action="more" aria-haspopup="dialog" aria-label="More actions for ${esc(it.title)}">${icon("more")}</button>
    </div>
  </article>`;
}

function renderList() {
  const items = visibleItems();
  const list = $("#entryList");
  const focus = document.activeElement;
  const id = focus.closest(".card")?.dataset.id;
  list.innerHTML = items.map(cardHTML).join("");
  if (id) {
    const selector = focus.dataset.action ? `[data-action="${focus.dataset.action}"]` : "a";
    list.querySelector(`[data-id="${id}"] ${selector}`)?.focus({ preventScroll: true });
  }
  const empty = !items.length && !state.loading && (state.error || state.page >= state.pages);
  const filtered = !!(state.query.trim() || state.tag);
  $("#emptyState").hidden = !empty;
  if (empty) {
    const f = FILTERS[state.filter];
    const action = $("#emptyAction");
    $("#emptyTitle").textContent = state.error ? "Couldn’t load articles" : filtered ? "No matches" : f.emptyTitle;
    $("#emptyText").textContent = state.error ? "Check your connection and try again." : filtered ? "Try another search or clear your filters." : f.emptyText;
    action.hidden = !state.error && !filtered && !["unread", "all"].includes(state.filter);
    action.textContent = state.error ? "Try again" : filtered ? "Clear filters" : "Save a link";
  }
  $("#loadMore").hidden = state.page >= state.pages || state.loading || (empty && state.error);
  $("#loadMore").textContent = state.error ? "Try again" : "Load more";
  $("#listCount").textContent = state.query.trim() ? items.length : state.total || "";
}

// Observe each page afresh. A fast response can hide and show the button
// within one frame when the search matches very few articles.
const moreObserver = new IntersectionObserver(entries => {
  if (entries[0].isIntersecting && !state.error) $("#loadMore").click();
});

async function loadEntries(reset = true) {
  state.aborter?.abort();
  const aborter = new AbortController();
  state.aborter = aborter;
  state.loading = true;
  state.error = false;
  if (reset) {
    state.items = [];
    state.page = 0;
    state.total = 0;
    renderList();
  }
  moreObserver.disconnect();
  $("#loadMore").hidden = true;
  $("#listStatus").hidden = false;
  try {
    const params = new URLSearchParams({ filter: state.filter, page: state.page + 1, perPage: PER_PAGE });
    if (state.tag) params.set("tag", state.tag);
    const data = await api(`/api/entries?${params}`, { signal: aborter.signal });
    if (aborter.signal.aborted) return;
    const existing = new Set(state.items.map(it => it.id));
    state.items.push(...data.items.filter(it => !existing.has(it.id)));
    cacheThumbnails(data.items);
    state.page = data.page;
    state.pages = data.pages;
    state.total = data.total;
  } catch {
    if (!aborter.signal.aborted) state.error = true;
  } finally {
    if (!aborter.signal.aborted) {
      state.loading = false;
      $("#listStatus").hidden = true;
      renderList();
      if (!$("#loadMore").hidden) moreObserver.observe($("#loadMore"));
    }
  }
}

const desktop = matchMedia("(min-width: 901px)");
desktop.addEventListener("change", refreshCounts);

function refreshCounts() {
  if (!desktop.matches) return;
  for (const f of ["unread", "starred", "archive", "all"]) {
    api(`/api/entries?filter=${f}&perPage=1`)
      .then((d) => { $(`[data-count="${f}"]`).textContent = d.total > 0 ? d.total : ""; })
      .catch(() => {});
  }
}

async function loadTags() {
  try {
    const tags = await api("/api/tags");
    $("#tagsBlock").hidden = $("#tagBtn").hidden = !tags.length;
    const html = tags.map(t => `<button class="chip" data-tag="${esc(t.label)}">${esc(t.label)}</button>`).join("");
    $("#tagList").innerHTML = $("#tagOptions").innerHTML = html;
    syncTags();
  } catch { /* The list still works without tag suggestions. */ }
}

function syncTags() {
  $("#activeTag").hidden = !state.tag;
  $("#activeTag span").textContent = state.tag;
  $("#activeTag").ariaLabel = `Clear tag ${state.tag}`;
  $$(".tag-list button").forEach(b => {
    b.classList.toggle("active", b.dataset.tag === state.tag);
    b.setAttribute("aria-pressed", b.dataset.tag === state.tag);
  });
}

function setTag(tag) {
  state.tag = tag;
  syncTags();
  if (!$("#settingsView").hidden) location.hash = `#/${state.filter}`;
  window.scrollTo(0, 0);
  loadEntries();
}

function setSearch(value) {
  state.query = value;
  if ($("#searchInput").value !== value) $("#searchInput").value = value;
  window.scrollTo(0, 0);
  renderList();
}

function showSearch(open) {
  $("#listView").classList.toggle("searching", open);
  if (open) $("#searchInput").focus();
  else {
    if (state.query) setSearch("");
    $("#searchInput").blur();
  }
}

/* ---------- Entry actions (shared by list + reader) ---------- */

function itemById(id) {
  return state.current?.id === id ? state.current : state.items.find(it => it.id === id);
}

function matchesList(it) {
  if (state.tag && !it.tags.includes(state.tag)) return false;
  return (state.filter === "unread" && !it.archived) ||
    (state.filter === "archive" && it.archived) ||
    (state.filter === "starred" && it.starred) || state.filter === "all";
}

function removeItem(id) {
  const idx = state.items.findIndex(it => it.id === id);
  if (idx < 0) return;
  state.items.splice(idx, 1);
  state.total = Math.max(0, state.total - 1);
  // A removal shifts the next page forward. Refill the incomplete page,
  // deduplicating by ID, so the next article doesn't slip through the gap.
  if (state.page < state.pages) {
    state.page = Math.floor(state.items.length / PER_PAGE);
    if (state.loading) loadEntries(false);
  }
}

function applyItemUpdate(updated, insertAt = 0) {
  const item = state.items.find(it => it.id === updated.id);
  if (!matchesList(updated)) removeItem(updated.id);
  else if (item) Object.assign(item, updated);
  else {
    state.items.splice(insertAt, 0, updated);
    state.total++;
  }
  if (state.current?.id === updated.id) {
    Object.assign(state.current, updated);
    syncReaderButtons();
  }
  renderList();
  refreshCounts();
}

async function toggleStar(id) {
  const it = itemById(id);
  if (!it) return;
  try {
    const updated = await api(`/api/entries/${id}`, { method: "PATCH", body: JSON.stringify({ starred: it.starred ? 0 : 1 }) });
    applyItemUpdate(updated);
    if (state.filter === "starred" && !updated.starred) toast("Star removed");
  } catch { toast("Couldn’t update the star. Try again."); }
}

async function setArchived(id, archive, { automatic = false, undoAt } = {}) {
  const idx = state.items.findIndex(it => it.id === id);
  if (state.current?.id === id) disarmFinishDetection();
  try {
    const updated = await api(`/api/entries/${id}`, { method: "PATCH", body: JSON.stringify({ archive: Number(archive) }) });
    applyItemUpdate(updated, undoAt);
    const message = automatic ? "Marked as read" : archive ? "Archived" : "Moved to unread";
    const undo = undoAt === undefined ? () => setArchived(id, !archive, { undoAt: Math.max(idx, 0) }) : null;
    toast(message, undo);
  } catch { toast("Couldn’t move this article. Try again."); }
}

// A deliberate left drag moves an article. Vertical scrolling, pinching,
// taps and swipes that reverse before release leave the list alone.
function bindSwipe(list) {
  let swipe;
  const threshold = 96;
  function finish(commit) {
    if (!swipe) return;
    const { card, ready } = swipe;
    swipe = null;
    card.style.transform = "";
    card.classList.remove("swiping", "ready");
    const it = itemById(Number(card.dataset.id));
    if (commit && ready && card.isConnected && it) setArchived(it.id, !it.archived);
  }
  list.addEventListener("pointerdown", e => {
    finish(false);
    const card = e.target.closest(".card");
    if (!card || !e.isPrimary || e.pointerType !== "touch" || e.target.closest("button")) return;
    swipe = { card, id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  list.addEventListener("pointermove", e => {
    if (swipe?.id !== e.pointerId) return;
    const { card, x, y } = swipe;
    const dx = x - e.clientX;
    if (!card.classList.contains("swiping")) {
      if (Math.abs(dx) < 10) return;
      if (dx < 0 || dx < Math.abs(y - e.clientY) * 2) return finish(false);
      list.setPointerCapture(e.pointerId);
      card.classList.add("swiping");
    }
    swipe.ready = dx >= threshold;
    card.classList.toggle("ready", swipe.ready);
    card.style.transform = `translateX(-${Math.min(120, Math.max(0, dx))}px)`;
  });
  list.addEventListener("pointerup", e => { if (swipe?.id === e.pointerId) finish(true); });
  list.addEventListener("pointercancel", () => finish(false));
}

function openActions(it) {
  const dialog = $("#actionsDialog");
  $("#actionTitle").textContent = it.title;
  $("#manualCopy").hidden = true;
  $("#openOriginal").href = it.url;
  $("#openOriginal").onclick = () => dialog.close();
  $("#moveBtn").hidden = !$("#reader").hidden;
  $("#moveBtn span").textContent = it.archived ? "Move to unread" : "Archive";
  $("#moveBtn use").setAttribute("href", it.archived ? "#i-restore" : "#i-archive");
  $("#moveBtn").onclick = () => { dialog.close(); setArchived(it.id, !it.archived); };
  $("#copyLink").onclick = async () => {
    try {
      await navigator.clipboard.writeText(it.url);
      dialog.close();
      toast("Link copied");
    } catch {
      const field = $("#manualCopy");
      field.hidden = false;
      field.value = it.url;
      field.select();
    }
  };
  $("#shareLink").hidden = !navigator.share;
  $("#shareLink").onclick = async () => {
    dialog.close();
    try { await navigator.share({ url: it.url, title: it.title }); }
    catch (err) { if (err.name !== "AbortError") toast("Couldn’t share this link."); }
  };
  const label = $("#deleteBtn span");
  let timer;
  label.textContent = "Delete";
  dialog.onclose = () => clearTimeout(timer);
  $("#deleteBtn").onclick = () => {
    if (timer) {
      dialog.close();
      doDelete(it.id);
      return;
    }
    label.textContent = "Tap again to delete permanently";
    timer = setTimeout(() => {
      label.textContent = "Delete";
      timer = null;
    }, 3000);
  };
  dialog.showModal();
}

async function doDelete(id) {
  try {
    await api(`/api/entries/${id}`, { method: "DELETE" });
    removeItem(id);
    if (state.current?.id === id) {
      state.current = null; // Don't re-save progress for a deleted article.
      leaveOverlay();
    }
    renderList();
    refreshCounts();
    loadTags();
    toast("Deleted");
  } catch { toast("Couldn’t delete this article. Try again."); }
}

/* ---------- Scroll memory ---------- */

/* The reader reports how far you've scrolled — a 0..1 fraction of the scroll
   range, so it transfers between devices — to the server, throttled. The
   server keeps the furthest position per entry (conflict rule) and remembers
   the last-open article so a plain visit resumes it (see resumeOrRoute). */
const PROGRESS_DONE = 0.98; // past this, treat the article as finished
let lastReport = Promise.resolve();
let progressSent = 0;       // last fraction reported for the open entry
let progressTimer = null;
let progressRAF = 0;

function readerProgress() {
  const el = $("#reader");
  const range = el.scrollHeight - el.clientHeight;
  return range > 0 ? Math.min(1, Math.max(0, el.scrollTop / range)) : 1;
}

function paintProgress(p = readerProgress()) {
  $("#readProgress").style.transform = `scaleX(${p.toFixed(4)})`;
}

function reportProgress({ beacon = false, force = false } = {}) {
  const it = state.current;
  if (!it) return;
  const p = readerProgress();
  if (!force && Math.abs(p - progressSent) < 0.01) return;
  progressSent = p;
  it.progress = Math.max(it.progress || 0, p);
  const url = `/api/entries/${it.id}/progress`;
  const body = JSON.stringify({ progress: p });
  if (beacon && navigator.sendBeacon) {
    navigator.sendBeacon(url, new Blob([body], { type: "application/json" }));
  } else {
    lastReport = fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
  }
}

function onReaderScroll() {
  if (!progressRAF) {
    progressRAF = requestAnimationFrame(() => { progressRAF = 0; paintProgress(); positionNoteButton(); });
  }
  if (!progressTimer) {
    progressTimer = setTimeout(() => { progressTimer = null; reportProgress(); }, 2500);
  }
}

/* ---------- Reader ---------- */

/* Finish detection: a sentinel after the article content is watched with an
   IntersectionObserver; reaching it archives the entry ("mark read when you
   finish"). Armed 2s after open so a quick peek never marks anything. */
let finishObserver = null;
let finishTimer = null;

function disarmFinishDetection() {
  clearTimeout(finishTimer);
  finishTimer = null;
  if (finishObserver) finishObserver.disconnect();
  finishObserver = null;
}

function armFinishDetection() {
  disarmFinishDetection();
  const it = state.current;
  if (!prefs.autoArchive || !it || it.archived || $("#reader").hidden) return;
  finishTimer = setTimeout(() => {
    finishObserver = new IntersectionObserver((entries) => {
      if (!entries[0].isIntersecting) return;
      const cur = state.current;
      if (cur !== it || cur.archived || !prefs.autoArchive) return;
      disarmFinishDetection();
      setArchived(cur.id, true, { automatic: true });
    }, { root: $("#reader") });
    finishObserver.observe($("#artEnd"));
  }, 2000);
}

/* Wallabag stores a placeholder body when it couldn't fetch a page
   ("wallabag can't retrieve contents for this article…") — and sometimes it
   "succeeds" but what it fetched was a bot wall (Cloudflare "Just a moment",
   Akamai "Access Denied", captcha pages). Either way there's nothing to read,
   so the reader bounces to the source. Only short bodies qualify: a real
   article that merely mentions these phrases is longer than 600 chars. */
function looksUnretrieved(it) {
  const text = new DOMParser().parseFromString(it.content || "", "text/html").body.textContent.trim();
  if (text.length >= 600) return false;
  const probe = `${it.title || ""}\n${text}`;
  return /(can.{0,2}t|cannot|unable to) retrieve (the )?(full )?contents?/i.test(probe) ||
    /\b(access denied|just a moment|bot challenge|attention required|checking your browser|verify(ing)? (that )?you are|are you a (robot|human)|captcha|don.{0,2}t have permission to access)\b/i.test(probe);
}

function syncReaderButtons() {
  const it = state.current;
  if (!it) return;
  $("#starBtn").classList.toggle("on", it.starred);
  $("#starBtn").title = it.starred ? "Unstar" : "Star";
  $("#archiveBtn").classList.toggle("on", it.archived);
  $("#archiveBtn use").setAttribute("href", it.archived ? "#i-restore" : "#i-archive");
  $("#archiveBtn").title = it.archived ? "Move to unread" : "Archive";
}

let readerRequest = null;

async function openReader(id) {
  const request = new AbortController();
  readerRequest = request;
  $("#app").inert = $(".tabbar").inert = true;
  $("#backBtn span").textContent = state.filter === "all" ? "All" : FILTERS[state.filter].title;
  $("#starBtn").disabled = $("#archiveBtn").disabled = $("#moreBtn").disabled = true;
  const readerEl = $("#reader");
  readerEl.hidden = false;
  readerEl.focus({ preventScroll: true });
  document.body.style.overflow = "hidden";
  $("#artTitle").textContent = "";
  $("#artMeta").innerHTML = "";
  $("#artTags").innerHTML = "";
  $("#artContent").innerHTML = '<div class="spinner" style="margin:3rem auto"></div>';
  paintProgress(0);
  try {
    const it = await api(`/api/entries/${id}`, { signal: request.signal });
    if (request.signal.aborted) return;
    if (looksUnretrieved(it)) {
      // Wallabag has no readable copy — bounce straight to the source.
      // Clear last-open first so a later visit doesn't resume into the bounce.
      fetch("/api/state/last", { method: "DELETE" }).catch(() => {});
      closeReader();
      history.replaceState(null, "", `#/${state.filter}`);
      window.location.href = it.url;
      return;
    }
    state.current = it;
    $("#artTitle").textContent = it.title;
    const bits = [];
    if (it.domain) bits.push(`<a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.domain)}</a>`);
    if (it.readingTime > 0) bits.push(`<span class="dot"></span><span>${it.readingTime} min read</span>`);
    if (it.createdAt) bits.push(`<span class="dot"></span><span>saved ${timeAgo(it.createdAt)}</span>`);
    $("#artMeta").innerHTML = bits.join("");
    $("#artTags").innerHTML = it.tags.map(t => `<span class="chip">${esc(t)}</span>`).join("");
    $("#starBtn").disabled = $("#archiveBtn").disabled = $("#moreBtn").disabled = false;
    artHTML = sanitize(it.content) || `<p class="muted">No stored content. <a href="${esc(it.url)}" target="_blank" rel="noopener">Read the original ↗</a></p>`;
    notes = it.notes || [];
    pendingNote = null;
    editingNote = 0;
    renderNotes();
    syncReaderButtons();
    // Scroll memory: drop back to the stored position; fresh reads and
    // finished articles start from the top.
    const saved = Number(it.progress) || 0;
    readerEl.scrollTop = 0;
    // Register as the last-open article even if the user never scrolls
    // (the server keeps the furthest position, so sending 0 is safe).
    reportProgress({ force: true });
    progressSent = saved;
    if (saved > 0 && saved < PROGRESS_DONE) {
      requestAnimationFrame(() => {
        if (request.signal.aborted) return;
        readerEl.scrollTop = saved * (readerEl.scrollHeight - readerEl.clientHeight);
        paintProgress();
      });
    }
    armFinishDetection();
  } catch (err) {
    if (request.signal.aborted) return;
    const offline = /offline/i.test(err?.message || "");
    $("#artContent").innerHTML = `<p>${offline ? "This article isn’t available offline yet." : "Couldn’t load this article."}</p><button class="btn-ghost">Try again</button>`;
    $("#artContent button").onclick = () => openReader(id);
  }
}

function leaveOverlay() {
  if (history.state?.fromList) history.back();
  else {
    history.replaceState(null, "", `#/${state.filter}`);
    route();
  }
}

function closeReader() {
  readerRequest?.abort();
  disarmFinishDetection();
  clearTimeout(progressTimer);
  progressTimer = null;
  const it = state.current;
  if (it) {
    reportProgress();
    const item = state.items.find(x => x.id === it.id);
    if (item && it.progress !== item.progress) {
      item.progress = it.progress;
      renderList();
    }
    lastReport.then(() => {
      if (!state.current) fetch("/api/state/last", { method: "DELETE", keepalive: true }).catch(() => {});
    });
  }
  const restoreFocus = $("#reader").matches(":focus-within");
  $("#reader").hidden = true;
  $("#typoPanel").close();
  $("#actionsDialog").close();
  $("#noteAddBtn").hidden = true;
  $("#app").inert = $(".tabbar").inert = false;
  document.body.style.overflow = "";
  if (it && restoreFocus) $(`.card[data-id="${it.id}"] a`)?.focus({ preventScroll: true });
  notes = [];
  pendingNote = null;
  editingNote = 0;
  selRange = null;
  state.current = null;
}

/* ---------- Inline notes ---------- */

/* Highlight a passage, say something about it, and the remark is waiting in
   the margin next time you open the article.

   A note anchors to character offsets into the article's text — the text
   nodes of #artContent concatenated, with note cards skipped so the notes
   themselves never shift the coordinate system. The quote is stored too and
   wins when the offsets no longer match (wallabag re-fetches change content).

   Rendering repaints from the pristine sanitized HTML: wrap every note's
   range in a <mark>, then drop each note's card after the block it lives in.
   Card-only changes (editing) skip the repaint so scroll stays put. */

let artHTML = "";       // sanitized article HTML, before marks and cards
let notes = [];         // notes on the open entry
let pendingNote = null; // {start, end, quote} being composed
let editingNote = 0;    // id of the note open for editing
let selRange = null;    // {start, end, quote, range} under the "Note" button
let selTimer = null;

function clipQuote(s) {
  const t = (s || "").replace(/\s+/g, " ").trim();
  return t.length > 180 ? `${t.slice(0, 180)}…` : t;
}

/* Text nodes of the article with their global offsets; note cards excluded. */
function textPieces(root) {
  const pieces = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest(".note-card") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let off = 0, n;
  while ((n = walker.nextNode())) {
    pieces.push({ node: n, start: off });
    off += n.nodeValue.length;
  }
  return pieces;
}

/* Text of a cloned range, minus any note cards caught inside it. */
function plainText(frag) {
  frag.querySelectorAll(".note-card").forEach((n) => n.remove());
  return frag.textContent;
}

/* Where a note sits today: its stored offsets if the quote still matches
   there, else wherever the quote turns up. null = the passage is gone. */
function locateNote(n, text) {
  if (!n.quote || text.slice(n.start, n.end) === n.quote) return { start: n.start, end: n.end };
  const i = text.indexOf(n.quote);
  return i >= 0 ? { start: i, end: i + n.quote.length } : null;
}

/* Wrap each range in <mark>: split every text node at the range boundaries it
   contains, then wrap the fragments that land inside a range. */
function markRanges(pieces, ranges) {
  if (!ranges.length) return;
  const bounds = [...new Set(ranges.flatMap((r) => [r.start, r.end]))].sort((a, b) => a - b);
  for (const piece of pieces) {
    let node = piece.node;
    let start = piece.start;
    const frags = [];
    for (const b of bounds) {
      const local = b - start;
      if (local <= 0 || local >= node.nodeValue.length) continue;
      const tail = node.splitText(local);
      frags.push({ node, start });
      node = tail;
      start = b;
    }
    frags.push({ node, start });
    for (const f of frags) {
      const mid = f.start + f.node.nodeValue.length / 2;
      const covering = ranges.filter((r) => r.start <= mid && mid < r.end);
      if (!covering.length) continue;
      const owner = covering[covering.length - 1]; // a pending note is pushed last
      const mark = document.createElement("mark");
      mark.className = owner.id === 0 ? "note-mark pending" : "note-mark";
      mark.dataset.note = String(owner.id);
      f.node.parentNode.insertBefore(mark, f.node);
      mark.appendChild(f.node);
    }
  }
}

/* The top-level block a note's highlight ends in — the card goes after it,
   so a passage spanning several blocks is never interrupted by its own note. */
function anchorOf(art, id) {
  const marks = art.querySelectorAll(`.note-mark[data-note="${id}"]`);
  let el = marks[marks.length - 1];
  if (!el) return null;
  while (el.parentElement && el.parentElement !== art) el = el.parentElement;
  return el.parentElement === art ? el : null;
}

function placeCard(art, block, card) {
  if (!block) { art.append(card); return; } // passage gone: keep the note visible
  let at = block;
  while (at.nextElementSibling?.classList.contains("note-card")) at = at.nextElementSibling;
  at.after(card);
}

function noteCard(n) {
  const card = document.createElement("aside");
  card.className = "note-card";
  card.dataset.note = String(n.id);
  const quote = `<div class="note-quote">${esc(clipQuote(n.quote))}</div>`;
  card.innerHTML = editingNote === n.id
    ? `${quote}
       <textarea class="note-input">${esc(n.body)}</textarea>
       <div class="note-actions">
         <button data-note-act="cancel-edit">Cancel</button>
         <button class="strong" data-note-act="save-edit">Save</button>
       </div>`
    : `${quote}
       <div class="note-body">${esc(n.body)}</div>
       <div class="note-actions">
         <button data-note-act="edit">Edit</button>
         <button data-note-act="delete">Delete</button>
       </div>`;
  return card;
}

function composerCard() {
  const card = document.createElement("aside");
  card.className = "note-card composing";
  card.innerHTML = `<div class="note-quote">${esc(clipQuote(pendingNote.quote))}</div>
    <textarea class="note-input" placeholder="What do you make of this?"></textarea>
    <div class="note-actions">
      <button data-note-act="cancel-new">Cancel</button>
      <button class="strong" data-note-act="save-new">Add note</button>
    </div>`;
  return card;
}

/* Re-place the cards against the marks already in the article. */
function renderCards() {
  const art = $("#artContent");
  art.querySelectorAll(".note-card").forEach((c) => c.remove());
  for (const n of [...notes].sort((a, b) => a.start - b.start)) {
    placeCard(art, anchorOf(art, n.id), noteCard(n));
  }
  if (pendingNote) placeCard(art, anchorOf(art, 0), composerCard());
}

/* Full repaint: highlights change (note added, deleted, composer opened). */
function renderNotes() {
  const art = $("#artContent");
  const reader = $("#reader");
  const keep = reader.scrollTop;
  art.innerHTML = artHTML;
  const pieces = textPieces(art);
  const text = pieces.map((p) => p.node.nodeValue).join("");
  const ranges = [];
  for (const n of notes) {
    const at = locateNote(n, text);
    if (at) ranges.push({ ...at, id: n.id });
  }
  if (pendingNote) ranges.push({ start: pendingNote.start, end: pendingNote.end, id: 0 });
  markRanges(pieces, ranges);
  renderCards();
  reader.scrollTop = keep;
  if (pendingNote) focusComposer();
}

function syncNoteCount() {
  if (state.current) state.current.noteCount = notes.length;
  const it = state.items.find((x) => x.id === state.current?.id);
  if (it) { it.noteCount = notes.length; renderList(); }
}

async function saveNote(body) {
  if (!pendingNote || !state.current || !body.trim()) return;
  const draft = pendingNote;
  const { start, end, quote } = draft;
  try {
    const created = await api(`/api/entries/${state.current.id}/notes`, {
      method: "POST",
      body: JSON.stringify({ start, end, quote, body: body.trim() }),
    });
    if (pendingNote !== draft) return;
    notes.push(created);
    pendingNote = null;
    renderNotes();
    syncNoteCount();
  } catch (err) { toast(`Couldn't save the note: ${err.message}`); }
}

async function updateNote(id, body) {
  if (!state.current || !body.trim()) return;
  try {
    const saved = await api(`/api/entries/${state.current.id}/notes/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ body: body.trim() }),
    });
    if (editingNote !== id) return;
    notes = notes.map((n) => (n.id === id ? saved : n));
    editingNote = 0;
    renderCards();
  } catch (err) { toast(`Couldn't save the note: ${err.message}`); }
}

async function deleteNote(id) {
  if (!state.current) return;
  try {
    await api(`/api/entries/${state.current.id}/notes/${id}`, { method: "DELETE" });
    if (!notes.some(n => n.id === id)) return;
    notes = notes.filter((n) => n.id !== id);
    renderNotes();
    syncNoteCount();
  } catch (err) { toast(`Couldn't delete the note: ${err.message}`); }
}

/* Two-step delete, same idea as entries: tap once to arm, again to confirm. */
function armNoteDelete(id, btn) {
  if (btn.dataset.armed) { deleteNote(id); return; }
  btn.dataset.armed = "1";
  btn.textContent = "Really?";
  btn.classList.add("danger");
  setTimeout(() => {
    if (!btn.isConnected) return;
    delete btn.dataset.armed;
    btn.textContent = "Delete";
    btn.classList.remove("danger");
  }, 3000);
}

function focusComposer() {
  const field = $(".note-input");
  field.focus({ preventScroll: true });
  field.scrollIntoView({ block: "center" });
}

function focusNote(id) {
  const card = $(`#artContent .note-card[data-note="${id}"]`);
  if (!card) return;
  card.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  card.classList.remove("flash");
  void card.offsetWidth; // restart the animation
  card.classList.add("flash");
}

function onNoteClick(e) {
  const act = e.target.closest("[data-note-act]");
  if (act) {
    const card = act.closest(".note-card");
    const id = Number(card.dataset.note || 0);
    const body = () => card.querySelector("textarea").value;
    switch (act.dataset.noteAct) {
      case "save-new": saveNote(body()); break;
      case "cancel-new": pendingNote = null; renderNotes(); break;
      case "edit": editingNote = id; renderCards(); focusComposer(); break;
      case "cancel-edit": editingNote = 0; renderCards(); break;
      case "save-edit": updateNote(id, body()); break;
      case "delete": armNoteDelete(id, act); break;
    }
    return;
  }
  const mark = e.target.closest(".note-mark[data-note]");
  if (mark) focusNote(Number(mark.dataset.note));
}

/* Selecting a passage floats a "Note" button over it. */
function positionNoteButton() {
  const btn = $("#noteAddBtn");
  if (btn.hidden || !selRange) return;
  const rect = selRange.range.getBoundingClientRect();
  const w = btn.offsetWidth;
  const h = btn.offsetHeight;
  btn.style.left = `${Math.min(innerWidth - w - 8, Math.max(8, rect.left + rect.width / 2 - w / 2))}px`;
  const bottom = $("#reader").getBoundingClientRect().bottom;
  if (rect.bottom < 0 || rect.top > bottom) { btn.style.visibility = "hidden"; return; }
  btn.style.visibility = "";
  const above = rect.top - h - 10;
  btn.style.top = `${above > 8 ? above : Math.min(bottom - h - 8, rect.bottom + 10)}px`;
}

function updateNoteButton() {
  const btn = $("#noteAddBtn");
  const art = $("#artContent");
  const sel = getSelection();
  const inArticle = (n) =>
    art.contains(n) && !(n.nodeType === 1 ? n : n.parentElement)?.closest(".note-card");
  if ($("#reader").hidden || pendingNote || editingNote || !sel?.rangeCount || sel.isCollapsed) { btn.hidden = true; return; }
  const range = sel.getRangeAt(0);
  if (!inArticle(range.startContainer) || !inArticle(range.endContainer)) { btn.hidden = true; return; }
  const quote = plainText(range.cloneContents());
  if (!quote.trim()) { btn.hidden = true; return; }
  const pre = document.createRange();
  pre.selectNodeContents(art);
  pre.setEnd(range.startContainer, range.startOffset);
  const start = plainText(pre.cloneContents()).length;
  selRange = { start, end: start + quote.length, quote, range };
  btn.hidden = false;
  positionNoteButton();
}

function startNote() {
  if (!selRange) return;
  const { start, end, quote } = selRange;
  pendingNote = { start, end, quote };
  selRange = null;
  $("#noteAddBtn").hidden = true;
  getSelection()?.removeAllRanges();
  renderNotes();
}

function cancelNoteEditing() {
  if (!pendingNote && !editingNote) return false;
  const wasComposing = !!pendingNote;
  pendingNote = null;
  editingNote = 0;
  if (wasComposing) renderNotes(); else renderCards();
  return true;
}

/* ---------- Add flow ---------- */

function openAddDialog(url = "", tags = "") {
  if (!$("#addSubmit").disabled) {
    $("#addError").hidden = true;
    $("#addUrl").value = url;
    $("#addTags").value = tags;
  }
  $("#addDialog").showModal();
}

async function submitAdd(url, tags) {
  const btn = $("#addSubmit");
  if (btn.disabled) return;
  $("#addError").hidden = true;
  $("#addUrl").value = url;
  $("#addTags").value = tags;
  $("#addUrl").readOnly = $("#addTags").readOnly = true;
  btn.disabled = true;
  btn.textContent = "Saving…";
  try {
    const created = await api("/api/entries", { method: "POST", body: JSON.stringify({ url, tags }) });
    $("#addDialog").close();
    applyItemUpdate(created);
    if (state.loading || state.error) loadEntries();
    loadTags();
    toast("Saved to Pouch");
  } catch {
    if (!$("#addDialog").open) $("#addDialog").showModal();
    $("#addError").hidden = false;
    $("#addError").textContent = "Couldn’t save this link. Check the address and your connection, then try again.";
  } finally {
    $("#addUrl").readOnly = $("#addTags").readOnly = false;
    btn.disabled = false;
    btn.textContent = "Save link";
  }
}

/* Handle the PWA share target (GET /add?url=…&text=…&title=…). */
function handleShareTarget() {
  if (location.pathname !== "/add") return;
  const params = new URLSearchParams(location.search);
  const fields = [params.get("url"), params.get("text"), params.get("title")];
  let shared = "";
  for (const f of fields) {
    const m = (f || "").match(/https?:\/\/\S+/);
    if (m) { shared = m[0]; break; }
  }
  history.replaceState(null, "", "/#/unread");
  if (shared) {
    submitAdd(shared, "");
  } else {
    openAddDialog(fields.find(Boolean) || "");
  }
}

/* ---------- Routing ---------- */

function route() {
  const hash = location.hash || "#/unread";
  const readerID = Number(hash.match(/^#\/read\/(\d+)$/)?.[1]);
  if (!$("#reader").hidden) closeReader();
  const name = readerID ? state.filter : hash.slice(2) || "unread";
  const isSettings = name === "settings";
  $("#settingsView").hidden = !isSettings;
  $("#listView").hidden = isSettings;
  $$("[data-route]").forEach(el => {
    el.classList.toggle("active", el.dataset.route === name);
    if (el.dataset.route === name) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });
  if (isSettings) {
    window.scrollTo(0, 0);
    return;
  }
  const known = Object.hasOwn(FILTERS, name) ? name : "unread";
  const changed = state.filter !== known;
  state.filter = known;
  const title = FILTERS[known].title;
  $("#listTitle").textContent = title;
  $("#searchInput").ariaLabel = $("#searchInput").placeholder = `Search ${title.toLowerCase()}`;
  if (changed) {
    showSearch(false);
    state.tag = null;
    syncTags();
    window.scrollTo(0, 0);
  }
  if (changed || !state.aborter) loadEntries();
  if (readerID) openReader(readerID);
}

/* On a plain visit resume an unfinished article. Explicit routes always win. */
async function resumeOrRoute() {
  if (!location.hash) {
    try {
      const st = await api("/api/state");
      if (location.hash) return;
      if (st.last && st.last.progress < PROGRESS_DONE) {
        history.replaceState(null, "", `#/read/${st.last.id}`);
      }
    } catch { /* resume is a nicety; fall through to the normal route */ }
  }
  route();
}

/* ---------- Setup ---------- */

function bindEvents() {
  window.addEventListener("hashchange", route);

  $("#addBtn").onclick = $("#addBtnMobile").onclick = () => openAddDialog();
  for (const dialog of $$("dialog")) {
    dialog.querySelector("[data-close]").onclick = () => dialog.close();
    dialog.addEventListener("click", e => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    });
  }
  $("#addForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitAdd($("#addUrl").value.trim(), $("#addTags").value.trim());
  });

  $$(".tabbar [data-route]").forEach(btn => {
    btn.onclick = () => {
      const hash = `#/${btn.dataset.route}`;
      if (location.hash === hash) window.scrollTo(0, 0);
      else location.hash = hash;
    };
  });
  $("#settingsBack").onclick = leaveOverlay;

  // Match native Back for in-app opens, even if the app started without a hash.
  for (const root of [$("#entryList"), $("#settingsLink")]) {
    root.addEventListener("click", e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const link = e.target.closest("a");
      if (!link) return;
      e.preventDefault();
      if (!location.hash) history.replaceState(null, "", "#/unread");
      history.pushState({ fromList: true }, "", link.hash);
      route();
    });
  }
  bindSwipe($("#entryList"));
  $("#entryList").addEventListener("click", e => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const id = Number(btn.closest(".card").dataset.id);
    if (btn.dataset.action === "star") toggleStar(id);
    else openActions(itemById(id));
  });
  $("#entryList").addEventListener("error", e => {
    if (e.target.matches(".thumb")) e.target.remove();
  }, true);

  $("#tagBtn").onclick = () => $("#tagDialog").showModal();
  $("#activeTag").onclick = () => setTag(null);
  for (const el of [$("#tagList"), $("#tagOptions"), $("#entryList")]) {
    el.addEventListener("click", e => {
      const chip = e.target.closest("[data-tag]");
      if (!chip) return;
      $("#tagDialog").close();
      setTag(state.tag === chip.dataset.tag ? null : chip.dataset.tag);
    });
  }
  $("#searchBtn").onclick = () => showSearch(true);
  $("#searchCancel").onclick = () => showSearch(false);
  $("#searchInput").addEventListener("input", e => setSearch(e.target.value));
  $("#searchInput").addEventListener("keydown", e => {
    if (e.key === "Enter") e.target.blur();
  });
  $("#emptyAction").onclick = () => {
    if (state.error) loadEntries(state.page === 0);
    else if (state.query.trim() || state.tag) {
      showSearch(false);
      if (state.tag) setTag(null);
    } else openAddDialog();
  };
  $("#loadMore").onclick = () => {
    if (state.page < state.pages && !state.loading) loadEntries(false);
  };
  $("#backBtn").onclick = leaveOverlay;
  $("#starBtn").onclick = () => state.current && toggleStar(state.current.id);
  $("#archiveBtn").onclick = () => state.current && setArchived(state.current.id, !state.current.archived);
  $("#moreBtn").onclick = () => state.current && openActions(state.current);
  $("#typoBtn").onclick = () => $("#typoPanel").showModal();
  $("#reader").addEventListener("scroll", onReaderScroll, { passive: true });

  // Inline notes: selection → floating button → composer card in the flow.
  document.addEventListener("selectionchange", () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(updateNoteButton, 150);
  });
  // pointerdown, not click: on touch the tap would collapse the selection
  // (and hide the button) before a click ever lands.
  $("#noteAddBtn").addEventListener("pointerdown", (e) => { e.preventDefault(); startNote(); });
  $("#artContent").addEventListener("click", onNoteClick);
  $("#artContent").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.target.closest(".note-card")?.querySelector("[data-note-act^='save']")?.click();
    }
  });
  // Flush the reading position when the tab is backgrounded or closed —
  // that's the position another visit (or device) resumes from.
  addEventListener("pagehide", () => reportProgress({ beacon: true }));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") reportProgress({ beacon: true });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if ($("dialog[open]")) return;
      if (cancelNoteEditing()) return;
      if (!$("#reader").hidden) leaveOverlay();
      else showSearch(false);
      return;
    }
    const typing = /^(input|textarea|select)$/i.test(document.activeElement?.tagName || "") || $("dialog[open]");
    if (typing) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "a") { e.preventDefault(); openAddDialog(); }
    if (e.key === "/" && $("#reader").hidden && !$("#listView").hidden) { e.preventDefault(); showSearch(true); }
  });
}

function initSetupHelpers() {
  const origin = location.origin;
  const rssURL = $("#rssURL");
  rssURL.value = $("#rssFeedLink").href;
  $("#copyRSSBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(rssURL.value);
      toast("Feed URL copied");
    } catch {
      rssURL.focus();
      rssURL.select();
      toast("Feed URL selected. Copy it to your reader.");
    }
  });
  $("#quickAddURL").textContent = `${origin}/api/quick-add?url=`;
  const bm = $("#bookmarklet");
  bm.href = `javascript:void(window.open('${origin}/api/quick-add?url='+encodeURIComponent(location.href),'_blank','noopener'))`;
  bm.onclick = (e) => e.preventDefault();
  $("#versionInfo").textContent = `v${VERSION}.`;
}

applyPrefs();
bindPrefControls();
bindEvents();
initSetupHelpers();
handleShareTarget();
resumeOrRoute();
refreshCounts();
loadTags();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
