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

load();
