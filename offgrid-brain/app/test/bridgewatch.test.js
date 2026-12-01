/* Tests for the bridge alert (0.36.1): the "Bridge" problem sensor and the Home
   Assistant notification when fresh SP PRO data stops. Run: node test/bridgewatch.test.js */
"use strict";
const assert = require("assert");
const { BridgeWatch, tidyHealth, NOTIFICATION_ID } = require("../sources/bridgewatch.js");
const { SplinkPoller } = require("../sources/splink.js");
const { MqttSink } = require("../sinks/mqtt.js");
const Settings = require("../settings.js");
require("../log.js").setLevel("error");

let pass = 0;
const serial = [];
const t = (name, fn) => serial.push([name, fn]);

const T0 = Date.parse("2026-12-02T03:00:00Z");

/** A fake clock, a fake poller (what BridgeWatch reads from SplinkPoller) and a
    notifier that records each call. */
function harness({ thresholdSec = 120, notify = true, health = null, failNotify = 0 } = {}) {
  const h = { clock: T0, calls: [], healthCalls: 0, failNotify };
  h.poller = {
    startedAt: T0, lastFreshAt: T0, lastAnswerAt: T0, lastError: null, source: "http://bridge.invalid/",
    health: async () => { h.healthCalls++; return typeof health === "function" ? health(h) : health; },
  };
  h.notifier = {
    create: async (id, title, message) => {
      if (h.failNotify > 0) { h.failNotify--; throw new Error("socket not open"); }
      h.calls.push({ op: "create", id, title, message });
    },
    dismiss: async (id) => { h.calls.push({ op: "dismiss", id }); },
  };
  h.w = new BridgeWatch({ thresholdSec, notify, notifier: h.notifier, now: () => h.clock });
  h.at = (sec) => { h.clock = T0 + sec * 1000; };
  /** The bridge brings a fresh SP PRO reading now. */
  h.fresh = () => { h.poller.lastFreshAt = h.clock; h.poller.lastAnswerAt = h.clock; };
  h.check = () => h.w.check(h.poller);
  return h;
}
const creates = (h) => h.calls.filter((c) => c.op === "create");

// ---- threshold -------------------------------------------------------------------

t("the sensor turns on only once no fresh reading has arrived for MORE than the threshold", async () => {
  const h = harness();
  h.at(60); assert.strictEqual((await h.check()).problem, false);
  h.at(120); assert.strictEqual((await h.check()).problem, false, "exactly the threshold is not yet a problem");
  h.at(121);
  const s = await h.check();
  assert.strictEqual(s.problem, true);
  assert.strictEqual(s.problemSince, T0, "the outage dates from the last fresh reading");
  assert.strictEqual(Math.round(s.ageSec), 121);
  assert.strictEqual(creates(h).length, 1);
  assert.strictEqual(creates(h)[0].id, NOTIFICATION_ID);
  assert.match(creates(h)[0].message, /2 min/);
});

t("steady fresh readings never raise it", async () => {
  const h = harness();
  for (let s = 3; s <= 600; s += 3) { h.at(s); h.fresh(); assert.strictEqual((await h.check()).problem, false); }
  assert.strictEqual(h.calls.length, 0);
});

t("the threshold is configurable", async () => {
  const h = harness();
  h.w.configure({ thresholdSec: 30, notify: true });
  h.at(31);
  assert.strictEqual((await h.check()).problem, true);
});

t("with no fresh reading since start, the clock runs from when polling started", async () => {
  const h = harness();
  h.poller.lastFreshAt = null; h.poller.lastAnswerAt = null;
  h.at(100); assert.strictEqual((await h.check()).problem, false);
  h.at(130);
  const s = await h.check();
  assert.strictEqual(s.problem, true);
  assert.strictEqual(s.lastFreshAt, null);
  assert.match(creates(h)[0].message, /none since the brain started/);
});

// ---- recovery ----------------------------------------------------------------------

t("a fresh reading ends the outage; the notification is replaced by a 'back' note", async () => {
  const h = harness();
  h.at(200); await h.check();
  h.at(400); h.fresh();
  const s = await h.check();
  assert.strictEqual(s.problem, false);
  assert.strictEqual(s.status, "ok");
  const c = creates(h);
  assert.strictEqual(c.length, 2);
  assert.strictEqual(c[1].id, NOTIFICATION_ID, "same notification id: replaced, not stacked");
  assert.match(c[1].title, /back/);
  assert.match(c[1].message, /7 min/, "says how long readings were missing (0 → 400 s)");
});

