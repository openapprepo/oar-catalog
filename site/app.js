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
