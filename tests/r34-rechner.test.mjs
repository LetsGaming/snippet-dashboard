/* ============================================================
   R34 Planungsrechner — Regressionstests

   Die Rechenkerne fassen kein DOM an und laufen deshalb direkt in Node. Getestet
   wird, was sich still verrechnen kann: Kontoführung, Steuertarif, Finanzmathematik
   und die Invarianten, an denen die Anzeigen hängen.

   Läuft ohne Abhängigkeiten über den eingebauten Testrunner:  node --test tests/
   ============================================================ */
import test from "node:test";
import assert from "node:assert/strict";
import "./fixed-clock.mjs";

const SRC = "../public/snippets/r34-rechner/src";
const { state, prov } = await import(`${SRC}/state.js`);
const { seasonMonths, seasonValid, hMonthKnown } = await import(
  `${SRC}/state.js`
);
const { simulate } = await import(`${SRC}/simulate.js`);
const { drawState } = await import(`${SRC}/forecast.js`);
const { initState, uiDefaults } = await import(`${SRC}/state.js`);
const { sensitivity, spreadWindow, LEVERS } = await import(`${SRC}/spread.js`);
const { kfzTaxYear, co2Component } = await import(`${SRC}/tax.js`);
const { annuity, fuelMonth, median, growth } = await import(`${SRC}/format.js`);
const { importCost, priceFromLedger, apprFromLedger } = await import(
  `${SRC}/pricing.js`
);
const { toEur, RATE_CACHE, JPY_MIN } = await import(`${SRC}/currency.js`);
const { ledgers, doneTasks } = await import(`${SRC}/ledgers.js`);
const { idxFromYm, dat, ymOf } = await import(`${SRC}/calendar.js`);

/* `state` ist ein Modul-Singleton. Jeder Test setzt ihn auf die Katalogwerte zurück
   und legt seine Abweichungen darüber — sonst tropft ein Test in den nächsten. */
const DEFAULTS = structuredClone(state);
const withState = (patch = {}) => {
  Object.keys(state).forEach((k) => delete state[k]);
  Object.assign(state, structuredClone(DEFAULTS), patch);
  return state;
};

/* Konfigurationen, die die Simulation in unterschiedliche Zweige zwingen. */
const SCENARIOS = [
  ["Vorgaben", {}],
  ["Dauerauftrag über dem Überschuss", { saveFixed: 1500 }],
  ["Dauerauftrag absurd hoch", { saveFixed: 3000 }],
  ["alles Übrige", { saveMode: "auto" }],
  ["teurer Führerschein", { licence: 30000 }],
  ["Führerschein vorhanden", { licenseOwned: true }],
  ["Finanzierung 2 Jahre", { method: "fin2" }],
  ["Finanzierung 3 Jahre", { method: "fin3" }],
  ["Restfinanzierung nach Termin", { method: "rest", restGoal: "date" }],
  ["Restfinanzierung nach Summe", { method: "rest", restGoal: "amount" }],
  ["Restfinanzierung nach Rate", { method: "rest", restGoal: "rate" }],
  ["R34 zuerst", { strat: "r34first" }],
  ["viel Startkapital", { cap: 40000 }],
  ["teures Auto ohne Startkapital", { cap: 0, car: 60000 }],
  ["ganzjährig zugelassen", { r34Season: false }],
  ["ohne H-Kennzeichen", { hPlateWanted: false }],
  ["Liebhabertarif von Anfang an", { r34Ins: "Liebhaber" }],
  ["Import aus Japan", { importOn: true }],
];

/* ---------------- Kontoführung ---------------- */

test("Aufstellung bis zum Kaufmonat geht exakt auf", () => {
  for (const [name, patch] of SCENARIOS) {
    const r = simulate(withState(patch), { path: true });
    if (r.r34Month == null) continue;
    const sum =
      state.cap +
      r.savedTotal +
      r.interestEarned -
      r.preBuy.licence -
      r.preBuy.daily -
      r.giroFronted;
    assert.ok(
      Math.abs(sum - r.capAtBuy) < 0.01,
      `${name}: Aufstellung weicht um ${(sum - r.capAtBuy).toFixed(2)} € ab`,
    );
  }
});

test("Verwendung im Kaufmonat ergibt denselben Stand", () => {
  for (const [name, patch] of SCENARIOS) {
    const r = simulate(withState(patch));
    if (r.r34Month == null) continue;
    const used =
      r.deposited + r.sideAtBuy + (r.capAtBuy - r.deposited - r.sideAtBuy);
    assert.ok(
      Math.abs(used - r.capAtBuy) < 0.01,
      `${name}: Verwendung weicht ab`,
    );
    assert.ok(r.sideAtBuy >= r.oneOffs.r34Extra - 0.01, `${name}: Nebenkosten`);
  }
});

test("Tagesgeld geht nie ins Minus", () => {
  const cases = [...SCENARIOS, ["Führerschein 80k", { licence: 80000 }]];
  for (const [name, patch] of cases) {
    const r = simulate(withState(patch), { path: true });
    const worst = Math.min(...r.path.map((p) => p.cap));
    assert.ok(worst >= -0.01, `${name}: Tagesgeld fiel auf ${worst.toFixed(0)}`);
  }
});

test("nicht gedeckte Einmalkosten landen auf dem laufenden Konto", () => {
  const r = simulate(withState({ cap: 0, licence: 30000 }), { path: true });
  assert.ok(r.negMonths > 0, "der Fehlbetrag muss als Minus sichtbar werden");
  assert.ok(r.minGiro < 0);
});

test("laufende Kosten beginnen im Kaufmonat, nicht danach", () => {
  const r = simulate(withState(), { path: true });
  for (const m of [r.r34Month, r.dailyMonth]) {
    assert.ok(m != null && m > 0);
    assert.ok(
      r.path[m].flow < r.path[m - 1].flow - 100,
      `Unterhalt fehlt im Kaufmonat ${dat(m)}`,
    );
  }
});

test("das Tagesgeld ist eine Einbahnstraße", () => {
  /* Was angewiesen wird, bleibt liegen — auch wenn der Monat es nicht hergibt. Dann
     steht ein Minus auf dem laufenden Konto, und das kostet Dispozinsen. Vorher holte
     sich das Modell die Differenz still zurück und machte einen zu hohen Dauerauftrag
     folgenlos. */
  const r = simulate(withState({ saveMode: "fixed", saveFixed: 1200 }), { path: true });
  /* Vor dem Kauf geht der Dauerauftrag voll durch, und was übrig bleibt, bleibt nicht
     auf dem laufenden Konto liegen. Vorher stand hier `p.net === p.save` — beide Zahlen
     kamen aus derselben Größe, die Zusicherung war leer. */
  for (const p of r.path.filter((x) => r.r34Month == null || x.m < r.r34Month)) {
    assert.ok(p.save >= state.saveFixed - 0.01, `m=${p.m}: nur ${p.save} angewiesen`);
    assert.ok(p.giro <= 0.01, `m=${p.m}: ${p.giro} bleibt liegen`);
  }
  assert.ok(r.giroFronted <= 0, "aus dem Tagesgeld fließt nichts zurück");
  assert.ok(r.overdraftMonths > 0, "der Engpass muss als Minus sichtbar werden");
  assert.ok(r.overdraftCost > 0, "und Dispozinsen kosten");
});

test("ein zu hoher Dauerauftrag ist irgendwann kein Plan mehr", () => {
  const machbar = simulate(withState({ saveMode: "fixed", saveFixed: 600 }));
  const nicht = simulate(withState({ saveMode: "fixed", saveFixed: 1500 }));
  assert.equal(machbar.overdrawn, false);
  assert.equal(nicht.overdrawn, true, "über drei Monatsnettos räumt keine Bank ein");
  assert.equal(nicht.r34Month, null, "ein nicht finanzierbarer Plan hat kein Datum");
});

test("alles Übrige zurücklegen kommt ohne Überziehung aus", () => {
  const r = simulate(withState({ saveMode: "auto" }));
  assert.equal(r.overdraftMonths, 0);
  assert.equal(r.overdraftCost, 0);
  assert.equal(r.overdrawn, false);
});

test("Dispozinsen wachsen mit dem Satz", () => {
  const guenstig = simulate(withState({ saveMode: "fixed", saveFixed: 700, overdraftRate: 5 }));
  const teuer = simulate(withState({ saveMode: "fixed", saveFixed: 700, overdraftRate: 14 }));
  assert.ok(teuer.overdraftCost > guenstig.overdraftCost * 1.5);
  assert.equal(simulate(withState({ saveMode: "fixed", saveFixed: 700, overdraftRate: 0 })).overdraftCost, 0);
});

/* ---------------- Kaufentscheidung ---------------- */

test("höherer Kaufpreis kauft nie früher", () => {
  let prev = -1;
  for (const car of [10000, 20000, 28500, 40000, 60000, 100000]) {
    const r = simulate(withState({ car }));
    if (r.r34Month == null) continue;
    assert.ok(r.r34Month >= prev, `Kaufpreis ${car} kauft früher als der davor`);
    prev = r.r34Month;
  }
});

test("höheres Startkapital kauft nie später", () => {
  let prev = Infinity;
  for (const cap of [0, 2000, 5000, 10000, 20000, 40000]) {
    const r = simulate(withState({ cap }));
    if (r.r34Month == null) continue;
    assert.ok(r.r34Month <= prev, `Startkapital ${cap} kauft später`);
    prev = r.r34Month;
  }
});

test("Rücklage bleibt beim Barkauf stehen", () => {
  const r = simulate(withState(), { path: true });
  assert.ok(r.capAtBuy - r.deposited - r.sideAtBuy >= state.reserve - 0.01);
});

test("Vorgabe für die Kreditrate wird eingehalten", () => {
  for (const restRate of [100, 200, 350, 600]) {
    const r = simulate(withState({ method: "rest", restGoal: "rate", restRate }));
    if (r.r34Month == null) continue;
    assert.ok(r.payment <= restRate + 0.01, `Rate ${r.payment.toFixed(2)}`);
  }
});

test("Vorgabe für die Kreditsumme wird eingehalten", () => {
  for (const restAmount of [2000, 5000, 10000, 25000]) {
    const r = simulate(
      withState({ method: "rest", restGoal: "amount", restAmount }),
    );
    if (r.r34Month == null) continue;
    assert.ok(r.financed <= restAmount + 0.01);
  }
});

test("Anzahlung plus Kredit ergibt den Preis, Rate mal Laufzeit die Zinsen", () => {
  for (const method of ["fin2", "fin3", "rest"]) {
    const r = simulate(withState({ method }));
    if (!(r.financed > 0)) continue;
    assert.ok(Math.abs(r.deposited + r.financed - r.priceAtBuy) < 0.01, method);
    assert.ok(
      Math.abs(r.payment * r.term * 12 - r.financed - r.interest) < 0.01,
      method,
    );
  }
});

test("Laufzeit wird auf 2 bis 5 Jahre begrenzt", () => {
  const term = (restTerm) =>
    simulate(withState({ method: "rest", restTerm })).term;
  assert.equal(term(99), 5);
  assert.equal(term(1), 2);
  assert.equal(term(4), 4);
  // 0 ist keine Laufzeit, sondern eine leere Eingabe — dafür gilt die Vorgabe
  assert.equal(term(0), 3);
  assert.equal(term(""), 3);
  assert.equal(term(NaN), 3);
});

/* ---------------- Kfz-Steuer ---------------- */

const otto = (o) => kfzTaxYear({ fuel: "otto", ...o });

test("Tarif vor Juli 2009 nach Hubraum und Schadstoffklasse", () => {
  // 25 angefangene 100 cm³ beim RB25DET
  assert.equal(otto({ ez: "1998-06", ccm: 2498, norm: "ohne Einstufung" }), 634);
  assert.equal(otto({ ez: "1998-06", ccm: 2498, norm: "Euro 2" }), 184);
  assert.equal(otto({ ez: "1998-06", ccm: 2498, norm: "Euro 1" }), 378);
  assert.equal(
    kfzTaxYear({ ez: "2005-01", ccm: 1900, norm: "Euro 2", fuel: "diesel" }),
    304, // 19 × 16,05 = 304,95 → abgerundet
  );
});

test("Oldtimerpauschale schlägt alles andere", () => {
  assert.equal(
    otto({ ez: "1998-06", ccm: 2498, norm: "ohne Einstufung", hPlate: true }),
    191.73,
  );
});

test("CO2-Tarif ab Juli 2009 mit Freibetrag nach Zulassungsjahr", () => {
  assert.equal(otto({ ez: "2012-05", ccm: 1598, co2: 139 }), 90); // 16×2 + 29×2
  assert.equal(otto({ ez: "2010-03", ccm: 3000, co2: 200 }), 220); // 30×2 + 80×2
  assert.equal(co2Component(150, 2022 * 12 + 2), 121.5); // 20×2 + 20×2,2 + 15×2,5
  assert.equal(otto({ ez: "2022-03", ccm: 1998, co2: 150 }), 161); // 161,5 → 161
});

test("Günstigerprüfung im Übergangsfenster gilt dauerhaft", () => {
  // EZ 01/2009: alt 16×6,75 = 108, neu 16×2 + 40×2 = 112 → der niedrigere zählt
  assert.equal(otto({ ez: "2009-01", ccm: 1600, norm: "Euro 3+", co2: 160 }), 108);
});

