/* SP PRO bridge poller (splink-cli's JSON API).

   The Selectronic SP PRO is the only device that knows the battery's state of
   charge; select.live2 has no LAN API. A splink bridge reads the SP PRO over its
   own serial protocol and serves one JSON document with the battery, the AC load
   and (it polls them too) the AC-coupled Fronius inverters — every input the
   brain needs, in one read.

   Freshness is judged by when the BRIDGE last read the hardware (live_read_at /
   each inverter's taken_at), not when we fetched the document: if the bridge's
   USB link wedges it keeps serving its last reading, and that must age out into
   safe mode rather than look current.

   urls are tried in order and the first that answers wins, so a site can list its
   LAN address first and a public tunnel second, and keep working through an
   internet outage (LAN) or from off site (tunnel). */
"use strict";
const log = require("../log.js");

const NONE = Object.freeze({ value: NaN, ageSec: Infinity });

function reading(value, atIso, now) {
  const at = Date.parse(atIso);
  if (!Number.isFinite(value) || !Number.isFinite(at)) return NONE;
  // A clock skewed slightly ahead must not make a reading look "from the future".
  return { value, ageSec: Math.max(0, (now - at) / 1000) };
}

const meanOf = (xs) => { const v = xs.filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN; };

/** Extract the brain's inputs from one bridge document. Pure, for testing. */
function parseBridge(doc, now = Date.now()) {
  const sp = doc && doc.sp_pro;
  const spOk = !!(sp && sp.healthy);
  const soc = spOk ? reading(sp.battery && sp.battery.soc_percent, sp.live_read_at, now) : NONE;
  const loadKw = spOk ? reading(sp.ac && sp.ac.load_kilowatts, sp.live_read_at, now) : NONE;
  // Positive while CHARGING, negative while discharging (verified against SoC trend).
  const batteryKw = spOk ? reading(sp.battery && sp.battery.kilowatts, sp.live_read_at, now) : NONE;
  const generatorKw = spOk ? reading(sp.generator && sp.generator.kilowatts, sp.live_read_at, now) : NONE;

  // PV is only trustworthy when every inverter reported; a partial sum would
  // under-read solar. Age is the OLDEST inverter reading.
  let pvKw = NONE;
  const inv = Array.isArray(doc && doc.fronius) ? doc.fronius : [];
  if (inv.length && inv.every((i) => i.healthy && i.ac && Number.isFinite(i.ac.power_watts))) {
    const oldest = inv.map((i) => i.taken_at).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    pvKw = reading(inv.reduce((s, i) => s + i.ac.power_watts, 0) / 1000, oldest, now);
  }

  // Each inverter on its own, for the Energy dashboard: one array going quiet
  // shows up as a gap against the other rather than vanishing into a total.
  // The lifetime counter is monotonic, so the dashboard can use it directly.
  const inverters = inv.map((i, n) => ({
    key: slug(i.name || i.host || `inverter_${n + 1}`),
    name: i.custom_name || i.name || `Inverter ${n + 1}`,
    // The inverter's configured PV array peak power (Fronius "PVPower").
    kwp: Number.isFinite(i.rated_watts) ? i.rated_watts / 1000 : NaN,
    powerKw: i.healthy && i.ac ? reading(i.ac.power_watts / 1000, i.taken_at, now) : NONE,
    energyKwh: i.healthy && i.energy ? reading(i.energy.total_wh / 1000, i.taken_at, now) : NONE,
    // Mean DC string voltage. It rises with first light before the inverter starts
    // delivering, and sits up towards open-circuit when the inverter is throttled.
    dcVolts: i.healthy ? reading(meanOf((i.strings || []).map((s) => s.volts)), i.taken_at, now) : NONE,
  }));

  // The SP PRO only exposes TODAY's energy, reset at its own midnight, by its own
  // clock (which can be an hour or more out). The brain doesn't publish them as they
  // are: policy/meter.js turns them into lifetime counters, correcting the reset.
  const today = (spOk && sp.today) || {};
  const day = (v) => (spOk ? reading(v, sp.today_read_at, now) : NONE);
  const energy = {
    batteryInKwh: day(today.battery_in_kwh),
    batteryOutKwh: day(today.battery_out_kwh),
    loadKwh: day(today.ac_load_kwh),
    generatorKwh: day(today.ac_input_kwh),
  };
  // What the battery inverter is doing with AC-coupled solar: in float it throttles
  // the inverters to the load; while charging it takes up to the charge limit.
  const charger = spOk && typeof sp.charger === "string" ? sp.charger : null;
  const chargeLimitKw = spOk && sp.regulation ? sp.regulation.charge_power_limit_kilowatts : NaN;
  return { soc, loadKw, batteryKw, generatorKw, pvKw, inverters, energy, charger, chargeLimitKw, healthy: spOk };
}

