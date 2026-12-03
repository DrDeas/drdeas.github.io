// Job Bot dashboard. A static page: all data lives in a private GitHub repository
// and is read and written through the GitHub API with a token kept in this browser.
import { CONFIG } from "./config.js";

const TOKEN_KEY = "jobbot.token";
const API = `https://api.github.com/repos/${CONFIG.owner}/${CONFIG.repo}`;
const REPO_URL = `https://github.com/${CONFIG.owner}/${CONFIG.repo}`;
const MAX_UPLOAD = 15 * 1024 * 1024;

const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
  remove(key) { try { localStorage.removeItem(key); } catch { /* private mode */ } },
};

// ---------- small helpers ----------

/** Build a DOM node. Text is always inserted as text, never as HTML. */
function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "class") node.className = value;
    else if (key === "value" || key === "checked" || key === "disabled") node[key] = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false || child === "") continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const safeUrl = (url) => (/^https?:\/\//i.test(url || "") ? url : null);

function ago(iso) {
  if (!iso) return "";
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 90) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400 * 1.5) return `${Math.round(seconds / 3600)} h ago`;
  if (seconds < 86400 * 60) return `${Math.round(seconds / 86400)} days ago`;
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function toast(message, kind = "") {
  const node = h("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, message);
  document.getElementById("toasts").append(node);
  setTimeout(() => node.remove(), kind === "error" ? 9000 : 5000);
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
const textToBase64 = (text) => bytesToBase64(new TextEncoder().encode(text));
const base64ToText = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

// ---------- GitHub storage ----------

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

class Repo {
  constructor(token) { this.token = token; this.branch = CONFIG.branch || ""; }

  async request(path, { method = "GET", body, raw = false } = {}) {
    let response;
    try {
      response = await fetch(API + path, {
        method,
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, "Could not reach GitHub. Check your connection.");
    }
    if (!response.ok) {
      let detail = "";
      try { detail = (await response.json()).message || ""; } catch { /* no body */ }
      throw new ApiError(response.status, detail || `GitHub returned ${response.status}`);
    }
    return response;
  }

  async connect() {
    const info = await (await this.request("")).json();
    if (!this.branch) this.branch = info.default_branch;
    this.canWrite = info.permissions ? Boolean(info.permissions.push) : true;
  }

  ref() { return `?ref=${encodeURIComponent(this.branch)}`; }

  /** Read a JSON file. Returns `fallback` when it does not exist yet. */
  async read(path, fallback = null) {
    try {
      return await (await this.request(`/contents/${path}${this.ref()}`, { raw: true })).json();
    } catch (error) {
      if (error.status === 404 || error instanceof SyntaxError) return fallback;
      throw error;
    }
  }

  /** Read a JSON file together with the version id needed to update it. */
  async readVersioned(path, fallback) {
    try {
      const file = await (await this.request(`/contents/${path}${this.ref()}`)).json();
      return { value: JSON.parse(base64ToText(file.content)), sha: file.sha };
    } catch (error) {
      if (error.status === 404) return { value: fallback, sha: undefined };
      throw error;
    }
  }

  async write(path, value, message, sha) {
    const body = { message, branch: this.branch, content: textToBase64(JSON.stringify(value, null, 2) + "\n"), sha };
    const result = await (await this.request(`/contents/${path}`, { method: "PUT", body })).json();
    return result.content.sha;
  }

  async list(path) {
    try {
      return await (await this.request(`/contents/${path}${this.ref()}`)).json();
    } catch (error) {
      if (error.status === 404) return [];
      throw error;
    }
  }
}

// ---------- state ----------

const S = {
  repo: null,
  view: "matches",
  jobs: [],
  status: {},
  profile: null,
  criteria: null, // as saved
  criteriaSha: undefined,
  draft: null, // being edited
  marks: {}, // job id -> {status, notes, updated_at}
  marksSha: undefined,
  queued: [], // submissions not yet processed: {id, label}
  waitingSince: 0,
  filters: { q: "", status: "inbox", field: "", min: 60, sort: "score", remote: false },
  open: new Set(),
};

const DEFAULT_CRITERIA = {
  fields: [], titles: [], locations: [], remote: "any", salary_floor: 0, exclude_keywords: [], exclude_companies: [],
  min_score: 60, max_age_days: 30, max_ai_scores_per_run: 60, notes: "", companies: [], feeds: [], sources: {},
};

const app = document.getElementById("app");
const dirty = () => S.draft && JSON.stringify(S.draft) !== JSON.stringify(S.criteria);

async function loadAll() {
  const { repo } = S;
  const [jobs, status, profile, criteria, marks, inbox] = await Promise.all([
    repo.read("data/jobs.json", { jobs: [] }),
    repo.read("data/status.json", {}),
    repo.read("data/profile.json", null),
    repo.readVersioned("data/criteria.json", DEFAULT_CRITERIA),
    repo.readVersioned("data/state.json", {}),
    repo.list("data/inbox"),
  ]);
  S.jobs = jobs.jobs || [];
  S.status = status || {};
  S.profile = profile;
  const wasDirty = dirty();
  S.criteria = { ...clone(DEFAULT_CRITERIA), ...criteria.value };
  S.criteriaSha = criteria.sha;
  if (!wasDirty) S.draft = clone(S.criteria);
  S.marks = { ...marks.value };
  for (const [id, value] of Object.entries(pendingMarks)) { if (value) S.marks[id] = value; else delete S.marks[id]; }
  S.marksSha = marks.sha;
  const waiting = new Set(inbox.filter((f) => f.name.endsWith(".json")).map((f) => f.name.replace(/\.json$/, "")));
  S.queued = [...waiting].map((id) => S.queued.find((q) => q.id === id) || { id, label: "Submission" });
}

async function refresh(quiet = false) {
  try {
    await loadAll();
    render();
    if (!quiet) toast("Up to date");
  } catch (error) {
    handleError(error);
  }
}

function handleError(error) {
  if (error.status === 401) {
    store.remove(TOKEN_KEY);
    S.repo = null;
    renderConnect("That token is no longer accepted by GitHub. Paste a new one.");
    return;
  }
  toast(error.message || String(error), "error");
}

// Poll while the bot is working so results appear without a manual refresh.
let pollTimer = null;
function watchForRun() {
  S.waitingSince = Date.now();
  clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (Date.now() - S.waitingSince > 20 * 60 * 1000) { clearInterval(pollTimer); S.waitingSince = 0; render(); return; }
    try {
      const status = await S.repo.read("data/status.json", {});
      if (status.last_run && new Date(status.last_run).getTime() > S.waitingSince - 5000) {
        clearInterval(pollTimer);
        S.waitingSince = 0;
        await loadAll();
        render();
        toast("The bot finished. Results are updated.");
      }
    } catch { /* try again next tick */ }
  }, 25000);
  renderTopbar();
}

// ---------- saving ----------

let marksTimer = null;
let pendingMarks = {};
function setMark(id, patch) {
  const next = { ...(S.marks[id] || {}), ...patch, updated_at: new Date().toISOString() };
  if (!next.status) delete next.status;
  if (!next.notes) delete next.notes;
  if (!next.status && !next.notes) delete S.marks[id]; else S.marks[id] = next;
  pendingMarks[id] = S.marks[id] || null;
  clearTimeout(marksTimer);
  marksTimer = setTimeout(saveMarks, 1200);
}

async function saveMarks() {
  const changes = pendingMarks;
  pendingMarks = {};
  const apply = (base) => {
    const merged = { ...base };
    for (const [id, value] of Object.entries(changes)) { if (value) merged[id] = value; else delete merged[id]; }
    return merged;
  };
  try {
    try {
      S.marksSha = await S.repo.write("data/state.json", apply(S.marks), "Update saved and dismissed jobs", S.marksSha);
    } catch (error) {
      if (error.status !== 409 && error.status !== 422) throw error;
      const latest = await S.repo.readVersioned("data/state.json", {}); // changed elsewhere: merge and retry
      S.marks = apply(latest.value);
      S.marksSha = await S.repo.write("data/state.json", S.marks, "Update saved and dismissed jobs", latest.sha);
    }
  } catch (error) {
    pendingMarks = { ...changes, ...pendingMarks };
    handleError(error);
  }
}
window.addEventListener("beforeunload", (event) => {
  if (Object.keys(pendingMarks).length || dirty()) event.preventDefault();
});

async function saveCriteria() {
  try {
    const value = clone(S.draft);
    S.criteriaSha = await S.repo.write("data/criteria.json", value, "Update search criteria", S.criteriaSha);
    S.criteria = value;
    S.filters.min = value.min_score;
    toast("Saved. The bot is re-running your search; new results appear in a few minutes.");
    watchForRun();
    render();
  } catch (error) {
    if (error.status === 409 || error.status === 422) toast("Your criteria changed elsewhere. Refresh, then try again.", "error");
    else handleError(error);
  }
}

async function submit(item, label) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await S.repo.write(`data/inbox/${id}.json`, { ...item, id, created_at: new Date().toISOString() }, `Submit ${item.type}`);
  S.queued.push({ id, label });
  watchForRun();
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function submitFiles(files, type) {
  let sent = 0;
  for (const file of files) {
    if (file.size > MAX_UPLOAD) { toast(`${file.name} is larger than 15 MB`, "error"); continue; }
    try {
      await submit({ type, filename: file.name, content_b64: await readFile(file) }, file.name);
      sent += 1;
    } catch (error) { handleError(error); }
  }
  if (sent) toast(type === "cv" ? "CV uploaded. Your profile will be ready in a few minutes." : `${sent} file${sent > 1 ? "s" : ""} sent to the bot.`);
  render();
}

// ---------- shared components ----------

function chipEditor(list, placeholder, changed) {
  const root = h("div", { class: "chips" });
  const input = h("input", {
    type: "text", placeholder, "aria-label": placeholder,
    onkeydown: (event) => {
      if (event.key === "Enter" || event.key === ",") { event.preventDefault(); add(true); }
    },
    onblur: () => add(false),
  });
  function add(refocus) {
    const parts = input.value.split(",").map((part) => part.trim()).filter(Boolean);
    if (!parts.length) return;
    for (const part of parts) if (!list.some((v) => v.toLowerCase() === part.toLowerCase())) list.push(part);
    input.value = "";
    changed();
    draw(refocus);
  }
  function draw(refocus) {
    root.replaceChildren(
      ...list.map((value, index) =>
        h("span", { class: "chip" }, value,
          h("button", { class: "x", type: "button", "aria-label": `Remove ${value}`, onclick: () => { list.splice(index, 1); changed(); draw(false); } }, "×"))),
      input,
    );
    if (refocus) input.focus();
  }
  draw(false);
  return root;
}

function segmented(options, current, onPick, label) {
  return h("div", { class: "segmented", role: "group", "aria-label": label },
    options.map(([value, text]) =>
      h("button", { type: "button", "aria-pressed": String(value === current), onclick: () => onPick(value) }, text)));
}

function dropZone(text, hint, accept, multiple, onFiles) {
  const input = h("input", { type: "file", accept, multiple, class: "hidden", onchange: () => { onFiles([...input.files]); input.value = ""; } });
  const zone = h("div", {
    class: "drop", role: "button", tabindex: "0",
    onclick: () => input.click(),
    onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); input.click(); } },
    ondragover: (event) => { event.preventDefault(); zone.classList.add("over"); },
    ondragleave: () => zone.classList.remove("over"),
    ondrop: (event) => { event.preventDefault(); zone.classList.remove("over"); onFiles([...event.dataTransfer.files]); },
  }, h("strong", null, text), hint, input);
  return zone;
}