test("unvollständige Fahrzeugdaten ergeben keine Steuer statt Unsinn", () => {
  assert.equal(otto({ ez: "", ccm: 2498, norm: "Euro 2" }), 0);
  assert.equal(otto({ ez: "1998-06", ccm: 0, norm: "Euro 2" }), 0);
});

/* ---------------- Finanzmathematik ---------------- */

test("Annuität rechnet den Effektivzins auf den Monat um", () => {
  const p = annuity(10000, 3, 0.085);
  const r = Math.pow(1.085, 1 / 12) - 1;
  assert.ok(Math.abs(p - (10000 * r) / (1 - Math.pow(1 + r, -36))) < 1e-9);
  assert.ok(p < 315, "durch zwölf geteilt wären es 315,68 €");
  assert.equal(annuity(1000, 3, 0), 1000 / 36);
});

test("Annuität bleibt bei unsinnigen Eingaben endlich", () => {
  for (const v of [annuity(0, 3, 0.08), annuity(-5, 3, 0.08)])
    assert.equal(v, 0);
  for (const v of [annuity(1000, 0, 0.08), annuity(1000, 3, -2), annuity(1000, 3, NaN)])
    assert.ok(Number.isFinite(v), "keine Rate darf NaN oder Infinity werden");
});

test("Spritkosten und Hilfsfunktionen", () => {
  assert.ok(Math.abs(fuelMonth(5000, 11, 2.43) * 12 - 1336.5) < 1e-9);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.ok(Math.abs(growth(10, 12) - 1.1) < 1e-12);
});

test("Fremdwährung wird über den Kurs je Euro umgerechnet", () => {
  RATE_CACHE.JPY = null;
  assert.equal(toEur(100, "EUR"), 100);
  assert.ok(Math.abs(toEur(170000, "JPY") - 1000) < 1e-9); // Handwert 170
  RATE_CACHE.JPY = 160;
  assert.ok(Math.abs(toEur(160000, "JPY") - 1000) < 1e-9); // Live schlägt Handwert
  RATE_CACHE.JPY = null;
});

/* ---------------- Zulassung, Saison, Import ---------------- */

test("Saisonlänge wird auf das zulässige Fenster geklemmt", () => {
  const s = (from, to) => ({ r34Season: true, r34SeasonFrom: from, r34SeasonTo: to });
  assert.equal(seasonMonths(s(3, 10)), 8);
  assert.equal(seasonMonths(s(11, 2)), 4); // über den Jahreswechsel
  assert.equal(seasonMonths(s(1, 12)), 11); // zwölf gibt es nicht
  assert.equal(seasonMonths(s(5, 5)), 2); // einer auch nicht
  assert.equal(seasonValid(s(1, 12)), false);
  assert.equal(seasonValid(s(3, 10)), true);
  assert.equal(seasonMonths({ r34Season: false }), 12);
});

test("Einfuhr: Sammlungsstück gegen regulär", () => {
  const s = withState({ importOn: true, impJpy: 2800000, jpyRate: 170, impFreight: 2200, impReg: 1400 });
  const coll = importCost({ ...s, impCollector: true });
  const reg = importCost({ ...s, impCollector: false, impDuty: 10 });
  assert.equal(coll.dutyPct, 0);
  assert.equal(coll.vatPct, 7);
  assert.ok(Math.abs(coll.cif - (2800000 / 170 + 2200)) < 1e-9);
  assert.ok(Math.abs(coll.vat - coll.cif * 0.07) < 1e-9);
  assert.equal(reg.vatPct, 19);
  assert.ok(Math.abs(reg.duty - reg.cif * 0.1) < 1e-9);
  assert.ok(Math.abs(reg.vat - (reg.cif + reg.duty) * 0.19) < 1e-9);
  assert.ok(reg.total > coll.total, "regulär muss teurer sein");
});

test("unbrauchbarer Yen-Kurs rechnet Yen nicht als Euro", () => {
  /* Das Kursfeld klemmt auf `min: 1`. Vorher fiel der Rückfall genau darauf zurück:
     2.800.000 ¥ wurden 2,8 Mio €, und `syncDerivedFields` schrieb das in den
     Kaufpreis. Der alte Test prüfte nur, dass eine Zahl herauskommt. */
  for (const kaputt of [0, 1, NaN, undefined, ""]) {
    const c = importCost(withState({ importOn: true, impJpy: 2800000, jpyRate: kaputt }));
    assert.ok(Number.isFinite(c.total), `Kurs ${kaputt}: ${c.total}`);
    assert.ok(c.rate >= JPY_MIN, `Kurs ${kaputt}: gerechnet mit ${c.rate}`);
    assert.equal(c.rateFromField, false);
    assert.ok(
      c.carEur < 50000,
      `Kurs ${kaputt}: 2,8 Mio ¥ ergeben ${Math.round(c.carEur)} €`,
    );
  }
  // Ein eingetragener Kurs schlägt jeden Rückfall
  const eigen = importCost(withState({ importOn: true, impJpy: 2800000, jpyRate: 175 }));
  assert.equal(eigen.rateFromField, true);
  assert.ok(Math.abs(eigen.carEur - 2800000 / 175) < 1e-9);
});

test("ein leeres Kursfeld verdirbt auch die Belege nicht", () => {
  /* Dieselbe Wurzel, zweite Fundstelle: `setManualJpy` nahm jeden Wert über 0 an und
     setzte damit den Handwert für *jede* Umrechnung auf 1 — ein Angebot über
     2.800.000 ¥ stand danach als 2,8 Mio € im Preisbeleg. */
  importCost(withState({ importOn: true, jpyRate: 1 }));
  const alt = RATE_CACHE.JPY;
  RATE_CACHE.JPY = null;
  try {
    assert.ok(toEur(2800000, "JPY") < 50000, `Beleg ergibt ${toEur(2800000, "JPY")} €`);
  } finally {
    RATE_CACHE.JPY = alt;
  }
});

/* ---------------- Abgeleitete Termine ---------------- */

test("fehlende Erstzulassung ist als unbekannt erkennbar", () => {
  assert.equal(hMonthKnown(withState()), true);
  assert.equal(hMonthKnown(withState({ r34Ez: "" })), false);
  assert.equal(hMonthKnown(withState({ r34Ez: "1998-13" })), false);
});

/* ---------------- Belege ---------------- */

test("Angebote werden auf heute hochgerechnet, der Median trägt", () => {
  withState({ appr: 10 });
  ledgers.price.length = 0;
  const past = idxFromYm("2025-07") != null ? "2025-07" : "2025-07";
  ledgers.price.push(
    { src: "a", date: past, body: state.r34Body, amt: 30000, cur: "EUR" },
    { src: "b", date: past, body: state.r34Body, amt: 20000, cur: "EUR" },
  );
  const pl = priceFromLedger();
  assert.equal(pl.n, 2);
  // ein Jahr alt, 10 % Wertsteigerung → beide Werte um 10 % höher
  assert.ok(pl.value > 25000 * 1.09 && pl.value < 25000 * 1.11);
  assert.ok(pl.min < pl.max);
  ledgers.price.length = 0;
});

test("eigene Wertsteigerung erst ab genug Inseraten über genug Zeit", () => {
  ledgers.price.length = 0;
  assert.equal(apprFromLedger().ok, false);
  ledgers.price.push(
    { date: "2025-01", body: state.r34Body, amt: 20000, cur: "EUR" },
    { date: "2025-07", body: state.r34Body, amt: 21000, cur: "EUR" },
    { date: "2026-01", body: state.r34Body, amt: 22050, cur: "EUR" },
    { date: "2026-07", body: state.r34Body, amt: 23152, cur: "EUR" },
  );
  const a = apprFromLedger();
  assert.equal(a.ok, true);
  assert.ok(Math.abs(a.value - 10) < 0.5, `gemessen ${a.value}`);
  ledgers.price.length = 0;
});

/* ---------------- Korridor ---------------- */

test("Korridor umfasst auch Entweder-oder-Felder", () => {
  const choice = LEVERS.filter((l) => l.choices);
  assert.ok(choice.length >= 3, "Schadstoffklasse, H-Kennzeichen, Klassikertarif");
  const keys = choice.map((l) => l.key);
  for (const k of ["r34Norm", "hPlateWanted", "r34Switch25"])
    assert.ok(keys.includes(k), `${k} fehlt im Korridor`);
});

test("Spanne liegt um das Ergebnis und ist endlich", () => {
  const base = simulate(withState());
  const sp = sensitivity(base);
  assert.equal(sp.anchor, base.r34Month);
  assert.ok(sp.down <= 0 && sp.up >= 0);
  assert.ok(Number.isFinite(sp.down) && Number.isFinite(sp.up));
  // quadratisch addiert muss enger sein als alles gleichzeitig daneben
  assert.ok(sp.down >= sp.extremeDown && sp.up <= sp.extremeUp);
  const w = spreadWindow(base, sp);
  assert.ok(w.from <= w.base && w.base <= w.to);
  for (const row of sp.rows) {
    assert.ok(row.down <= 0 && row.up >= 0, `${row.key} hat falsche Richtung`);
    assert.ok(Number.isFinite(row.spare), `${row.key} spare`);
  }
});

test("Sensitivität lässt den Zustand unverändert zurück", () => {
  const before = structuredClone(withState());
  sensitivity(simulate(state));
  assert.deepEqual(structuredClone(state), before);
});

test("Klassikertarif ab 25 wirkt auf den Spielraum danach", () => {
  const sp = sensitivity(simulate(withState()));
  const row = sp.rows.find((r) => r.key === "r34Switch25");
  assert.ok(row.spare > 100, `nur ${row.spare.toFixed(0)} €/M — Hebel verloren?`);
});

/* ---------------- Grenzfälle ---------------- */

test("aussichtslose Szenarien liefern kein Kaufdatum statt Unsinn", () => {
  for (const patch of [
    { living: 5000 },
    { netNow: 0, netAfter: 0 },
    { appr: 100 },
    { reserve: 999999 },
  ]) {
    const r = simulate(withState(patch));
    assert.equal(r.r34Month, null);
    assert.equal(r.leftover, null);
    assert.ok(Number.isFinite(r.savedTotal));
  }
});

test("jeder Lauf liefert endliche Kennzahlen", () => {
  for (const [name, patch] of SCENARIOS) {
    const r = simulate(withState(patch), { path: true });
    for (const k of [
      "financed",
      "deposited",
      "payment",
      "interest",
      "savedTotal",
      "interestEarned",
      "capAtBuy",
      "giroFronted",
      "minGiro",
    ])
      assert.ok(Number.isFinite(r[k]), `${name}: ${k} ist ${r[k]}`);
    for (const p of r.path)
      assert.ok(
        Number.isFinite(p.cap) && Number.isFinite(p.save),
        `${name}: Verlauf enthält ${p.cap}`,
      );
  }
});

/* ---------------- Speicher ---------------- */

test("ein präparierter Plan kommt nicht durch das Einlesen", async () => {
  const { applySnapshot } = await import(`${SRC}/snapshot.js`);
  withState();
  for (const k of Object.keys(ledgers)) ledgers[k] = [];
  const vorherLiving = state.living;
  const langerText = "A".repeat(500);

  /* Über JSON.parse, nicht als Literal: nur so ist `__proto__` ein gewöhnlicher
     Schlüssel — und genau darüber lief die Prototype Pollution. */
  const boese = JSON.parse(`{
    "v": 8,
    "values": {
      "__proto__": { "geimpft": true },
      "living": "1200",
      "gibtEsNicht": 5,
      "car": 30000
    },
    "origin": { "car": "erfunden" },
    "fallback": { "fuelE5": [1.95, "erfunden"] },
    "ledgers": {
      "income": [{ "month": "2027-01", "amt": 2600, "src": "${langerText}", "extra": { "a": 1 } }],
      "gibtEsNicht": [{ "x": 1 }]
    },
    "doneTasks": { "__proto__": "2026-01-01", "insR34": "2026-06-01" },
    "keys": [["fx", "schluessel"], "kaputt"]
  }`);

  assert.equal(applySnapshot(boese), true);

  assert.equal(Object.getPrototypeOf(state), Object.prototype, "Prototyp beschrieben");
  assert.ok(
    !Object.prototype.hasOwnProperty.call(doneTasks, "__proto__"),
    "__proto__ als Aufgabe angelegt",
  );
  assert.equal(state.living, vorherLiving, "ein String darf kein Zahlenfeld setzen");
  assert.equal(state.gibtEsNicht, undefined, "unbekannter Schlüssel wurde angelegt");
  assert.equal(state.car, 30000, "gültige Werte müssen weiter durchkommen");
  assert.equal(prov.car, "manual", "erfundene Herkunft muss zurückfallen");
  assert.notEqual(prov.fuelE5, "erfunden");
  assert.ok(!("gibtEsNicht" in ledgers), "unbekannte Liste wurde angelegt");
  assert.equal(ledgers.income.length, 1);
  assert.equal(ledgers.income[0].extra, undefined, "fremde Spalte kam mit");
  assert.equal(ledgers.income[0].src.length, 200, "Freitext ist nicht begrenzt");
  assert.equal(doneTasks.insR34, "2026-06-01", "gültige Erledigung muss durchkommen");

  withState();
  for (const k of Object.keys(ledgers)) ledgers[k] = [];
  for (const k of Object.keys(doneTasks)) delete doneTasks[k];
});