/** Entity-safe key from an inverter name ("Right" -> "right"). */
function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "inverter";
}

/** The bridge's fast window (GET /fast), re-read every few seconds so the brain
    can shed in time. Every POWER figure the dispatcher reacts to is here on a
    current bridge: SoC, AC load, battery power, charger state, and each Fronius
    inverter's AC power. An older bridge only has SoC and load (plus charger);
    the fields it lacks come back as NONE, so the full document fills them.
    taken_at is when the bridge read the SP PRO; each inverter has its own. */
function parseFast(doc, now = Date.now()) {
  if (!doc || !doc.taken_at) return { soc: NONE, loadKw: NONE, batteryKw: NONE, pvKw: NONE, inverters: [], charger: null, chargerAgeSec: Infinity };
  const at = doc.taken_at;
  const soc = reading(doc.battery_soc_percent, at, now);
  // Positive while charging, as on the full document. Older bridges carry no
  // battery_kilowatts; amps alone can't give power, so leave it to the full read.
  const batteryKw = reading(doc.battery_kilowatts, at, now);

  let pvKw = NONE;
  const inverters = [];
  const inv = Array.isArray(doc.fronius) ? doc.fronius : [];
  for (const [n, i] of inv.entries()) {
    const ok = i && i.healthy && Number.isFinite(i.power_watts);
    inverters.push({ key: slug(i.name || `inverter_${n + 1}`), powerKw: ok ? reading(i.power_watts / 1000, i.taken_at, now) : NONE });
  }
  // As on the full document: PV only when every inverter answered, aged by the oldest.
  if (inverters.length && inverters.every((i) => Number.isFinite(i.powerKw.value))) {
    pvKw = { value: inverters.reduce((t, i) => t + i.powerKw.value, 0), ageSec: Math.max(...inverters.map((i) => i.powerKw.ageSec)) };
  }
  const charger = typeof doc.charger === "string" && doc.charger ? doc.charger : null;
  return {
    soc, loadKw: reading(doc.ac_load_kilowatts, at, now), batteryKw, pvKw, inverters,
    charger, chargerAgeSec: charger ? soc.ageSec : Infinity,
  };
}

const fresher = (a, b) => (a.ageSec <= b.ageSec ? a : b);

/** When the newest reading in a /fast document was taken (epoch ms): the SP PRO's
    taken_at or any inverter's, whichever is later. NaN for no usable time. */
function fastTakenAt(doc) {
  if (!doc) return NaN;
  const ts = [doc.taken_at, ...(Array.isArray(doc.fronius) ? doc.fronius.map((i) => i && i.taken_at) : [])]
    .map((x) => Date.parse(x)).filter(Number.isFinite);
  return ts.length ? Math.max(...ts) : NaN;
}

/** When the full document's newest reading was taken: the SP PRO's live read or any
    inverter's. NaN for none. */
function fullTakenAt(doc) {
  if (!doc) return NaN;
  const ts = [doc.sp_pro && doc.sp_pro.live_read_at, ...(Array.isArray(doc.fronius) ? doc.fronius.map((i) => i && i.taken_at) : [])]
    .map((x) => Date.parse(x)).filter(Number.isFinite);
  return ts.length ? Math.max(...ts) : NaN;
}

/** Full document and fast window combined: each reading from whichever is newer.
    Energy counters, identity, DC volts and the charge limit only come from the full
    document; per-inverter power is taken from the fast window when it is newer. */