t("a rebuilt poller with no reading yet doesn't count as recovery", async () => {
  const h = harness();
  h.at(200); await h.check();
  // Settings changed: a new poller, started now, nothing fresh yet.
  h.poller.startedAt = h.clock; h.poller.lastFreshAt = null;
  h.at(210);
  assert.strictEqual((await h.check()).problem, true);
  h.fresh(); h.at(213);
  assert.strictEqual((await h.check()).problem, false);
});

t("a recovery without a raised notification sends nothing", async () => {
  const h = harness({ notify: false });
  h.at(200); assert.strictEqual((await h.check()).problem, true, "the sensor works without notifications");
  h.at(210); h.fresh(); await h.check();
  assert.strictEqual(h.calls.length, 0);
});

// ---- one notification per outage ---------------------------------------------------

t("one notification per outage, however long it lasts", async () => {
  const h = harness();
  for (let s = 121; s <= 3600; s += 5) { h.at(s); await h.check(); }
  assert.strictEqual(creates(h).length, 1);
  // Back, then a second outage: one more each.
  h.at(3605); h.fresh(); await h.check();
  for (let s = 3610; s <= 4000; s += 5) { h.at(s); await h.check(); }
  const titles = creates(h).map((c) => c.title);
  assert.deepStrictEqual(titles.map((x) => /back/.test(x) ? "back" : "out"), ["out", "back", "out"]);
  assert.strictEqual(h.w.outages, 2);
});

t("a failed notification is retried (no more than once a minute) until it goes through, then not again", async () => {
  const h = harness({ failNotify: 2 });
  h.at(121); await h.check();             // fails
  h.at(130); await h.check();             // too soon to retry
  h.at(182); await h.check();             // fails again
  h.at(243); await h.check();             // goes through
  for (let s = 250; s < 600; s += 5) { h.at(s); await h.check(); }
  assert.strictEqual(creates(h).length, 1);
  assert.strictEqual(h.w.state.notified, true);
});

t("disabling the bridge mid-outage clears the alert and dismisses the notification", async () => {
  const h = harness();
  h.at(200); await h.check();
  const s = await h.w.check(null);
  assert.deepStrictEqual([s.problem, s.status], [false, "disabled"]);
  assert.deepStrictEqual(h.calls.map((c) => c.op), ["create", "dismiss"]);
});

// ---- down vs degraded ----------------------------------------------------------------

t("down: no url answers and /health doesn't either", async () => {
  const h = harness({ health: null });
  h.poller.lastError = { at: T0 + 10000, kind: "fast", message: "http://bridge.invalid/: fetch failed" };
  h.at(121);
  const s = await h.check();
  assert.deepStrictEqual([s.problem, s.status], [true, "down"]);
  assert.strictEqual(s.health, null);
  const a = BridgeWatch.attributes(s);
  assert.strictEqual(a.last_error, "http://bridge.invalid/: fetch failed");
  assert.strictEqual(a.status, "down");
  assert.match(creates(h)[0].message, /No bridge URL is answering/);
});

t("degraded: the bridge answers (HTTP 503) but no fresh SP PRO reading", async () => {
  const h = harness({ health: (hh) => ({ url: "http://bridge.invalid/", http: 503, at: hh.clock,
    body: { status: "degraded", sp_pro: "timeout reading the live block", sp_pro_connected: false } }) });
  h.at(115); h.poller.lastAnswerAt = h.clock;
  h.poller.lastError = { at: h.clock, kind: "fast", message: "http://bridge.invalid/: HTTP 503: fast read failed" };
  h.at(121);
  const s = await h.check();
  assert.deepStrictEqual([s.problem, s.status], [true, "degraded"]);
  const a = BridgeWatch.attributes(s);
  assert.deepStrictEqual(a.health, { status: "degraded", sp_pro: "timeout reading the live block", sp_pro_connected: false });
  assert.strictEqual(a.health_http, 503);
  assert.match(creates(h)[0].message, /answers but brings no fresh/);
  assert.match(creates(h)[0].message, /\/health: degraded \(HTTP 503\)/);
});

t("degraded by /health alone: the probe answers though the reads time out", async () => {
  const h = harness({ health: (hh) => ({ url: "x", http: 200, at: hh.clock, body: { status: "ok" } }) });
  h.at(121);
  assert.strictEqual((await h.check()).status, "degraded");
});