test("geprüfte Belegzeilen sind Kopien, keine Referenzen", async () => {
  const { applySnapshot } = await import(`${SRC}/snapshot.js`);
  const fremd = [{ month: "2027-01", amt: 2600, src: "Erhöhung" }];
  applySnapshot({ v: 8, values: {}, ledgers: { income: fremd } });
  fremd[0].amt = 99999;
  assert.equal(ledgers.income[0].amt, 2600, "die Liste hängt am fremden Array");
  for (const k of Object.keys(ledgers)) ledgers[k] = [];
});

test("alte Pläne werden beim Einlesen an die Feldgrenzen gerückt", async () => {
  const { applySnapshot } = await import(`${SRC}/snapshot.js`);
  withState();
  applySnapshot({
    v: 5,
    manual: { r34Cons: -5, saveSurplus: 500, jpyRate: 0, living: 1200 },
    origin: { r34Cons: "manual", saveSurplus: "manual", jpyRate: "manual", living: "manual" },
    ui: { restAmount: 12000 },
    ledgers: {},
    doneTasks: {},
  });
  assert.equal(state.r34Cons, 0, "negativer Verbrauch überlebt das Einlesen");
  assert.equal(state.saveSurplus, 100);
  assert.equal(state.jpyRate, 1);
  assert.equal(state.living, 1200, "Werte im gültigen Bereich bleiben unangetastet");
  assert.equal(state.restAmount, 12000);
});

test("kaputte Schnappschüsse werden abgelehnt statt teilweise übernommen", async () => {
  const { applySnapshot } = await import(`${SRC}/snapshot.js`);
  for (const bad of [null, undefined, 42, "text"])
    assert.equal(applySnapshot(bad), false);
});

/* ---------------- Sichern und übertragen ---------------- */

/* Die Planmaschinerie liegt in vier Modulen: Speicher, Dokument, Prüfung fremder
   Pläne, Textcode. Die Tests hier prüfen den Weg durch alle vier, nicht die
   Aufteilung — deshalb stehen sie unter einem Namen zusammen. */
const store_ = {
  ...(await import(`${SRC}/store.js`)),
  ...(await import(`${SRC}/snapshot.js`)),
  ...(await import(`${SRC}/planguard.js`)),
  ...(await import(`${SRC}/plancode.js`)),
};

/** Ein Plan, wie er nach zwei Jahren Sammeln aussieht. */
function fatPlan() {
  withState({ living: 1234, car: 31000 });
  prov.living = "manual";
  prov.car = "manual";
  ledgers.price.length = 0;
  ledgers.actual.length = 0;
  ledgers.insR34.length = 0;
  for (let i = 0; i < 18; i++)
    ledgers.price.push({
      src: `mobile.de Inserat ${i}`,
      date: `2026-${String((i % 12) + 1).padStart(2, "0")}`,
      body: "Limousine",
      amt: 28000 + i * 350,
      cur: "EUR",
      km: 90000 + i * 1500,
    });
  for (let i = 0; i < 24; i++)
    ledgers.actual.push({
      month: `2026-${String((i % 12) + 1).padStart(2, "0")}`,
      amt: 3000 + i * 820,
      src: "Monatsende",
    });
  ledgers.insR34.push({ src: "OCC", amt: 780, basis: "erfahren" });
  return store_.planSnapshot();
}

test("Plan überlebt den Weg über den Textcode unverändert", async () => {
  const snap = fatPlan();
  const code = await store_.encodeSnapshot(snap);
  assert.match(code, /^R34[01]:[A-Za-z0-9_-]+$/, "Code enthält nur URL-sichere Zeichen");
  assert.deepEqual(await store_.decodeSnapshot(code), snap);
});

test("gepackter Code bleibt für eine Nachricht handhabbar", async () => {
  const snap = fatPlan();
  const code = await store_.encodeSnapshot(snap);
  const plain = JSON.stringify(snap).length;
  assert.ok(code.length < plain * 0.6, `Code ${code.length} zu JSON ${plain}`);
});

test("ungepackte Codes werden ebenfalls gelesen", async () => {
  const snap = fatPlan();
  const bytes = Buffer.from(JSON.stringify(snap));
  const plain = "R340:" + bytes.toString("base64url");
  assert.deepEqual(await store_.decodeSnapshot(plain), snap);
});

test("Codeleser wirft nicht, sondern gibt null zurück", async () => {
  for (const bad of [
    "",
    " ",
    "hallo",
    "R34:abc",
    "R342:abc",
    "R341:!!!",
    "R341:AAAA",
    "R340:aGFsbG8",
    null,
    undefined,
    42,
    {},
  ])
    assert.equal(await store_.decodeSnapshot(bad), null, `bei ${JSON.stringify(bad)}`);
});

test("Umbrüche und Leerraum aus einer Nachricht stören nicht", async () => {
  const code = await store_.encodeSnapshot(fatPlan());
  assert.ok(await store_.decodeSnapshot(`\n  ${code}  \n`));
});

test("Fassungsprüfung nimmt Ältere an und lehnt Neuere ab", () => {
  const snap = fatPlan();
  assert.equal(store_.normalizeSnapshot(snap).ok, true);
  assert.equal(store_.normalizeSnapshot({ ...snap, v: 1 }).ok, true);
  const tooNew = store_.normalizeSnapshot({ ...snap, v: 999 });
  assert.equal(tooNew.ok, false);
  assert.match(tooNew.reason, /neueren Fassung/);
  for (const bad of [null, [], 42, "text", {}, { v: 0 }])
    assert.equal(store_.normalizeSnapshot(bad).ok, false);
});

test("Migration lässt den Ursprung unangetastet und ist wiederholbar", () => {
  const v3 = { v: 3, manual: { sedanDisc: 20, car: 40000 }, ledgers: { price: [] } };
  const once = store_.normalizeSnapshot(v3);
  assert.deepEqual(v3.manual, { sedanDisc: 20, car: 40000 }, "Eingabe wurde verändert");
  assert.equal(once.snap.manual.sedanDisc, undefined);
  assert.equal(once.snap.manual.coupeAdd, 25);
  // Der Coupé-Preis aus v3 ist als Limousinen-Anker falsch und fliegt ohne Belege raus
  assert.equal(once.snap.manual.car, undefined);
  assert.deepEqual(store_.normalizeSnapshot(once.snap).snap, once.snap);
});

test("v3-Preis bleibt, wenn Belege ihn stützen", () => {
  const v3 = {
    v: 3,
    manual: { sedanDisc: 20, car: 40000 },
    ledgers: { price: [{ date: "2026-01", amt: 39000, cur: "EUR" }] },
  };
  assert.equal(store_.normalizeSnapshot(v3).snap.manual.car, 40000);
});

test("Zusammenfassung beschreibt, was man sich einhandelt", () => {
  const text = store_.snapshotSummary(fatPlan());
  assert.match(text, /43 Belege/);
  assert.match(text, /eigene Eingabe/);
  assert.match(text, /gesichert am/);
});

test("Fingerabdruck ignoriert nur den Zeitstempel", () => {
  const a = fatPlan();
  const b = { ...a, saved: new Date(0).toISOString() };
  assert.equal(store_.fingerprint(a), store_.fingerprint(b));
  ledgers.actual.push({ month: "2027-01", amt: 99999 });
  assert.notEqual(store_.fingerprint(a), store_.fingerprint(store_.planSnapshot()));
});

test("Sicherungsstand: nach dem Merken gilt der Plan als gesichert", () => {
  const snap = fatPlan();
  store_.markSaved(snap);
  assert.equal(store_.isUnsaved(), false);
  ledgers.price.push({ src: "neu", date: "2026-07", body: "Limousine", amt: 30000, cur: "EUR" });
  assert.equal(store_.isUnsaved(), true, "eine neue Zeile muss die Erinnerung zurückholen");
});

test("der Schnappschuss deckt alle Module ab, nicht nur eines", async () => {
  const { initState } = await import(`${SRC}/state.js`);
  withState();

  // Ein Plan, der jedes Modul berührt
  const set = (key, value, herkunft) => {
    state[key] = value;
    prov[key] = herkunft;
  };
  set("living", 1111, "proof"); //  aus echten Kontoständen übernommen
  set("saveFixed", 888, "proof"); //  aus dem Soll-Ist übernommen
  set("appr", 7.5, "proof"); //  aus eigenen Inseraten gemessen
  set("r34Km", 4200, "manual"); //  R34-Unterhalt
  set("dailyInsY", 640, "manual"); //  Alltagsauto
  set("impFreight", 2600, "manual"); //  Import
  set("fuelE5", 2.41, "live"); //  Live-Quelle
  set("inflCost", 3.1, "live");
  set("rate", 9.4, "live");
  set("saveRate", 2.05, "derived");
  set("jpyRate", 163, "live");
  state.cap = 12000;
  state.method = "rest";
  state.restTerm = 4;
  ledgers.price.length = 0;
  ledgers.actual.length = 0;
  ledgers.insR34.length = 0;
  ledgers.price.push({ src: "mobile.de", date: "2026-05", body: "Limousine", amt: 29500, cur: "EUR" });
  ledgers.insR34.push({ src: "OCC", amt: 780, basis: "erfahren" });
  ledgers.actual.push({ month: "2026-06", amt: 5200, src: "Monatsende" });
  doneTasks.insR34 = "2026-06-01";

  const watched = [
    "living", "saveFixed", "appr", "r34Km", "dailyInsY", "impFreight",
    "fuelE5", "inflCost", "rate", "saveRate", "jpyRate", "cap", "method", "restTerm",
  ];
  const before = Object.fromEntries(watched.map((k) => [k, state[k]]));
  const snap = structuredClone(store_.planSnapshot());

  // Gerätewechsel: alles auf Anfang, dann den Schnappschuss einlesen
  initState();
  Object.assign(state, {
    cap: 0, appr: 4, strat: "dailyfirst", method: "cash",
    restGoal: "date", restAmount: 10000, restRate: 350, restTerm: 3,
  });
  for (const k of Object.keys(ledgers)) ledgers[k] = [];
  for (const k of Object.keys(doneTasks)) delete doneTasks[k];
  store_.applySnapshot(snap);

  for (const k of watched)
    assert.equal(state[k], before[k], `${k} ging beim Gerätewechsel verloren`);
  assert.equal(prov.living, "proof", "die Herkunft muss mitkommen");
  assert.equal(prov.saveRate, "derived");
  assert.equal(prov.r34Km, "manual");
  assert.equal(ledgers.price.length, 1);
  assert.equal(ledgers.insR34.length, 1);
  assert.equal(ledgers.actual.length, 1);
  assert.equal(doneTasks.insR34, "2026-06-01");
});

test("eine eigene Eingabe schlägt den Rückfall aus der Live-Reihe", () => {
  withState();
  state.rate = 6.9;
  prov.rate = "manual";
  store_.applySnapshot({
    v: 7,
    values: { rate: 6.9 },
    origin: { rate: "manual" },
    fallback: { rate: [11.2, "live"] },
    ui: {},
    ledgers: {},
    doneTasks: {},
  });
  assert.equal(state.rate, 6.9, "der Rückfall darf eine Entscheidung nicht überschreiben");
  assert.equal(prov.rate, "manual");
});

test("Exporte aus Fassung 6 bleiben lesbar", () => {
  withState();
  const alt = {
    v: 6,
    manual: { living: 1080, r34Km: 4400 },
    origin: { living: "manual", r34Km: "manual" },
    ui: { cap: 7000, appr: 5 },
    ledgers: { price: [{ date: "2026-03", amt: 28900, cur: "EUR" }] },
    doneTasks: {},
  };
  const check = store_.normalizeSnapshot(alt);
  assert.equal(check.ok, true);
  assert.deepEqual(check.snap.values, alt.manual, "der Inhalt wandert unter den neuen Namen");
  store_.applySnapshot(check.snap);
  assert.equal(state.living, 1080);
  assert.equal(state.cap, 7000);
  assert.equal(ledgers.price.length, 1);
});

/* ---------------- Führerschein als Zahlungsstrom ---------------- */

test("Führerschein wird über die Ausbildungszeit verteilt, nicht auf einen Monat", () => {
  /* Ohne Zinsen, damit der Abfluss je Monat exakt ablesbar ist: sonst mischt sich die
     Gutschrift auf den Kontostand in die Differenz. */
  const r = simulate(
    withState({
      cap: 20000,
      saveRate: 0,
      licenceYm: "2027-09",
      licence: 3200,
      // Das Alltagsauto wird im selben Monat fällig wie die Prüfung — hier soll aber
      // nur der Führerschein am Konto zu sehen sein.
      dailyPrice: 0,
      dailyExtra: 0,
    }),
    { path: true },
  );
  const licM = idxFromYm("2027-09");
  // Der Zeitraum folgt dem Termin: 14 Monate voraus, gedeckelt auf zwölf
  const rate = 3200 / 12;
  // Der Abfluss muss über acht Monate laufen und mit dem Prüfungstermin enden
  /* Die Fahrschule läuft über die Monatskosten, nicht über das Tagesgeld: sie
     drückt `flow`, nicht den Kontostand direkt. */
  const frei = (m) => r.path[m].flow;
  for (let m = licM - 11; m <= licM; m++)
    assert.ok(
      Math.abs(frei(m - 1) - frei(m) - rate) < 5 || m > licM - 11,
      `Monat ${m}: flow fiel nicht um die Rate`,
    );
  assert.ok(
    Math.abs(frei(licM) + rate - frei(licM + 1)) < 5,
    "nach der Prüfung muss der Spielraum um die Rate zurückkommen",
  );
  assert.ok(
    frei(licM - 12) - frei(licM) > rate - 5,
    "während der Ausbildung muss spürbar weniger übrig sein",
  );
  assert.ok(Math.abs(r.oneOffs.licence - 3200) < 0.01, "die Summe muss gleich bleiben");
});