// ---------- shell ----------

const TABS = [["matches", "Matches"], ["add", "Add a job"], ["interests", "Interests"], ["profile", "Profile"], ["activity", "Activity"]];

function visibleJobs() {
  const f = S.filters;
  const q = f.q.trim().toLowerCase();
  const list = S.jobs.filter((job) => {
    const mark = S.marks[job.id]?.status || "";
    if (f.status === "inbox" ? mark : f.status !== "all" && mark !== f.status) return false;
    const pinned = job.origin === "added" || mark === "saved" || mark === "applied";
    if (!pinned && (job.score || 0) < f.min) return false;
    if (f.field && !(job.fields || []).includes(f.field)) return false;
    if (f.remote && !job.remote) return false;
    if (q && !`${job.title} ${job.company} ${job.location} ${(job.tags || []).join(" ")}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const date = (job) => job.posted_at || job.first_seen || "";
  list.sort(f.sort === "new" ? (a, b) => date(b).localeCompare(date(a)) : (a, b) => (b.score || 0) - (a.score || 0));
  return list;
}

function renderTopbar() {
  const old = document.querySelector(".topbar");
  if (!old) return;
  const status = S.status;
  const busy = S.waitingSince > 0;
  const inboxCount = S.jobs.filter((j) => !S.marks[j.id]?.status && ((j.score || 0) >= S.filters.min || j.origin === "added")).length;
  const bar = h("header", { class: "topbar" },
    h("div", { class: "topbar-inner" },
      h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "✓"), "Job Bot"),
      h("nav", { class: "tabs", "aria-label": "Sections" },
        TABS.map(([id, label]) =>
          h("button", { class: "tab", type: "button", "aria-current": S.view === id ? "page" : null, onclick: () => go(id) },
            label, id === "matches" && inboxCount ? h("span", { class: "count" }, inboxCount) : null))),
      h("span", { class: "spacer" }),
      h("div", { class: "run-status" },
        h("div", null, h("span", { class: `dot ${busy ? "busy" : status.last_run ? "on" : ""}` }),
          busy ? "Bot is working…" : status.last_run ? `Searched ${ago(status.last_full_run || status.last_run)}` : "No search yet"),
        h("div", null, status.ai ? "AI scoring on" : "Keyword scoring")),
      h("button", { class: "btn small", type: "button", title: "Reload results", onclick: () => refresh() }, "Refresh"),
      h("button", { class: "btn small primary", type: "button", disabled: busy, onclick: runNow }, "Search now"),
    ));
  old.replaceWith(bar);
}

async function runNow() {
  try {
    await submit({ type: "run" }, "Search requested");
    toast("Search started. This usually takes two to five minutes.");
    render();
  } catch (error) { handleError(error); }
}

function go(view) {
  S.view = view;
  history.replaceState(null, "", `#${view}`);
  render();
  window.scrollTo(0, 0);
}

function render() {
  const views = { matches: viewMatches, add: viewAdd, interests: viewInterests, profile: viewProfile, activity: viewActivity };
  const parts = [h("header", { class: "topbar" }), h("main", null, setupNotice(), (views[S.view] || viewMatches)()), saveBar()];
  app.replaceChildren(...parts.filter(Boolean));
  renderTopbar();
}

function setupNotice() {
  const status = S.status;
  if (S.view === "activity") return null;
  if (!status.last_run) {
    return h("div", { class: "notice info" }, h("strong", null, "Almost there. "),
      "The bot has not run yet. Open ", h("a", { href: "#activity", onclick: (e) => { e.preventDefault(); go("activity"); } }, "Activity"), " for the setup checklist.");
  }
  if (!status.ai) {
    return h("div", { class: "notice" }, h("strong", null, "AI scoring is off. "),
      "Matches are ranked by keywords only until an Anthropic API key is added. See ",
      h("a", { href: "#activity", onclick: (e) => { e.preventDefault(); go("activity"); } }, "Activity"), ".");
  }
  if (!S.profile) {
    return h("div", { class: "notice" }, h("strong", null, "No CV yet. "),
      "Scores are based on your interests alone. ",
      h("a", { href: "#profile", onclick: (e) => { e.preventDefault(); go("profile"); } }, "Upload your CV"), " for personal matching.");
  }
  return null;
}

function saveBar() {
  if (!dirty()) return null;
  return h("div", { class: "savebar", role: "region", "aria-label": "Unsaved changes" },
    h("span", null, "Unsaved changes to your interests"),
    h("button", { class: "btn small ghost", type: "button", onclick: () => { S.draft = clone(S.criteria); render(); } }, "Discard"),
    h("button", { class: "btn small primary", type: "button", onclick: saveCriteria }, "Save and re-run search"));
}
function touch() {
  const bar = document.querySelector(".savebar");
  const next = saveBar();
  if (bar && next) return; // already showing
  if (bar) bar.remove(); else if (next) app.append(next);
}

// ---------- Matches ----------

function scoreBadge(job) {
  const value = Math.round(job.score || 0);
  const level = value >= 80 ? "strong" : value >= 65 ? "good" : value >= 45 ? "partial" : "low";
  const ring = h("div", { class: `score ${level}`, role: "img", "aria-label": `Match score ${value} out of 100` }, h("span", null, value));
  ring.style.setProperty("--p", String(value));
  return h("div", { class: "job-score" }, ring,
    h("div", { class: "score-kind" }, job.scored_by === "ai" ? "AI match" : "keyword match"));
}

function jobCard(job) {
  const mark = S.marks[job.id] || {};
  const url = safeUrl(job.url);
  const isNew = job.first_seen && Date.now() - new Date(job.first_seen).getTime() < 36 * 3600 * 1000;
  const open = S.open.has(job.id);
  const set = (status) => { setMark(job.id, { status: mark.status === status ? "" : status }); renderList(); renderTopbar(); };
  const action = (status, label, activeLabel) =>
    h("button", { class: `btn small ${mark.status === status ? "on" : ""}`, type: "button", "aria-pressed": String(mark.status === status), onclick: () => set(status) },
      mark.status === status ? activeLabel : label);

  return h("article", { class: `card job ${mark.status === "dismissed" ? "dismissed" : ""}` },
    scoreBadge(job),
    h("div", null,
      h("h3", { class: "job-title" }, url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, job.title) : job.title),
      h("div", { class: "meta" },
        job.company && h("span", { class: "company" }, job.company),
        job.location && h("span", null, job.location),
        job.salary && h("span", null, job.salary),
        job.deadline && h("span", null, `Apply by ${job.deadline}`),
        h("span", null, [job.source, ago(job.posted_at)].filter(Boolean).join(" · "))),
      job.reason && h("p", { class: "reason" }, job.reason),
      job.concerns && h("p", { class: "concern" }, h("b", null, "Watch for: "), job.concerns),
      (open || !job.reason) && job.snippet && h("p", { class: "snippet" }, job.snippet),
      open && h("div", { class: "notes" },
        h("label", { class: "field" }, h("span", null, "Your notes"),
          h("textarea", { placeholder: "Contacts, deadlines, follow-ups…", value: mark.notes || "", onchange: (e) => setMark(job.id, { notes: e.target.value.trim() }) }))),
      h("div", { class: "job-foot" },
        h("div", { class: "tags" },
          isNew && h("span", { class: "tag new" }, "New"),
          job.origin === "added" && h("span", { class: "tag added" }, "Added by you"),
          (job.fields || []).slice(0, 4).map((name) => h("span", { class: "tag" }, name))),
        h("div", { class: "actions" },
          h("button", { class: "btn small ghost", type: "button", "aria-expanded": String(open), onclick: () => { open ? S.open.delete(job.id) : S.open.add(job.id); renderList(); } }, open ? "Less" : "Details"),
          action("saved", "Save", "Saved ★"),
          action("applied", "Mark applied", "Applied ✓"),
          action("dismissed", "Dismiss", "Dismissed"),
          url && h("a", { class: "btn small primary", href: url, target: "_blank", rel: "noopener noreferrer" }, "Open ↗")))));
}

function renderList() {
  const holder = document.getElementById("job-list");
  if (!holder) return;
  const list = visibleJobs();
  const shown = list.slice(0, 150);
  const label = { inbox: "to review", saved: "saved", applied: "applied", dismissed: "dismissed", all: "in total" }[S.filters.status];
  holder.replaceChildren(
    h("p", { class: "result-count" }, `${list.length} ${list.length === 1 ? "job" : "jobs"} ${label}`,
      list.length > shown.length ? ` · showing the top ${shown.length}` : ""),
    shown.length
      ? h("div", { class: "jobs" }, shown.map(jobCard))
      : h("div", { class: "card empty" },
          h("h2", null, S.jobs.length ? "Nothing here with these filters" : "No matches yet"),
          h("p", null, S.jobs.length
            ? "Lower the minimum score, clear the search box, or switch tabs."
            : "Once the bot has run, your ranked matches appear here."),
          !S.jobs.length && h("button", { class: "btn primary", type: "button", onclick: runNow }, "Run the first search")));
}

function viewMatches() {
  const f = S.filters;
  const fields = [...new Set(S.jobs.flatMap((job) => job.fields || []))].sort();
  const update = (patch) => { Object.assign(f, patch); renderList(); };
  const output = h("output", null, f.min);
  const statusBar = () => segmented(
    [["inbox", "To review"], ["saved", "Saved"], ["applied", "Applied"], ["dismissed", "Dismissed"], ["all", "All"]],
    f.status, (value) => { f.status = value; render(); }, "Show");
  return h("div", null,
    h("div", { class: "page-head" },
      h("div", null, h("h1", null, "Your matches"),
        h("p", { class: "muted" }, "Ranked against your interests", S.profile ? " and CV" : "", ". Save the ones worth a closer look; dismiss the rest so the bot learns your taste."))),
    h("div", { class: "toolbar" },
      h("div", { class: "toolbar-row" }, statusBar(),
        h("span", { class: "spacer" }),
        h("select", { "aria-label": "Sort by", onchange: (e) => update({ sort: e.target.value }) },
          h("option", { value: "score", selected: f.sort === "score" }, "Best match first"),
          h("option", { value: "new", selected: f.sort === "new" }, "Newest first"))),
      h("div", { class: "toolbar-row" },
        h("input", { type: "search", placeholder: "Search title, company or location", value: f.q, "aria-label": "Search matches", oninput: (e) => update({ q: e.target.value }) }),
        h("label", { class: "range" }, "Min score",
          h("input", { type: "range", min: "0", max: "95", step: "5", value: f.min, oninput: (e) => { output.textContent = e.target.value; update({ min: Number(e.target.value) }); renderTopbar(); } }), output),
        h("label", { class: "toggle small" }, h("input", { type: "checkbox", checked: f.remote, onchange: (e) => update({ remote: e.target.checked }) }), "Remote only")),
      fields.length > 0 && h("div", { class: "chips" },
        h("button", { class: "chip", type: "button", "aria-pressed": String(!f.field), onclick: () => { f.field = ""; render(); } }, "All fields"),
        fields.map((name) => h("button", { class: "chip", type: "button", "aria-pressed": String(f.field === name), onclick: () => { f.field = f.field === name ? "" : name; render(); } }, name)))),
    h("div", { id: "job-list" }),
    (queueMicrotask(renderList), null));
}

// ---------- Add a job ----------

function viewAdd() {
  const links = h("textarea", { placeholder: "https://example.org/careers/research-associate\nhttps://…", "aria-label": "Job links, one per line" });
  const pasted = h("textarea", { placeholder: "Paste the posting text or the page's HTML source here", "aria-label": "Posting text or HTML" });
  const sendLinks = async (button) => {
    const urls = [...new Set(links.value.split(/\s+/).map((u) => u.trim()).filter(Boolean))];
    const bad = urls.filter((u) => !safeUrl(u));
    if (!urls.length) return toast("Paste at least one link first.", "error");
    if (bad.length) return toast(`This does not look like a link: ${bad[0].slice(0, 60)}`, "error");
    button.disabled = true;
    try {
      for (const url of urls) await submit({ type: "url", url }, url);
      toast(`${urls.length} link${urls.length > 1 ? "s" : ""} sent to the bot.`);
      render();
    } catch (error) { button.disabled = false; handleError(error); }
  };
  const sendText = async (button) => {
    const text = pasted.value.trim();
    if (text.length < 80) return toast("Paste the full posting first.", "error");
    button.disabled = true;
    try {
      await submit({ type: "text", text }, text.replace(/<[^>]*>/g, " ").trim().slice(0, 60) + "…");
      toast("Posting sent to the bot.");
      render();
    } catch (error) { button.disabled = false; handleError(error); }
  };
  const recent = S.status.inbox || [];
  return h("div", null,
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Add a job"),
      h("p", { class: "muted" }, "Found something elsewhere? Send it here. The bot reads the posting, scores it against your profile, and treats it as a signal of what you like."))),
    h("div", { class: "grid-2" },
      h("section", { class: "card panel stack" },
        h("h2", null, "Paste links"),
        h("p", { class: "hint" }, "One per line, from any site. Some sites (LinkedIn, Indeed) block automated readers; for those, upload a file instead."),
        links,
        h("div", null, h("button", { class: "btn primary", type: "button", onclick: (e) => sendLinks(e.currentTarget) }, "Send links"))),
      h("section", { class: "card panel stack" },
        h("h2", null, "Upload postings"),
        h("p", { class: "hint" }, "Save the posting from your browser (Print → Save as PDF, or Save Page As) and drop it here."),
        dropZone("Drop PDF or HTML files", "or click to choose. Word and text files work too.", ".pdf,.html,.htm,.docx,.txt", true, (files) => submitFiles(files, "file")))),
    h("section", { class: "card panel stack" },
      h("h2", null, "Paste the posting"),
      pasted,
      h("div", null, h("button", { class: "btn", type: "button", onclick: (e) => sendText(e.currentTarget) }, "Send posting"))),
    h("section", { class: "card panel" },
      h("h2", null, "Recent submissions"),
      !S.queued.length && !recent.length && h("p", { class: "hint" }, "Nothing submitted yet."),
      h("ul", { class: "log" },
        S.queued.map((item) => h("li", null, h("span", { class: "wait", "aria-label": "Waiting" }, "…"),
          h("div", null, h("p", { class: "label" }, item.label), h("p", { class: "hint" }, "Waiting for the bot. This takes a few minutes.")), h("span", { class: "when" }, "queued"))),
        recent.filter((entry) => entry.type !== "cv").slice(0, 15).map((entry) =>
          h("li", null, h("span", { class: entry.ok ? "ok" : "fail", "aria-label": entry.ok ? "Added" : "Failed" }, entry.ok ? "✓" : "✕"),
            h("div", null, h("p", { class: "label" }, entry.label), h("p", { class: "hint" }, entry.message)),
            h("span", { class: "when" }, ago(entry.at)))))));
}