function combine(doc, fastDoc, now = Date.now()) {
  const full = parseBridge(doc, now);
  const fast = parseFast(fastDoc, now);
  const fastInv = new Map(fast.inverters.map((i) => [i.key, i]));
  const inverters = full.inverters.map((i) => {
    const f = fastInv.get(i.key);
    return f ? { ...i, powerKw: fresher(f.powerKw, i.powerKw) } : i;
  });
  const fullLiveAge = full.batteryKw.ageSec;
  return {
    ...full,
    soc: fresher(fast.soc, full.soc),
    loadKw: fresher(fast.loadKw, full.loadKw),
    batteryKw: fresher(fast.batteryKw, full.batteryKw),
    pvKw: fresher(fast.pvKw, full.pvKw),
    charger: fast.charger && fast.chargerAgeSec <= fullLiveAge ? fast.charger : full.charger,
    inverters,
  };
}

/** A reading time newer than the last seen, or (the bridge's clock set back) one
    far older, which starts the comparison again. */
const CLOCK_BACK_MS = 10 * 60 * 1000;
const advanced = (at, last) => Number.isFinite(at) && (at > last || at < last - CLOCK_BACK_MS);

class SplinkPoller {
  /** onFresh({ kind: "fast"|"full", takenAt, arrivedAt }) is called whenever a poll
      brings a NEWER reading than the last (its timestamp advanced), so the brain can
      decide on it straight away. The full document only counts while the fast window
      isn't in use (off, unsupported, or failing): otherwise it adds nothing faster. */
  constructor({ urls, pollSeconds, fastSeconds, timeoutMs, onFresh }) {
    this.urls = (urls || []).filter(Boolean);
    this.pollSeconds = pollSeconds || 15;           // full document: energy totals, identity, fallback for everything
    this.fastSeconds = fastSeconds == null ? 3 : fastSeconds;   // /fast: every power figure; 0 = off
    this.timeoutMs = timeoutMs || 8000;
    this.doc = null;
    this.fastDoc = null;
    this.fastSupported = true;
    this.source = null;   // which url answered last
    this.failing = { full: false, fast: false };
    this.timers = [];
    this.onFresh = onFresh || null;
    this.fastAt = -Infinity;   // newest reading time seen on /fast (epoch ms)
    this.fullAt = -Infinity;   // newest reading time seen on the full document
    // For the bridge alert (sources/bridgewatch.js). A fresh reading is the SP PRO's
    // own reading time advancing (fast taken_at, or the full document's live_read_at):
    // inverter readings alone don't count, since SoC is what the brain can't do without.
    this.spProAt = -Infinity;      // newest SP PRO reading time seen (bridge clock)
    this.lastFreshAt = null;       // when (our clock) a newer SP PRO reading last arrived
    this.lastAnswerAt = null;      // when any url last sent an HTTP response, even an error
    this.lastError = null;         // { at, kind, message }: the last failed read
    this.startedAt = null;
  }

  /** Note an SP PRO reading time; counts as fresh when it advanced. */
  _noteSpPro(atIso) {
    const at = Date.parse(atIso);
    if (!advanced(at, this.spProAt)) return;
    this.spProAt = at;
    this.lastFreshAt = Date.now();
  }

  /** The fast window is what drives decisions while it's on, supported and answering. */
  get fastActive() { return !!this.fastSeconds && this.fastSupported && !this.failing.fast; }

  _fresh(kind, takenAt) {
    if (!this.onFresh) return;
    try { this.onFresh({ kind, takenAt, arrivedAt: Date.now() }); }
    catch (e) { log.warn("splink: fresh-reading handler failed", e.message); }
  }