t("splink 0.3.1's richer /health passes through; nested objects and long strings are trimmed", () => {
  const body = { status: "degraded", last_success: "2026-12-02T02:58:00Z", lock_held: true, lock_held_seconds: 42.5,
    sp_pro: { connected: false, error: "x".repeat(500), nested: { deep: 1 } }, list: [1, 2] };
  const tidy = tidyHealth(body);
  assert.strictEqual(tidy.lock_held, true);
  assert.strictEqual(tidy.last_success, "2026-12-02T02:58:00Z");
  assert.strictEqual(tidy.sp_pro.error.length, 200);
  assert.ok(!("nested" in tidy.sp_pro) && !("list" in tidy));
});

t("/health is read at the start of an outage, then every 30 s, and only every 5 min while fine", async () => {
  const h = harness({ health: (hh) => ({ url: "x", http: 200, at: hh.clock, body: { status: "ok" } }) });
  for (let s = 3; s <= 300; s += 3) { h.at(s); h.fresh(); await h.check(); }
  const okCalls = h.healthCalls;
  assert.ok(okCalls <= 2, `while fine: ${okCalls}`);
  h.poller.lastFreshAt = T0 + 300000;
  for (let s = 303; s <= 600; s += 3) { h.at(s); await h.check(); }
  // Outage from 420 s: one at the start, then every 30 s to 600 s.
  assert.ok(h.healthCalls - okCalls >= 6 && h.healthCalls - okCalls <= 8, `${h.healthCalls - okCalls}`);
});

// ---- the poller's side: what counts as fresh, errors, /health --------------------------

function poller() {
  const p = new SplinkPoller({ urls: ["http://bridge.invalid/"], fastSeconds: 3 });
  return p;
}
const realFetch = global.fetch;
function stubFetch(routes) {
  global.fetch = async (url) => {
    const r = routes(String(url));
    if (r instanceof Error) throw r;
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(text), text: async () => text };
  };
}

t("fresh = the SP PRO's reading time advancing; an inverter-only advance doesn't count", async () => {
  const p = poller();
  let fast = { taken_at: "2026-12-02T03:00:00Z", battery_soc_percent: 80, fronius: [{ name: "right", healthy: true, power_watts: 1, taken_at: "2026-12-02T03:00:00Z" }] };
  stubFetch(() => ({ status: 200, body: fast }));
  try {
    await p.pollFast();
    const first = p.lastFreshAt;
    assert.ok(Number.isFinite(first));
    await new Promise((r) => setTimeout(r, 5));
    fast = { ...fast, fronius: [{ ...fast.fronius[0], taken_at: "2026-12-02T03:00:09Z" }] };
    await p.pollFast();
    assert.strictEqual(p.lastFreshAt, first, "the inverter moved on, the SP PRO didn't");
    assert.ok(p.lastAnswerAt > first, "but the bridge did answer");
    fast = { ...fast, taken_at: "2026-12-02T03:00:03Z" };
    await p.pollFast();
    assert.ok(p.lastFreshAt > first);
  } finally { global.fetch = realFetch; }
});

t("degraded bridge: a 503 counts as an answer, and its reason becomes the last error", async () => {
  const p = poller();
  stubFetch(() => ({ status: 503, body: { error: "fast read failed" } }));
  try {
    await p.pollFast();
    assert.ok(Number.isFinite(p.lastAnswerAt));
    assert.strictEqual(p.lastFreshAt, null);
    assert.match(p.lastError.message, /HTTP 503: fast read failed/);
    assert.strictEqual(p.fastSupported, true, "a 503 isn't a missing /fast");
  } finally { global.fetch = realFetch; }
});

t("bridge down: no answer at all, the network error is kept", async () => {
  const p = poller();
  stubFetch(() => new TypeError("fetch failed"));
  try {
    await p.pollFast(); await p.pollOnce();
    assert.strictEqual(p.lastAnswerAt, null);
    assert.match(p.lastError.message, /fetch failed/);
    assert.strictEqual(await p.health(), null);
  } finally { global.fetch = realFetch; }
});

t("health(): old and new JSON shapes on 200 or 503, and a plain-text body", async () => {
  const p = poller();
  try {
    stubFetch(() => ({ status: 503, body: { status: "degraded", sp_pro: "no reply", sp_pro_connected: true } }));
    let h = await p.health();
    assert.deepStrictEqual([h.http, h.body.status, h.body.sp_pro_connected], [503, "degraded", true]);
    stubFetch(() => ({ status: 200, body: { status: "ok", last_success: "2026-12-02T03:00:00Z", lock_held: false } }));
    h = await p.health();
    assert.deepStrictEqual([h.http, h.body.status, h.body.lock_held], [200, "ok", false]);
    stubFetch(() => ({ status: 200, body: "ok\n" }));
    h = await p.health();
    assert.strictEqual(h.body.status, "ok");
    stubFetch((u) => { assert.ok(u.endsWith("/health"), u); return { status: 404, body: { error: "not found" } }; });
    assert.strictEqual(await p.health(), null);
  } finally { global.fetch = realFetch; }
});