// ---------- Interests ----------

function parseBoard(url) {
  const patterns = [
    ["greenhouse", /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([\w-]+)/],
    ["lever", /jobs\.(?:eu\.)?lever\.co\/([\w-]+)/],
    ["ashby", /jobs\.ashbyhq\.com\/([\w.%-]+)/],
  ];
  for (const [ats, pattern] of patterns) {
    const match = pattern.exec(url);
    if (match) return { ats, token: match[1] };
  }
  // Eightfold career sites sit on the employer's own address.
  try {
    const link = new URL(url);
    const known = { "explore.jobs.netflix.net": "netflix.com" };
    const domain = known[link.hostname] || (link.hostname.endsWith(".eightfold.ai") ? link.searchParams.get("domain") : "");
    if (domain) return { ats: "eightfold", token: `${link.hostname}|${domain}`, name: domain.split(".")[0].replace(/^./, (c) => c.toUpperCase()) };
  } catch { /* not a link */ }
  return null;
}

const SOURCE_LABELS = {
  remotive: "Remotive (remote roles)", remoteok: "Remote OK (remote roles)", jobicy: "Jobicy (remote roles)",
  himalayas: "Himalayas (remote roles)", arbeitnow: "Arbeitnow (Europe)", adzuna: "Adzuna (all sectors, needs free key)",
  usajobs: "USAJOBS (US federal, needs free key)",
};