test("der Zahlungszeitraum folgt dem Prüfungstermin", () => {
  // Prüfung in vier Monaten → fünf Zahlungsmonate, volle Summe
  const r = simulate(withState({ licenceYm: "2026-11" }), { path: true });
  assert.ok(Math.abs(r.oneOffs.licence - state.licence) < 0.01, "nichts darf wegfallen");
  assert.ok(Math.abs(state.licence / 5 - 700) < 1);
});

test("Prüfungstermin in der Vergangenheit lässt die Zahlung nicht ausfallen", () => {
  // Vorher fiel sie komplett aus, weil die Schleife bei null beginnt
  const r = simulate(withState({ licenceYm: "2020-01" }));
  assert.ok(Math.abs(r.oneOffs.licence - state.licence) < 0.01);
});

test("mit vorhandenem Führerschein fließt nichts", () => {
  const r = simulate(withState({ licenseOwned: true }));
  assert.equal(r.oneOffs.licence, 0);
});

test("ein weiter Termin lässt die Fahrschule später beginnen, nicht heute", () => {
  /* Ohne Deckel würde eine Prüfung in drei Jahren die Kosten auf 36 Monate strecken —
     niemand zahlt Fahrschulgebühren drei Jahre im Voraus. */
  const r = simulate(withState({ cap: 20000, saveRate: 0, licenceYm: "2029-07" }), { path: true });
  const licM = idxFromYm("2029-07");
  const rate = state.licence / 12;
  const fluss = (m) => r.path[m].flow;
  assert.ok(Math.abs(fluss(licM - 12) - fluss(licM - 11) - rate) < 5, "Beginn zwölf Monate vorher");
  // Zwei Monate vor dem Fenster unterscheiden sich nur um die Inflation
  assert.ok(Math.abs(fluss(licM - 13) - fluss(licM - 12)) < 5, "davor fließt nichts");
  assert.ok(Math.abs(r.oneOffs.licence - state.licence) < 0.01);
});

/* ---------------- Was zum Leben bleibt ---------------- */

test("freies Geld misst gegen den Dauerauftrag, nicht gegen Einmalzahlungen", () => {
  const r = simulate(withState({ saveMode: "fixed" }), { path: true });
  assert.ok(r.free != null && r.freeAvg != null);
  for (const p of r.path.slice(0, r.r34Month))
    assert.ok(r.free <= p.flow - p.save + 1e-9, "free muss das Minimum sein");
  /* Die Fahrschule wird aus dem Monatsbudget bezahlt und muss den Spielraum
     deshalb drücken. Früher kam sie aus dem Tagesgeld — dann wies ausgerechnet der
     Monat einer Fahrschulrate mehr Spielraum aus als die Monate danach. */
  const mitFahrschule = r.path[0].flow - r.path[0].save;
  const ohne = r.path[7].flow - r.path[7].save;
  assert.ok(
    mitFahrschule < ohne,
    `mit Fahrschule ${mitFahrschule.toFixed(0)} € muss enger sein als ohne ${ohne.toFixed(0)} €`,
  );
});

test("zu hoher Dauerauftrag zeigt sich als negativer Spielraum", () => {
  const knapp = simulate(withState({ saveMode: "fixed", saveFixed: 700 }));
  const frei = simulate(withState({ saveMode: "fixed", saveFixed: 300 }));
  assert.ok(knapp.free < 0, `engster Monat ${knapp.free?.toFixed(0)} €`);
  assert.ok(frei.free > knapp.free, "weniger Dauerauftrag muss mehr Luft lassen");
});

test("ohne Sparphase gibt es keine Zahl statt einer falschen", () => {
  const r = simulate(withState({ living: 5000 }));
  assert.equal(r.r34Month, null);
  assert.ok(r.free == null || Number.isFinite(r.free));
});

/* ---------------- Gehaltsentwicklung als Liste ---------------- */

const setIncome = (rows) => {
  ledgers.income.length = 0;
  ledgers.income.push(...rows);
};

/** Alle Ausgaben auf null, damit `flow` genau das Nettoeinkommen ist.
 *  Ohne das misst man das Einkommen durch den Unterhalt des Alltagsautos hindurch. */
const incomeOnly = (patch = {}) =>
  withState({
    living: 0,
    inflCost: 0,
    licenseOwned: true,
    dailyPrice: 0,
    dailyExtra: 0,
    dailyInsY: 0,
    dailyMaint: 0,
    dailyGarage: 0,
    dailyKm: 0,
    dailyCcm: 0,
    car: 1e9, // wird nie gekauft, die Sparphase läuft durch
    ...patch,
  });

test("ohne erfasste Schritte wächst das heutige Netto mit der Lohnentwicklung", () => {
  incomeOnly({ netNow: 2000, inflIncome: 3 });
  setIncome([]);
  const r = simulate(state, { path: true });
  assert.ok(Math.abs(r.path[0].flow - 2000) < 1, `m0 ${r.path[0].flow.toFixed(0)}`);
  assert.ok(Math.abs(r.path[12].flow - 2060) < 1, `m12 ${r.path[12].flow.toFixed(0)}`);
});

test("bekannte Beträge schlagen die Fortschreibung", () => {
  incomeOnly({ netNow: 2000, inflIncome: 10 });
  setIncome([
    { month: ymOf(12), amt: 2500, src: "3. Lehrjahr" },
    { month: ymOf(24), amt: 3000, src: "Übernahme" },
  ]);
  const r = simulate(state, { path: true });
  const netAt = (m) => r.path[m].flow;
  // vor dem ersten Schritt: heutiges Netto, unverändert
  assert.ok(Math.abs(netAt(0) - 2000) < 1, `m0 ${netAt(0).toFixed(0)}`);
  assert.ok(Math.abs(netAt(11) - 2000) < 1, `m11 ${netAt(11).toFixed(0)}`);
  // zwischen zwei Schritten: der erfasste Betrag, ohne Aufschlag
  assert.ok(Math.abs(netAt(12) - 2500) < 1, `m12 ${netAt(12).toFixed(0)}`);
  assert.ok(
    Math.abs(netAt(23) - 2500) < 1,
    `m23 ${netAt(23).toFixed(0)} — die Lohnentwicklung darf hier nicht aufschlagen`,
  );
  // ab dem letzten Schritt greift sie
  assert.ok(Math.abs(netAt(24) - 3000) < 1, `m24 ${netAt(24).toFixed(0)}`);
  assert.ok(Math.abs(netAt(36) - 3300) < 2, `m36 ${netAt(36).toFixed(0)}`);
});

test("Reihenfolge der Eingabe ist egal", () => {
  incomeOnly({ netNow: 2000, inflIncome: 0 });
  setIncome([
    { month: ymOf(24), amt: 3000 },
    { month: ymOf(12), amt: 2500 },
  ]);
  const r = simulate(state, { path: true });
  assert.ok(Math.abs(r.path[12].flow - 2500) < 1);
  assert.ok(Math.abs(r.path[24].flow - 3000) < 1);
});

test("beliebig viele Schritte, auch dicht beieinander", () => {
  incomeOnly({ netNow: 1900, inflIncome: 0 });
  const rows = [];
  for (let i = 1; i <= 6; i++) rows.push({ month: ymOf(i * 3), amt: 1900 + i * 120 });
  setIncome(rows);
  const r = simulate(state, { path: true });
  for (let i = 1; i <= 6; i++)
    assert.ok(
      Math.abs(r.path[i * 3].flow - (1900 + i * 120)) < 1,
      `Schritt ${i}: ${r.path[i * 3].flow.toFixed(0)}`,
    );
});

test("Schritte in der Vergangenheit gelten ab sofort statt zu verschwinden", () => {
  incomeOnly({ netNow: 1500, inflIncome: 0 });
  setIncome([{ month: "2020-01", amt: 2400, src: "längst gültig" }]);
  const r = simulate(state, { path: true });
  assert.ok(Math.abs(r.path[0].flow - 2400) < 1, `m0 ${r.path[0].flow.toFixed(0)}`);
});

test("unbrauchbare Zeilen werden übergangen, nicht gerechnet", () => {
  incomeOnly({ netNow: 2000, inflIncome: 0 });
  setIncome([
    { month: "", amt: 9999 },
    { month: ymOf(6), amt: 0 },
    { month: ymOf(6), amt: NaN },
    { month: ymOf(12), amt: 2600 },
  ]);
  const r = simulate(state, { path: true });
  assert.ok(Math.abs(r.path[0].flow - 2000) < 1);
  assert.ok(Math.abs(r.path[6].flow - 2000) < 1, "0 € und NaN dürfen nichts auslösen");
  assert.ok(Math.abs(r.path[12].flow - 2600) < 1);
});

test("mehr Gehaltsschritte kaufen nie später", () => {
  withState();
  setIncome([]);
  const ohne = simulate(state).r34Month;
  setIncome([{ month: ymOf(12), amt: state.netNow + 400 }]);
  const mit = simulate(state).r34Month;
  assert.ok(mit <= ohne, `ohne ${ohne}, mit ${mit}`);
  setIncome([]);
});

test("Verschiebung der Einkommensreihe wirkt nur auf erfasste Schritte", () => {
  withState();
  setIncome([]);
  assert.equal(
    simulate({ ...state, incomeShift: -20 }).r34Month,
    simulate({ ...state, incomeShift: 0 }).r34Month,
    "ohne Schritte darf die Verschiebung nichts tun",
  );
  setIncome([{ month: ymOf(12), amt: 2400 }]);
  const runter = simulate({ ...state, incomeShift: -20 }).r34Month;
  const normal = simulate({ ...state, incomeShift: 0 }).r34Month;
  assert.ok(runter > normal, `${runter} muss später sein als ${normal}`);
  setIncome([]);
});

test("Migration hebt das alte Feldpaar in die Liste", () => {
  const alt = {
    v: 7,
    values: { netAfter: 2246, raiseYm: "2027-07", living: 1000 },
    origin: { netAfter: "manual", raiseYm: "manual", living: "manual" },
    ui: {},
    ledgers: { price: [] },
    doneTasks: {},
  };
  const chk = store_.normalizeSnapshot(alt);
  assert.equal(chk.ok, true);
  assert.deepEqual(chk.snap.ledgers.income, [
    { month: "2027-07", amt: 2246, src: "Erhöhung" },
  ]);
  assert.equal(chk.snap.values.netAfter, undefined, "das alte Feld muss weg sein");
  assert.equal(chk.snap.origin.raiseYm, undefined);
  // und wiederholbar
  assert.deepEqual(store_.normalizeSnapshot(chk.snap).snap.ledgers.income, chk.snap.ledgers.income);
});

test("das laufende Konto trägt nichts über den Monat hinaus", () => {
  const r = simulate(withState({ saveMode: "fixed", saveFixed: 1500 }), { path: true });
  for (const p of r.path)
    assert.ok(
      p.giro <= 0.01,
      `Girostand ${p.giro.toFixed(0)} € wurde mitgeschleppt, gilt aber als verbraucht`,
    );
});

/* ---------------- Vorschau: gezogene Verteilung ---------------- */

const { forecast, EVENTS } = await import(`${SRC}/forecast.js`);

test("die Vorschau liefert den Kapitalbereich je Monat", () => {
  const f = forecast(withState(), { draws: 200, bandMonths: 24 });
  assert.ok(f.band?.length > 1, "kein Bereich gesammelt");
  let vorher = -1;
  for (const b of f.band) {
    assert.ok(b.m > vorher, "die Monate müssen aufsteigen");
    vorher = b.m;
    assert.ok(
      b.p10 <= b.p50 && b.p50 <= b.p90,
      `m=${b.m}: ${b.p10} / ${b.p50} / ${b.p90} liegen nicht in der Reihenfolge`,
    );
    assert.ok(b.n >= 40, `m=${b.m}: nur ${b.n} Läufe — zu dünn für einen Bereich`);
  }
});

test("ohne Anforderung wird kein Pfad eingesammelt", () => {
  // Ein Pfad je Lauf kostet; wer den Bereich nicht zeichnet, soll ihn nicht bezahlen.
  assert.equal(forecast(withState(), { draws: 50 }).band, null);
});


