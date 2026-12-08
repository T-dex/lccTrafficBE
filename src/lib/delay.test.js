// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { explainDelay, parseSigns } from "./analyzer.js";

const page = (...signs) => signs.map((s) => `<div class="message-sign"><p>${s}</p></div>`).join("");
const TIMES = "BIG COTTONWOOD CANYON TOP 22min LITTLE COTTONWOOD CANYON TOP 21min";
const MIDDAY = new Date("2026-12-08T12:00:00-07:00"); // Tuesday
const SATURDAY_AM = new Date("2026-12-12T08:00:00-07:00");
const run = (signs, opts) => explainDelay(parseSigns(page(...signs)), { date: MIDDAY, ...opts });

test("normal day adds nothing", () => {
  assert.equal(parseSigns(page("NO_MESSAGE", TIMES)).lcc_top_minutes, 21);
  assert.deepEqual(run(["NO_MESSAGE", TIMES]), { closed: false, extra: 0, items: [] });
});

test("only real Little Cottonwood closures close it", () => {
  for (const s of [
    "BIG COTTONWOOD CANYON ROAD CLOSED",
    "AVALANCHE AREA NO STOPPING",
    "PARKING LOTS FULL ENTIRE RESORT",
    "ALTA PARKING CLOSED",
    "AVALANCHE CONTROL TOMORROW 6AM",
  ]) {
    const r = run([TIMES, s]);
    assert.equal(r.closed, false, s);
    assert.equal(r.extra, 0, s);
  }
  for (const s of ["LITTLE COTTONWOOD CANYON CLOSED", "ROAD CLOSED UNTIL TOMORROW", "AVALANCHE CONTROL"]) {
    assert.equal(run([s]).closed, true, s);
  }
});

test("posted time: only traction law adds minutes", () => {
  assert.equal(run([TIMES, "TRACTION LAW DELAYS SLOW"], { weather: "Heavy Snow" }).extra, 8);
  assert.equal(run([TIMES], { weather: "Heavy Snow", date: SATURDAY_AM }).extra, 0);
});

test("no posted time: worst road cause + worst traffic cause", () => {
  assert.equal(run(["TRACTION LAW DELAYS SLOW"], { weather: "Snow" }).extra, 10 + 20);
  assert.equal(run([], { weather: "Chance Snow Showers", date: SATURDAY_AM }).extra, 10);
});

test("unknown wording is shown, adds nothing", () => {
  const r = run([TIMES, "UPHILL TRAFFIC STOPPING AT SNOWBIRD"]);
  assert.equal(r.closed, false);
  assert.deepEqual(r.items, [{ why: "UDOT sign: UPHILL TRAFFIC STOPPING AT SNOWBIRD", minutes: 0 }]);
});