function viewInterests() {
  const d = S.draft;
  const number = (key, label, hint, attrs = {}) =>
    h("label", { class: "field" }, h("span", null, label),
      h("input", { type: "number", min: "0", value: d[key] ?? 0, ...attrs, oninput: (e) => { d[key] = Number(e.target.value) || 0; touch(); } }),
      hint && h("p", { class: "hint" }, hint));
  const newField = h("input", { type: "text", placeholder: "Add a field, e.g. Program evaluation", "aria-label": "New field of interest" });
  const addField = () => {
    const name = newField.value.trim();
    if (!name) return;
    if (!d.fields.some((f) => f.name.toLowerCase() === name.toLowerCase())) d.fields.push({ name, keywords: [] });
    render();
  };
  const boardUrl = h("input", { type: "url", placeholder: "https://boards.greenhouse.io/company", "aria-label": "Careers page link" });
  const addBoard = () => {
    const found = parseBoard(boardUrl.value);
    if (!found) return toast("That careers site is not one the bot can read yet. Greenhouse, Lever, Ashby and Eightfold links work; for others, ask for it to be added or submit postings on the Add a job page.", "error");
    if (!d.companies.some((c) => c.ats === found.ats && c.token === found.token)) d.companies.push({ name: found.token, ...found });
    render();
  };
  const feedName = h("input", { type: "text", placeholder: "Name", "aria-label": "Feed name" });
  const feedUrl = h("input", { type: "url", placeholder: "https://…/jobs.rss", "aria-label": "Feed address" });
  const addFeed = () => {
    if (!safeUrl(feedUrl.value.trim())) return toast("Enter the feed's web address.", "error");
    d.feeds.push({ name: feedName.value.trim(), url: feedUrl.value.trim() });
    render();
  };

  return h("div", null,
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Your interests"),
      h("p", { class: "muted" }, "What the bot searches for and how it judges a match. Saving re-runs the search."))),
    h("section", { class: "card panel" },
      h("div", { class: "section-title" }, h("h2", null, "Fields of interest")),
      h("p", { class: "hint" }, "Each field has keywords used to find candidate postings. Leave a new field's keywords empty and the bot will suggest some when AI scoring is on."),
      h("div", { class: "stack" },
        d.fields.map((field, index) => h("div", { class: "field-card" },
          h("div", { class: "field-head" }, h("h3", null, field.name),
            h("button", { class: "btn small ghost", type: "button", onclick: () => { d.fields.splice(index, 1); render(); } }, "Remove")),
          chipEditor(field.keywords, "Add keyword", touch))),
        h("div", { class: "row" }, newField, h("button", { class: "btn", type: "button", onclick: addField }, "Add field")))),
    h("div", { class: "grid-2" },
      h("section", { class: "card panel stack" },
        h("h2", null, "Roles"),
        h("div", null, h("span", { class: "label" }, "Target job titles"), chipEditor(d.titles, "e.g. Research Associate", touch),
          h("p", { class: "hint" }, "Titles count double when ranking.")),
        h("div", null, h("span", { class: "label" }, "Skip titles containing"), chipEditor(d.exclude_keywords, "e.g. intern, sales", touch)),
        h("div", null, h("span", { class: "label" }, "Skip these employers"), chipEditor(d.exclude_companies, "Company name", touch))),
      h("section", { class: "card panel stack" },
        h("h2", null, "Where and how much"),
        h("div", null, h("span", { class: "label" }, "Locations"), chipEditor(d.locations, "e.g. Atlanta, GA", touch),
          h("p", { class: "hint" }, "Leave empty for anywhere. On-site roles elsewhere are filtered out.")),
        h("div", null, h("span", { class: "label" }, "Remote work"),
          segmented([["any", "Any"], ["remote_only", "Remote only"], ["onsite_only", "On-site or hybrid"]], d.remote, (value) => { d.remote = value; render(); }, "Remote work")),
        number("salary_floor", "Minimum salary (per year)", "Postings that state a lower top salary are skipped. 0 means no minimum.", { step: "5000" }))),
    h("section", { class: "card panel stack" },
      h("h2", null, "Anything else the AI should know"),
      h("textarea", { placeholder: "e.g. I prefer mission-driven organisations, I am open to contract work, I do not want roles that are mostly sales.", value: d.notes || "", oninput: (e) => { d.notes = e.target.value; touch(); } })),
    h("div", { class: "grid-2" },
      h("section", { class: "card panel stack" },
        h("h2", null, "Employers to watch"),
        h("p", { class: "hint" }, "Every open role at these organisations is checked each day."),
        h("div", null, d.companies.map((company, index) => h("div", { class: "list-row" },
          h("span", null, h("span", { class: "name" }, company.name), h("span", { class: "hint" }, `  ${company.ats}`)),
          h("button", { class: "btn small ghost", type: "button", "aria-label": `Remove ${company.name}`, onclick: () => { d.companies.splice(index, 1); render(); } }, "Remove")))),
        h("div", { class: "row" }, boardUrl, h("button", { class: "btn", type: "button", onclick: addBoard }, "Add employer")),
        h("p", { class: "hint" }, "Paste the organisation's careers link. Greenhouse, Lever, Ashby and Eightfold (e.g. Netflix) pages are supported.")),
      h("section", { class: "card panel stack" },
        h("h2", null, "Job boards"),
        h("div", null, Object.entries(SOURCE_LABELS).map(([key, label]) => h("div", { class: "list-row" },
          h("label", { class: "toggle" },
            h("input", { type: "checkbox", checked: d.sources[key] ?? key !== "arbeitnow", onchange: (e) => { d.sources[key] = e.target.checked; touch(); } }), label)))),
        h("h3", null, "RSS feeds"),
        h("p", { class: "hint" }, "Many niche and academic job boards publish a feed. Add its address here."),
        h("div", null, d.feeds.map((feed, index) => h("div", { class: "list-row" },
          h("span", { class: "name" }, feed.name || feed.url),
          h("button", { class: "btn small ghost", type: "button", onclick: () => { d.feeds.splice(index, 1); render(); } }, "Remove")))),
        h("div", { class: "row" }, feedName, feedUrl, h("button", { class: "btn", type: "button", onclick: addFeed }, "Add feed")))),
    h("section", { class: "card panel" },
      h("h2", null, "Fine tuning"),
      h("div", { class: "grid-3" },
        number("min_score", "Hide matches below", "The default minimum score on the Matches page.", { max: "100", step: "5" }),
        number("max_age_days", "Ignore postings older than (days)", ""),
        number("max_ai_scores_per_run", "AI-scored postings per search", "Caps what each search can cost. The rest keep a keyword score."))));
}

