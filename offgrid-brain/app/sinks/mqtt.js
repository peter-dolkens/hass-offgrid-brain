/* Optional MQTT bridge — publishes the brain's own state back into HA via
   discovery, as one "Off-Grid Brain" device. An add-on cannot create native
   entities, so discovery is the supported route. Entirely optional. */
"use strict";
const log = require("../log.js");

/* `mqtt` is a SOFT dependency, loaded only when the bridge is switched on. The brain
   must still run if the package is unavailable (e.g. the image was built without a
   registry) — it just loses the optional bridge, loudly, rather than failing to start. */
function loadMqtt() {
  try { return require("mqtt"); }
  catch (e) {
    log.error("mqtt.enabled is true but the 'mqtt' package is not installed — bridge disabled. Rebuild the add-on with network access.");
    return null;
  }
}

const DEVICE = {
  identifiers: ["offgrid_brain"],
  name: "Off-Grid Brain",
  manufacturer: "Off-Grid Brain",
  model: "Dispatch controller",
};
const STATUS = "offgrid_brain/status";
// Buttons in Home Assistant press by publishing here; main.js handles them (onCommand).
const CMD = "offgrid_brain/cmd/";

/* Entities from earlier versions, removed from HA on connect by publishing an
   empty retained discovery config. 0.6.0 published one combined solar total. */
const RETIRED = ["sensor/solar_energy"];

/** Broker from explicit options, else the Supervisor's MQTT service (the
    Mosquitto add-on's own credentials). Returns null when neither is available. */
async function resolveBroker(opt, supervisorToken) {
  if (opt && opt.host) {
    return { host: opt.host, port: opt.port || 1883, username: opt.username || undefined,
             password: opt.password || undefined, source: "options" };
  }
  if (!supervisorToken) return null;
  try {
    const r = await fetch("http://supervisor/services/mqtt", { headers: { Authorization: `Bearer ${supervisorToken}` } });
    if (!r.ok) return null;
    const d = (await r.json()).data;
    return d && d.host ? { host: d.host, port: d.port, username: d.username, password: d.password, source: "supervisor" } : null;
  } catch { return null; }
}

/* Numbers HA can't parse would log an error per update; "None" reads as unknown. */
const num = (v, digits) => (Number.isFinite(v) ? v.toFixed(digits) : "None");

/* The bridge re-reads its energy block every few minutes. A counter older than
   this isn't published, so the last retained value stands instead of "unknown"
   (which would break the Energy dashboard's hourly statistics). */
const ENERGY_STALE_SEC = 900;

/* Energy dashboard inputs: key -> [name, field in inputs.energy, icon]. */
const ENERGY = {
  battery_in_energy: ["Battery charged", "batteryInKwh", "mdi:battery-arrow-down"],
  battery_out_energy: ["Battery discharged", "batteryOutKwh", "mdi:battery-arrow-up"],
  load_energy: ["Load energy", "loadKwh", "mdi:home-lightning-bolt"],
  generator_energy: ["Generator energy", "generatorKwh", "mdi:engine"],
};

class MqttSink {
  constructor({ enabled, discoveryPrefix, broker }) {
    this.enabled = enabled;
    this.prefix = discoveryPrefix || "homeassistant";
    this.broker = broker;
    this.client = null;
    this.announced = new Set();
    this.zoneKeys = new Map();   // climate zone id -> Set of "component/key" announced for it
  }

  connect() {
    if (!this.enabled) return;
    if (!this.broker || !this.broker.host) {
      log.warn("mqtt enabled but no broker: set mqtt.host or install the Mosquitto add-on");
      this.enabled = false;
      return;
    }
    const mqtt = loadMqtt();
    if (!mqtt) { this.enabled = false; return; }
    const url = `mqtt://${this.broker.host}:${this.broker.port || 1883}`;
    log.info(`connecting to MQTT at ${url} as ${this.broker.username || "(anonymous)"} (${this.broker.source})`);
    this.client = mqtt.connect(url, {
      username: this.broker.username,
      password: this.broker.password,
      will: { topic: STATUS, payload: "offline", retain: true },
    });
    this.client.on("connect", () => {
      log.info("MQTT connected");
      this.announced.clear();   // re-announce after a reconnect (the broker may have restarted)
      this.bridgeAttrSig = null;
      this.client.publish(STATUS, "online", { retain: true });
      this.client.subscribe(`${CMD}#`);
      for (const id of RETIRED) {
        const [component, key] = id.split("/");
        this.client.publish(`${this.prefix}/${component}/offgrid_brain/${key}/config`, "", { retain: true });
        this.client.publish(`offgrid_brain/${key}`, "", { retain: true });
      }
    });
    this.client.on("error", (e) => log.warn("MQTT error", e.message));
    this.client.on("message", (topic, payload) => {
      if (!topic.startsWith(CMD) || !this.onCommand) return;
      try { this.onCommand(topic.slice(CMD.length), String(payload)); }
      catch (e) { log.warn(`MQTT command ${topic} failed`, e.message); }
    });
  }

