// Shows changes.json (tools/changes.ts) as a list. Only textContent, never HTML from the data.
"use strict";

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LABEL = { added: "Added", removed: "Removed", version: "New version" };

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function when(iso) {
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function item(ev, inCatalog) {
  const li = el("li", `change ${ev.kind}`);
  if (inCatalog && ID.test(ev.id)) {
    const img = el("img", "icon");
    img.src = `icons/${ev.id}-128.avif`;
    img.alt = "";
    img.width = 40;
    img.height = 40;
    img.loading = "lazy";
    img.addEventListener("error", () => img.replaceWith(el("span", "icon none")));
    li.append(img);
  } else {
    li.append(el("span", "icon none"));
  }
  const body = el("div", "body");
  const title = el("div", "title");
  if (inCatalog && ID.test(ev.id)) {
    const a = el("a", "name", ev.name);
    a.href = `https://github.com/openapprepo/oar-catalog/blob/main/recipes/${ev.id}.yaml`;
    title.append(a);
  } else {
    title.append(el("span", "name", ev.name));
  }
  title.append(el("span", `kind ${ev.kind}`, LABEL[ev.kind] ?? ev.kind));
  body.append(title);
  let detail = "";
  if (ev.kind === "version") detail = `${ev.previous} → ${ev.version}`;
  else if (ev.kind === "added" && ev.version) detail = `version ${ev.version}`;
  const meta = el("div", "meta");
  if (detail) meta.append(el("span", "detail", detail));
  const time = el("time", "", when(ev.at));
  time.dateTime = ev.at;
  meta.append(time);
  body.append(meta);
  li.append(body);
  return li;
}

async function load() {
  const status = document.getElementById("status");
  const list = document.getElementById("changes");
  try {
    const res = await fetch("changes.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const events = Array.isArray(data.events) ? data.events : [];
    const state = data.state && typeof data.state === "object" ? data.state : {};
    const apps = Object.keys(state).length;
    status.textContent = events.length
      ? `${apps} apps in the catalog. Changes since ${when(data.tracking_since)}, newest first.`
      : `${apps} apps in the catalog. No changes yet since tracking started on ${when(data.tracking_since)}.`;
    for (const ev of events) list.append(item(ev, Object.hasOwn(state, ev.id)));
  } catch (e) {
    status.textContent = `The list of changes could not be loaded (${e.message}).`;
  }
}

// The last successful run of the publish workflow on main, which reads the versions (tools/versions.ts). Asked of the
// GitHub API by the browser, because Pages is only deployed when versions.json changes: a time written into the page
// would go stale. Pull-request runs do not count: they check, but publish nothing. Not filtered with status=success:
// GitHub leaves recent runs out of that filter for a while, so the newest runs are asked for and checked here.
const RUNS = "https://api.github.com/repos/openapprepo/oar-catalog/actions/workflows/publish.yml/runs?branch=main&exclude_pull_requests=true&per_page=30";
const EVENT = { schedule: "scheduled", push: "after a merge", workflow_dispatch: "started by hand" };

async function lastRun() {
  const p = document.getElementById("lastrun");
  try {
    const res = await fetch(RUNS, { headers: { Accept: "application/vnd.github+json" }, referrerPolicy: "no-referrer" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    const run = runs.find((r) => Object.hasOwn(EVENT, r.event) && Number.isSafeInteger(r.id) && r.conclusion === "success");
    if (!run) {
      p.textContent = "No successful version check found yet.";
      return;
    }
    const at = run.updated_at || run.run_started_at;
    const a = el("a", "", when(at));
    a.href = `https://github.com/openapprepo/oar-catalog/actions/runs/${run.id}`;
    const n = Number.isSafeInteger(run.run_number) ? `run ${run.run_number}, ` : "";
    p.replaceChildren("Last successful version check: ", a, ` (${n}${EVENT[run.event]}). It runs every 6 hours.`);
  } catch (e) {
    const a = el("a", "", "see the runs");
    a.href = "https://github.com/openapprepo/oar-catalog/actions/workflows/publish.yml?query=branch%3Amain+is%3Asuccess";
    p.replaceChildren(`The last version check could not be loaded (${e.message}); `, a, ".");
  }
}

load();
lastRun();
