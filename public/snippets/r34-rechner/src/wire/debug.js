/* ============================================================
   Diagnose — Verdrahtung
   ============================================================ */
import { el, von } from "../dom.js";
import { setEnabled, setAll } from "../debug.js";
import { renderDebugPanel } from "../view/debug.js";

function wireDebug() {
  const box = el("debugCats");
  if (box) {
    box.addEventListener("change", (e) => {
      const node = von(e);
      if (!node.classList.contains("dbgcat")) return;
      setEnabled(node.dataset.cat, node.checked);
      renderDebugPanel();
    });
  }

  const onBtn = el("debugAllOn");
  if (onBtn) onBtn.addEventListener("click", () => { setAll(true); renderDebugPanel(); });

  const offBtn = el("debugAllOff");
  if (offBtn) offBtn.addEventListener("click", () => { setAll(false); renderDebugPanel(); });
}

export { wireDebug };