t("splink completely down: the fallback timer still evaluates, publishes, and raises the alert", async () => {
  const { Evaluator } = require("../scheduler.js");
  const h = harness({ health: null });
  const p = poller();
  p.startedAt = T0;
  stubFetch(() => new TypeError("fetch failed"));
  let evals = 0, published = 0;
  const ev = new Evaluator({ now: () => h.clock, intervalMs: 5000,
    evaluate: async () => { evals++; return { signature: "same" }; }, publish: () => { published++; } });
  const states = [];
  try {
    // What main.js's setInterval does every tick_seconds: evaluator.timer(), then the bridge check.
    for (let s = 0; s <= 150; s += 5) {
      h.at(s);
      await p.pollFast().catch(() => {});
      await ev.timer();
      states.push(await h.w.check(p));
    }
  } finally { global.fetch = realFetch; }
  assert.strictEqual(evals, 31, "every tick evaluated: nothing fresh drove it");
  assert.strictEqual(published, 31);
  assert.strictEqual(states.findIndex((s) => s.problem), 25, "on from 125 s (> 120 s since polling started)");
  assert.strictEqual(states[states.length - 1].status, "down");
  assert.strictEqual(creates(h).length, 1);
});

// ---- MQTT ---------------------------------------------------------------------------------

t("MQTT: binary_sensor.offgrid_brain_bridge, a 'Bridge' problem sensor with attributes", async () => {
  const sink = new MqttSink({ enabled: true });
  const sent = {}; let attrWrites = 0;
  sink.client = { connected: true, publish: (topic, payload) => { sent[topic] = payload; if (topic.endsWith("/attributes")) attrWrites++; } };
  const h = harness();
  h.at(121);
  const s = await h.check();
  sink.publishBridge(s, BridgeWatch.attributes(s), h.clock);
  const cfg = JSON.parse(sent["homeassistant/binary_sensor/offgrid_brain/bridge/config"]);
  assert.strictEqual(cfg.default_entity_id, "binary_sensor.offgrid_brain_bridge");
  assert.strictEqual(cfg.name, "Bridge");
  assert.strictEqual(cfg.device_class, "problem");
  assert.strictEqual(cfg.has_entity_name, true);
  assert.strictEqual(cfg.json_attributes_topic, "offgrid_brain/bridge/attributes");
  assert.strictEqual(sent["offgrid_brain/bridge"], "ON");
  const a = JSON.parse(sent["offgrid_brain/bridge/attributes"]);
  assert.strictEqual(a.last_fresh_reading, new Date(T0).toISOString());
  assert.strictEqual(a.age_seconds, 121);
  assert.strictEqual(a.threshold_seconds, 120);
  // Only the age changing: attributes aren't rewritten every tick, but once a minute.
  for (let sec = 126; sec <= 176; sec += 5) { h.at(sec); const x = await h.check(); sink.publishBridge(x, BridgeWatch.attributes(x), h.clock); }
  assert.strictEqual(attrWrites, 1);
  h.at(181); const x = await h.check(); sink.publishBridge(x, BridgeWatch.attributes(x), h.clock);
  assert.strictEqual(attrWrites, 2);
  // Recovery changes the state and the attributes at once.
  h.at(185); h.fresh(); const y = await h.check(); sink.publishBridge(y, BridgeWatch.attributes(y), h.clock);
  assert.strictEqual(sent["offgrid_brain/bridge"], "OFF");
  assert.strictEqual(attrWrites, 3);
});

// ---- settings ---------------------------------------------------------------------------

t("settings: alert_seconds (120) and alert_notify (on) by default, and checked", () => {
  const s = Settings.normalise({ splink: { enabled: true, urls: ["http://b/"] } });
  assert.strictEqual(s.splink.alert_seconds, 120);
  assert.strictEqual(s.splink.alert_notify, true);
  assert.deepStrictEqual(Settings.check(s).filter((p) => /alert/.test(p)), []);
  const bad = Settings.normalise({ splink: { alert_seconds: 5, alert_notify: "yes" } });
  assert.strictEqual(Settings.check(bad).filter((p) => /alert/.test(p)).length, 2);
});

(async () => {
  for (const [name, fn] of serial) {
    try { await fn(); pass++; console.log(`  ok  ${name}`); }
    catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
  }
  console.log(`\n${pass} passed`);
})();
