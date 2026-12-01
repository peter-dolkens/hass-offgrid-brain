/* Tests for deciding on fresh data (0.36.0): the evaluation scheduler, the splink
   poller's fresh-reading signal, and the integrations that must not depend on how
   often the brain evaluates. Run: node test/freshness.test.js */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { Evaluator } = require("../scheduler.js");
const { SplinkPoller, fastTakenAt } = require("../sources/splink.js");
const { LoadHistory } = require("../policy/context.js");
const { EnergyMeter, AvailableMeter } = require("../policy/meter.js");
const Dwell = require("../policy/dwell.js");

let pass = 0;
const results = [];
const t = (name, fn) => results.push(Promise.resolve().then(fn).then(
  () => { pass++; console.log(`  ok  ${name}`); },
  (e) => { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }));
// Tests run one after another (each awaits the last), since some fake the clock.
const serial = [];
const ts = (name, fn) => serial.push([name, fn]);
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const tick = () => new Promise((r) => setImmediate(r));

const fastFixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "splink-fast-power.json"), "utf8"));

/** A fake clock and a controllable evaluation. */
function harness({ intervalMs = 5000, signature = () => "same" } = {}) {
  let clock = 1_000_000;
  const h = { evals: [], published: [], active: 0, maxActive: 0, gates: [] };
  h.ev = new Evaluator({
    now: () => clock,
    intervalMs,
    evaluate: async (job) => {
      h.active++; h.maxActive = Math.max(h.maxActive, h.active);
      h.evals.push(job);
      // Held open until the test releases it, so requests can arrive mid-evaluation.
      if (h.hold) await new Promise((r) => h.gates.push(r));
      h.active--;
      return { signature: signature(job, h.evals.length), n: h.evals.length };
    },
    publish: (rec) => h.published.push(rec.n),
    onError: (e) => { h.error = e; },
  });
  h.advance = (ms) => { clock += ms; };
  h.release = () => { const g = h.gates.shift(); if (g) g(); };
  return h;
}

// ---- the scheduler -------------------------------------------------------------

ts("evaluations never overlap; requests during one coalesce into one more run", async () => {
  const h = harness(); h.hold = true;
  const done = h.ev.request("fresh-fast", { meta: { takenAt: 1 } });
  await tick();
  h.ev.request("fresh-fast", { meta: { takenAt: 2 } });
  h.ev.request("fresh-fast", { meta: { takenAt: 3 } });
  h.ev.request("fresh-fast", { meta: { takenAt: 4 } });
  h.release(); await tick(); await tick();
  h.release(); await done;
  assert.strictEqual(h.maxActive, 1, "never two at once");
  assert.strictEqual(h.evals.length, 2, "the three mid-run requests became one run");
  assert.strictEqual(h.evals[1].meta.takenAt, 4, "and it carries the newest reading");
});

ts("a forced publish folded into a pending fresh request is kept", async () => {
  const h = harness(); h.hold = true;
  const done = h.ev.request("fresh-fast");
  await tick();
  h.ev.request("settings", { publish: true });
  h.ev.request("fresh-fast", { meta: { takenAt: 9 } });
  h.release(); await tick(); await tick(); h.release(); await done;
  assert.strictEqual(h.evals.length, 2);
  assert.strictEqual(h.evals[1].publish, true);
  assert.strictEqual(h.evals[1].meta.takenAt, 9);
});

ts("fresh evaluations publish only when the decision changes; the timer publishes the rest", async () => {
  let sig = "a";
  const h = harness({ signature: () => sig });
  await h.ev.request("fresh-fast");                     // first ever: published (nothing published yet)
  h.advance(3000); await h.ev.request("fresh-fast");    // unchanged: not published
  assert.deepStrictEqual(h.published, [1]);
  sig = "b";                                            // e.g. a load shed
  h.advance(100); await h.ev.request("fresh-fast");
  assert.deepStrictEqual(h.published, [1, 3], "a changed decision is published at once");
  h.advance(1000); await h.ev.timer();                  // a fresh evaluation 1.1 s ago: publish only
  assert.strictEqual(h.evals.length, 3, "the timer didn't evaluate");
  assert.deepStrictEqual(h.published, [1, 3, 3], "the timer published the latest evaluation");
});

