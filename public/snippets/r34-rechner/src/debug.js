/* ============================================================
   Diagnose — konfigurierbares Rechenprotokoll

   Standardmäßig aus, nichts wird geloggt, bis der Nutzer es einschaltet — pro
   Kategorie, unter „Diagnose" ganz unten oder per window.r34debug() in der
   Konsole. Getrennt vom eigentlichen Plan gespeichert (nicht in snapshot.js):
   welche Kategorien laufen, gehört nicht zum Finanzplan und soll nicht in
   einem geteilten Textcode oder Backup landen.

   Zwei Größenordnungen von Aufrufen, deshalb zwei Arten von Kategorien:
   einmal je Render (billig, immer vollständig loggbar) gegen einmal je
   simulierten Monat oder je Simulationslauf (bis zu 480 bzw. 400 Aufrufe für
   eine einzige Vorschau) — Letztere sind eigens markiert.
   ============================================================ */
import { store } from "./store.js";

const DEBUG_KEY = "r34planer:debug";

/** @typedef {{id:string, label:string, note:string, heavy?:boolean}} DebugCategory */

/** @type {DebugCategory[]} */
const CATEGORIES = [
  { id: "pricing", label: "Preisermittlung", note: "priceFromLedger, apprFromLedger, bodyPrice, importCost — einmal je Neuzeichnung" },
  { id: "costs", label: "Monatskosten (viele Zeilen)", note: "r34InsAt/r34TaxAt/r34RunAt/dailyRunAt, premiumFromLedger, r34PremiumBase/dailyPremiumBase — einmal je simulierten Monat", heavy: true },
  { id: "simulate", label: "Simulationsläufe (viele Zeilen)", note: "ein Eintrag je simulate()-Aufruf, bis zu ~400 bei einer Vorschau", heavy: true },
  { id: "spread", label: "Korridor", note: "sensitivity() je Regler" },
  { id: "forecast", label: "Vorschau", note: "forecast()/narrowingBy() Zusammenfassung" },
  { id: "sources", label: "Live-Quellen", note: "EZB/Frankfurter-Abrufe" },
  { id: "carscope", label: "carscope", note: "Anfrage, Antwort, übernommener Wert" },
];
/* Keine eigene "Währung"-Kategorie: currency.js hat mit Absicht keine
   Abhängigkeiten (siehe dessen Kopfkommentar), damit catalog.js und
   pricing.js es beide importieren können, ohne einen Zyklus zu bilden — ein
   Import von debug.js hier würde genau diesen Zyklus über
   store.js → snapshot.js → catalog.js → currency.js schließen. Umgerechnete
   Beträge stehen stattdessen im Ergebnis der aufrufenden Funktionen
   (importCost, ledgerPoints) unter "pricing". */

const KNOWN_IDS = new Set(CATEGORIES.map((c) => c.id));
const enabled = new Set();

const isEnabled = (cat) => enabled.has(cat);

/** Wie viele Kategorien gerade mitschreiben — für die Kurzanzeige in der Kopfzeile. */
const enabledCount = () => enabled.size;

async function persist() {
  await store.set(DEBUG_KEY, JSON.stringify([...enabled]));
}

/** Beim Start einmal aufrufen, bevor die Kästchen gezeichnet werden. */
async function loadDebugPrefs() {
  const raw = await store.get(DEBUG_KEY);
  if (!raw) return;
  try {
    const ids = JSON.parse(raw);
    if (Array.isArray(ids)) ids.filter((id) => KNOWN_IDS.has(id)).forEach((id) => enabled.add(id));
  } catch {
    /* verworfene Fassung — läuft einfach mit allem aus weiter */
  }
}

/** @param {string} cat @param {boolean} on */
function setEnabled(cat, on) {
  if (!KNOWN_IDS.has(cat)) return;
  if (on) enabled.add(cat);
  else enabled.delete(cat);
  void persist();
}

/** „Alles an" schaltet mit Absicht nur die günstigen Kategorien ein: `costs`
 *  und `simulate` erzeugen bei einer Vorschau bis zu einige hunderttausend
 *  Konsolen-Einträge zusammen (bis zu 400 Simulationsläufe × bis zu 180
 *  Monate × mehrere Kostenaufrufe je Monat) und legen damit die Seite lahm.
 *  Wer sie wirklich braucht, schaltet sie einzeln ein — bewusst, nicht als
 *  Nebenwirkung von „alles an". Zum Ausschalten gilt das nicht: „alles aus"
 *  räumt wirklich alles weg. */
function setAll(on) {
  for (const c of CATEGORIES) {
    if (on && c.heavy) continue;
    setEnabled(c.id, on);
  }
}

/**
 * Ein Rechenschritt, protokolliert nur wenn seine Kategorie eingeschaltet ist.
 * `input`/`output` bleiben rohe Objekte statt Strings — die Konsole zeigt sie
 * aufklappbar an, und das ist der Punkt: sehen, woraus eine Zahl entstand.
 * @param {string} cat @param {string} label @param {unknown} input @param {unknown} output
 */
function log(cat, label, input, output) {
  if (!enabled.has(cat)) return;
  console.groupCollapsed(`[r34:${cat}] ${label}`);
  console.log("Eingabe", input);
  console.log("Ergebnis", output);
  console.groupEnd();
}

/**
 * Konsolen-Schalter, wie `window.r34diagnose` in selfcheck.js.
 *   r34debug()                 — Tabelle des aktuellen Stands
 *   r34debug(true|false)       — alles an/aus
 *   r34debug('pricing', true)  — eine Kategorie
 */
function installConsoleHook() {
  if (typeof window === "undefined") return;
  window.r34debug = (catOrAll, on) => {
    if (catOrAll === undefined) {
      console.table(CATEGORIES.map((c) => ({ ...c, an: enabled.has(c.id) })));
      return undefined;
    }
    if (typeof catOrAll === "boolean") {
      setAll(catOrAll);
      return undefined;
    }
    setEnabled(catOrAll, on !== false);
    return undefined;
  };
}

export {
  CATEGORIES,
  isEnabled,
  enabledCount,
  setEnabled,
  setAll,
  log,
  loadDebugPrefs,
  installConsoleHook,
};