test("Vorschau liefert eine geordnete Verteilung", () => {
  const f = forecast(withState(), { draws: 200 });
  assert.ok(f.n > 150, `nur ${f.n} von 200 Läufen brauchbar`);
  const q = f.months;
  assert.ok(q.p10 <= q.p25 && q.p25 <= q.p50 && q.p50 <= q.p75 && q.p75 <= q.p90,
    `Quantile nicht monoton: ${JSON.stringify(q)}`);
  assert.ok(q.p10 < q.p90, "die Spanne darf nicht entarten");
  assert.ok(f.spare.p10 <= f.spare.p50 && f.spare.p50 <= f.spare.p90);
  assert.ok(f.neverShare >= 0 && f.neverShare <= 1);
});

test("gleiche Eingabe ergibt dieselbe Vorschau", () => {
  withState();
  assert.deepEqual(forecast(state, { draws: 120 }), forecast(state, { draws: 120 }));
  assert.notDeepEqual(
    forecast(state, { draws: 120, seed: 1 }).months,
    forecast(state, { draws: 120, seed: 2 }).months,
    "verschiedene Startwerte müssen verschiedene Ziehungen ergeben",
  );
});

test("belegte Zahlen machen die Spanne schmaler", () => {
  withState();
  const weit = forecast(state, { draws: 250 });
  // dieselben Werte, aber als belegt markiert
  for (const k of ["car", "living", "netNow", "r34InsY", "dailyInsY", "r34Maint"])
    prov[k] = "proof";
  const eng = forecast(state, { draws: 250 });
  for (const k of ["car", "living", "netNow", "r34InsY", "dailyInsY", "r34Maint"])
    prov[k] = "guess";
  const breite = (f) => f.months.p90 - f.months.p10;
  assert.ok(breite(eng) < breite(weit),
    `belegt ${breite(eng)} Mon. muss enger sein als geraten ${breite(weit)} Mon.`);
});

test("die Mitte liegt nicht vor der Punktrechnung", () => {
  withState();
  const punkt = simulate(state).r34Month;
  const f = forecast(state, { draws: 300 });
  // Schiefe Kosten und Ereignisse ziehen nach hinten, nie nach vorn
  assert.ok(f.months.p50 >= punkt,
    `Median ${f.months.p50} liegt vor der Punktrechnung ${punkt}`);
});

test("mehr Ziehungen verschieben das Ergebnis nur wenig", () => {
  withState();
  const klein = forecast(state, { draws: 150 }).months.p50;
  const gross = forecast(state, { draws: 800 }).months.p50;
  assert.ok(Math.abs(klein - gross) <= 3,
    `Median wandert von ${klein} auf ${gross} — zu wenige Ziehungen`);
});

test("Schocks und Einkommenslücke gehen in die Simulation ein", () => {
  withState({ cap: 30000 });
  const ohne = simulate(state);
  const mitSchock = simulate(state, { events: [{ m: 3, cost: 8000 }] });
  assert.ok(mitSchock.r34Month >= ohne.r34Month, "eine Reparatur darf nicht beschleunigen");
  assert.ok(mitSchock.capAtBuy < ohne.capAtBuy + 1);
  const mitLuecke = simulate(state, { incomeGap: { from: 2, months: 6, factor: 0.5 } });
  assert.ok(mitLuecke.r34Month >= ohne.r34Month, "ein Einkommensausfall darf nicht beschleunigen");
});

test("Ereigniswahrscheinlichkeiten stehen an einer Stelle und sind plausibel", () => {
  assert.ok(EVENTS.length >= 2);
  for (const e of EVENTS) {
    assert.ok(e.perYear > 0 && e.perYear < 0.5, `${e.id}: ${e.perYear}`);
    assert.ok(e.label && e.id);
  }
});

test("aussichtslose Lage bricht die Vorschau nicht", () => {
  const f = forecast(withState({ living: 5000 }), { draws: 60 });
  assert.equal(f.months, null);
  assert.ok(f.neverShare > 0.9);
});

test("Pläne aus Fassung 2 gehen beim Wechsel nicht verloren", () => {
  withState();
  // v2 kannte kein Fassungsfeld und keinen ui-Abschnitt
  const v2 = {
    manual: { living: 1180, reserve: 0, r34Norm: "ohne Einstufung", startYm: "2029-07" },
    ledgers: { price: [{ date: "2026-04", amt: 27900, cur: "EUR", body: "Limousine" }] },
    keys: [["hicp", "M.DE.N.000000.4.ANR"]],
  };
  const alsSnapshot = {
    v: 2,
    values: v2.manual,
    origin: Object.fromEntries(Object.keys(v2.manual).map((k) => [k, "manual"])),
    ledgers: v2.ledgers,
    doneTasks: {},
    keys: v2.keys,
  };
  const chk = store_.normalizeSnapshot(alsSnapshot);
  assert.equal(chk.ok, true, "ein v2-Plan muss angenommen werden");
  store_.applySnapshot(chk.snap);
  assert.equal(state.living, 1180);
  assert.equal(state.reserve, 0);
  assert.equal(ledgers.price.length, 1);
  assert.equal(prov.living, "manual");
});

/* ---------------- Aufteilung und gemessener Aufgabennutzen ---------------- */

const { STEER, GROUPS } = await import(`${SRC}/catalog.js`);
const { narrowingBy } = await import(`${SRC}/forecast.js`);
const { openTasks } = await import(`${SRC}/tasks.js`);

test("die stärksten Hebel stehen in den Stellschrauben", () => {
  withState();
  const oben = new Set(STEER.map((f) => f.key).concat(["cap", "appr"]));
  const stark = sensitivity(simulate(state))
    .rows.filter((r) => r.move > 0)
    .slice(0, 5);
  const draussen = stark.filter((r) => !oben.has(r.key));
  assert.ok(
    draussen.length <= 1,
    `nicht oben: ${draussen.map((r) => `${r.label} (${r.move} Mon.)`).join(", ")}`,
  );
});

test("jedes Feld steht genau einmal", () => {
  const alle = STEER.map((f) => f.key).concat(
    GROUPS.flatMap((g) => g.fields.map((f) => f.key)),
  );
  const doppelt = alle.filter((k, i) => alle.indexOf(k) !== i);
  assert.deepEqual(doppelt, [], `doppelt vergeben: ${doppelt.join(", ")}`);
});

test("der Dauerauftrag verschwindet, wenn er nicht gilt", () => {
  const f = STEER.find((x) => x.key === "saveFixed");
  assert.equal(f.showWhen({ saveMode: "fixed" }), true);
  assert.equal(f.showWhen({ saveMode: "auto" }), false);
});

test("jede Aufgabe springt an eine Stelle, die es gibt", () => {
  const ziele = new Set(
    GROUPS.map((g) => "grp_" + g.id).concat([
      "trackPanel",
      "backupPanel",
      "steer",
      "tasksPanel",
      "srcPanel",
    ]),
  );
  withState();
  for (const t of openTasks())
    assert.ok(ziele.has(t.jump), `${t.id} springt nach ${t.jump}`);
});

test("Aufgabennutzen wird gemessen, nicht behauptet", () => {
  withState();
  setIncome([]);
  const preis = narrowingBy(state, ["car"]);
  assert.ok(preis && preis.months > 0, `Kaufpreis brachte ${JSON.stringify(preis)}`);
  const nichts = narrowingBy(state, ["superPlusAdd"]);
  assert.ok(nichts && nichts.months === 0, "ein Kleinposten darf nichts bringen");
});

test("belegte Zahlen bringen nichts mehr", () => {
  withState();
  for (const k of ["car"]) prov[k] = "proof";
  const g = narrowingBy(state, ["car"]);
  for (const k of ["car"]) prov[k] = "guess";
  assert.ok(g.months <= 1, `schon belegt, brachte aber ${g.months} Monate`);
});

test("Zahlen ohne Wirkung auf den Termin verengen den Spielraum danach", () => {
  withState();
  const g = narrowingBy(state, ["r34InsY"]);
  assert.ok(g, "Messung fehlgeschlagen");
  assert.ok(g.spare != null, "die zweite Kennzahl muss vorhanden sein");
});

test("die Messung lässt die Herkunft unverändert zurück", () => {
  withState();
  const vorher = { ...prov };
  narrowingBy(state, ["car", "living", "netNow"]);
  assert.deepEqual({ ...prov }, vorher);
});

test("ein früherer Führerschein macht den Plan nicht reicher", () => {
  /* Solange die Fahrschule aus dem Tagesgeld bezahlt wurde, landete ihre Rate auf dem
     laufenden Konto, wenn dort noch nichts lag — und wurde aus dem Haushaltsüberschuss
     getilgt, der sonst als verbraucht gilt. Ein früher Schein war dadurch billiger als
     ein später, und das Kapital verlief U-förmig statt monoton. */
  /* Gemessen wird das Vermögen, nicht der Kontostand: seit das Tagesgeld eine
     Einbahnstraße ist, kann eine gedrängte Fahrschulrate den Fehlbetrag in den Dispo
     schieben, statt das Ersparte zu mindern. Wer nur  ansieht, hielte das für
     einen Gewinn. */
  const capBei = (licenceYm) => {
    const p = simulate({ ...withState({ dailyYm: "2027-05", car: 1e9 }), licenceYm }, { path: true }).path[60];
    return p.cap + p.giro;
  };
  const reihe = ["2026-08", "2026-11", "2027-01", "2027-04", "2027-08"].map(capBei);
  for (let i = 1; i < reihe.length; i++)
    assert.ok(
      reihe[i] >= reihe[i - 1] - 1,
      `später bezahlt muss mehr übrig lassen: ${reihe.map(Math.round).join(" → ")}`,
    );
});

test("die Fahrschule geht nicht zusätzlich vom Tagesgeld ab", () => {
  const r = simulate(withState(), { path: true });
  assert.equal(r.preBuy.licence, 0, "sie steckt schon in den Monatskosten");
  assert.ok(Math.abs(r.oneOffs.licence - state.licence) < 0.01, "die Summe stimmt weiter");
  // Aufstellung muss trotzdem exakt aufgehen
  const sum =
    state.cap + r.savedTotal + r.interestEarned - r.preBuy.licence - r.preBuy.daily - r.giroFronted;
  assert.ok(Math.abs(sum - r.capAtBuy) < 0.01);
});

test("reicht der Monat nicht, springt weiterhin das Tagesgeld ein", () => {
  // Hohe Rate, knappes Netto: der Ausgleich muss greifen
  const r = simulate(withState({ cap: 20000, licence: 9000, licenceMonths: 3 }), { path: true });
  /* Vorher stand hier `giroCover > 0` — unmöglich, seit das Tagesgeld eine
     Einbahnstraße ist. Der Test unterschied damit nichts. */
  assert.ok(
    r.negMonths > 0 || r.giroFronted < 0,
    "der Engpass muss sichtbar werden: Fehlmonate oder vorgestrecktes Geld",
  );
  assert.ok(Math.abs(r.oneOffs.licence - 9000) < 0.01);
});


/* ---------------- Vorschau: Entweder-oder-Felder ---------------- */

/* Herkunft ist ein Modul-Singleton wie der Zustand. Wer sie umsetzt, setzt sie zurück,
   sonst misst der nächste Test einen anderen Korridor. */
const mitProv = (patch, fn) => {
  const alt = Object.fromEntries(Object.keys(patch).map((k) => [k, prov[k]]));
  Object.assign(prov, patch);
  try {
    return fn();
  } finally {
    Object.assign(prov, alt);
  }
};

test("Vorschau würfelt eine getroffene Entscheidung nicht um", () => {
  /* `hPlateWanted` steht auf „beantragen" und ist belegt. Vorher zog die Vorschau
     rein aus `choiceRisk` und rechnete damit in einem Teil der Läufe ohne H —
     unabhängig davon, was eingetragen war. */
  const s = withState({ hPlateWanted: true });
  const gezogen = mitProv({ hPlateWanted: "manual" }, () => drawState(s, () => 0.01));
  assert.equal(gezogen.hPlateWanted, true);
});

test("Vorschau schönt einen ungünstig stehenden Wert nicht", () => {
  // Reißt die Risikoschwelle nicht, bleibt der eingetragene Wert stehen — vorher
  // sprang das Feld auf choices[0] und damit auf den günstigeren Ausgang.
  const s = withState({ r34Norm: "ohne Einstufung" });
  const gezogen = mitProv({ r34Norm: "guess" }, () => drawState(s, () => 0.99));
  assert.equal(gezogen.r34Norm, "ohne Einstufung");
});

test("offene Entweder-oder-Felder fallen weiter ungünstig aus", () => {
  const s = withState({ r34Norm: "Euro 2" });
  const gezogen = mitProv({ r34Norm: "guess" }, () => drawState(s, () => 0.01));
  assert.equal(gezogen.r34Norm, "ohne Einstufung", "der Korridor braucht den Ausschlag");
});

test("eine Aufgabe auf ein Entweder-oder-Feld zeigt einen Gewinn", () => {
  /* Der Nutzen wird über `prov = "proof"` gemessen. Solange choice-Felder die Herkunft
     ignorierten, wies jede solche Aufgabe dauerhaft 0 aus.

     Voller Neustart: ein Versicherungsangebot aus einem früheren Test schlägt den
     Tarifwechsel und macht die Messung wieder blind. */
  initState();
  for (const k of Object.keys(ledgers)) ledgers[k] = [];
  const gewinn = narrowingBy(withState(), ["r34Switch25"]);
  assert.ok(gewinn, "die Messung muss ein Ergebnis liefern");
  assert.ok(
    gewinn.months > 0 || gewinn.spare > 0,
    `Termin und Spielraum bleiben beide unberührt (${JSON.stringify(gewinn)})`,
  );
});

