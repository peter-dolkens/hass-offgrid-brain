/* Bridge alert: is fresh data still arriving from the SP PRO bridge?

   Safe mode already protects the battery when SoC goes stale. This tells a person:
   the "Bridge" problem sensor turns on when no fresh SP PRO reading has arrived for
   more than alert_seconds (default 120), and a persistent notification is raised in
   Home Assistant, once per outage. On recovery the same notification is replaced by
   a short "back" note (same notification_id), so it never stacks up.

   A fresh reading is the SP PRO's own reading time advancing on the bridge (the
   poller's lastFreshAt), timed by our clock when it arrived. Until the first one,
   the outage clock runs from when polling started.

   status says what kind of outage it is:
     ok        fresh readings are arriving
     degraded  the bridge answers but brings no fresh SP PRO reading (a wedged serial
               link, a lock held, the SP PRO itself)
     down      no bridge url answers at all
     disabled  the bridge isn't enabled: no alert

   This runs from the fixed tick, independent of the evaluations, so it keeps working
   when the bridge is completely down (no fresh readings, no fresh-driven evaluations). */
"use strict";
const log = require("../log.js");

const NOTIFICATION_ID = "offgrid_brain_bridge";
const HEALTH_PROBLEM_SEC = 30;    // /health re-read this often during an outage
const HEALTH_OK_SEC = 300;        // and this often otherwise
const RETRY_NOTIFY_MS = 60 * 1000;

/** Keep only small scalar fields (and one level of small objects) from /health. */
function tidyHealth(body) {
  const out = {};
  for (const [k, v] of Object.entries(body || {}).slice(0, 25)) {
    if (v == null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (typeof v === "object" && !Array.isArray(v)) out[k] = tidyHealth(Object.fromEntries(Object.entries(v).filter(([, x]) => x == null || typeof x !== "object")));
  }
  return out;
}

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const hhmm = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, "0"); return `${p(d.getHours())}:${p(d.getMinutes())}`; };
function duration(sec) {
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}

class BridgeWatch {
  /**
   * @param {object} o
   * @param {number} [o.thresholdSec]  no fresh reading for longer than this = a problem
   * @param {boolean} [o.notify]       raise a persistent notification in Home Assistant
   * @param {{create(id, title, message): Promise, dismiss(id): Promise}} [o.notifier]
   * @param {() => number} [o.now]
   */
  constructor({ thresholdSec = 120, notify = true, notifier = null, now = () => Date.now() } = {}) {
    Object.assign(this, { thresholdSec, notify, notifier, now });
    this.createdAt = now();
    this.outage = null;     // { since, notified, notifyTriedAt, status }
    this.health = null;     // the last /health answer, tidied: { url, http, at, body }
    this.healthAt = -Infinity;
    this.outages = 0;
    this.state = { problem: false, status: "starting" };
  }

  configure({ thresholdSec, notify }) {
    if (Number.isFinite(thresholdSec) && thresholdSec > 0) this.thresholdSec = thresholdSec;
    if (typeof notify === "boolean") this.notify = notify;
  }

  /** One check. poller: the SplinkPoller in use, or null when the bridge is disabled.
      Returns (and keeps as .state) what the sensor shows. */
  async check(poller) {
    const now = this.now();
    if (!poller) {
      if (this.outage) await this._end(now, "the bridge was disabled", false);
      this.health = null;
      return (this.state = { problem: false, status: "disabled", thresholdSec: this.thresholdSec });
    }
    const fresh = Number.isFinite(poller.lastFreshAt) ? poller.lastFreshAt : null;
    const ref = fresh != null ? fresh : Number.isFinite(poller.startedAt) ? poller.startedAt : this.createdAt;
    const ageSec = Math.max(0, (now - ref) / 1000);
    const stale = ageSec > this.thresholdSec;

    // Diagnostics from the bridge's own /health: often during an outage, now and then otherwise.
    const every = (this.outage || stale ? HEALTH_PROBLEM_SEC : HEALTH_OK_SEC) * 1000;
    if (typeof poller.health === "function" && (now - this.healthAt >= every || (stale && !this.outage))) {
      this.healthAt = now;
      try {
        const h = await poller.health();
        this.health = h ? { url: h.url, http: h.http, at: h.at, body: tidyHealth(h.body) } : null;
      } catch { this.health = null; }
    }

    // Answering since the last fresh reading (or the /health probe answered) = degraded, not down.
    const answered = Number.isFinite(poller.lastAnswerAt) && poller.lastAnswerAt > ref + 1000 && now - poller.lastAnswerAt <= 30000;
    const status = !stale && !this.outage ? "ok" : answered || (this.health && now - this.health.at < 60000) ? "degraded" : "down";

    if (stale && !this.outage) {
      this.outages++;
      this.outage = { since: ref, never: fresh == null, notified: false, notifyTriedAt: -Infinity };
      log.warn(`bridge: no fresh SP PRO reading for ${ageSec.toFixed(0)} s (alert after ${this.thresholdSec} s); bridge ${status}` +
        (poller.lastError ? `; last error: ${poller.lastError.message}` : ""));
    } else if (this.outage && fresh != null && !stale) {
      // Recovered only by a fresh reading (it was stale when the outage began, so this
      // one arrived since; a rebuilt poller with none yet doesn't end it).
      await this._end(now, null, true, fresh);
    }

    if (this.outage) {
      this.outage.status = status;
      await this._maybeNotify(now, { ageSec, status, lastError: poller.lastError });
    }
    this.state = {
      problem: !!this.outage,
      status: this.outage ? status : "ok",
      lastFreshAt: fresh,
      ageSec,
      thresholdSec: this.thresholdSec,
      problemSince: this.outage ? this.outage.since : null,
      lastError: poller.lastError || null,
      source: poller.source || null,
      health: this.health,
      notified: !!(this.outage && this.outage.notified),
    };
    return this.state;
  }