// ---------- Profile ----------

function viewProfile() {
  const p = S.profile;
  const d = S.draft;
  const group = (title, values) => values?.length ? h("div", null, h("span", { class: "label" }, title),
    h("div", { class: "chips" }, values.map((value) => h("span", { class: "chip" }, value)))) : null;
  const upload = dropZone(p ? "Replace your CV" : "Upload your CV", "PDF, Word or text. Drop it here or click to choose.", ".pdf,.docx,.txt", false, (files) => submitFiles(files.slice(0, 1), "cv"));
  const cvLog = (S.status.inbox || []).find((entry) => entry.type === "cv");
  return h("div", null,
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Your profile"),
      h("p", { class: "muted" }, "The bot reads your CV once and keeps this summary. Every posting is scored against it."))),
    cvLog && !cvLog.ok && h("div", { class: "notice error" }, h("strong", null, "The last CV upload failed: "), cvLog.message),
    !p && h("div", { class: "card empty" }, h("h2", null, "No CV on file"),
      h("p", null, S.status.ai ? "Upload it below and your profile will appear here in a few minutes." : "Add the Anthropic API key first (see Activity), then upload your CV here.")),
    p && h("section", { class: "card panel stack" },
      h("h2", null, p.headline || "Profile"),
      h("p", null, p.summary),
      h("dl", { class: "kv" },
        p.seniority && [h("dt", null, "Level"), h("dd", null, p.seniority)],
        p.years_experience ? [h("dt", null, "Experience"), h("dd", null, `${p.years_experience} years`)] : null,
        p.source_file && [h("dt", null, "From"), h("dd", null, `${p.source_file} · read ${ago(p.updated_at)}`)]),
      group("Skills", p.skills), group("Methods", p.methods), group("Domains", p.domains),
      group("Titles held", p.titles_held), group("Education", p.education)),
    p?.suggested_titles?.length > 0 && h("section", { class: "card panel stack" },
      h("h2", null, "Suggested titles to search"),
      h("p", { class: "hint" }, "Based on your CV. Click to add one to your target titles, then save."),
      h("div", { class: "chips" }, p.suggested_titles.map((title) => {
        const has = d.titles.some((t) => t.toLowerCase() === title.toLowerCase());
        return h("button", { class: "chip", type: "button", "aria-pressed": String(has), onclick: () => { if (has) d.titles = d.titles.filter((t) => t.toLowerCase() !== title.toLowerCase()); else d.titles.push(title); render(); } }, has ? `✓ ${title}` : `+ ${title}`);
      }))),
    h("section", { class: "card panel stack" },
      h("h2", null, p ? "Update your CV" : "Upload your CV"),
      upload,
      h("p", { class: "hint" }, "The file goes to your private repository, is read once, and is then removed from it. Contact details are left out of the profile. A copy remains in the repository's history.")));
}