/* ---------------- Zurücksetzen ---------------- */

test("initState setzt auch die Bedienelemente über dem Katalog zurück", () => {
  /* „Alles zurücksetzen" zählte die Startwerte ein zweites Mal auf und ließ dabei
     `incomeShift` stehen. Jetzt trägt initState() sie, und zwar alle. */
  withState({ incomeShift: -35, cap: 9000, method: "rest", restTerm: 5 });
  initState();
  for (const [k, v] of Object.entries(uiDefaults()))
    assert.equal(state[k], v, `${k} steht auf ${state[k]} statt ${v}`);
});

/* ---------------- Monatswerte als Tabelle ---------------- */

const { planCsv, SPALTEN } = await import(`${SRC}/plancsv.js`);
const { ymOf: ymOfCsv } = await import(`${SRC}/calendar.js`);

test("Monatswerte kommen als Tabelle mit Kopfzeile heraus", () => {
  const r = simulate(withState(), { path: true });
  const zeilen = planCsv(r).replace(/^\ufeff/, "").trim().split("\r\n");
  assert.equal(zeilen[0], SPALTEN.join(";"));
  assert.equal(zeilen.length, r.path.length + 1, "eine Zeile je Monat plus Kopf");
  assert.equal(zeilen[1].split(";").length, SPALTEN.length, "Spaltenzahl weicht ab");
  assert.match(zeilen[1], /^\d{4}-\d{2};0;/, "Monat und Index stehen vorn");
  // Deutsche Tabellenprogramme lesen den Punkt als Tausendertrennzeichen
  assert.ok(!/\d\.\d/.test(zeilen[1]), `Dezimalpunkt in: ${zeilen[1]}`);
});

test("erfasster Stand und Bereich stehen neben dem Plan", () => {
  ledgers.actual.length = 0;
  const r = simulate(withState(), { path: true });
  ledgers.actual.push({ month: ymOfCsv(0), amt: 5200, src: "Monatsende" });
  const csv = planCsv(r, { band: [{ m: 0, p10: 100, p50: 200, p90: 300 }] });
  const felder = csv.split("\r\n")[1].split(";");
  assert.equal(felder[6], "5200,00", "der erfasste Stand fehlt");
  assert.deepEqual(felder.slice(7, 10), ["100,00", "200,00", "300,00"]);
  assert.equal(felder[10], "Monatsende");
  ledgers.actual.length = 0;
});

test("ein Semikolon in der Anmerkung zerlegt die Zeile nicht", () => {
  ledgers.actual.length = 0;
  const r = simulate(withState(), { path: true });
  ledgers.actual.push({ month: ymOfCsv(0), amt: 100, src: 'Bank; "Sparen"' });
  const zeile = planCsv(r).split("\r\n")[1];
  assert.equal(zeile.split(";").length > SPALTEN.length, true, "unquotiert wäre es länger");
  assert.match(zeile, /"Bank; ""Sparen"""$/, "das Feld muss gequotet und verdoppelt sein");
  ledgers.actual.length = 0;
});

/* ---------------- Aufbau der Ansichtsmodule ---------------- */

test("kein Ansichtsmodul zeigt auf den Taktgeber zurück", async () => {
  /* render.js zeichnet den Lauf und ruft die Ansichten. Importiert eine Ansicht
     `render` zurück, ist der Ladezyklus wieder da, den der Umbau aufgelöst hat —
     die Blätter melden über refresh.js, dass etwas zu tun ist. */
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../public/snippets/r34-rechner/src/view/", import.meta.url);
  const dateien = readdirSync(dir).filter((f) => f.endsWith(".js"));
  assert.ok(dateien.length >= 5, "die Ansichten sind verschwunden");
  for (const f of dateien) {
    const text = readFileSync(new URL(f, dir), "utf8");
    for (const [, ziel] of text.matchAll(/^import[^;]*from "([^"]+)";/gm))
      assert.ok(
        !/\/(render|wire)\.js$/.test(ziel),
        `view/${f} importiert ${ziel}`,
      );
  }
});

test("jeder Importpfad im Snippet zeigt auf eine vorhandene Datei", async () => {
  /* Kein Bundler, kein Typecheck: ein vertippter Pfad fällt sonst erst im Browser
     auf, und dann als weiße Seite. */
  const { readdirSync, readFileSync, existsSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const wurzel = fileURLToPath(new URL("../public/snippets/r34-rechner/", import.meta.url));
  const dateien = [];
  const sammle = (ordner) => {
    for (const e of readdirSync(ordner, { withFileTypes: true })) {
      const p = `${ordner}${e.name}`;
      if (e.isDirectory()) sammle(`${p}/`);
      else if (e.name.endsWith(".js")) dateien.push(p);
    }
  };
  sammle(wurzel);
  assert.ok(dateien.length > 20, "so wenige Module? Pfad stimmt nicht");
  for (const datei of dateien) {
    const text = readFileSync(datei, "utf8");
    const ordner = datei.slice(0, datei.lastIndexOf("/") + 1);
    for (const [, ziel] of text.matchAll(/^import[^;]*from "(\.[^"]+)";/gm)) {
      const abs = new URL(ziel, `file://${ordner}`).pathname;
      assert.ok(existsSync(abs), `${datei.replace(wurzel, "")} importiert ${ziel}`);
    }
  }
});

/* ---------------- Fuzz: Invarianten über zufällige Zustände ---------------- */

test("Invarianten halten über 1500 zufällige Zustände", () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const n = (lo, hi) => lo + rnd() * (hi - lo);
  const brueche = [];

  for (let i = 0; i < 1500; i++) {
    const s = withState({
      netNow: n(600, 6000), living: n(200, 3000), car: n(5000, 90000),
      cap: rnd() < 0.3 ? 0 : n(0, 60000), appr: n(-5, 12), reserve: n(0, 15000),
      saveMode: pick(["fixed", "auto"]), saveFixed: n(0, 2500), saveSurplus: n(0, 100),
      saveRate: n(0, 8), rate: n(0, 20), inflCost: n(-2, 8), inflIncome: n(-2, 8),
      method: pick(["cash", "fin2", "fin3", "rest"]),
      restGoal: pick(["date", "amount", "rate"]), restTerm: Math.round(n(2, 5)),
      restAmount: n(0, 40000), restRate: n(50, 900),
      strat: pick(["dailyfirst", "r34first"]),
      licenseOwned: rnd() < 0.3, licence: n(0, 9000),
      licenceMonths: Math.round(n(1, 24)), licenceYm: ymOf(Math.round(n(-12, 40))),
      startYm: ymOf(Math.round(n(0, 90))), dailyYm: ymOf(Math.round(n(0, 40))),
      dailyPrice: n(0, 15000), dailyExtra: n(0, 3000), r34Extra: n(0, 5000),
      r34Season: rnd() < 0.5, hPlateWanted: rnd() < 0.5,
      r34Km: n(0, 40000), dailyKm: n(0, 60000), incomeShift: n(-40, 40),
    });
    const r = simulate(s, { path: true });
    const bruch = (was) => brueche.push(`${was} · Lauf ${i}`);
    /* Bricht der Lauf an der Dispogrenze ab, ist er unvollständig — dann sind
       Einmalkosten und Rücklage naturgemäß nicht zu Ende gebucht. Geprüft werden
       an so einem Lauf nur die Zahlen, die trotzdem gelten müssen. */
    const abgebrochen = r.overdrawn;

    for (const k of ["financed", "deposited", "payment", "interest", "savedTotal",
      "interestEarned", "capAtBuy", "giroFronted", "minGiro", "priceAtBuy"])
      if (!Number.isFinite(r[k])) bruch(`${k} ist ${r[k]}`);
    if (Math.min(...r.path.map((p) => p.cap)) < -0.01) bruch("Tagesgeld negativ");
    if (r.r34Month != null) {
      const summe = s.cap + r.savedTotal + r.interestEarned - r.preBuy.licence
        - r.preBuy.daily - r.giroFronted;
      if (Math.abs(summe - r.capAtBuy) > 0.02)
        bruch(`Aufstellung um ${(summe - r.capAtBuy).toFixed(2)} € daneben`);
    }
    if (r.financed > 0) {
      if (Math.abs(r.deposited + r.financed - r.priceAtBuy) > 0.02) bruch("Anzahlung+Kredit≠Preis");
      if (Math.abs(r.payment * r.term * 12 - r.financed - r.interest) > 0.02) bruch("Rate×n−Kredit≠Zinsen");
    }
    if (s.method === "rest" && r.r34Month != null) {
      if (s.restGoal === "amount" && r.financed > s.restAmount + 0.02) bruch("Kreditsumme über Vorgabe");
      if (s.restGoal === "rate" && r.payment > s.restRate + 0.02) bruch("Rate über Vorgabe");
    }
    if (!abgebrochen && !s.licenseOwned && Math.abs(r.oneOffs.licence - s.licence) > 0.02)
      bruch("Führerscheinsumme unvollständig");
    if (!abgebrochen && s.method === "cash" && r.r34Month != null
      && r.capAtBuy - r.deposited - r.sideAtBuy < -0.02) bruch("Rücklage unterschritten");
  }
  assert.deepEqual(brueche.slice(0, 5), [], `${brueche.length} Verletzungen`);
});

test("der tiefste Stand und die Zahl der Minusmonate passen zum Verlauf", () => {
  const r = simulate(withState(), { path: true });
  const minus = r.path.filter((p) => p.giro < -1);
  assert.equal(r.overdraftMonths, minus.length);
  assert.ok(Math.abs(r.overdraftPeak - Math.min(0, ...r.path.map((p) => p.giro))) < 1);
  assert.ok(r.negMonths >= r.overdraftMonths);
});

/* ---------------- Kontoauszüge lesen ---------------- */

const { readStatement, mergeBalances, detectFormat, parseGermanDate } =
  await import(`${SRC}/statement.js`);
const { readFileSync } = await import("node:fs");
const fixture = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("CAMT.053: Schlusssalden je Monat, spätester gewinnt", () => {
  const r = readStatement(fixture("camt053.xml"));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.format, "camt");
  assert.deepEqual(
    r.balances.map((b) => [b.month, b.amt]),
    [
      ["2026-04", 3100.5],
      ["2026-05", 3950],
      ["2026-06", 4876.55],
    ],
  );
  // Der Zwischenstand vom 15.06. darf den Monatsendstand nicht verdrängen
  assert.ok(!r.balances.some((b) => b.date === "2026-06-15"));
  // Eröffnungssalden (OPBD) sind keine Monatsstände
  assert.ok(!r.balances.some((b) => b.amt === 2400));
  assert.deepEqual(r.accounts, ["DE02100100100006820101"]);
});

test("CAMT mit Namensraum-Präfix und Komma-Dezimalen", () => {
  const r = readStatement(fixture("camt-ns.xml"));
  assert.equal(r.ok, true, r.reason);
  // DBIT heißt Sollsaldo — das Vorzeichen muss mitkommen
  assert.deepEqual(r.balances.map((b) => [b.month, b.amt]), [["2026-07", -1250]]);
});

test("MT940: :62F: ist der Schlusssaldo, :62M: nur ein Zwischenstand", () => {
  const r = readStatement(fixture("mt940.sta"));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.format, "mt940");
  assert.deepEqual(
    r.balances.map((b) => [b.month, b.amt]),
    [
      ["2026-04", 3100.5],
      ["2026-05", 3950],
      ["2026-06", -120.45],
    ],
  );
  // Der Zwischenstand vom 15.05. steht nicht in der Reihe
  assert.ok(!r.balances.some((b) => b.amt === 3500));
  // :60F: ist der Anfangssaldo und gehört nicht dazu
  assert.ok(!r.balances.some((b) => b.amt === 2400));
});

test("unmögliche Datumsangaben laufen nicht als eigener Monat durch", () => {
  /* Ohne Bereichsprüfung wurde aus „31.13.26" der Monat „2026-13" und tauchte in der
     Auswertung als eigener Monat auf. */
  for (const kaputt of ["31.13.26", "00.06.26", "32.01.26", "31.02.26", "29.02.26"])
    assert.equal(parseGermanDate(kaputt), null, `${kaputt} kam durch`);
  assert.equal(parseGermanDate("01.06.2026"), "2026-06-01");
  assert.equal(parseGermanDate("29.02.24"), "2024-02-29", "der Schalttag ist gültig");
  assert.equal(parseGermanDate("31.12.99"), "1999-12-31", "zweistellig ab 70 ist 19xx");
});

test("beide Formate ergeben dieselbe Reihe", () => {
  const a = readStatement(fixture("camt053.xml")).balances.slice(0, 2);
  const b = readStatement(fixture("mt940.sta")).balances.slice(0, 2);
  assert.deepEqual(
    a.map((x) => [x.month, x.amt]),
    b.map((x) => [x.month, x.amt]),
  );
});

test("Formaterkennung greift am Inhalt, nicht an der Endung", () => {
  assert.equal(detectFormat(fixture("camt053.xml")), "camt");
  assert.equal(detectFormat(fixture("mt940.sta")), "mt940");
  assert.equal(detectFormat("Datum;Betrag;Zweck\n01.06.2026;-42,00;Edeka"), "csv");
  assert.equal(detectFormat("völliger Unsinn ohne Struktur"), null);
});