  async fetchJson(url, isValid, what) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const r = await fetch(url, { signal: ac.signal, redirect: "error" });
      this.lastAnswerAt = Date.now();
      if (!r.ok) {
        // The bridge says why (an SP PRO read error, "fast read failed"): keep it.
        let why = "";
        try { const b = await r.json(); why = (b && (b.error || (b.sp_pro && b.sp_pro.error))) || ""; } catch { /* not JSON */ }
        throw Object.assign(new Error(`HTTP ${r.status}${why ? `: ${String(why).slice(0, 200)}` : ""}`), { status: r.status });
      }
      const doc = await r.json();
      if (!isValid(doc)) throw new Error(`not a splink ${what}`);
      return doc;
    } finally { clearTimeout(t); }
  }

  /** Try each url in order; first answer wins. Logs only on failing/recovering
      transitions, since the fast window polls every few seconds. */
  async firstAnswer(kind, path, isValid) {
    const errors = [];
    let notFound = 0;
    for (const url of this.urls) {
      try {
        const doc = await this.fetchJson(new URL(path, url).href, isValid, kind);
        if (this.failing[kind]) log.info(`splink: ${kind} reads recovered (${url})`);
        this.failing[kind] = false;
        return { doc, url };
      } catch (e) {
        if (e.status === 404) notFound++;
        errors.push(`${url}: ${e.name === "AbortError" ? "timeout" : e.message}`);
      }
    }
    if (!this.failing[kind]) log.warn(`splink: no bridge answered the ${kind} read (${errors.join("; ")})`);
    this.failing[kind] = true;
    this.lastError = { at: Date.now(), kind, message: errors.join("; ") };
    return { notFound: notFound === this.urls.length };
  }

  async pollOnce() {
    const r = await this.firstAnswer("full", "", (d) => d && d.sp_pro);
    // On failure keep the last document: its readings age out into safe mode on their own.
    if (!r.doc) { this.source = null; return false; }
    if (this.source !== r.url) log.info(`splink: reading from ${r.url}`);
    this.source = r.url;
    this.doc = r.doc;
    const sp = r.doc.sp_pro;
    if (sp.healthy === false && sp.error) this.lastError = { at: Date.now(), kind: "full", message: `SP PRO: ${String(sp.error).slice(0, 200)}` };
    this._noteSpPro(sp.live_read_at);
    const at = fullTakenAt(r.doc);
    if (advanced(at, this.fullAt)) {
      this.fullAt = at;
      if (!this.fastActive) this._fresh("full", at);
    }
    return true;
  }

  async pollFast() {
    if (!this.fastSupported) return false;
    const r = await this.firstAnswer("fast", "fast", (d) => d && d.taken_at && "battery_soc_percent" in d);
    if (r.doc) {
      this.fastDoc = r.doc;
      this._noteSpPro(r.doc.taken_at);
      const at = fastTakenAt(r.doc);
      if (advanced(at, this.fastAt)) { this.fastAt = at; this._fresh("fast", at); }
      return true;
    }
    if (r.notFound) {
      this.fastSupported = false;
      log.info("splink: bridge has no /fast window; using the full document only");
    }
    return false;
  }

  /** The bridge's own GET /health, for the alert's diagnostics. Any status counts
      (it answers 503 while the SP PRO can't be read). Older bridges send
      { status, sp_pro, sp_pro_connected }; splink 0.3.1+ adds instant diagnostics.
      Returns { url, http, at, body } from the first url that answers, or null. */
  async health(timeoutMs = 5000) {
    for (const url of this.urls) {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetch(new URL("health", url).href, { signal: ac.signal, redirect: "error" });
        if (r.status === 404) continue;
        const text = (await r.text()).slice(0, 8192);
        let body;
        try { body = JSON.parse(text); } catch { body = { status: text.trim().slice(0, 100) }; }
        if (!body || typeof body !== "object" || Array.isArray(body)) body = { status: String(body) };
        return { url, http: r.status, at: Date.now(), body };
      } catch { /* try the next url */ }
      finally { clearTimeout(t); }
    }
    return null;
  }

  /** { soc, loadKw, batteryKw, pvKw, inverters[].powerKw } each as { value, ageSec }, the newer of fast and full. */
  get readings() { return combine(this.doc, this.fastDoc); }

  start() {
    if (!this.urls.length) return;
    this.startedAt = Date.now();
    log.info(`splink bridge polling enabled: ${this.urls.join(" -> ")}, full every ${this.pollSeconds}s` +
             (this.fastSeconds ? `, fast window every ${this.fastSeconds}s` : ""));
    const every = (fn, sec) => {
      const run = () => fn().catch((e) => log.warn("splink poll error", e.message));
      run();
      this.timers.push(setInterval(run, sec * 1000));
    };
    every(() => this.pollOnce(), this.pollSeconds);
    if (this.fastSeconds) every(() => this.pollFast(), this.fastSeconds);
  }

  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; }
}

module.exports = { SplinkPoller, parseBridge, parseFast, combine, fastTakenAt, fullTakenAt };