  _announce(component, key, cfg, device = DEVICE) {
    const id = `${component}/${key}`;
    if (this.announced.has(id)) return;
    this.client.publish(`${this.prefix}/${component}/offgrid_brain/${key}/config`, JSON.stringify({
      ...cfg,
      unique_id: `offgrid_brain_${key}`,
      // The brain's own entities keep fixed ids (a stable interface). Child devices
      // (climate zones) leave the id to Home Assistant, which composes it from the
      // zone's area and name, e.g. sensor.office_peter_climate_zone_target.
      ...(device === DEVICE ? { default_entity_id: `${component}.offgrid_brain_${key}` } : {}),
      has_entity_name: true,
      state_topic: `offgrid_brain/${key}`,
      availability_topic: STATUS,
      device,
    }), { retain: true });
    this.announced.add(id);
  }

  /** A button: pressing it in Home Assistant publishes PRESS to offgrid_brain/cmd/<key>. */
  publishButton(key, cfg, device = DEVICE) {
    if (!this.enabled || !this.client || !this.client.connected) return;
    const id = `button/${key}`;
    if (this.announced.has(id)) return;
    this.client.publish(`${this.prefix}/button/offgrid_brain/${key}/config`, JSON.stringify({
      ...cfg, unique_id: `offgrid_brain_${key}`, ...(device === DEVICE ? { default_entity_id: `button.offgrid_brain_${key}` } : {}),
      has_entity_name: true, command_topic: `${CMD}${key}`, payload_press: "PRESS", availability_topic: STATUS, device,
    }), { retain: true });
    this.announced.add(id);
  }

  publish(component, key, value, cfg, device) {
    if (!this.enabled || !this.client || !this.client.connected) return;
    this._announce(component, key, cfg, device);
    this.client.publish(`offgrid_brain/${key}`, String(value), { retain: true });
  }

  /* Each climate zone is a child device of the brain (via_device), named for the
     zone and placed in its area when it has one; its entities are short ("Target",
     "Mode"), as Home Assistant 2026.11's naming composes them. The zones announced
     are persisted (zonesJSON / restoreZones), so a zone removed while the brain was
     down is still cleaned up. */
  zonesJSON() {
    return Object.fromEntries([...this.zoneKeys].map(([id, keys]) => [id, { keys: [...keys], sig: (this.zoneSig || {})[id] || "" }]));
  }
  restoreZones(o) {
    this.zoneSig = this.zoneSig || {};
    for (const [id, v] of Object.entries(o && typeof o === "object" ? o : {})) {
      if (!v || !Array.isArray(v.keys)) continue;
      this.zoneKeys.set(id, new Set(v.keys.filter((k) => typeof k === "string")));
      this.zoneSig[id] = String(v.sig || "");
    }
  }