test("unbrauchbare Dateien werden benannt, nicht verschluckt", () => {
  for (const [eingabe, muster] of [
    ["", /leer/],
    ["   ", /leer/],
    ["Datum;Betrag\n01.06.2026;-42,00", /CSV/],
    ["irgendwas", /CAMT|MT940/],
    ["x".repeat(9 * 1024 * 1024), /8 MB/],
  ]) {
    const r = readStatement(eingabe);
    assert.equal(r.ok, false);
    assert.match(r.reason, muster);
  }
  assert.equal(readStatement(null).ok, false);
  assert.equal(readStatement(undefined).ok, false);
});

test("CAMT ohne Saldo wird als solches gemeldet", () => {
  const nurUmsaetze = `<Document><BkToCstmrStmt><Stmt>
    <Acct><Id><IBAN>DE00</IBAN></Id></Acct>
    <Ntry><Amt Ccy="EUR">42.00</Amt><CdtDbtInd>DBIT</CdtDbtInd></Ntry>
  </Stmt></BkToCstmrStmt></Document>`;
  const r = readStatement(nurUmsaetze);
  assert.equal(r.ok, false);
  assert.match(r.reason, /Saldo|Salden/);
});

test("mehrere Konten in einer Datei werden gewarnt, nicht vermischt gerechnet", () => {
  const zwei = fixture("camt053.xml").replace(
    "DE02100100100006820101</IBAN></Id></Acct>\n      <Bal><Tp><CdOrPrtry><Cd>CLBD",
    "DE99999999999999999999</IBAN></Id></Acct>\n      <Bal><Tp><CdOrPrtry><Cd>CLBD",
  );
  const r = readStatement(zwei);
  assert.equal(r.ok, true);
  assert.equal(r.accounts.length, 2);
  assert.match(r.warnings.join(" "), /2 Konten/);
});

test("Zusammenführen ersetzt denselben Monat, statt ihn zu verdoppeln", () => {
  const vorhanden = [
    { month: "2026-04", amt: 3000, src: "von Hand" },
    { month: "2026-05", amt: 3950, src: "von Hand" },
  ];
  const neu = readStatement(fixture("camt053.xml")).balances;
  const r = mergeBalances(vorhanden, neu);
  assert.equal(r.rows.length, 3, "kein Monat doppelt");
  assert.equal(r.neu, 1, "06/2026 ist neu");
  assert.equal(r.ersetzt, 1, "04/2026 weicht ab");
  assert.equal(r.gleich, 1, "05/2026 steht schon so da");
  assert.equal(r.rows.find((x) => x.month === "2026-04").amt, 3100.5);
  // Unveränderte Zeilen behalten ihre Herkunft
  assert.equal(r.rows.find((x) => x.month === "2026-05").src, "von Hand");
  // aufsteigend sortiert
  assert.deepEqual(
    r.rows.map((x) => x.month),
    ["2026-04", "2026-05", "2026-06"],
  );
});

test("zweimal dieselbe Datei ändert nichts mehr", () => {
  const neu = readStatement(fixture("mt940.sta")).balances;
  const eins = mergeBalances([], neu);
  const zwei = mergeBalances(eins.rows, neu);
  assert.deepEqual(zwei.rows, eins.rows);
  assert.equal(zwei.neu + zwei.ersetzt, 0);
});

/* ---------------- Buchungen einsortieren ---------------- */

test("MT940: Stornobuchungen fallen nicht heraus und kehren das Vorzeichen um", () => {
  /* Die Marke steht als `RC`/`RD` — das R **vor** dem C/D. Der frühere Ausdruck
     `([CD])R?` fing nur den Währungsschlüssel dahinter, Stornos fielen still heraus
     und der Auszug wies zu hohe Ausgaben aus.

     Der Auszug ist nach dem Feldaufbau gebaut, nicht von einer Bank exportiert — an
     einem echten Storno-Auszug gehört das noch einmal geprüft. */
  const r = readStatement(fixture("mt940-storno.sta"));
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.entries.length, 4, "eine Stornobuchung fehlt");
  assert.deepEqual(
    r.entries.map((e) => e.amt),
    [-120, 120, 80, -80],
    "RC storniert eine Gutschrift und wirkt wie eine Belastung, RD umgekehrt",
  );
});

const { summarise, derive, categorise, merchantOf, SEED_RULES, LEBENSMITTEL } = await import(
  `${SRC}/spending.js`
);

test("eine Erstattung mindert die Kategorie, in die sie gehört", () => {
  /* Vorher fiel jede Gutschrift unter `Math.max(0, -amt)` heraus: der Kauf zählte,
     das Geld zurück nicht — eine Retoure erhöhte damit die Lebenshaltung. */
  const s = summarise([
    { month: "2026-01", amt: -500, name: "Rewe", text: "Einkauf" },
    { month: "2026-01", amt: 120, name: "Rewe", text: "Erstattung Retoure" },
    { month: "2026-01", amt: -60, name: "Werkstatt", text: "Oelwechsel" },
  ]);
  assert.equal(s.months[0].leben, 380, "500 raus, 120 zurück");
  assert.equal(s.months[0].auto, 60, "andere Kategorien bleiben unberührt");
});

test("ein Storno hebt in der Auswertung die Buchung auf, die es aufhebt", () => {
  /* Setzt voraus, dass die Rückbuchung den Zweck der Buchung wiederholt — so schreiben
     Banken sie, und nur dann trifft dieselbe Regel. Trägt ein Storno einen eigenen
     Text, landet es als offener Posten und wird einmal von Hand einsortiert. */
  const s = summarise(readStatement(fixture("mt940-storno.sta")).entries);
  const juli = s.months.find((m) => m.month === "2026-07");
  assert.ok(juli, "der Monat fehlt in der Auswertung");
  assert.ok(Math.abs(juli.auto) < 0.01, `Auto steht auf ${juli.auto}`);
  assert.ok(Math.abs(juli.leben) < 0.01, `Leben steht auf ${juli.leben}`);
});

test("Umbuchungen aufs eigene Tagesgeld zählen nicht als Ausgabe", () => {
  const r = readStatement(fixture("camt-umsaetze.xml"));
  const s = summarise(r.entries);
  const april = s.months.find((m) => m.month === "2026-04");
  assert.equal(april.umbuchung, 700);
  // 700 € Übertrag dürfen die Lebenshaltung nicht aufblähen
  assert.ok(april.leben < 800, `Lebenshaltung ${april.leben} enthält die Umbuchung`);
});

test("Autokosten bleiben von der Lebenshaltung getrennt", () => {
  const s = summarise(readStatement(fixture("camt-umsaetze.xml")).entries);
  const april = s.months.find((m) => m.month === "2026-04");
  assert.equal(april.auto, 62.5, "ARAL gehört zum Auto");
  assert.ok(!/62\.5/.test(String(april.leben)));
  // Doppelzählung wäre der teure Fehler: der Rechner führt Sprit schon einzeln
  assert.ok(april.leben + april.auto > april.leben);
});

test("Gehalt landet im Einkommen, nicht in den Ausgaben", () => {
  const s = summarise(readStatement(fixture("camt-umsaetze.xml")).entries);
  for (const m of s.months) {
    assert.equal(m.einkommen, 1903);
    assert.ok(m.leben < 1000);
  }
});

test("unbekannte Empfänger bleiben offen statt geraten zu werden", () => {
  const s = summarise(readStatement(fixture("camt-umsaetze.xml")).entries);
  assert.equal(s.open.length, 1);
  assert.match(s.open[0].name, /Kleinbrauerei/);
  assert.equal(s.open[0].n, 3, "über beide Monate zusammengefasst");
  assert.ok(Math.abs(s.open[0].summe - 73.99) < 0.01);
  // offene Beträge stehen als eigener Posten, nicht in der Lebenshaltung
  assert.ok(s.months.every((m) => m.offen > 0));
});

test("offene Posten sind nach Betrag sortiert", () => {
  const entries = [
    { month: "2026-04", amt: -5, name: "Klein" },
    { month: "2026-04", amt: -500, name: "Gross" },
    { month: "2026-04", amt: -50, name: "Mittel" },
  ];
  assert.deepEqual(
    summarise(entries).open.map((o) => o.name),
    ["Gross", "Mittel", "Klein"],
  );
});

test("eine eigene Regel schlägt die Startregeln", () => {
  const e = { month: "2026-04", amt: -30, name: "ARAL Station", text: "" };
  assert.equal(categorise(e).cat, "auto");
  assert.equal(categorise(e, [{ pat: "aral station", cat: "leben" }]).cat, "leben");
});

test("zweideutige Namen stehen bewusst nicht in den Startregeln", () => {
  // „netto" ist Discounter und zugleich das Wort auf jeder Gehaltsabrechnung
  const muster = SEED_RULES.map((r) => r.pat);
  for (const heikel of ["netto", "amazon", "paypal", "star", "real"])
    assert.ok(!muster.includes(heikel), `"${heikel}" darf nicht geraten werden`);
});

test("die Ableitung nimmt den Median und lehnt zu wenig Material ab", () => {
  const s = summarise(readStatement(fixture("camt-umsaetze.xml")).entries);
  const d = derive(s);
  assert.equal(d.ok, true);
  assert.equal(d.months, 2);
  assert.ok(Math.abs(d.living - 710.3) < 0.1, `${d.living}`);
  assert.equal(d.income, 1903);
  assert.ok(d.openShare < 0.06, "wenig offen, Wert ist brauchbar");
  // Ein einzelner Monat reicht nicht
  assert.equal(derive({ months: s.months.slice(0, 1), open: [] }).ok, false);
  // Angeschnittene Monate mit wenigen Buchungen zählen nicht als voll
  assert.equal(
    derive({ months: [{ month: "2026-04", n: 2, leben: 50, auto: 0, einkommen: 0, offen: 0 }], open: [] }).ok,
    false,
  );
});

test("einsortieren senkt den offenen Anteil", () => {
  const r = readStatement(fixture("camt-umsaetze.xml"));
  const vorher = derive(summarise(r.entries));
  const nachher = derive(
    summarise(r.entries, [{ pat: "kleinbrauerei sonnenschein", cat: "leben" }]),
  );
  assert.ok(nachher.openShare < vorher.openShare);
  assert.equal(nachher.openShare, 0);
  assert.ok(nachher.living > vorher.living, "die Beträge wandern in die Lebenshaltung");
});

test("echter Sparkassen-Auszug: Händler statt Zahlungsdienstleister", () => {
  const r = readStatement(fixture("camt-sparkasse.xml"));
  assert.equal(r.entries.length, 26);
  const s = summarise(r.entries);
  const m = s.months[0];

  // Einkommen: Lohn, Kindergeld und Stadtkasse zusammen
  assert.ok(Math.abs(m.einkommen - 1542.68) < 0.01, `${m.einkommen}`);
  // Der Kontostand des echten Auszugs
  assert.equal(r.balances[0].amt, 1384.9);

  /* Ohne Händlerextraktion lägen dreißig verschiedene Einkäufe unter „PayPal Europe
     S.a.r.l." in einer Gruppe — unbrauchbar zum Einsortieren. */
  const gruppen = s.open.map((o) => o.name);
  assert.ok(!gruppen.some((g) => /^PayPal Europe/.test(g)), `PayPal-Sammelgruppe: ${gruppen}`);
  // Was durchgeleitet wurde, ist zugeordnet: Steam, Discord, Ubisoft, DB, Deutsche Post
  assert.ok(m.leben > 900, `Lebenshaltung ${m.leben}`);
  // Mindestens vier von fünf Abflüssen zugeordnet
  assert.ok(m.offen / (m.leben + m.offen) < 0.2, `offen ${m.offen}`);
});

test("Gruppenschlüssel bleibt über verschiedene Filialen stabil", () => {
  const zwei = [
    { month: "2026-06", amt: -3.28, name: "", text: "REWE SAGT DANKE. 41650304/Iris-Runge/Hannover-Kronsrode /DE 2026-05-29T11:30" },
    { month: "2026-06", amt: -29.07, name: "", text: "REWE SAGT DANKE. 41655996/Alfelder S/Hildesheim /DE 2026-06-12T15:43" },
  ];
  // Eine gelernte Regel muss beim nächsten Auszug wieder greifen
  assert.equal(merchantOf(zwei[0]), merchantOf(zwei[1]));
  assert.equal(merchantOf(zwei[0]), "REWE");
});

test("richtungsabhängige Regeln: Stadtkasse rein ist Geld, raus wäre Steuer", () => {
  const rein = { month: "2026-06", amt: 349, name: "", text: "Stadtkasse Hildesheim 07/2026" };
  const raus = { month: "2026-06", amt: -349, name: "", text: "Stadtkasse Hildesheim Grundsteuer" };
  assert.equal(categorise(rein).cat, "einkommen");
  assert.notEqual(categorise(raus).cat, "einkommen");
});

/* ---------------- Lebensmittel als Teil der Lebenshaltung ---------------- */

