/* ============================================================
   Diagnose — Anzeige der Kategorien
   ============================================================ */
import { el } from "../dom.js";
import { esc } from "../format.js";
import { CATEGORIES, isEnabled, enabledCount } from "../debug.js";

function renderDebugPanel() {
  const count = enabledCount();
  const sum = el("debugSum");
  if (sum) {
    sum.textContent = count === 0 ? "aus" : `${count} von ${CATEGORIES.length} an`;
    sum.classList.toggle("warn", count > 0);
  }

  const box = el("debugCats");
  if (!box) return;
  box.innerHTML = CATEGORIES.map(
    (c) =>
      `<label class="dbgrow${c.heavy ? " dbgheavy" : ""}">` +
      `<input type="checkbox" class="dbgcat" data-cat="${c.id}" ${isEnabled(c.id) ? "checked" : ""}>` +
      `<span class="dbgbody"><span class="dbgname">${esc(c.label)}${
        c.heavy ? ' <span class="warn">⚠ nicht in „alle an" — kann den Browser stark verlangsamen</span>' : ""
      }</span>` +
      `<span class="dbgnote">${esc(c.note)}</span></span>` +
      `</label>`,
  ).join("");
}

export { renderDebugPanel };
