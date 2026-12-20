// Copy buttons on an app page (tools/site.ts). The page works without this script; it only shows the buttons.
"use strict";

for (const b of document.querySelectorAll("button.copy[data-copy]")) {
  if (!navigator.clipboard) break;
  b.hidden = false;
  b.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = "Copied";
    } catch {
      b.textContent = "Could not copy";
    }
    setTimeout(() => { b.textContent = "Copy"; }, 1500);
  });
}

// "Find a version" above the history of an app: shows only the versions that start with what is typed, and keeps the
// MDM lines, so a version found on a Mac can be placed among them.
(function () {
  const box = document.querySelector(".vfind");
  const q = document.getElementById("vq");
  if (!box || !q) return;
  const rows = Array.from(document.querySelectorAll("tr.hv"));
  const count = document.getElementById("vcount");
  box.hidden = false;
  q.addEventListener("input", () => {
    const v = q.value.trim().toLowerCase();
    let n = 0;
    for (const tr of rows) {
      const ok = !v || tr.dataset.v.startsWith(v);
      tr.hidden = !ok;
      if (ok) n++;
    }
    count.textContent = v ? (n ? ` ${n} found` : " Not in the history: it may be older than a year, or never published by the vendor.") : "";
  });
})();