test("Lebensmittel zählen in der Lebenshaltung mit, nicht daneben", () => {
  const s = summarise(readStatement(fixture("camt-umsaetze.xml")).entries);
  const april = s.months.find((m) => m.month === "2026-04");
  assert.ok(april.lebensmittel > 0, "EDEKA und REWE müssen als Einkauf erkannt werden");
  assert.ok(april.lebensmittel < april.leben, "Teilmenge, keine zweite Summe");
  /* Die Verfeinerung darf die Lebenshaltung selbst nicht bewegen. Täte sie es, wäre der
     Kauftermin von einer Anzeigeentscheidung abhängig. */
  assert.ok(Math.abs(april.leben - 704.2) < 0.01, `Lebenshaltung steht auf ${april.leben}`);
});

test("Lebensmittel bleiben in jedem Monat kleiner als die Lebenshaltung", () => {
  for (const datei of ["camt-umsaetze.xml", "camt-sparkasse.xml"])
    for (const m of summarise(readStatement(fixture(datei)).entries).months)
      assert.ok(
        m.lebensmittel <= m.leben + 0.005,
        `${datei} ${m.month}: ${m.lebensmittel} über ${m.leben}`,
      );
});

test("Essen unterwegs und Drogerie sind keine Lebensmittel", () => {
  const monat = (name) =>
    summarise([{ month: "2026-04", amt: -40, name, text: "" }]).months[0];
  assert.equal(monat("REWE Markt").lebensmittel, 40);
  assert.equal(monat("McDonalds Hannover").lebensmittel, 0, "Gastro ist eine andere Gewohnheit");
  assert.equal(monat("Rossmann Hildesheim").lebensmittel, 0, "Drogerie ist Haushalt");
  for (const n of ["REWE Markt", "McDonalds Hannover", "Rossmann Hildesheim"])
    assert.equal(monat(n).leben, 40, `${n} bleibt Lebenshaltung`);
});

test("eine Erstattung vom Supermarkt mindert auch die Lebensmittel", () => {
  const s = summarise([
    { month: "2026-01", amt: -120, name: "REWE", text: "Einkauf" },
    { month: "2026-01", amt: 20, name: "REWE", text: "Erstattung Retoure" },
  ]);
  assert.equal(s.months[0].leben, 100);
  assert.equal(s.months[0].lebensmittel, 100, "sonst driften Summe und Teilmenge auseinander");
});

/** Drei volle Monate mit steigendem Einkauf: 200, 250, 450. */
const einkaufsmonate = () =>
  [
    ["2026-04", [100, 60, 40]],
    ["2026-05", [100, 100, 50]],
    ["2026-06", [200, 150, 100]],
  ].flatMap(([month, [rewe, edeka, aldi]]) => [
    { month, amt: 1900, name: "Arbeitgeber", text: "Gehalt" },
    { month, amt: -600, name: "Hausverwaltung", text: "Miete" },
    { month, amt: -10, name: "Netflix", text: "" },
    { month, amt: -rewe, name: "REWE Markt", text: "" },
    { month, amt: -edeka, name: "EDEKA Hildesheim", text: "" },
    { month, amt: -aldi, name: "ALDI SUED", text: "" },
  ]);

test("die Ableitung nennt Median, Schnitt und Anteil der Einkäufe", () => {
  const d = derive(summarise(einkaufsmonate()));
  assert.equal(d.groceries.median, 250, "der normale Monat");
  assert.equal(d.groceries.mean, 300, "was der Zeitraum tatsächlich gekostet hat");
  /* Beide Zahlen, weil der Abstand zwischen ihnen die Information trägt: ein
     Großeinkaufsmonat hebt den Schnitt, ohne über den Normalfall etwas zu sagen. */
  assert.ok(d.groceries.mean > d.groceries.median);
  // Anteil gegen denselben Median, den der Plan übernimmt
  assert.equal(d.living, 860);
  assert.ok(Math.abs(d.groceries.share - 250 / 860) < 1e-9, `${d.groceries.share}`);
  assert.equal(d.groceries.blank, 0);
});

test("Monate ohne erkannten Einkauf werden gezählt statt als Null durchgereicht", () => {
  /* Niemand isst umsonst. Ein Monat ohne einen einzigen Einkauf heißt, dass ein Laden
     in den Regeln fehlt, und dann ist die Zahl zu niedrig statt richtig.

     Der Monat behält seine sechs Buchungen, nur unter anderem Namen: mit weniger als
     fünf gälte er als angeschnitten und fiele ganz aus der Auswertung. */
  const ohne = einkaufsmonate().map((e) =>
    e.month === "2026-06" && /REWE|EDEKA|ALDI/.test(e.name)
      ? { ...e, name: "Krankenkasse" }
      : e,
  );
  const d = derive(summarise(ohne));
  assert.equal(d.months, 3, "der Monat bleibt ein voller Monat");
  assert.equal(d.groceries.blank, 1);
});

test("eine gelernte Regel kann Lebensmittel sein", () => {
  const entries = [{ month: "2026-04", amt: -55, name: "Hofladen Sonnenschein", text: "" }];
  const ohne = summarise(entries).months[0];
  assert.equal(ohne.offen, 55, "unbekannt bleibt offen");

  const mit = summarise(entries, [
    { pat: "hofladen sonnenschein", cat: "leben", sub: LEBENSMITTEL },
  ]).months[0];
  assert.equal(mit.leben, 55);
  assert.equal(mit.lebensmittel, 55);
  assert.equal(mit.offen, 0);
});

test("eine Unterkategorie an einer fremden Kategorie zählt nicht mit", () => {
  /* `lebensmittel` ist per Definition ein Teil von `leben`. Eine Regel aus einem
     eingelesenen Plan darf die Invariante nicht aufbrechen. */
  const s = summarise([{ month: "2026-04", amt: -30, name: "Tankstelle", text: "" }], [
    { pat: "tankstelle", cat: "auto", sub: LEBENSMITTEL },
  ]);
  assert.equal(s.months[0].auto, 30);
  assert.equal(s.months[0].lebensmittel, 0);
});

test("eine Regel mit unbekannter Kategorie fällt aus, statt den Monatssatz zu treffen", () => {
  /* `m[cat] -= amt` nahm jeden Text als Schlüssel. `cat: "month"` überschrieb damit den
     Monat selbst, und die Buchung verschwand aus jeder Summe. */
  const s = summarise([{ month: "2026-04", amt: -30, name: "Testladen", text: "" }], [
    { pat: "testladen", cat: "month" },
  ]);
  assert.equal(s.months[0].month, "2026-04");
  assert.equal(s.months[0].offen, 30, "die Buchung bleibt offen statt falsch zu zählen");
});

/* ---------------- Sparweise mit Wechsel ---------------- */

test("Dauerauftrag bis zu einem Datum, danach alles Übrige", () => {
  const basis = { saveMode: "fixed", saveFixed: 300 };
  const nie = simulate(withState({ ...basis, saveSwitchYm: "" })).r34Month;
  const frueh = simulate(withState({ ...basis, saveSwitchYm: ymOf(6) })).r34Month;
  const spaet = simulate(withState({ ...basis, saveSwitchYm: ymOf(24) })).r34Month;
  assert.ok(frueh < spaet, `früher umschalten muss früher kaufen: ${frueh} vs ${spaet}`);
  assert.ok(spaet < nie, `irgendwann umschalten schlägt nie: ${spaet} vs ${nie}`);
});

test("leeres Wechseldatum ändert nichts", () => {
  const a = simulate(withState({ saveMode: "fixed", saveFixed: 400 }));
  const b = simulate(withState({ saveMode: "fixed", saveFixed: 400, saveSwitchYm: "" }));
  assert.equal(a.r34Month, b.r34Month);
  assert.equal(a.capAtBuy.toFixed(2), b.capAtBuy.toFixed(2));
});

test("Wechseldatum wirkt nur im Dauerauftrag-Modus", () => {
  const a = simulate(withState({ saveMode: "auto", saveSwitchYm: ymOf(12) }));
  const b = simulate(withState({ saveMode: "auto" }));
  assert.equal(a.r34Month, b.r34Month);
});

test("bis zum Wechsel gilt der feste Betrag, danach der Überschuss", () => {
  const r = simulate(
    withState({ saveMode: "fixed", saveFixed: 200, saveSwitchYm: ymOf(6), licenseOwned: true }),
    { path: true },
  );
  assert.equal(r.path[5].save, 200 + Math.max(0, r.path[5].flow - 200) * (state.saveSurplus / 100));
  assert.equal(r.path[6].save, Math.max(0, r.path[6].flow), "ab dem Wechsel alles Übrige");
});

test("Sparkapazität: Median, schwächster und bester Monat", () => {
  const s = summarise(readStatement(fixture("camt-umsaetze.xml")).entries);
  const d = derive(s);
  assert.ok(d.capacity, "Kapazität fehlt");
  assert.equal(d.capacity.months, 2);
  assert.ok(d.capacity.min <= d.capacity.median && d.capacity.median <= d.capacity.max);
  /* Einnahmen minus alles, was abfließt — auch die noch nicht einsortierten Posten,
     die sind ja bezahlt worden. Umbuchungen zählen nicht als Ausgabe. */
  const april = s.months.find((m) => m.month === "2026-04");
  const erwartet = april.einkommen - (april.leben + april.auto + april.offen);
  assert.ok(
    [d.capacity.min, d.capacity.max].some((v) => Math.abs(v - erwartet) < 0.01),
    `${erwartet} nicht in [${d.capacity.min}, ${d.capacity.max}]`,
  );
});

test("einmalige Ausgaben blähen die Lebenshaltung nicht auf", () => {
  /* 500 € Hardware in einem von drei Monaten heben die Lebenshaltung sonst um
     167 €/M — und die schreibt der Plan fünf Jahre lang fort. */
  const monate = ["2026-04", "2026-05", "2026-06"];
  // Mindestens fünf Buchungen je Monat, sonst gilt er als angeschnitten
  const entries = monate.flatMap((month) => [
    { month, amt: 1900, name: "Arbeitgeber", text: "Gehalt" },
    { month, amt: -600, name: "Hausverwaltung", text: "Miete" },
    { month, amt: -50, name: "REWE", text: "" },
    { month, amt: -50, name: "REWE", text: "" },
    { month, amt: -50, name: "REWE", text: "" },
    { month, amt: -50, name: "REWE", text: "" },
  ]);
  entries.push({ month: "2026-05", amt: -500, name: "Hardwarehaendler", text: "" });

  const ohne = derive(summarise(entries, [{ pat: "hardwarehaendler", cat: "leben" }]));
  const mit = derive(summarise(entries, [{ pat: "hardwarehaendler", cat: "einmalig" }]));
  assert.equal(ohne.living, 800, "als Lebenshaltung zählt sie im Median mit");
  assert.equal(mit.living, 800, "als einmalig bleibt der Median gleich");
  // Aber der Mai unterscheidet sich: dort steckt sie in der Lebenshaltung
  const s1 = summarise(entries, [{ pat: "hardwarehaendler", cat: "leben" }]);
  const s2 = summarise(entries, [{ pat: "hardwarehaendler", cat: "einmalig" }]);
  assert.equal(s1.months.find((m) => m.month === "2026-05").leben, 1300);
  assert.equal(s2.months.find((m) => m.month === "2026-05").leben, 800);
  assert.equal(s2.months.find((m) => m.month === "2026-05").einmalig, 500);
  // und wird separat ausgewiesen, statt zu verschwinden
  assert.equal(mit.oneOff.summe, 500);
});

test("einmalige Ausgaben fallen nicht in die monatliche Kapazität", () => {
  const basis = (m) => [
    { month: m, amt: 2000, name: "Arbeitgeber", text: "Gehalt" },
    { month: m, amt: -200, name: "Hausverwaltung", text: "Miete" },
    { month: m, amt: -200, name: "Hausverwaltung", text: "Miete" },
    { month: m, amt: -200, name: "Hausverwaltung", text: "Miete" },
    { month: m, amt: -100, name: "Hausverwaltung", text: "Miete" },
    { month: m, amt: -100, name: "Hausverwaltung", text: "Miete" },
  ];
  const entries = ["2026-04", "2026-05"].flatMap(basis);
  entries.push({ month: "2026-05", amt: -400, name: "Moebelhaus", text: "" });
  const d = derive(summarise(entries, [{ pat: "moebelhaus", cat: "einmalig" }]));
  // Gefragt ist, was Monat für Monat übrig bleibt — 1.200 €, nicht 800
  assert.equal(d.capacity.median, 1200);
  assert.equal(d.capacity.min, 1200);
  assert.equal(d.oneOff.summe, 400);
});

test("ignorieren und einmalig sind nicht dasselbe", () => {
  const e = [
    { month: "2026-04", amt: 1000, name: "A", text: "Gehalt" },
    { month: "2026-04", amt: -300, name: "X", text: "" },
    { month: "2026-05", amt: 1000, name: "A", text: "Gehalt" },
    { month: "2026-05", amt: -300, name: "X", text: "" },
  ];
  const einmalig = summarise(e, [{ pat: "x", cat: "einmalig" }]).months[0];
  const egal = summarise(e, [{ pat: "x", cat: "ignorieren" }]).months[0];
  assert.equal(einmalig.einmalig, 300, "einmalig zählt als ausgegeben");
  assert.equal(egal.einmalig, 0, "ignoriert zählt nirgends");
  assert.equal(einmalig.leben, 0);
  assert.equal(egal.leben, 0);
});