  publishClimate(snap) {
    if (!this.enabled || !this.client || !this.client.connected || !snap) return;
    this.zoneSig = this.zoneSig || {};
    this.lastText = this.lastText || new Map();
    const live = new Set();
    // Reset all climate learning, from Home Assistant or an automation.
    if (snap.enabled) {
      this.publishButton("climate_reset_learning", { name: "Reset climate learning", icon: "mdi:restore", entity_category: "config" });
      this.climateButton = true;
    } else if (this.climateButton) {
      this.client.publish(`${this.prefix}/button/offgrid_brain/climate_reset_learning/config`, "", { retain: true });
      this.announced.delete("button/climate_reset_learning");
      this.climateButton = false;
    }
    for (const z of snap.zones || []) {
      live.add(z.id);
      const keys = this.zoneKeys.get(z.id) || new Set();
      this.zoneKeys.set(z.id, keys);
      // A renamed zone, or one moved to another area: announce its entities again.
      const sig = `${z.name}|${z.area || ""}`;
      if (this.zoneSig[z.id] !== sig) {
        for (const k of keys) this.announced.delete(k);
        this.zoneSig[z.id] = sig;
      }
      const device = {
        identifiers: [`offgrid_brain_climate_${z.id}`], name: z.name || z.id, via_device: "offgrid_brain",
        manufacturer: "Off-Grid Brain", model: "Climate zone", ...(z.area ? { suggested_area: z.area } : {}),
      };
      const pub = (component, key, value, cfg) => { keys.add(`${component}/climate_${z.id}_${key}`); this.publish(component, `climate_${z.id}_${key}`, value, cfg, device); };
      const p = z.plan || {}, d = z.decision || {}, temp = { unit_of_measurement: "°C", device_class: "temperature", state_class: "measurement" };
      pub("sensor", "temperature", num(p.temp, 1), { name: "Temperature", ...temp });
      pub("sensor", "target", num(d.mode === "heat" || d.mode === "cool" ? d.setpoint : NaN, 1), { name: "Target", ...temp, icon: "mdi:thermostat" });
      pub("sensor", "mode", d.mode || "off", { name: "Mode", device_class: "enum", options: ["heat", "cool", "off", "manual"], icon: "mdi:hvac" });
      pub("sensor", "level", d.level || "none", { name: "Comfort level", device_class: "enum",
        options: ["protect", "setback", "comfort", "precondition", "soak", "rule", "none"], icon: "mdi:stairs" });
      // Text changes often in wording only: published when it changes, as a diagnostic.
      const reason = String(d.reason || "").slice(0, 255);
      if (this.lastText.get(z.id) !== reason || !this.announced.has(`sensor/climate_${z.id}_reason`)) {
        pub("sensor", "reason", reason, { name: "Reason", icon: "mdi:text-box-outline", entity_category: "diagnostic" });
        this.lastText.set(z.id, reason);
      } else keys.add(`sensor/climate_${z.id}_reason`);
      pub("sensor", "comfort_low", num(z.band ? z.band.low : NaN, 1), { name: "Band low", ...temp, icon: "mdi:thermometer-chevron-down" });
      pub("sensor", "comfort_high", num(z.band ? z.band.high : NaN, 1), { name: "Band high", ...temp, icon: "mdi:thermometer-chevron-up" });
      pub("binary_sensor", "occupied", p.occupied ? "ON" : "OFF", { name: "Occupied", device_class: "occupancy" });
      pub("sensor", "occupancy_forecast", num(Number.isFinite(p.occProb) ? p.occProb * 100 : NaN, 0),
        { name: "Occupancy likelihood", unit_of_measurement: "%", state_class: "measurement", icon: "mdi:account-clock" });
      pub("sensor", "model_confidence", num(z.model ? z.model.confidence * 100 : NaN, 0),
        { name: "Model confidence", unit_of_measurement: "%", state_class: "measurement", icon: "mdi:chart-bell-curve", entity_category: "diagnostic" });
      pub("sensor", "preference_confidence", num(p.comfort ? p.comfort.confidence * 100 : NaN, 0),
        { name: "Preference confidence", unit_of_measurement: "%", state_class: "measurement", icon: "mdi:account-check", entity_category: "diagnostic" });
      pub("sensor", "planned_power", num((d.kw || 0) * 1000, 0), { name: "Planned power", unit_of_measurement: "W", device_class: "power", state_class: "measurement" });
      pub("binary_sensor", "unit_problem", (z.flags || []).length ? "ON" : "OFF", { name: "Unit problem", device_class: "problem", entity_category: "diagnostic" });
      const since = z.learningSince && Number.isFinite(z.learningSince.all) ? new Date(z.learningSince.all).toISOString() : "None";
      pub("sensor", "learning_since", since, { name: "Learning since", device_class: "timestamp", entity_category: "diagnostic", icon: "mdi:school-outline" });
      keys.add(`button/climate_${z.id}_reset_learning`);
      this.publishButton(`climate_${z.id}_reset_learning`, { name: "Reset learning", icon: "mdi:restore", entity_category: "config" }, device);
    }
    // Zones that were removed: drop their entities from Home Assistant.
    for (const [id, keys] of this.zoneKeys) {
      if (live.has(id)) continue;
      for (const k of keys) {
        const [component, key] = k.split("/");
        this.client.publish(`${this.prefix}/${component}/offgrid_brain/${key}/config`, "", { retain: true });
        this.client.publish(`offgrid_brain/${key}`, "", { retain: true });
        this.announced.delete(k);
      }
      this.zoneKeys.delete(id);
      delete this.zoneSig[id];
    }
  }

