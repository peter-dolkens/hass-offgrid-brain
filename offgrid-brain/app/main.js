/* Off-Grid Brain — entry point.

   Each evaluation: read sources -> build context -> walk the dispatch list -> actuate.
   An evaluation runs as soon as the splink bridge brings a newer reading (its fast
   window's timestamp advancing), and on the fixed tick when none has (scheduler.js).
   MQTT / Home Assistant state is published on the fixed tick, and at once when what
   the brain decided changes.

   SAFE MODE is the important part. Battery SoC is the input every charge rung and
   the whole autonomy signal depend on. If it is missing or stale we must NOT guess
   optimistically: on an off-grid system an over-optimistic SoC flattens the bank.
   So an unreadable SoC is treated as "at reserve", which collapses the reachable
   depth of the list to the non-sheddable top entries and sheds everything else.
   Fail-safe here means fail-austere.

   Configuration comes from two places. The add-on options hold only the log level
   and the MQTT credentials. Everything else is
   in /config/settings.json and /config/policy.json, edited from the web panel and
   applied live through applySettings() / applyPolicy(). */
"use strict";
const fs = require("fs");
const log = require("./log.js");
const { loadOptions, loadPolicy, check, validate, mergeDeviceOptions, POLICY_PATH } = require("./config.js");
const Settings = require("./settings.js");
const { HAClient } = require("./sources/ha.js");
const { InverterSet } = require("./sources/inverters.js");
const { readBattery, batteryEntities } = require("./sources/battery.js");
const { SplinkPoller } = require("./sources/splink.js");
const { BridgeWatch, haNotifier } = require("./sources/bridgewatch.js");
const { SolarForecast, CompareForecast, withRange } = require("./sources/forecast.js");
const { StormWatch } = require("./sources/storm.js");
const { EcowittPoller } = require("./sources/ecowitt.js");
const { SolarEstimator, isUnconstrained } = require("./policy/solar.js");
const { pick, STALE_SEC } = require("./sources/pick.js");
const { Actuator } = require("./sinks/actuator.js");
const { MqttSink, resolveBroker } = require("./sinks/mqtt.js");
const { decide } = require("./policy/dispatch.js");
const { buildContext, LoadHistory } = require("./policy/context.js");
const { Recorder, projectRange, loadProfile, learnOverhead } = require("./policy/timeline.js");
const { EnergyMeter, AvailableMeter } = require("./policy/meter.js");
const { HourLog } = require("./policy/hourlog.js");
const Dwell = require("./policy/dwell.js");
const { IrradianceGuard } = require("./policy/irrguard.js");
const { startServer, savePolicy } = require("./web/server.js");
const { ClimateBrain } = require("./climate/index.js");
const { Evaluator } = require("./scheduler.js");
const VERSION = require("./package.json").version;

const STATE_PATH = "/data/brain-state.json";

/* The battery as the brain uses it, after charge calibration: if wear means it now
   only charges to N% of its original capacity, its usable capacity is N% of it. The
   reported SoC is rescaled to match (rescaleSoc), so N% reads as 100% everywhere. */
function calibrated(battery) {
  const cal = Number.isFinite(battery.charge_calibration_pct) ? battery.charge_calibration_pct : 100;
  return { ...battery, capacity_kwh: (battery.capacity_kwh * cal) / 100 };
}
function rescaleSoc(raw, battery) {
  const cal = Number.isFinite(battery.charge_calibration_pct) ? battery.charge_calibration_pct : 100;
  return Number.isFinite(raw) ? Math.min(100, (raw * 100) / cal) : raw;
}
const TIMELINE_PATH = "/data/timeline.json";
// Forecast against actual, one row an hour, kept for good (backed up with the config).
const HISTORY_DIR = process.env.HISTORY_DIR || "/config/history";
const TIMELINE_SAVE_MS = 5 * 60 * 1000;
// What the climate brain has learned (preferences, occupancy, thermal models, meters).
const CLIMATE_PATH = process.env.CLIMATE_STATE_PATH || "/data/climate.json";
const OUTLOOK_MS = 15 * 60 * 1000;
/** The climate brain's learning. An unreadable file is set aside as .corrupt (not
    lost, not fatal) and learning starts again. */
