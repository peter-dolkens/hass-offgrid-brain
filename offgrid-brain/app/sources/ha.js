/* Home Assistant WebSocket client.

   An add-on reaches core at ws://supervisor/core/websocket and authenticates with
   SUPERVISOR_TOKEN (granted by homeassistant_api: true in config.yaml). We hold a
   live mirror of only the entities we were told to care about, so a tick never
   blocks on network I/O. */
"use strict";
// Node 22 ships a WHATWG WebSocket as a global, so this file has NO npm dependency.
// That is deliberate: the HA socket is the brain's control path and must not be
// breakable by an npm registry outage during an add-on rebuild.
const log = require("../log.js");

const REFRESH_MS = 3 * 60 * 1000;   // last_reported refresh (see refreshReported)
const HANDSHAKE_MS = 60 * 1000;     // connect → ready within this, or the watchdog redials
const WATCHDOG_MS = 15 * 1000;
const SEND_TIMEOUT_MS = 60 * 1000;  // no request waits longer than this for HA's answer

class HAClient {
  constructor({ url, token, WebSocketImpl, handshakeMs = HANDSHAKE_MS, watchdogMs = WATCHDOG_MS, sendTimeoutMs = SEND_TIMEOUT_MS }) {
    this.url = url || "ws://supervisor/core/websocket";
    this.WebSocketImpl = WebSocketImpl || null;   // tests inject a fake
    this.handshakeMs = handshakeMs; this.watchdogMs = watchdogMs; this.sendTimeoutMs = sendTimeoutMs;
    this.stopped = false; this.retryTimer = null; this.watchdog = null; this.connectedAt = 0;
    this.token = token;
    this.ws = null;
    this.id = 1;
    this.pending = new Map();
    this.states = new Map();       // entity_id -> { state, attributes, updated: epoch_ms }
    this.watch = new Set();
    this.ready = false;
    this.onReady = () => {};
    this.backoff = 1000;
    // Who the brain is to Home Assistant, and the contexts of its own service calls,
    // so a state change it caused isn't mistaken for a person's (climate learning).
    this.userId = null;
    this.ourContexts = new Set();
  }

  /** Mirror these entities. New ones are fetched now if the socket is up, so a
      source changed in the settings is readable on the next tick. */
  track(entityIds) {
    const added = [];
    for (const e of entityIds) if (e && !this.watch.has(e)) { this.watch.add(e); added.push(e); }
    if (added.length && this.ready) {
      this.send({ type: "get_states" })
        .then((all) => { for (const st of all) if (added.includes(st.entity_id)) this._store(st.entity_id, st); })
        .catch((e) => log.warn("could not fetch newly tracked entities", e.message));
    }
  }

  /** Every entity, for the settings pickers: id, name, state, unit, device class
      and area. Live from HA, not the mirror, so it includes untracked entities. */
  async listEntities() {
    const [states, entities, devices, areas] = await Promise.all([
      this.send({ type: "get_states" }),
      this.send({ type: "config/entity_registry/list" }).catch(() => []),
      this.send({ type: "config/device_registry/list" }).catch(() => []),
      this.send({ type: "config/area_registry/list" }).catch(() => []),
    ]);
    const areaName = new Map(areas.map((a) => [a.area_id, a.name]));
    const deviceArea = new Map(devices.map((d) => [d.id, d.area_id]));
    const deviceName = new Map(devices.map((d) => [d.id, d.name_by_user || d.name || ""]));
    const reg = new Map(entities.map((e) => [e.entity_id, e]));
    // Home Assistant 2026.11 names device and entity once each (friendly_name is
    // deprecated): compose "Device Entity" from the registries, falling back to the
    // state's friendly_name for entities outside the registry.
    const composed = (r, st) => {
      const ent = r.name || r.original_name || "", dev = r.device_id ? deviceName.get(r.device_id) || "" : "";
      // has_entity_name: the entity's name is only its own part (none = the device's
      // main entity). Otherwise the entity's name is already the whole name.
      let n = ent;
      if (r.has_entity_name || r.name == null && r.original_name == null) {
        n = !ent ? dev : !dev || ent.toLowerCase().startsWith(dev.toLowerCase()) ? ent : `${dev} ${ent}`;
      }
      return n || (st.attributes && st.attributes.friendly_name) || st.entity_id;
    };
    return states.map((st) => {
      const r = reg.get(st.entity_id) || {};
      const area = r.area_id || deviceArea.get(r.device_id) || null;
      return {
        entity_id: st.entity_id,
        domain: st.entity_id.split(".")[0],
        name: composed(r, st),
        state: st.state,
        unit: (st.attributes && st.attributes.unit_of_measurement) || null,
        device_class: (st.attributes && st.attributes.device_class) || null,
        area: area ? areaName.get(area) || null : null,
      };
    });
  }