  publishSolar(solar, power) {
    // Off grid, delivered solar is throttled to the load once the battery is full;
    // these say what the sun could give, and whether the arrays are being held back.
    const irr = solar.irradiance;
    this.publish("sensor", "irradiance", num(irr && irr.ageSec < 300 ? irr.value : NaN, 0),
      { name: "Irradiance", unit_of_measurement: "W/m²", device_class: "irradiance", state_class: "measurement" });
    this.publish("sensor", "solar_available_power", num(solar.availableKw * 1000, 0),
      { name: "Solar available", ...power, icon: "mdi:solar-power-variant-outline" });
    if (Number.isFinite(solar.availableKwh) && solar.availableKwh > 0) {
      this.publish("sensor", "solar_available_energy", solar.availableKwh.toFixed(3), {
        name: "Solar available energy", unit_of_measurement: "kWh", device_class: "energy", state_class: "total_increasing",
        suggested_display_precision: 2, icon: "mdi:solar-power-variant-outline",
      });
    }
    this.publish("sensor", "solar_headroom_power", num(solar.headroomKw * 1000, 0),
      { name: "Solar headroom", ...power, icon: "mdi:arrow-collapse-up" });
    this.publish("binary_sensor", "solar_curtailed", solar.curtailed ? "ON" : "OFF",
      { name: "Solar curtailed", icon: "mdi:solar-power-variant-outline" });
    for (const a of solar.arrays || []) {
      this.publish("sensor", `solar_${a.key}_available_power`, num(a.availableKw * 1000, 0),
        { name: `${a.name} available`, ...power, icon: "mdi:solar-power-variant-outline" });
    }
  }

  /** The bridge alert (sources/bridgewatch.js): "Bridge" problem sensor, on when no
      fresh SP PRO reading has arrived for the threshold. The state goes out every
      call; the attributes when something other than the age changes, or once a
      minute, so a steady age counter doesn't write a recorder row every tick. */
  publishBridge(state, attributes, now = Date.now()) {
    if (!this.enabled || !this.client || !this.client.connected || !state) return;
    const attrTopic = "offgrid_brain/bridge/attributes";
    this.publish("binary_sensor", "bridge", state.problem ? "ON" : "OFF",
      { name: "Bridge", device_class: "problem", json_attributes_topic: attrTopic });
    const { age_seconds: _age, health_checked_at: _hc, ...steady } = attributes;
    const sig = JSON.stringify(steady);
    if (sig !== this.bridgeAttrSig || now - (this.bridgeAttrAt || 0) >= 60000) {
      this.client.publish(attrTopic, JSON.stringify(attributes), { retain: true });
      this.bridgeAttrSig = sig;
      this.bridgeAttrAt = now;
    }
  }

