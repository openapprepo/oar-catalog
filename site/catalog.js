// Search, filters and sort for the list of apps on index.html (tools/site.ts). The list itself is in the page and works
// without this script; this only hides and orders its rows. Reads ?q=, ?c= and ?f= so a link can open a search.
"use strict";

(function () {
  const form = document.querySelector("form.controls");
  const list = document.getElementById("apps");
  if (!form || !list) return;
  const q = document.getElementById("q");
  const count = document.getElementById("count");
  const none = document.getElementById("none");
  const sort = document.getElementById("sort");
  const rows = Array.from(list.children);
  const byName = rows.slice();
  const cats = Array.from(form.querySelectorAll("[data-cat]"));
  const flagButtons = Array.from(form.querySelectorAll("[data-flag]"));
  const params = new URLSearchParams(location.search);
  let cat = params.get("c") || "";
  let flag = params.get("f") || "";
  q.value = params.get("q") || "";
  form.hidden = false;

  function press(buttons, attr, value) {
    for (const b of buttons) b.setAttribute("aria-pressed", String(b.getAttribute(attr) === value));
  }

  function apply() {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const li of rows) {
      const hay = li.dataset.s || "";
      const ok = (!cat || li.dataset.c === cat)
        && (!flag || (li.dataset.f || "").split(" ").includes(flag))
        && words.every((w) => hay.includes(w));
      li.hidden = !ok;
      if (ok) shown++;
    }
    count.textContent = shown === rows.length ? `${rows.length} apps` : `${shown} of ${rows.length} apps`;
    none.hidden = shown > 0;
    press(cats, "data-cat", cat);
    press(flagButtons, "data-flag", flag);
    const p = new URLSearchParams();
    if (q.value.trim()) p.set("q", q.value.trim());
    if (cat) p.set("c", cat);
    if (flag) p.set("f", flag);
    const s = p.toString();
    history.replaceState(null, "", s ? `?${s}` : location.pathname);
  }

  function order() {
    const sorted = sort.value === "new"
      ? byName.slice().sort((a, b) => (b.dataset.t || "").localeCompare(a.dataset.t || ""))
      : byName;
    list.append(...sorted);
  }

  form.addEventListener("submit", (e) => e.preventDefault());
  q.addEventListener("input", apply);
  sort.addEventListener("change", order);
  for (const b of cats) b.addEventListener("click", () => { cat = cat === b.dataset.cat ? "" : b.dataset.cat; apply(); });
  for (const b of flagButtons) b.addEventListener("click", () => { flag = flag === b.dataset.flag ? "" : b.dataset.flag; apply(); });
  apply();
})();