  /* Reconnection has to survive every way a socket can die. On 3 Dec 2026 HA
     restarted, the first reconnect failed its handshake, and Node's WebSocket
     fired "error" with no "close" after it. Retrying only on "close" left the
     brain cut off from HA for six days. So:
       - "close" and "error" both lead to _retry(), which schedules exactly one
         reconnect per socket, whichever event comes first (or both);
       - a watchdog drops and redials any socket that hasn't finished the
         handshake within HANDSHAKE_MS, whatever its events did;
       - requests waiting on a dead socket are rejected, and every request
         times out, so nothing awaits forever. */
  connect() {
    if (this.stopped) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    log.info(`connecting to HA at ${this.url}`);
    const Impl = this.WebSocketImpl || WebSocket;
    let ws;
    try { ws = new Impl(this.url); }
    catch (e) { log.warn("HA socket could not be created", e.message); this.ws = null; return this._retry(null); }
    this.ws = ws;
    this.connectedAt = Date.now();
    this._startWatchdog();

    ws.addEventListener("message", (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "auth_required") return ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
      if (msg.type === "auth_invalid") { log.error("HA auth rejected", msg.message); return ws.close(); }
      if (msg.type === "auth_ok") return this._afterAuth();   // backoff resets only once fully ready
      if (msg.type === "result" && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        return msg.success ? resolve(msg.result) : reject(new Error(JSON.stringify(msg.error)));
      }
      if (msg.type === "event" && msg.event && msg.event.event_type === "state_changed") {
        const { entity_id, new_state } = msg.event.data;
        if (this.watch.has(entity_id) && new_state) this._store(entity_id, new_state);
      }
    });