  async _maybeNotify(now, { ageSec, status, lastError }) {
    const o = this.outage;
    if (o.notified || !this.notify || !this.notifier) return;
    if (now - o.notifyTriedAt < RETRY_NOTIFY_MS) return;
    o.notifyTriedAt = now;
    const why = status === "down"
      ? "No bridge URL is answering (the bridge, its host or the network is down)."
      : "The bridge answers but brings no fresh SP PRO reading (degraded: e.g. the serial link or the SP PRO).";
    const h = this.health && this.health.body;
    const message = [
      `No fresh SP PRO reading from the splink bridge for ${duration(ageSec)} (${o.never ? "none since the brain started" : `last at ${hhmm(o.since)}`}).`,
      why,
      lastError ? `Last error: ${lastError.message}` : null,
      h && h.status ? `Bridge /health: ${h.status}${this.health.http ? ` (HTTP ${this.health.http})` : ""}.` : null,
      "Battery SoC ages into safe mode after 300 s: discretionary loads are shed until readings return.",
    ].filter(Boolean).join("\n\n");
    try {
      await this.notifier.create(NOTIFICATION_ID, "Off-Grid Brain: no fresh bridge data", message);
      o.notified = true;
    } catch (e) { log.warn(`bridge: could not raise the Home Assistant notification (${e.message}); will retry`); }
  }

  async _end(now, reason, recovered, freshAt = now) {
    const o = this.outage;
    this.outage = null;
    const lasted = (freshAt - o.since) / 1000;
    log.info(`bridge: ${recovered ? `fresh readings again after ${duration(lasted)}` : `alert cleared (${reason})`}`);
    if (!o.notified || !this.notifier) return;
    try {
      if (recovered) {
        await this.notifier.create(NOTIFICATION_ID, "Off-Grid Brain: bridge data back",
          `Fresh SP PRO readings resumed at ${hhmm(freshAt)}, ${duration(lasted)} after the ${o.never ? "brain started" : `last one (${hhmm(o.since)})`}.`);
      } else await this.notifier.dismiss(NOTIFICATION_ID);
    } catch (e) { log.warn(`bridge: could not update the Home Assistant notification (${e.message})`); }
  }

  /** The sensor's attributes. */
  static attributes(s) {
    return {
      status: s.status,
      last_fresh_reading: iso(s.lastFreshAt),
      age_seconds: Number.isFinite(s.ageSec) ? Math.round(s.ageSec) : null,
      threshold_seconds: s.thresholdSec,
      problem_since: iso(s.problemSince),
      last_error: s.lastError ? s.lastError.message : null,
      last_error_at: s.lastError ? iso(s.lastError.at) : null,
      bridge_url: s.source || null,
      health: s.health ? s.health.body : null,
      health_http: s.health ? s.health.http : null,
      health_checked_at: s.health ? iso(s.health.at) : null,
    };
  }
}

/** Notifications through Home Assistant's persistent_notification service, over the
    brain's own WebSocket (SUPERVISOR_TOKEN). */
function haNotifier(ha) {
  const call = (service, data) => ha.send({ type: "call_service", domain: "persistent_notification", service, service_data: data });
  return {
    create: (id, title, message) => call("create", { notification_id: id, title, message }),
    dismiss: (id) => call("dismiss", { notification_id: id }),
  };
}

module.exports = { BridgeWatch, haNotifier, tidyHealth, NOTIFICATION_ID };