// ---------- Activity ----------

function viewActivity() {
  const status = S.status;
  const sources = Object.entries(status.sources || {}).sort(([a], [b]) => a.localeCompare(b));
  const skipped = (name) => (status.sources?.[name]?.error || "").startsWith("skipped");
  const secrets = h("a", { href: `${REPO_URL}/settings/secrets/actions`, target: "_blank", rel: "noopener noreferrer" }, "repository secrets");
  const step = (done, title, detail) => h("li", null, h("span", { class: done ? "ok" : "wait", "aria-label": done ? "Done" : "To do" }, done ? "✓" : "○"),
    h("div", null, h("strong", null, title), detail && h("p", { class: "hint" }, detail)));
  const counts = status.counts || {};
  const adzunaOn = Boolean(status.sources?.adzuna) && !skipped("adzuna");
  const usajobsOn = Boolean(status.sources?.usajobs) && !skipped("usajobs");
  return h("div", null,
    h("div", { class: "page-head" }, h("div", null, h("h1", null, "Activity"),
      h("p", { class: "muted" }, "What the bot did on its last run, and what is left to set up."))),
    h("section", { class: "card panel" },
      h("h2", null, "Setup"),
      h("ul", { class: "checklist" },
        step(true, "Dashboard connected", `Reading ${CONFIG.owner}/${CONFIG.repo} on branch ${S.repo.branch}.`),
        step(Boolean(status.last_run), "First search", status.last_run ? `Last run ${ago(status.last_run)}. A search runs automatically every day.` : "Press “Search now”. If nothing happens within ten minutes, check that GitHub Actions is enabled for the repository."),
        step(Boolean(status.ai), "AI scoring", status.ai ? `On, using ${status.model}.` : ["Add your Anthropic API key as a secret named ANTHROPIC_API_KEY in the ", secrets, "."]),
        step(Boolean(S.profile), "CV", S.profile ? "Profile on file." : "Upload it on the Profile page once AI scoring is on."),
        step(adzunaOn, "Adzuna (optional, recommended)", !adzunaOn ? ["Adds on-site, nonprofit and higher-education roles. Get a free key at developer.adzuna.com and add ADZUNA_APP_ID and ADZUNA_APP_KEY to the ", secrets.cloneNode(true), "."] : ""),
        step(usajobsOn, "USAJOBS (optional)", !usajobsOn ? "US federal roles. Request a free key at developer.usajobs.gov and add USAJOBS_API_KEY and USAJOBS_EMAIL as secrets." : ""))),
    status.errors?.length > 0 && h("div", { class: "notice error" }, h("strong", null, "Problems on the last run"),
      h("ul", null, status.errors.map((message) => h("li", null, message)))),
    status.last_run && h("section", { class: "card panel" },
      h("h2", null, "Last search"),
      h("dl", { class: "kv" },
        h("dt", null, "Postings fetched"), h("dd", null, counts.fetched ?? "–"),
        h("dt", null, "Passed your filters"), h("dd", null, counts.passed_filters ?? "–"),
        h("dt", null, "Scored by AI"), h("dd", null, counts.ai_scored ?? 0),
        h("dt", null, "Matches kept"), h("dd", null, counts.total ?? S.jobs.length))),
    sources.length > 0 && h("section", { class: "card panel" },
      h("h2", null, "Sources"),
      h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, h("th", null, "Source"), h("th", { class: "num" }, "Postings"), h("th", null, "Status"))),
        h("tbody", null, sources.map(([name, info]) => h("tr", null,
          h("td", null, name), h("td", { class: "num" }, info.fetched ?? 0),
          h("td", { class: info.error ? (info.error.startsWith("skipped") ? "muted" : "fail") : "ok" }, info.error || "OK"))))))),
    h("section", { class: "card panel stack" },
      h("h2", null, "This device"),
      h("p", { class: "hint" }, "Your GitHub token is stored only in this browser."),
      h("div", null, h("button", { class: "btn", type: "button", onclick: () => { if (confirm("Disconnect this browser from your job data?")) { store.remove(TOKEN_KEY); location.reload(); } } }, "Disconnect"))));
}