    ws.addEventListener("close", () => this._retry(ws, "closed"));
    ws.addEventListener("error", (e) => { log.warn("HA socket error", (e && e.message) || "socket error"); this._retry(ws, "errored"); });
  }

  /** Give up on `ws` (if it is still the current socket) and schedule one reconnect. */
  _retry(ws, why = "failed") {
    if (ws && ws !== this.ws) return;          // an old socket's late event: already handled
    if (ws && ws._retried) return;             // close after error (or vice versa)
    if (ws) ws._retried = true;
    this.ready = false;
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
    this._failPending(new Error(`HA socket ${why}`));
    if (ws) { try { ws.close(); } catch { /* already closing */ } }
    if (this.stopped || this.retryTimer) return;
    const wait = Math.min(this.backoff, 30000);
    log.warn(`HA socket ${why} — reconnecting in ${wait}ms`);
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.connect(); }, wait);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  _failPending(err) {
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(err); }
    this.pending.clear();
  }

  /** Redial a socket that hasn't completed the handshake in time, whatever its events said. */
  _startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      if (this.stopped || this.ready || this.retryTimer) return;
      if (Date.now() - (this.connectedAt || 0) < this.handshakeMs) return;
      log.warn(`HA not ready ${Math.round((Date.now() - this.connectedAt) / 1000)}s after connecting — redialling`);
      this._retry(this.ws, "stalled");
    }, this.watchdogMs);
    if (this.watchdog.unref) this.watchdog.unref();
  }

  stop() {
    this.stopped = true;
    for (const t of [this.retryTimer, this.refreshTimer]) if (t) clearTimeout(t);
    if (this.watchdog) clearInterval(this.watchdog);
    this.retryTimer = this.refreshTimer = this.watchdog = null;
    this._failPending(new Error("HA client stopped"));
    if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } }
  }

  _store(entityId, st) {
    const ms = (x) => { const v = Date.parse(x); return Number.isFinite(v) ? v : NaN; };
    this.states.set(entityId, {
      state: st.state, attributes: st.attributes || {}, updated: Date.now(),
      // Home Assistant's own times: when the value last changed, and when the device
      // last reported it (even unchanged). Freshness is judged from these.
      changed: ms(st.last_changed), reported: ms(st.last_reported || st.last_updated),
      context: st.context || null,
    });
  }

  async _afterAuth() {
    try {
      await this.send({ type: "subscribe_events", event_type: "state_changed" });
      this.send({ type: "auth/current_user" }).then((u) => { this.userId = (u && u.id) || null; }).catch(() => {});
      const all = await this.send({ type: "get_states" });
      for (const st of all) if (this.watch.has(st.entity_id)) this._store(st.entity_id, st);
      this.ready = true;
      this.backoff = 1000;
      // A sensor re-reporting the same value fires no state_changed, and Home
      // Assistant's state_reported events can't be subscribed to without a filter.
      // So the mirror's last_reported times are refreshed from get_states every few
      // minutes; the handshake above has just done it once (a steady sensor is fresh
      // straight after a restart or reconnect).
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = setInterval(() => this.refreshReported(), REFRESH_MS);
      if (this.refreshTimer.unref) this.refreshTimer.unref();
      const missing = [...this.watch].filter((e) => !this.states.has(e));
      log.info(`HA ready — tracking ${this.watch.size} entities, ${this.states.size} resolved`);
      if (missing.length) log.warn(`entities not found in HA (will read as unavailable): ${missing.join(", ")}`);
      this.onReady();
    } catch (e) { log.error("HA handshake failed", e.message); }
  }

  /** Re-read every mirrored entity (values and last_reported). */
  async refreshReported() {
    try {
      const all = await this.send({ type: "get_states" });
      for (const st of all) if (this.watch.has(st.entity_id)) this._store(st.entity_id, st);
    } catch (e) { log.warn("could not refresh entity report times from Home Assistant", e.message); }
  }

  send(payload) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return reject(new Error("socket not open"));
      const id = this.id++;
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`HA did not answer ${payload.type} within ${this.sendTimeoutMs / 1000}s`));
      }, this.sendTimeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ ...payload, id })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  /** An entity's mirrored state: { state, attributes, ageSec, context, changedMs },
      or null if not mirrored. Age is from when Home Assistant last heard from the
      device (last_reported), not from when the brain received it. */
  entity(entityId) {
    const s = entityId && this.states.get(entityId);
    if (!s) return null;
    const heard = Number.isFinite(s.reported) ? s.reported : s.updated;
    return { state: s.state, attributes: s.attributes, ageSec: Math.max(0, (Date.now() - heard) / 1000), context: s.context, changedMs: s.changed };
  }

  /** Numeric value of an entity, with age in seconds. NaN when absent/unavailable. */
  number(entityId) {
    if (!entityId) return { value: NaN, ageSec: Infinity };
    const s = this.states.get(entityId);
    if (!s || s.state === "unavailable" || s.state === "unknown") return { value: NaN, ageSec: Infinity };
    return { value: parseFloat(s.state), ageSec: (Date.now() - s.updated) / 1000 };
  }

  /** Power in kW, converting from the entity's own unit (W, kW, MW). */
  powerKw(entityId) { return this._scaled(entityId, { w: 1e-3, kw: 1, mw: 1e3 }); }

  /** Energy in kWh, converting from the entity's own unit (Wh, kWh, MWh). */
  energyKwh(entityId) { return this._scaled(entityId, { wh: 1e-3, kwh: 1, mwh: 1e3 }); }

  _scaled(entityId, factors) {
    const r = this.number(entityId);
    if (!Number.isFinite(r.value)) return r;
    const unit = String((this.states.get(entityId).attributes || {}).unit_of_measurement || "").toLowerCase();
    const f = factors[unit];
    return f == null ? { value: NaN, ageSec: Infinity } : { value: r.value * f, ageSec: r.ageSec };
  }

  async callService(domain, service, entityId, data = {}) {
    const res = await this.send({ type: "call_service", domain, service, target: { entity_id: entityId }, service_data: data });
    const id = res && res.context && res.context.id;
    if (id) {
      this.ourContexts.add(id);
      if (this.ourContexts.size > 500) this.ourContexts.delete(this.ourContexts.values().next().value);
    }
    return res;
  }
}

module.exports = { HAClient };