  /** One tick's summary: the numbers you would want on a dashboard. */
  publishTick({ ctx, result, safeMode, dryRun, inputs, solar }) {
    if (!this.enabled) return;
    const power = { unit_of_measurement: "W", device_class: "power", state_class: "measurement" };
    // The REAL reading, not the reserve value safe mode substitutes for decisions.
    this.publish("sensor", "soc", num(inputs.soc.value, 1),
      { name: "Battery SoC", unit_of_measurement: "%", device_class: "battery", state_class: "measurement" });
    this.publish("sensor", "load_power", num(inputs.loadKw.value * 1000, 0), { name: "Load", ...power });
    this.publish("sensor", "pv_power", num(ctx.pv * 1000, 0), { name: "Solar", ...power });
    this.publish("sensor", "charge_power", num(result.charge * 1000, 0), { name: "Charging", ...power, icon: "mdi:battery-charging" });
    // Battery power for the Energy dashboard, which wants POSITIVE while discharging.
    // The bridge reports the opposite (positive = charging), so it's negated here.
    if (inputs.batteryKw) {
      const b = inputs.batteryKw;
      this.publish("sensor", "battery_power", num(b.ageSec < ENERGY_STALE_SEC ? -b.value * 1000 : NaN, 0),
        { name: "Battery power", ...power, icon: "mdi:home-battery" });
    }
    // Each solar inverter separately: power, and its lifetime energy counter.
    for (const inv of inputs.inverters || []) {
      if (inv.live === false) continue;   // no integration: nothing to report
      this.publish("sensor", `solar_${inv.key}_power`,
        num(inv.powerKw.ageSec < ENERGY_STALE_SEC ? inv.powerKw.value * 1000 : NaN, 0),
        { name: `${inv.name} power`, ...power, icon: "mdi:solar-power-variant" });
      if (Number.isFinite(inv.energyKwh.value) && inv.energyKwh.ageSec < ENERGY_STALE_SEC) {
        this.publish("sensor", `solar_${inv.key}_energy`, inv.energyKwh.value.toFixed(3), {
          name: `${inv.name} energy`, unit_of_measurement: "kWh", device_class: "energy",
          state_class: "total_increasing", suggested_display_precision: 2, icon: "mdi:solar-power-variant",
        });
      }
    }
    for (const [key, [name, field, icon]] of Object.entries(ENERGY)) {
      const r = inputs.energy && inputs.energy[field];
      if (!r || !Number.isFinite(r.value) || r.ageSec >= ENERGY_STALE_SEC) continue;
      this.publish("sensor", key, r.value.toFixed(3), {
        name, unit_of_measurement: "kWh", device_class: "energy", state_class: "total_increasing",
        suggested_display_precision: 2, icon,
      });
    }
    this.publish("sensor", "deficit_power", num(result.deficitKw * 1000, 0), { name: "Deficit", ...power, icon: "mdi:alert" });
    // Policy conditions use days (as the simulator does); people read hours.
    this.publish("sensor", "autonomy", num(ctx.autonomy * 24, 1),
      { name: "Autonomy", unit_of_measurement: "h", device_class: "duration", state_class: "measurement",
        suggested_display_precision: 0, icon: "mdi:battery-clock" });
    this.publish("sensor", "floor", result.floorPct,
      { name: "Deepest floor", unit_of_measurement: "%", icon: "mdi:format-vertical-align-bottom" });
    // "Shed" means an important load couldn't run; convenience loads waiting for
    // surplus are "held back" and counted separately.
    const flagged = result.flagged || result.shed, held = result.heldBack || [];
    this.publish("sensor", "shed_count", flagged.length,
      { name: "Loads shed", state_class: "measurement", icon: "mdi:flash-off" });
    this.publish("sensor", "shed_detail", JSON.stringify(flagged.map((s) => s.id)).slice(0, 255),
      { name: "Shed loads", icon: "mdi:format-list-bulleted" });
    this.publish("sensor", "held_back_count", held.length,
      { name: "Loads held back", state_class: "measurement", icon: "mdi:timer-sand-paused" });
    if (solar) this.publishSolar(solar, power);
    // The storm signal, for automations of your own (e.g. unplugging gear in lightning).
    this.publish("binary_sensor", "storm", ctx.storm ? "ON" : "OFF", { name: "Storm", icon: "mdi:weather-lightning" });
    this.publish("binary_sensor", "storm_ahead", ctx.storm_ahead ? "ON" : "OFF", { name: "Storm ahead", icon: "mdi:weather-lightning-rainy" });
    this.publish("sensor", "lightning_distance", ctx.lightning >= 999 ? "None" : num(ctx.lightning, 1),
      { name: "Nearest lightning", unit_of_measurement: "km", device_class: "distance", state_class: "measurement", icon: "mdi:flash" });
    this.publish("binary_sensor", "safe_mode", safeMode ? "ON" : "OFF", { name: "Safe mode", device_class: "problem" });
    this.publish("binary_sensor", "dry_run", dryRun ? "ON" : "OFF", { name: "Dry run", icon: "mdi:test-tube" });
  }
}

module.exports = { MqttSink, resolveBroker };