// ---------- Connect ----------

function renderConnect(message) {
  const input = h("input", { type: "password", placeholder: "github_pat_…", autocomplete: "off", "aria-label": "GitHub access token" });
  const error = h("p", { class: "notice error hidden", role: "alert" });
  const tokenUrl = "https://github.com/settings/personal-access-tokens/new";
  const connect = async (button) => {
    const token = input.value.trim();
    if (!token) return;
    button.disabled = true;
    error.classList.add("hidden");
    try {
      const repo = new Repo(token);
      await repo.connect();
      store.set(TOKEN_KEY, token);
      await start(repo);
    } catch (problem) {
      button.disabled = false;
      error.textContent = problem.status === 401 ? "GitHub did not accept that token."
        : problem.status === 404 ? `That token cannot see ${CONFIG.owner}/${CONFIG.repo}. Check the repository access you chose.`
        : problem.message;
      error.classList.remove("hidden");
    }
  };
  app.replaceChildren(h("div", { class: "connect" },
    h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "✓"), "Job Bot"),
    h("div", { class: "card stack" },
      h("h1", null, "Connect your job data"),
      h("p", { class: "muted" }, "Your matches, interests and CV profile live in your private GitHub repository. This page reads them with an access token that never leaves this browser."),
      message && h("p", { class: "notice" }, message),
      h("ol", null,
        h("li", null, h("a", { href: tokenUrl, target: "_blank", rel: "noopener noreferrer" }, "Create a fine-grained token"), " on GitHub."),
        h("li", null, "Repository access: ", h("strong", null, "Only select repositories"), " → ", h("code", null, `${CONFIG.owner}/${CONFIG.repo}`), "."),
        h("li", null, "Permissions: ", h("strong", null, "Contents"), " → ", h("strong", null, "Read and write"), ". Nothing else."),
        h("li", null, "Paste it below.")),
      error,
      h("form", { onsubmit: (e) => { e.preventDefault(); connect(e.submitter || e.target.querySelector("button")); } },
        h("div", { class: "stack" }, input, h("button", { class: "btn primary", type: "submit" }, "Connect"))))));
}

// ---------- start ----------

async function start(repo) {
  S.repo = repo;
  app.replaceChildren(h("p", { class: "boot" }, "Loading your matches…"));
  await loadAll();
  S.filters.min = S.criteria.min_score ?? 60;
  const view = location.hash.slice(1);
  if (TABS.some(([id]) => id === view)) S.view = view;
  if (S.queued.length) watchForRun();
  render();
}

(async () => {
  const token = store.get(TOKEN_KEY);
  if (!token) return renderConnect();
  try {
    const repo = new Repo(token);
    await repo.connect();
    await start(repo);
  } catch (error) {
    if (error.status === 401 || error.status === 404) { store.remove(TOKEN_KEY); renderConnect("Your saved token no longer works. Paste a new one."); }
    else { app.replaceChildren(h("div", { class: "connect" }, h("div", { class: "card stack" }, h("h1", null, "Could not load"), h("p", null, error.message), h("button", { class: "btn primary", type: "button", onclick: () => location.reload() }, "Try again")))); }
  }
})();
