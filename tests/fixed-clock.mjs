/* Der Rechner zählt Monate ab heute, die Testdaten nennen feste Monate. Ohne
   festgehaltene Uhr kippen die Tests, sobald der Kalender weiterläuft. */
import { mock } from "node:test";

mock.timers.enable({ apis: ["Date"], now: new Date("2026-07-31T12:00:00Z") });