ts("the timer evaluates when no fresh reading has for a whole interval (bridge down)", async () => {
  const h = harness();
  await h.ev.request("fresh-fast");
  h.advance(5000); await h.ev.timer();
  h.advance(5000); await h.ev.timer();
  assert.deepStrictEqual(h.evals.map((j) => j.reason), ["fresh-fast", "tick", "tick"]);
  assert.ok(h.evals.slice(1).every((j) => j.publish), "fallback ticks always publish");
  assert.strictEqual(h.published.length, 3);
});

ts("a failed evaluation doesn't wedge the scheduler", async () => {
  let n = 0;
  const errs = [];
  const ev = new Evaluator({ intervalMs: 5000, evaluate: async () => { if (++n === 1) throw new Error("boom"); return { signature: "x" }; },
    publish: () => {}, onError: (e) => errs.push(e.message) });
  await ev.request("a");
  await ev.request("b");
  assert.deepStrictEqual(errs, ["boom"]);
  assert.strictEqual(n, 2);
  assert.strictEqual(ev.running, null);
});

ts("every fresh reading in a 3 s poll is decided on, within the evaluation time", async () => {
  // 3 s polls against a 5 s tick: the old loop used ~60% of readings, ~4 s late on average.
  const h = harness();
  const lat = [];
  for (let s = 0; s < 60; s += 3) {
    h.advance(3000);
    const arrived = h.ev.now();
    await h.ev.request("fresh-fast", { meta: { arrivedAt: arrived } });
    lat.push(h.ev.lastStartAt - arrived);
    if (s % 5 === 0) await h.ev.timer();   // the 5 s timer interleaves; it must not add evaluations
  }
  assert.strictEqual(h.evals.length, 20, "one evaluation per reading");
  assert.ok(h.evals.every((j) => j.reason === "fresh-fast"), "the timer never needed to evaluate");
  assert.ok(lat.every((l) => l === 0), "decided as the reading arrived");
});

// ---- the splink poller's fresh-reading signal -------------------------------------

function poller(opts = {}) {
  const fresh = [];
  const p = new SplinkPoller({ urls: ["http://bridge.invalid/"], fastSeconds: 3, onFresh: (f) => fresh.push(f), ...opts });
  p.docs = { fast: null, full: null };
  p.fetchJson = async (url) => {
    const d = url.endsWith("/fast") ? p.docs.fast : p.docs.full;
    if (!d) throw Object.assign(new Error("HTTP 503"), { status: 503 });
    return JSON.parse(JSON.stringify(d));
  };
  return { p, fresh };
}
const fastAt = (iso, inv = iso) => ({ ...fastFixture, taken_at: iso, fronius: fastFixture.fronius.map((i) => ({ ...i, taken_at: inv })) });

t("fastTakenAt is the newest of the SP PRO's and the inverters' times", () => {
  const d = fastAt("2026-12-01T00:00:00Z", "2026-12-01T00:00:02Z");
  assert.strictEqual(fastTakenAt(d), Date.parse("2026-12-01T00:00:02Z"));
  assert.ok(Number.isNaN(fastTakenAt({})));
});

t("onFresh fires when the fast window's timestamp advances, not on a repeat", async () => {
  const { p, fresh } = poller();
  p.docs.fast = fastAt("2026-12-01T00:00:00Z");
  await p.pollFast(); await p.pollFast();               // the bridge hasn't re-read: same document
  p.docs.fast = fastAt("2026-12-01T00:00:03Z");
  await p.pollFast();
  assert.deepStrictEqual(fresh.map((f) => [f.kind, f.takenAt]),
    [["fast", Date.parse("2026-12-01T00:00:00Z")], ["fast", Date.parse("2026-12-01T00:00:03Z")]]);
  assert.ok(fresh.every((f) => Number.isFinite(f.arrivedAt)));
});

t("a failing fast read signals nothing (the fallback tick takes over)", async () => {
  const { p, fresh } = poller();
  await p.pollFast();
  assert.strictEqual(fresh.length, 0);
});