function loadClimate() {
  let raw;
  try { raw = fs.readFileSync(CLIMATE_PATH, "utf8"); } catch { return {}; }
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("not an object");
    return s;
  } catch (e) {
    try { fs.renameSync(CLIMATE_PATH, `${CLIMATE_PATH}.corrupt`); } catch { /* best effort */ }
    log.error(`climate: ${CLIMATE_PATH} is unreadable (${e.message}); kept as climate.json.corrupt, learning starts again`);
    return {};
  }
}
/** A climate brain from saved state, or a fresh one if that state can't be used. */
function makeClimate(ha) {
  try { return new ClimateBrain({ ha, state: loadClimate() }); }
  catch (e) {
    log.error("climate: saved learning couldn't be loaded; starting fresh", e.stack || e.message);
    try { fs.renameSync(CLIMATE_PATH, `${CLIMATE_PATH}.corrupt`); } catch { /* best effort */ }
    return new ClimateBrain({ ha });
  }
}
function saveClimate(c) {
  try { fs.writeFileSync(`${CLIMATE_PATH}.tmp`, JSON.stringify(c.toJSON())); fs.renameSync(`${CLIMATE_PATH}.tmp`, CLIMATE_PATH); }
  catch (e) { log.warn("could not persist the climate brain's learning", e.message); }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")); } catch { return {}; }
}
function saveState(s) {
  try { fs.writeFileSync(STATE_PATH, JSON.stringify(s)); } catch (e) { log.warn("could not persist state", e.message); }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function main() {
  const opt = loadOptions();
  log.setLevel(opt.log_level || "info");

  let settings = Settings.loadSettings(opt);
  for (const p of Settings.check(settings)) log.warn(`settings: ${p}`);

  log.info("=".repeat(64));
  log.info(`Off-Grid Brain ${VERSION} — ${settings.dry_run ? "DRY RUN (actuating nothing)" : "LIVE CONTROL"}`);

  let policy = loadPolicy();
  // Devices used to take their switch/sensor/dwell from the add-on options.
  if (mergeDeviceOptions(policy, opt.devices)) {
    try { savePolicy(POLICY_PATH, policy); log.info("moved device switches from the add-on options into policy.json"); }
    catch (e) { log.warn(`could not save policy.json: ${e.message}`); }
  }
  for (const p of validate(policy)) log.warn(`policy: ${p}`);

  // ---- long-lived parts ----------------------------------------------------
  const ha = new HAClient({ token: process.env.SUPERVISOR_TOKEN });
  ha.connect();
  // Hourly PV forecast from whatever forecast integrations the Energy dashboard has.
  const forecast = new SolarForecast({ ha });
  // The climate brain: zones planned and offered to the ladder as comfort levels.
  const climate = makeClimate(ha);
  ha.onReady = () => {
    forecast.refresh().catch((e) => log.warn("solar forecast unavailable", e.message));
    climate.seed().catch((e) => log.warn("climate: history seed failed", e.message));
  };
  const configureClimate = (next) => {
    try { climate.configure(next.climate, { toutEntity: next.sources.outdoor_temp }); }
    catch (e) { log.error("climate: settings couldn't be applied; climate is off until they can", e.stack || e.message); climate.configure({ enabled: false }); }
  };
  forecast.start();
  // A second forecast (Solcast) logged beside the first, for comparison only.
  const compareForecast = new CompareForecast({ ha, prefix: settings.sources.compare_forecast });
  // Storm signal: BoM warnings and forecast, Blitzortung lightning (sources/storm.js).
  const storm = new StormWatch({ ha, sources: settings.sources, ...settings.storm });

  const mqttCfg = opt.mqtt || {};
  const mqttSink = new MqttSink({
    enabled: mqttCfg.enabled,
    discoveryPrefix: mqttCfg.discovery_prefix,
    broker: mqttCfg.enabled ? await resolveBroker(mqttCfg, process.env.SUPERVISOR_TOKEN) : null,
  });
  mqttSink.connect();

  const actuator = new Actuator({ ha, devices: policy.devices, dryRun: settings.dry_run });
  const saved = loadState();
  mqttSink.restoreZones(saved.mqttZones);
  let history = LoadHistory.fromJSON(saved.history, settings.autonomy.window_days, settings.autonomy.seed_load_kwh);
  // Per-array factors learned so far (irradiance -> available kW) survive restarts.
  const estimator = new SolarEstimator({ state: saved.solar });
  // The Live timeline's last day, one sample a minute. Written every few minutes,
  // not every tick: it's ~200 kB.
  const recorder = Recorder.load(TIMELINE_PATH);
  // Lifetime battery, load and generator energy from the SP PRO's daily counters,
  // corrected for their midnight reset (policy/meter.js).
  const meter = new EnergyMeter(saved.meter);
  // What the arrays could have generated, lifetime (policy/meter.js).
  const availMeter = new AvailableMeter(saved.available);
  const hourLog = new HourLog({ dir: HISTORY_DIR, state: saved.hourlog });
  // Holds the last good irradiance through a blocked sensor (a bird, 10 Nov 12:53).
  const irrGuard = IrradianceGuard.fromJSON(saved.irrguard);
  let loggedHour = null;
  const startedAt = Date.now();
  let timelineSavedAt = Date.now();

  // ---- parts rebuilt when their settings change ------------------------------
  let splink = null, ecowitt = null, timer = null;
  const inverters = new InverterSet({ ha });   // each solar inverter, read through its own integration
  let limits = null;
  // The bridge alert: a problem sensor and a notification when fresh data stops.
  const bridgeWatch = new BridgeWatch({ notifier: haNotifier(ha) });
  let bridgeState = null, bridgeBusy = false;
  /** Runs on the fixed timer, apart from the evaluations, so it still works with the
      bridge completely down (when nothing else drives the brain but that timer). */
  async function watchBridge() {
    if (bridgeBusy) return;
    bridgeBusy = true;
    try {
      bridgeState = await bridgeWatch.check(settings.splink.enabled ? splink : null);
      mqttSink.publishBridge(bridgeState, BridgeWatch.attributes(bridgeState));
      if (snapshot) snapshot.bridge = bridgeState;
    } catch (e) { log.warn("bridge alert check failed", e.stack || e.message); }
    finally { bridgeBusy = false; }
  }

  function trackEntities() {
    ha.track(Object.entries(settings.sources).filter(([k, v]) => v && k !== "compare_forecast" && k !== "storm_forecast").map(([, v]) => v));
    storm.configure({ sources: settings.sources, ...settings.storm });
    ha.track(storm.entities());
    compareForecast.setPrefix(settings.sources.compare_forecast);
    ha.track(compareForecast.entities);
    ha.track(policy.devices.flatMap((d) => [d.switch, d.power_sensor]).filter(Boolean));
    ha.track(inverters.entities());
    ha.track(batteryEntities(settings.battery));
    ha.track(climate.entities());
  }

  /** Make `next` the settings in force, rebuilding only what changed. */
  function applySettings(next, prev = null) {
    settings = next;
    const changed = (k) => !prev || !same(prev[k], next[k]);

    if (changed("dry_run")) {
      actuator.dryRun = next.dry_run;
      if (prev) log.warn(`control mode changed from the web panel: ${next.dry_run ? "DRY RUN" : "LIVE CONTROL"}`);
    }
    // tick_hours is the horizon the charge-rung headroom cap is spread over: a fixed
    // span of wall-clock time (the nominal tick), not the time since the last evaluation.
    limits = { ...calibrated(next.battery), tick_hours: next.tick_seconds / 3600 };
    if (prev && changed("autonomy")) {
      history = LoadHistory.fromJSON(history.toJSON(), next.autonomy.window_days, next.autonomy.seed_load_kwh);
    }
    bridgeWatch.configure({ thresholdSec: next.splink.alert_seconds, notify: next.splink.alert_notify });
    // The alert's own settings don't need the poller rebuilt.
    const pollerOf = (s) => s && s.splink && { ...s.splink, alert_seconds: 0, alert_notify: false };
    if (!prev || !same(pollerOf(prev), pollerOf(next))) {
      if (splink) splink.stop();
      splink = new SplinkPoller({
        urls: next.splink.urls, pollSeconds: next.splink.poll_seconds, fastSeconds: next.splink.fast_seconds,
        // A newer reading is decided on straight away, not on the next tick.
        onFresh: (f) => evaluator.request(`fresh-${f.kind}`, { meta: f }),
      });
      if (next.splink.enabled) splink.start();
    }
    if (changed("ecowitt")) {
      if (ecowitt) ecowitt.stop();
      ecowitt = new EcowittPoller({ urls: next.ecowitt.urls, pollSeconds: next.ecowitt.poll_seconds });
      if (next.ecowitt.enabled) ecowitt.start();
    }
    if (changed("solar")) inverters.configure(next.solar.inverters);
    if (changed("climate") || changed("sources")) {
      configureClimate(next);
      if (prev) climate.seed().catch((e) => log.warn("climate: history seed failed", e.message));
    }
    if (changed("tick_seconds")) {
      evaluator.intervalMs = next.tick_seconds * 1000;
      if (timer) clearInterval(timer);
      timer = setInterval(() => { evaluator.timer(); watchBridge(); }, next.tick_seconds * 1000);
    }
    trackEntities();
  }

  function applyPolicy(p) {
    policy = p;
    actuator.setDevices(p.devices);
    trackEntities();
    for (const w of validate(policy)) log.warn(`policy: ${w}`);
  }

  // ---- web UI (ingress) ----------------------------------------------------
  // What the UI shows is exactly what the last tick decided, plus the context it
  // decided in, so a candidate policy can be previewed against the same moment.
  let snapshot = { starting: true, version: VERSION, dryRun: settings.dry_run };
  let lastCtx = null;
  let lastRunning = new Set();   // devices running after the last walk, for hysteresis
  let socHistory = [];           // recent [ms, soc], for the dwell rule at charge rungs
  let lastTick = null;   // what the timeline's projection starts from
  let lastStorm = {};    // the storm variables last tick, to log their changes
  let lastWalked = null; // the policy as last walked: climate entries expanded
  let outlookAt = 0, climateSavedAt = Date.now();
  function timeline() {
    const now = Date.now();
    const past = recorder.since(now - 24 * 3600 * 1000);
    const devices = (lastWalked || policy).devices.map((d) => ({ id: d.id, name: d.name || d.id, kw: d.kw, important: d.important !== false, climate: d.climate || null }));
    const floors = [...new Set(policy.list.filter((e) => e.type === "charge" && e.to < 100).map((e) => e.to))].sort((a, b) => a - b);
    // What the forecast said for the past day's hours, to set beside what the sun gave.
    let pastForecast = [];
    // With the same low/high as the projection: Solcast's range as it stood, applied to it.
    try {
      pastForecast = withRange(hourLog.pastForecast(now - 25 * 3600 * 1000, now),
        hourLog.pastForecast(now - 25 * 3600 * 1000, now, "solcast"), { capKw: lastTick ? lastTick.acTotalKw : Infinity });
    } catch (e) { log.debug("past forecast unavailable", e.message); }
    const base = { now, from: now - 24 * 3600 * 1000, to: now + 24 * 3600 * 1000, battery: calibrated(settings.battery), floors, devices, past, pastForecast };
    if (!lastTick) return { ...base, future: [] };
    const { future, overheadKw, ranged } = projectFuture(now, past);
    return { ...base, future, overheadKw, forecast: lastTick.forecast, ranged };
  }
  /** The next 24 h projected (low/middle/high), with climate's planned load. */
  function projectFuture(now, past = recorder.since(now - 24 * 3600 * 1000)) {
    const overheadKw = learnOverhead(recorder.all());
    // The forecast with Solcast's low/high range; the plan is made on the low case.
    const ranged = withRange(forecast.between(now - 3600 * 1000, now + 25 * 3600 * 1000),
      compareForecast.entities.length ? compareForecast.hourly() : [], { capKw: lastTick.acTotalKw });
    if (climate.enabled) climate.setPastTout(past);
    const future = projectRange({
      now, soc: lastTick.soc, ctx: lastTick.ctx, policy, limits, battery: calibrated(settings.battery),
      forecast: ranged,
      // Climate projects its own load, so its recorded draw comes out of the profile.
      load: loadProfile(past, lastTick.loadKw, { lessClimate: climate.enabled }),
      expand: climate.enabled ? (t, c, start) => { try { return climate.expandAt(policy, t, c, start); } catch { return policy; } } : null,
      autonomy: lastTick.autonomy,
      overheadKw,
      running: lastRunning,
      history: socHistory,
    });
    return { future, overheadKw, ranged: ranged.some((h) => h.low !== h.kwh || h.high !== h.kwh) };
  }
  const summarise = (r) => ({
    trace: r.trace, decisions: r.decisions, floorPct: r.floorPct, chargeKw: r.charge,
    deficitKw: r.deficitKw, budgetKw: r.budget, errors: r.errors,
  });
  startServer({
    port: Number(process.env.INGRESS_PORT) || 8099,
    allowAny: process.env.BRAIN_UI_ALLOW_ANY === "1",
    policyPath: POLICY_PATH,
    getState: () => snapshot,
    getPolicy: () => policy,
    check,
    preview: (p) => {
      if (!lastCtx) return null;
      let walk = p;
      try { walk = climate.expand(p); } catch (e) { log.warn("climate: preview without climate", e.message); }
      return summarise(decide(walk, lastCtx, limits, lastRunning, socHistory));
    },
    apply: (p) => { applyPolicy(p); runTick("policy"); },   // show the new policy's decisions straight away
    settingsPath: Settings.SETTINGS_PATH,
    getSettings: () => settings,
    // Problems normalising would hide are checked on the settings as submitted.
    checkSettings: (s) => [...Settings.checkRaw(s), ...Settings.check(Settings.normalise(s))],
    applySettings: (s) => {
      const next = Settings.normalise(s);
      Settings.save(next);
      applySettings(next, settings);
      log.info("settings updated from the web UI (previous kept as settings.json.bak)");
      runTick("settings");
    },
    listEntities: () => ha.listEntities(),
    resetClimate: (b) => resetClimate({ zone: b.zone || null, parts: b.parts || "all",
      reseedSince: b.reseed_since ? Date.parse(b.reseed_since) : null }, "the web panel"),
    getTimeline: timeline,
    getHistory: (days) => hourLog.read(days),
  });

  /** Forget climate learning (from the panel, or a button in Home Assistant). */
  function resetClimate(opts, from) {
    if (opts.reseedSince != null && !Number.isFinite(opts.reseedSince)) throw new Error("re-seed date isn't a date");
    const r = climate.reset(opts);
    log.info(`climate learning reset from ${from}: ${r.parts.join(", ")} for ${r.zones.join(", ")}`);
    saveClimate(climate);
    if (opts.reseedSince != null) climate.seed().catch((e) => log.warn("climate: history seed failed", e.message));
    return r;
  }
  mqttSink.onCommand = (cmd, payload) => {
    if (payload !== "PRESS") return;
    if (cmd === "climate_reset_learning") resetClimate({ parts: "all" }, "Home Assistant (all zones)");
    const m = /^climate_([a-z0-9_]+)_reset_learning$/.exec(cmd);
    if (m) resetClimate({ zone: m[1], parts: "all" }, `Home Assistant (${m[1]})`);
  };

  // ---- evaluation ------------------------------------------------------------
  let lastSignature = null, lastInfoAt = 0;
  const HEARTBEAT_MS = 5 * 60 * 1000;
  /** Evaluate now and publish the result (the web panel's edits, start-up). */
  function runTick(reason = "now") { evaluator.request(reason, { publish: true }); }

  // How quickly fresh readings are decided on, summarised in the log every 5 min.
  const fastStats = { n: 0, decideMs: 0, decideMax: 0, ageMs: 0, ageMax: 0, evalMs: 0, evals: 0, timer: 0, since: Date.now() };
  let lastEval = null;   // the last evaluation's timing, for /api/state
  function noteEvaluation(job, startedMs, decidedMs) {
    fastStats.evals++;
    fastStats.evalMs += Date.now() - startedMs;
    if (job.reason === "tick") fastStats.timer++;
    lastEval = { reason: job.reason, at: new Date(decidedMs).toISOString(), evalMs: Date.now() - startedMs };
    const m = job.meta;
    if (m && Number.isFinite(m.arrivedAt)) {
      // arrival -> decision: the brain's own delay. reading age: from when the bridge
      // read the hardware (two clocks, so approximate).
      const decide = decidedMs - m.arrivedAt, age = Number.isFinite(m.takenAt) ? decidedMs - m.takenAt : NaN;
      fastStats.n++;
      fastStats.decideMs += decide; fastStats.decideMax = Math.max(fastStats.decideMax, decide);
      if (Number.isFinite(age)) { fastStats.ageMs += age; fastStats.ageMax = Math.max(fastStats.ageMax, age); }
      Object.assign(lastEval, { arrivalToDecisionMs: decide, readingAgeMs: age, takenAt: new Date(m.takenAt).toISOString() });
    }
    if (Date.now() - fastStats.since >= HEARTBEAT_MS) {
      const mins = (Date.now() - fastStats.since) / 60000, n = fastStats.n;
      log.info(`evaluations: ${fastStats.evals} in ${mins.toFixed(1)} min (${n} on fresh readings, ${fastStats.timer} on the fallback tick), ` +
        `${(fastStats.evalMs / Math.max(1, fastStats.evals)).toFixed(0)} ms each` +
        (n ? `; fresh reading -> decision mean ${(fastStats.decideMs / n).toFixed(0)} ms (max ${fastStats.decideMax.toFixed(0)}),` +
             ` reading age at decision mean ${(fastStats.ageMs / n / 1000).toFixed(2)} s (max ${(fastStats.ageMax / 1000).toFixed(2)})` : ""));
      Object.assign(fastStats, { n: 0, decideMs: 0, decideMax: 0, ageMs: 0, ageMax: 0, evalMs: 0, evals: 0, timer: 0, since: Date.now() });
    }
  }

  /** Publish one evaluation's record to MQTT / Home Assistant, and persist state. */
  function publish(rec) {
    mqttSink.publishTick(rec.tick);
    mqttSink.publishClimate(rec.climate);
    saveState({ history: history.toJSON(), solar: estimator.toJSON(), meter: meter.toJSON(), available: availMeter.toJSON(), hourlog: hourLog.toJSON(), irrguard: irrGuard.toJSON(), mqttZones: mqttSink.zonesJSON(), updated: rec.time });
  }

  const evaluator = new Evaluator({
    evaluate: (job) => tick(job),
    publish,
    intervalMs: settings.tick_seconds * 1000,
    onError: (e) => log.error("evaluation failed", e.stack || e.message),
  });

  async function tick(job = { reason: "now" }) {
    const startedMs = Date.now();
    const now = new Date();
    const { sources } = settings;
    const battery = calibrated(settings.battery);
    const tickSec = settings.tick_seconds;
    const dryRun = settings.dry_run;

    // Each input takes the first FRESH reading, most direct path first.
    const sp = settings.splink.enabled ? splink.readings : {};

    // One-time: pre-0.10 settings had a single AC rating for every inverter.
    const migrated = Settings.migrateSolar(settings, sp.inverters);
    if (migrated) {
      Settings.save(migrated);
      applySettings(migrated, settings);
      log.info(`solar: gave each inverter its own entry (${migrated.solar.inverters.map((i) => i.id).join(", ")}); edit them in Settings`);
    }
    // Solar: the configured inverters, each through its own integration. Their
    // sum is delivered PV when every live one has a fresh reading.
    const inv = inverters.read(sp);
    const liveInv = inv.filter((i) => i.live);
    const invSum = liveInv.length && liveInv.every((i) => Number.isFinite(i.powerKw.value) && i.powerKw.ageSec < STALE_SEC)
      ? { value: liveInv.reduce((t, i) => t + i.powerKw.value, 0), ageSec: Math.max(...liveInv.map((i) => i.powerKw.ageSec)) }
      : null;

    // The battery: SoC, house load, battery power and energy, through its integration.
    const batt = readBattery(battery, sp, ha);
    // SoC as the brain uses it: rescaled by the charge calibration (a no-op at 100).
    const socRaw = pick([[batt.source, batt.soc]]);
    const socEnt = { ...socRaw, value: rescaleSoc(socRaw.value, settings.battery) };
    const loadEnt = pick([[batt.source, batt.loadKw]]);
    // With no inverters configured, fall back to the bridge's own PV total.
    const pvEnt = pick([["inverters", invSum], ["splink", inv.length ? null : sp.pvKw]]);
    const pvAge = pvEnt.ageSec;
    // Outdoor temperature: a mapped entity, else the Ecowitt gateway's own reading.
    const toutEnt = pick([["ha", ha.number(sources.outdoor_temp)], ["ecowitt", settings.ecowitt.enabled ? ecowitt.outdoorTemp : null]]);
    // Solar forecast: a mapped entity overrides; otherwise HA's Energy forecasts.
    const fcEnt = ha.energyKwh(sources.pv_forecast_today);
    const fc = forecast.read(now.getTime());
    const fcFresh = fc.ageSec < 3 * 3600;
    const forecastKwh = Number.isFinite(fcEnt.value) ? fcEnt.value : fcFresh ? fc.worstDayKwh : NaN;
    const forecastNext24Kwh = Number.isFinite(fcEnt.value) ? fcEnt.value : fcFresh ? fc.next24Kwh : NaN;

    // --- fail-austere on a missing/stale SoC ---
    const socUsable = Number.isFinite(socEnt.value) && socEnt.ageSec < STALE_SEC;
    const safeMode = !socUsable;
    const soc = socUsable ? socEnt.value : battery.reserve_pct;
    if (safeMode) {
      const configured = battery.source !== "none";
      log.warn(`SAFE MODE — battery SoC ${configured ? "unavailable or stale" : "not configured"}${Number.isFinite(socEnt.ageSec) ? ` (newest reading ${socEnt.ageSec.toFixed(0)}s old)` : ""}; assuming reserve (${battery.reserve_pct}%) and shedding all discretionary load`);
    }

    const loadKw = Number.isFinite(loadEnt.value) && loadEnt.ageSec < STALE_SEC ? loadEnt.value : NaN;
    // Over the time since the last evaluation, which varies now (not a fixed tick).
    history.integrate(now.getTime(), now.toISOString().slice(0, 10), loadKw);

    // Energy counters for the Energy dashboard. Through the bridge, the SP PRO's daily
    // counters are turned into lifetime ones (its reset corrected); the first time
    // they start from today's figures so the switch doesn't look like a counter
    // reset. An "ha" battery keeps its own entities.
    let energy = batt.energy;
    if (battery.source === "bridge") {
      if (!meter.seeded) {
        const e = batt.energy || {}, v = (k) => (e[k] && Number.isFinite(e[k].value) ? e[k].value : NaN);
        const have = ["batteryInKwh", "batteryOutKwh", "loadKwh"].every((k) => Number.isFinite(v(k)));
        if (have || Date.now() - startedAt > 120 * 1000) {
          meter.seed({ batteryInKwh: v("batteryInKwh"), batteryOutKwh: v("batteryOutKwh"), loadKwh: v("loadKwh"), generatorKwh: v("generatorKwh") });
          log.info(`energy meters started at in ${meter.totals.batteryInKwh.toFixed(3)} / out ${meter.totals.batteryOutKwh.toFixed(3)} / load ${meter.totals.loadKwh.toFixed(3)} kWh`);
        }
      }
      const fresh = (r) => (r && r.ageSec < STALE_SEC ? r.value : NaN);
      const e = batt.energy || {}, val = (k) => (e[k] ? e[k].value : NaN);
      meter.add(now.getTime(), { batteryKw: fresh(batt.batteryKw), loadKw, generatorKw: fresh(batt.generatorKw) },
        { batteryInKwh: val("batteryInKwh"), batteryOutKwh: val("batteryOutKwh"), loadKwh: val("loadKwh"), generatorKwh: val("generatorKwh") });
      const none = { value: NaN, ageSec: Infinity };
      energy = meter.seeded ? meter.readings() : { batteryInKwh: none, batteryOutKwh: none, loadKwh: none, generatorKwh: none };
    }

    // --- available solar ---
    // Off grid the inverters are throttled to the load once the battery is full,
    // so delivered PV understates the sun. Estimate what each array COULD give
    // from irradiance, learning each array's factor while it's unthrottled.
    const irrEnt = pick([["ecowitt", ecowitt.irradiance], ["ha", ha.number(sources.irradiance)]]);
    const pvDelivered = Number.isFinite(pvEnt.value) && pvAge < STALE_SEC ? pvEnt.value : NaN;
    // A sudden near-total drop nothing else agrees with is a blocked sensor: hold the
    // last good level (policy/irrguard.js) and log the event.
    const irrRaw = irrEnt.ageSec < STALE_SEC ? irrEnt.value : NaN;
    const hourStart = Math.floor(now.getTime() / 3600000) * 3600000;
    const fcNow = forecast.between(hourStart, hourStart + 3600000)[0];
    const guarded = irrGuard.filter(now.getTime(), irrRaw, {
      forecastKw: fcNow ? fcNow.kwh : NaN, deliveredKw: pvDelivered,
      kwp: inv.reduce((t, i) => t + (Number.isFinite(i.kwp) ? i.kwp : 0), 0),
    });
    if (guarded.event) {
      const e = guarded.event;
      if (e.type === "start") log.warn(`irradiance: ${e.reading_wm2} W/m² after ${e.held_wm2}: looks like a blocked sensor; holding ${e.held_wm2} W/m²`);
      else log.info(`irradiance: sensor block over after ${e.minutes} min (${e.how}; lowest ${e.lowest_wm2} W/m²)`);
      hourLog.event({ kind: "irradiance_blocked", ...e });
    }
    const irradiance = guarded.value;
    // Each inverter's own array size and AC rating (kWp falls back to what its
    // source reports). An inverter with no live reading still adds capacity.
    const arrays = inv.map((i) => ({
      key: i.id, name: i.name, kwp: i.kwp, acKw: i.acKw, source: i.source,
      kw: i.live && i.powerKw.ageSec < STALE_SEC ? i.powerKw.value : NaN,
    }));
    const unconstrained = isUnconstrained({
      socPct: socUsable ? socEnt.value : NaN,
      batteryKw: batt.batteryKw.ageSec < STALE_SEC ? batt.batteryKw.value : NaN,
      pvKw: pvDelivered,
      loadKw, chargeLimitKw: batt.chargeLimitKw,
    });
    estimator.learn({ now, irradiance, inverters: arrays, unconstrained });
    const perArray = Number.isFinite(irradiance) ? estimator.estimate({ now, irradiance, inverters: arrays }) : [];
    const pvAvailable = perArray.length && perArray.every((a) => Number.isFinite(a.availableKw))
      ? perArray.reduce((t, a) => t + a.availableKw, 0) : NaN;
    // Dispatch spends what the sun can give, not just what was delivered.
    const pvKw = Number.isFinite(pvAvailable) ? Math.max(pvDelivered || 0, pvAvailable) : pvDelivered;
    availMeter.add(now.getTime(), pvAvailable, pvDelivered);
    const solar = {
      irradiance: { ...irrEnt, value: irradiance, raw: irrRaw, held: guarded.held }, deliveredKw: pvDelivered, availableKw: pvAvailable,
      availableKwh: availMeter.total,
      headroomKw: Number.isFinite(pvAvailable) && Number.isFinite(pvDelivered) ? Math.max(0, pvAvailable - pvDelivered) : NaN,
      curtailed: perArray.some((a) => a.curtailed), unconstrained,
      // What the solar inverters can put on the AC bus together (AC rating, else kWp).
      acTotalKw: arrays.reduce((t, a) => t + (a.acKw > 0 ? a.acKw : a.kwp > 0 ? a.kwp : 0), 0),
      charger: batt.charger,
      arrays: perArray.map((a, n) => ({ ...a, name: arrays[n].name, source: arrays[n].source })),
      // Live reading per configured inverter, and what the bridge reports, for the Settings tiles.
      inverters: inv.map((i) => ({ id: i.id, power: i.powerKw, energy: i.energyKwh, reportedKwp: i.reportedKwp })),
      discovered: (sp.inverters || []).map((i) => ({ key: i.key, name: i.name, kwp: i.kwp })),
    };

    const stormNow = storm.read(now.getTime());
    if (stormNow.vars.storm !== lastStorm.storm || stormNow.vars.storm_ahead !== lastStorm.storm_ahead) {
      const d = stormNow.detail;
      log.info(`storm=${stormNow.vars.storm} storm_ahead=${stormNow.vars.storm_ahead}` +
        `${d.warnings.length ? ` warnings: ${d.warnings.join("; ")}` : ""}${d.nearestKm != null ? ` lightning ${d.nearestKm} km` : ""}` +
        `${d.forecast.length ? ` forecast: ${d.forecast.map((f) => `${f.day ? "tomorrow" : "today"} "${f.text}"`).join(", ")}` : ""}`);
      if (lastStorm.storm != null) hourLog.event({ kind: "storm", ...stormNow.vars, ...d });
      lastStorm = stormNow.vars;
    }
    const ctx = buildContext({
      now,
      soc,
      storm: stormNow.vars,
      pvKw: Number.isFinite(pvKw) ? pvKw : 0,   // unknown PV = assume none
      loadKw,
      toutC: Number.isFinite(toutEnt.value) ? toutEnt.value : 20,
      forecastKwh,
      forecastNext24Kwh,
      history,
      battery,
    });

    if (socUsable) {
      socHistory.push([now.getTime(), socEnt.value]);
      const keep = now.getTime() - Dwell.horizonMs(battery.full_dwell);
      while (socHistory.length && socHistory[0][0] < keep) socHistory.shift();
    }
    // Climate zones: read, learn and plan, then offer their comfort levels to the ladder.
    // A fault in the climate brain must never stop load shedding: fall back to the
    // policy as written and log it.
    let walked = policy;
    // The real outdoor reading for climate (NaN when there's none): never the 20 °C
    // stand-in the context uses.
    const toutReal = Number.isFinite(toutEnt.value) && toutEnt.ageSec < 30 * 60 ? toutEnt.value : NaN;
    try {
      climate.tick(now.getTime(), { tout: toutReal, sun: !!ctx.sun, soc, irradiance });
      walked = climate.expand(policy);
    } catch (e) {
      log.error("climate planning failed; walking the policy without it", e.stack || e.message);
      climate.markFailed();
      walked = policy;
    }
    lastWalked = walked;
    const hist = socUsable ? socHistory : [];
    const result = decide(walked, ctx, limits, lastRunning, hist);
    const decidedMs = Date.now();
    // Advisory zones (no outputs) are walked in a shadow list: what they would get,
    // without taking budget from real loads.
    try { if (!climate.failed) climate.resolve(result, () => decide(climate.expand(policy, undefined, { advisory: true }), ctx, limits, lastRunning, hist)); }
    catch (e) { log.error("climate resolve failed", e.stack || e.message); climate.markFailed(); }
    lastRunning = new Set([...result.decisions.filter((d) => d.run).map((d) => d.id), ...(result.grantedKeys || [])]);
    for (const e of result.errors) log.error(`policy expression: ${e}`);

    // Log at info only when what runs changes (and as a heartbeat); every tick at debug.
    const line =
      `tick soc=${Number.isFinite(socEnt.value) ? socEnt.value.toFixed(1) : "??"}%(${socEnt.from}) ` +
      `load=${Number.isFinite(loadKw) ? (loadKw * 1000).toFixed(0) : "??"}W(${loadEnt.from}) ` +
      `pv=${(ctx.pv * 1000).toFixed(0)}W(${pvEnt.from}) ` +
      `autonomy=${(ctx.autonomy * 24).toFixed(0)}h floor=${result.floorPct}% ` +
      `run=[${result.decisions.filter((d) => d.run).map((d) => d.id).join(",")}] ` +
      `shed=[${result.shed.map((d) => d.id).join(",")}]`;
    const signature = `${safeMode}|${dryRun}|${result.decisions.map((d) => `${d.id}:${d.run}`).join(",")}`;
    // What the brain decided, as far as Home Assistant shows it: a change is published at once.
    const pubSignature = `${signature}|shed=${result.shed.map((d) => d.id).join(",")}|deficit=${result.deficitKw > 0}|floor=${result.floorPct}`;
    if (signature !== lastSignature || now - lastInfoAt >= HEARTBEAT_MS) {
      log.info(line);
      lastSignature = signature;
      lastInfoAt = now;
    } else {
      log.debug(line);
    }
    for (const s of result.shed) log.debug(`  shed ${s.id}: ${s.reason}`);
    if (result.deficitKw > 0) {
      // Everything sheddable is already off and the bank still cannot carry the
      // unsheddable loads. This is the generator/V2L condition in the simulator.
      log.warn(`DEFICIT ${result.deficitKw.toFixed(3)} kW — unsheddable loads [${result.unbacked.map((d) => d.id).join(",")}] exceed what solar and battery can supply`);
    }

    lastCtx = ctx;
    const battKw = batt.batteryKw.ageSec < STALE_SEC ? batt.batteryKw.value : NaN;
    recorder.add(now.getTime(), {
      soc: socUsable ? socEnt.value : NaN, loadKw, pvKw: pvDelivered, availKw: pvAvailable, battKw,
      irr: irradiance, irrHeld: guarded.held ? 1 : 0, tout: Number.isFinite(toutEnt.value) && toutEnt.ageSec < 30 * 60 ? toutEnt.value : NaN,
      dcV: (() => { const v = inv.map((i) => (i.dcVolts && i.dcVolts.ageSec < STALE_SEC ? i.dcVolts.value : NaN)).filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN; })(),
      run: result.decisions.filter((d) => d.run).map((d) => d.id), shed: result.shed.map((d) => d.id),
      flagged: result.flagged.map((d) => d.id), floorPct: result.floorPct,
      climKw: climate.enabled ? climate.measuredKw() : NaN,
    });
    if (now - timelineSavedAt >= TIMELINE_SAVE_MS) { recorder.save(TIMELINE_PATH); timelineSavedAt = now.getTime(); }
    snapshot = {
      time: now.toISOString(), version: VERSION, dryRun, safeMode, tickSec, battery,
      inputs: { soc: socEnt, loadKw: loadEnt, pvKw: pvEnt, batteryKw: batt.source === "none" ? null : batt.batteryKw, energy, inverters: inv },
      splinkSource: settings.splink.enabled ? splink.source : null,
      solar,
      forecast: {
        from: Number.isFinite(fcEnt.value) ? "entity" : fcFresh && fc.entries ? "energy" : "none",
        worstDayKwh: forecastKwh, next24Kwh: forecastNext24Kwh, days: fc.days, entries: fc.entries, ageSec: fc.ageSec,
      },
      ctx,
      storm: stormNow.detail,
      result: summarise(result),
      devices: walked.devices.map((d) => ({ id: d.id, name: d.name, switch: d.switch || null, important: d.important !== false, climate: d.climate || null })),
      climate: (() => { try { return climate.snapshot(); } catch (e) { log.error("climate snapshot failed", e.message); return { enabled: false, zones: [] }; } })(),
      evaluation: lastEval,
      bridge: bridgeState,
    };

    lastTick = {
      soc, ctx, loadKw: Number.isFinite(loadKw) ? loadKw : NaN,
      autonomy: { expectedLoadKwh: history.expectedDailyKwh(), forecastKwh },
      forecast: snapshot.forecast,
      acTotalKw: solar.acTotalKw,
    };

    // The hourly log: remember each forecast's view of the hours ahead; once an hour,
    // write the hours that have ended and note the projection from here.
    hourLog.noteForecast(now.getTime(), forecast.between(now.getTime(), now.getTime() + 48 * 3600 * 1000));
    if (compareForecast.entities.length) hourLog.noteForecast(now.getTime(), compareForecast.hourly(), "solcast");
    const hourNow = Math.floor(now.getTime() / 3600000);
    if (hourNow !== loggedHour) {
      loggedHour = hourNow;
      const rows = hourLog.closeHours(now.getTime(), recorder.all());
      if (rows.length) log.debug(`hourly log: wrote ${rows.map((r) => r.local).join(", ")}`);
      try { hourLog.noteProjection(now.getTime(), timeline().future); } catch (e) { log.warn("could not note the projection", e.message); }
    }

    // Zone-driven devices are the climate actuator's, not the switch actuator's.
    await actuator.apply(result.decisions.filter((d) => !climate.owns(d.id)));
    try { await climate.apply({ dryRun, now: now.getTime() }); } catch (e) { log.error("climate actuation failed", e.stack || e.message); }
    // The low-case projection steers soak (surplus coming) and coast (shedding coming).
    if (climate.enabled && now - outlookAt >= OUTLOOK_MS) {
      outlookAt = now.getTime();
      try { climate.setOutlook(projectFuture(now.getTime()).future, now.getTime()); } catch (e) { log.warn("climate outlook unavailable", e.message); }
    }
    if (now - climateSavedAt >= TIMELINE_SAVE_MS) { saveClimate(climate); climateSavedAt = now.getTime(); }
    noteEvaluation(job, startedMs, decidedMs);
    snapshot.evaluation = lastEval;
    // Published by the scheduler: on the fixed tick, or now if pubSignature changed.
    return {
      signature: pubSignature, time: now.toISOString(),
      tick: { ctx, result, safeMode, dryRun, inputs: snapshot.inputs, solar },
      climate: snapshot.climate,
    };
  }

  applySettings(settings);
  setTimeout(() => runTick("start"), 3000);

  process.on("SIGTERM", () => {
    log.info("shutting down");
    saveState({ history: history.toJSON(), solar: estimator.toJSON(), meter: meter.toJSON(), available: availMeter.toJSON(), hourlog: hourLog.toJSON(), irrguard: irrGuard.toJSON(), mqttZones: mqttSink.zonesJSON() });
    recorder.save(TIMELINE_PATH);
    saveClimate(climate);
    process.exit(0);
  });
}

main().catch((e) => { log.error("fatal", e.stack || e.message); process.exit(1); });