t("the full document signals only while the fast window isn't in use", async () => {
  const full = (iso) => ({ sp_pro: { healthy: true, live_read_at: iso, battery: { soc_percent: 50 } }, fronius: [] });
  const { p, fresh } = poller();
  p.docs.fast = fastAt("2026-12-01T00:00:00Z");
  await p.pollFast();
  p.docs.full = full("2026-12-01T00:00:01Z");
  await p.pollOnce();
  assert.deepStrictEqual(fresh.map((f) => f.kind), ["fast"], "fast is answering: the full read adds nothing faster");
  p.docs.fast = null;
  await p.pollFast();                                   // fast now failing
  p.docs.full = full("2026-12-01T00:02:00Z");
  await p.pollOnce();
  assert.deepStrictEqual(fresh.map((f) => f.kind), ["fast", "full"]);
  const off = poller({ fastSeconds: 0 });
  off.p.docs.full = full("2026-12-01T00:00:01Z");
  await off.p.pollOnce();
  assert.deepStrictEqual(off.fresh.map((f) => f.kind), ["full"], "fast window off: the full read drives decisions");
});

t("a bridge clock set far back starts the comparison again", async () => {
  const { p, fresh } = poller();
  p.docs.fast = fastAt("2026-12-01T12:00:00Z"); await p.pollFast();
  p.docs.fast = fastAt("2026-12-01T11:59:58Z"); await p.pollFast();   // jitter: ignored
  p.docs.fast = fastAt("2026-12-01T09:00:00Z"); await p.pollFast();   // clock reset: accepted
  p.docs.fast = fastAt("2026-12-01T09:00:03Z"); await p.pollFast();
  assert.strictEqual(fresh.length, 3);
});

// ---- integrations in wall-clock time, not per evaluation -------------------------

const integrateAt = (stepSec, hours, kw) => {
  const h = new LoadHistory(7, 20);
  for (let s = 0; s <= hours * 3600; s += stepSec) h.integrate(s * 1000, "2026-12-01", kw);
  return h.current.kwh;
};

t("daily load (autonomy) is the same whether evaluated every 5 s, 3 s or irregularly", () => {
  close(integrateAt(5, 1, 2), 2, 1e-9);
  close(integrateAt(3, 1, 2), 2, 1e-9);
  const h = new LoadHistory(7, 20);
  let ms = 0;
  const steps = [3000, 1200, 5000, 2900, 4100, 3300];
  for (let i = 0; ms < 3600 * 1000; i++) { h.integrate(ms, "2026-12-01", 2); ms += steps[i % steps.length]; }
  h.integrate(3600 * 1000, "2026-12-01", 2);
  close(h.current.kwh, 2, 1e-9);
});

t("daily load counts nothing on the first call, and caps a gap at 60 s", () => {
  const h = new LoadHistory(7, 20);
  h.integrate(0, "2026-12-01", 3);
  assert.strictEqual(h.current.kwh, 0);
  h.integrate(3600 * 1000, "2026-12-01", 3);           // an hour's stall: 60 s counted
  close(h.current.kwh, 3 * 60 / 3600);
});

t("energy meters integrate the same at any evaluation rate", () => {
  for (const step of [5000, 3000, 1700]) {
    const m = new EnergyMeter(); m.seed({ batteryOutKwh: 0 });
    m.add(0, { batteryKw: -1 }, { batteryOutKwh: 1 });
    for (let ms = step; ms <= 600000; ms += step) m.add(ms, { batteryKw: -1 }, { batteryOutKwh: 1 });
    const last = Math.floor(600000 / step) * step;
    close(m.counters.batteryOutKwh.pending, last / 3600000, 1e-9);
    const a = new AvailableMeter();
    for (let ms = 0; ms <= 600000; ms += step) a.add(ms, 6, 2);
    close(a.total, 6 * last / 3600000, 1e-9);
  }
});

t("the dwell rule at a charge rung is wall-clock: sampling density doesn't change it", () => {
  for (const step of [5000, 2000]) {
    const hist = [];
    for (let ms = 0; ms <= 65000; ms += step) hist.push([ms, 99.9]);
    if (hist[hist.length - 1][0] !== 65000) hist.push([65000, 99.9]);
    assert.strictEqual(Dwell.reached(100, hist), true, `65 s at 0.1% below, every ${step} ms`);
    assert.strictEqual(Dwell.reached(100, hist.filter(([ms]) => ms >= 15000)), false, `50 s isn't enough, every ${step} ms`);
  }
});

(async () => {
  for (const [name, fn] of serial) t(name, fn), await results[results.length - 1];
  await Promise.all(results);
  console.log(`\n${pass} passed`);
})();
