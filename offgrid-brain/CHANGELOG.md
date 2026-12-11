# Changelog

## 0.36.3
- Add-on icon and logo, shown in Settings → Apps.
- No more "solar forecast refresh failed: not connected to Home Assistant" warning at
  startup: the first refresh races the HA handshake, and the forecast loads as soon as
  HA is ready. It still warns if the forecast goes stale later.

## 0.36.2
- **Fix: the Home Assistant connection could stay down for good.** On 3 Dec 2026 HA
  restarted and the brain's first reconnect failed its handshake. Node's WebSocket
  fired `error` with no `close` after it, and only `close` scheduled a retry, so the
  brain stayed cut off from HA for six days: no solar forecast ("no solar forecast:
  projection assumes no sun"), frozen HA-mirrored sensors, no climate or notification
  calls. MQTT and splink were unaffected, so nothing else looked wrong.
  - `error` and `close` both schedule a reconnect, exactly one per socket.
  - A watchdog redials any socket that hasn't completed the handshake within 60 s,
    whatever its events said.
  - Requests waiting on a socket that dies are rejected, and every request to HA
    times out after 60 s, so nothing waits forever.
  - Backoff resets only after a complete handshake, so a handshake that keeps
    failing backs off to 30 s instead of retrying every second.
- A solar forecast that stops arriving is now a warning in the log once the last good
  one is over 3 h old (it was debug-only), and a refresh while HA is disconnected
  counts as a failure instead of passing silently.

## 0.36.1
- **Bridge alert.** A new problem sensor, **Bridge** (`binary_sensor.offgrid_brain_bridge`),
  turns on when no fresh SP PRO reading has arrived from the splink bridge for more than
  `splink.alert_seconds` (default 120 s). Its attributes give the last fresh reading and
  its age, the last read error (with the bridge's own reason, e.g. `HTTP 503: fast read
  failed`), whether the bridge is `down` (nothing answers) or `degraded` (it answers but
  the SP PRO reading doesn't advance), and the bridge's `/health` answer, in whatever
  shape it comes (old, or splink 0.3.1's instant diagnostics).
- With `splink.alert_notify` (on by default) the outage also raises a persistent
  notification in Home Assistant, once per outage; when readings return it is replaced
  by a short "bridge data back" note. Both settings are in Settings → SP PRO bridge.
- The check runs on the fixed tick, apart from the evaluations, so it works when the
  bridge is completely down. Safe mode is unchanged.

## 0.36.0
- **Decides on fresh data.** The dispatch list is now walked as soon as the splink
  bridge's `/fast` window brings a newer reading (its timestamp advances), instead of
  on the next 5 s tick. With the 3 s poll and the 5 s tick out of step, about 40% of
  fast readings were never used and a change waited ~4 s on average (~8.5 s at worst)
  to be seen; now every reading is decided on, typically within a few milliseconds of
  arriving. Evaluations are serialised: one arriving mid-walk runs right after it.
- MQTT / Home Assistant state is still published every `tick_seconds`, so the
  recorder's load doesn't grow, but at once when what the brain decided changes
  (a load shed or restored, safe mode, a deficit, the floor).
- With the bridge down (or no `/fast`) the fixed tick evaluates as before, so stale
  readings still age into safe mode. Without a fast window, a newer full document
  drives evaluations instead.
- The daily-load integration behind `autonomy` now uses the real time between
  evaluations (capped at 60 s), not a fixed 5 s per evaluation, so it can't
  over-count when evaluations run faster. The energy meters, charge-rung dwell, device
  min-dwell and irradiance guard were already wall-clock.
- Every 5 minutes the log reports the evaluations run, and how quickly fresh readings
  were decided on; `/api/state` carries the last evaluation's timing.

## 0.35.0
- **Power figures on the fast poll.** With splink 0.2.0 or newer, the bridge's `/fast`
  window (every 3 s) now feeds battery power, charger state and each Fronius
  inverter's AC power (and so PV) as well as SoC and load. Dispatch decisions and the
  MQTT power entities (`battery_power`, `solar_*_power`, `pv_power`) now follow a
  change within a few seconds, instead of up to two minutes for battery power (the
  bridge re-reads the full SP PRO block every 120 s) or 15 s for PV. Each reading
  still comes from whichever of fast and full is newer, so a stale fast window falls
  back to the full document. Energy counters stay on the full read. An older bridge
  without the new fields works as before.

## 0.34.2
- Climate-zone entities no longer get fixed ids. Home Assistant composes them from the
  zone's area and name (HA 2026.11 naming), e.g. `sensor.office_peter_climate_zone_target`,
  so "Recreate entity IDs" works on zone devices. The brain's own entities keep their
  fixed `offgrid_brain_*` ids. No zones existed before, so nothing is renamed.

## 0.34.1
- **Reset climate learning** (for moving in). Settings → Climate brain: reset learning
  forgets, for all zones or one, any of the preferred setpoints, occupancy pattern,
  thermal model (back to the floor-area prior) and consumption curves, with a
  confirmation. Zone settings, and the units' minimum-run timing and command memory,
  are kept. It doesn't re-learn from history (that's the old house) unless you give a
  date: "re-learn from history since" re-learns just the reset parts from then.
- Buttons in Home Assistant: **Reset climate learning** on the brain's device (all
  zones) and **Reset learning** on each zone's device, for the UI or automations.
- **Learning since** per zone: on Live and as a diagnostic timestamp entity, so the
  learning's maturity is visible. Kept in `/data/climate.json` across restarts.

## 0.34.0
- **Climate brain.** Heating and cooling planned per zone and offered to the dispatch
  list as comfort levels (protect, setback, comfort, precondition, soak) with
  modelled power, instead of fixed "setpoint + N °C" rules. The battery decides how
  much comfort it can afford: shedding climate widens a zone's band by degrees, and a
  room on the right side of its band coasts with the unit off. Protection is never
  shed (a deficit, like a gen-backed load, and kept in safe mode). Zones are set up in
  Settings → Climate zones: temperature sensors, humidity, any number of presence
  sensors (OR'ed; unavailable counts as unknown), window/door contacts, and A/C or
  hydronic outputs (thermostat, valve or pump, with a shared heat source). Off by
  default; dry run (or a zone's "advice only") only advises.
- **Ladder.** A new `{"type":"climate","zone","level","cond","floor"}` entry. Load
  entries may carry their own battery `floor` (on top of the rung above them), so a
  zone with no entries is placed just after the first charge rung with floors by
  energy class (essential, comfort, luxury) and priority, and works on the starter
  policy's 20/100 rungs; soak goes last on 100%. Old `sp` rules keep working on a
  load a zone takes over, with modelled kW and the zone's own `occ` and `gap`. Each
  level has its own hysteresis. Live warns about a level placed under the 100% rung.
- **Learning.** Setpoints people choose, by zone, weekday/weekend, hour and heat/cool,
  with decay and confidence, weighted by who made each change (Home Assistant's
  state context): people fully, bare contexts (time-triggered automations, the
  unit's buttons) and history at 0.3, the brain's own commands (remembered across
  restarts, within half a step) and reacting automations not at all. A person's
  change to what the brain set is respected for a while, while comfort is
  affordable; if the battery overrules it, it's dropped and the zone planned again.
  Turned off by hand stays off, but protection still heats a freezing room.
  `climate.json` can be deleted before going live to start learning afresh.
  Occupancy by hour of the week, for pre-conditioning (which holds once started, with
  a grace past the expected arrival). A thermal model per zone with solar gain and
  hydronic lag, fit online, gating itself by confidence. Seeded from HA history on
  first start, a day and an entity at a time. Kept in `/data/climate.json`
  (versioned; an unreadable file is set aside as `.corrupt`).
- **Metered power.** Each output can name its circuit meter (power or energy, e.g. a
  Shelly Pro 3EM channel). Measured draw is the truth for the thermal model, learns
  each unit's consumption curve (kW against lift), sets the zone's planned power,
  and flags a unit that should run but draws ~0 W. Shared meters are split over the
  running units after a learned baseline (approximate); "only climate on this
  circuit" attributes unannounced draw.
- **Control.** Reconciles with each unit every tick and resends, with a backoff, what
  it doesn't follow (a new want goes at once; protection at least every 5 min;
  failed calls retried each minute; a unit held by its minimum run keeps its own
  setpoint). Setpoints on the unit's step and inside its range; minimum run
  and off times from when the unit was seen to change, kept across restarts; heat ↔
  cool through off. Losing the room temperature hands the unit's own thermostat the
  setback instead of switching it off. Zones with no outputs are advisory: a shadow
  walk shows what they'd get without taking real budget. A failing climate tick hands
  its zones' loads back to the policy as written, and never stops load shedding.
- **Solar as thermal storage (soak).** With surplus forecast on the low case, zones
  can pre-cool before a hot afternoon or pre-heat before a cold night, never against
  what the room needs now. Off by default until validated on real hardware.
- **Projection** includes climate's planned load (with the cost of recovering a room
  from its setback), takes recorded climate draw out of the load profile (older
  minutes kept per hour until newer ones cover it), and leaves advisory zones out.
- **Panel and MQTT.** A Climate card on Live; climate levels tagged in the dispatch
  list. Each zone is a child MQTT device of the brain, named for the zone and in its
  area, with Target, Mode, Comfort level, band, occupancy, planned power and
  diagnostic Reason, confidence and Unit problem entities; removed zones are cleaned
  up across restarts.
- Entity pickers compose names from the device and entity registries, respecting
  `has_entity_name` (Home Assistant 2026.11 naming) instead of the deprecated
  `friendly_name`. Entity freshness uses Home Assistant's `last_reported`, re-read
  every 3 minutes.
- Settings are checked as submitted as well as normalised, and the file as it was
  before an upgrade is kept as `settings.json.pre-<version>`.
- **Simulator.** `climate` entries, and the `kw`, `vars` and `floor` entry fields, are
  understood by offgrid-sim too. The level table is now owned by the simulator
  (`climate-levels.js`) and vendored like `expr.js`; the engine-sync test checks the
  copy and that the simulator honours the entry fields.

## 0.33.0
- **Storm signal.** Three new policy variables: `storm` (a BoM thunderstorm,
  severe-weather or cyclone warning, or lightning within 30 km in the last 30 min),
  `storm_ahead` (storms forecast by BoM today or tomorrow, or `storm`) and
  `lightning` (km to the nearest recent strike, 999 none). Sources are the Bureau of
  Meteorology and Blitzortung integrations, set in Settings → Storm signal. A banner
  on Live, log lines and events, and MQTT entities (Storm, Storm ahead, Nearest
  lightning). The simulator knows the variables too and always sees no storm.

## 0.32.0
- **Solar available energy.** A new lifetime counter,
  `sensor.offgrid_brain_solar_available_energy` (kWh, total increasing): what the
  arrays could have generated, the larger of the estimated available power and
  what was delivered, integrated tick by tick. Off grid the inverters are throttled
  once the battery is full, so their own counters understate the sun; Home
  Assistant's long-term statistics of this one keep the site's daily solar resource
  for planning. Not for the Energy dashboard's solar slot (it isn't generation).

## 0.31.1
- **Past forecast range.** The past day's forecast line now has its low-high range
  too: the hourly log kept Solcast's p10/p90 as they stood before each hour, and they
  are applied the same way as in the projection (shaded band, dotted edges). The
  tooltip shows the range.

## 0.31.0
- **Past forecast on the timeline.** The recorded day now carries a dashed line of
  what the solar forecast said for each hour just before it began (from the hourly
  log), beside the solar the arrays actually saw. The tooltip shows it too.

## 0.30.1
- **Forecast gaps.** Forecast.Solar sometimes leaves out one hour in the middle of
  the day (12 Nov: no 10:00), which the projection read as no sun, shedding loads
  for that hour. A single missing hour between two sunny hours is now filled
  between its neighbours.

## 0.30.0
- **Forecast range on the timeline.** With a comparison forecast (Solcast), the
  projection shows a low-high band around solar available and battery %. The
  planning forecast borrows Solcast's p10/p90 spread hour by hour.
- **Loads are planned on the low case.** The projected shedding strip and the
  reserve tint come from the low forecast; the battery line stays the middle case.
  The tooltip shows the range for projected moments.

## 0.29.0
- **Comparison forecast.** Settings → Readings → "Comparison forecast" takes the
  entity prefix of a second forecast (Solcast: `sensor.solcast_pv_forecast`). Its
  hour-by-hour forecast (`detailedHourly`) is logged in the hourly log beside the
  one the brain plans with: the day-ahead, 6-hour and last values, plus Solcast's
  low/high range. Logged only, so the two can be compared before switching.

## 0.28.1
- Live: dragging across the timeline no longer selects text or highlights the
  chart. Scrubbing cancels the browser's text selection, including drags that
  wander off the chart.

## 0.28.0
- **Blocked irradiance sensor guard.** On 10 Nov at 12:53 the Ecowitt read
  20–50 W/m² for 7½ minutes, then 1,035 again, while an unthrottled array next door
  held 7.5 kW: something sat on the sensor.
  - A near-total drop in one reading that the forecast and the inverters don't
    agree with now holds the last good level until the sensor recovers, for up to
    10 minutes; then the new level is accepted as weather. Solar available, the
    learned array factors and dispatch all use the held value.
  - Events are written to `history/events-<year>.jsonl`, the hourly log counts the
    minutes held, and the add-on log notes each start and end.

## 0.27.2
- Dwell curve defaults retuned so 0.1% below a rung needs 60 s and 2.5% needs 60 min
  (59.6 s, growth 0.656): 0.5% → 70 s, 1% → 1.9 min, 1.5% → 4.4 min, 2% → 13.7 min.

## 0.27.1
- The dwell rule for charge rungs is a smooth curve instead of interpolated steps:
  `base_seconds × e^(growth × depth²)`, defaults 60 s and 0.7. That gives 0.1%
  below → 60 s, 0.5% → 71 s, 1% → 2 min, 1.5% → 4.8 min, 2% → 16 min, 2.5% → 79
  min, 3% → never. It's nearly flat close to the rung, steep further down, with no
  hard cut-off. Settings → Battery shows what the two numbers mean as you type.
  0.27.0's step list migrates to the defaults.

## 0.27.0
- **Dwell at charge rungs** replaces 0.26.0's flat "full at" threshold. A rung
  counts as reached once the battery has stayed close enough to it for long enough,
  longer the further below. By default 0.1% below for 60 s, 1% for 120 s and 2% for
  15 min, interpolated between, never past the last step. A dip in the window counts
  at its depth.
  - A reached rung stops holding back solar, and the loads below it may start on the
    battery, so the "charge to 100%" band works even though the battery tapers at
    99.x%.
  - Editable in Settings → Battery; the projection uses the same rule.
- **Charge calibration** (Settings → Battery, "Charges to", default 100%). For when
  wear means the battery only charges to e.g. 95%. The reported SoC is rescaled so
  that reads as 100% throughout (gauges, timeline, rungs, autonomy, MQTT), and the
  usable capacity scales to match.

## 0.26.0
- **Full at** (Settings → Battery, `full_pct`, default 99%). A "charge to 100%"
  step counts as reached from here. Before, a battery tapering at 99.x% kept the
  step "charging" and holding back up to the full charge rate of solar, starving
  the loads below it of surplus the charger wasn't taking. The step's floor is
  unchanged: loads below it still start only on surplus, and with hysteresis, once
  running, may use the battery down to 97%.

## 0.25.0
- **Hysteresis at charge rungs.** A load needs the battery above its entry's floor
  to start drawing on it, but once running it may keep drawing down to the floor
  less `hysteresis_pct` (Settings → Battery, default 3%, never below the reserve).
  A load that came on with a full battery no longer drops out at 99.9% under
  "charge to 100%", or when a cloud passes, only to return a minute later. The
  dispatch list says when a load is being held this way, and the 24 h projection
  applies the same rule.

## 0.24.1
- The minute-by-minute recording no longer counts the minute a restart falls in
  twice (the saved copy and the restarted brain's own). The repeat replaces it, and
  repeats already in the saved file collapse on load. This could add a few extra
  samples to an hourly log row and slightly inflate its kWh.

## 0.24.0
- **Hourly log** for tuning the model: one row an hour in
  `history/hourly-<year>.jsonl` in the add-on's config folder.
  - The solar forecast for the hour as it stood a day, 6 hours and just before.
  - The battery % the brain projected for the hour's end, a day and 6 hours ahead.
  - The actuals: irradiance, outdoor temperature, solar delivered and available,
    load, battery in and out, battery %, minutes throttled.
  - The DC string voltage: mean, peak and first light.

  New `GET /api/history?days=N`.
- Outdoor temperature comes from the Ecowitt gateway when no entity is mapped.
- The bridge's Fronius readings now include the mean DC string voltage.

## 0.23.2
- Energy dashboard: the battery, load and generator counters are the SP PRO's own
  daily counters again, turned into lifetime totals: every rise in the daily
  figure is added, and when it resets at the SP PRO's midnight the new day's figure
  is added plus the part of a step the old day never reported (estimated from live
  power since its last step, at most one step). Live power no longer drives the
  totals, so short-term fluctuations can't drift them, and energy counted while
  the brain was down still arrives with the next reading. The totals carry on from
  0.23.x without a drop.

## 0.23.1
- Energy dashboard: generator energy is metered by the brain too, integrated from
  the SP PRO's generator power, so none of the published energy counters depend on
  the SP PRO's daily counters or its clock any more. Today's SP PRO figures are
  only used to start the meters.

## 0.23.0
- Energy dashboard: battery charged, battery discharged and load energy now come
  from the brain's own lifetime meters, integrated from the live power readings and
  kept in /data across restarts, instead of the SP PRO's daily counters. Those tick
  in ~0.1 kWh steps and reset at the SP PRO's own midnight (an hour off when its
  clock drifts). Home Assistant read the reset as a counter restart and lost the
  hour around it. The meters start from the day's SP PRO figures so the switch-over
  isn't a reset. An `ha` battery keeps using its own entities.

## 0.22.2
- Live: colours follow Home Assistant's Energy dashboard. Solar is orange (one
  shade per inverter, pale for sun available), the battery is teal, discharging
  and supplying the house teal, charging pink, and the house load blue. The
  battery inverter's short-term bands are a neutral blue-grey.

## 0.22.1
- Live: after folding, the timeline's control pill glides up into the header and
  settles just right of "Off-Grid Brain", pushing DRY RUN / LIVE and the version
  along. The compact card is then just the chart. While pinned, the card's title
  is hidden (it was under the header anyway).
- Live: the shed and deficit bars are drawn as one solid bar per run instead of
  one sliver per minute, so they no longer turn stripy mid-transition.

## 0.22.0
- Live: the header compacts along with the pinned timeline (less padding, a smaller
  title and tighter tabs: 61 → 43 px), tied to the scroll like the rest. The page
  below doesn't move.
- Live: the compact timeline is taller, 80 px instead of 64.

## 0.21.4
- Live: the timeline tooltip no longer sticks after scrolling. It hides as soon as
  the page scrolls, and whenever the pointer moves anywhere off the chart.

## 0.21.3
- Live: once folded, the timeline's control pill floats over the compact chart's
  top-left corner. The controls bar's height goes to zero with the scroll and the
  chart slides up underneath, so the compact card is just the chart.

## 0.21.2
- Live: the Loads panel shows the shed count only when something is shed, as it
  already did for held back.

## 0.21.1
- Live: the timeline's own controls now fold into the pill as it shrinks, instead
  of being swapped for a copy. "Replay" slides away to leave ▶, the unselected
  speeds collapse, the selected one rounds into a chip with ▾ (tap it for the
  speed menu once folded), "Back to now" shortens to "now ⟲", and the row's outline
  fades in around them. The time now sits next to the play button.
- Live: the timeline's top-right label reads "15 kW" on one line; the separate
  "kW" and "battery" axis titles are gone, leaving the raw percentages on the left.

## 0.21.0
- Live: as the pinned timeline shrinks, its controls fold into one pill:
  **▶ time · 60× ▾**. The play side plays and pauses, the speed chip opens a small
  menu of 60×, 600× and 900×, and **now ⟲** appears while you're looking at another
  moment. The full row fades out and the pill fades in, tied to the scroll, and the
  bar eases from full height to 26 px so nothing jumps.
- Live: the timeline's side margins are a few pixels wider, and the right one fits
  its widest kW label, so "15 kW" no longer clips.

## 0.20.1
- Live: the timeline card itself now pins and shrinks; the separate pinned copy is
  gone. When its controls reach the header they stay put. As you scroll on, the
  chart redraws shorter (hour labels and the middle grid line fade out, both axes
  keep their end labels), the legend folds away and the card widens to the
  window's edges, all tied to the scroll and reversing exactly as you scroll up.
- Live: the battery and inverter gauges glide to each new reading instead of
  snapping (quicker while you drag the timeline; drawn directly during replay and
  with reduced motion).

## 0.20.0
- **Important and convenience loads.** Loads are important unless marked
  `"important": false` (the new **Important** column in Settings → Loads), and a
  dispatch entry can override its load. Only important loads that can't run count
  as **shed**: red in the Loads panel, on the timeline strip and in MQTT
  `shed_count`. The rest are **held back**: grey, with a new `held_back_count`
  sensor.
- Settings → Loads keeps device fields the table doesn't show (zone settings,
  importance) when you save; before, saving dropped them.
- Live: the compact timeline is tied to the scroll instead of a timed animation.
  It appears as the full chart slides under the header, shrinks as you scroll and
  grows back as you scroll up. It now keeps the battery % and kW axis labels.

## 0.19.0
- Live: the timeline is one chart instead of two stacked bands. Battery % reads on
  the left axis and kW on the right, over the full height, with the solar areas
  behind the floors, the load and the battery line. The compact scrubber matches.

## 0.18.3
- Live: the timeline's kW scale fits the largest load, solar delivered or solar
  available in the recorded and projected day, so available solar is no longer
  clipped at the top (0.18.2 left it out).

## 0.18.2
- Live: the timeline's kW scale fits the day's flows rather than a fixed ceiling;
  small scales label their ticks to two decimals.

## 0.18.1
- Live: the compact timeline takes over earlier, as soon as the full chart's bottom
  edge passes under where the compact one sits. It now animates: the chart shrinks
  from full height to the compact strip, and grows back and fades as you scroll up
  (instant with reduced motion).

## 0.18.0
- Live: replay at **60×, 600× or 900×** (1, 10 or 15 minutes of history a
  second). The panel remembers the choice in your browser.
- Scroll past the timeline and a compact copy, about a quarter of its height, pins
  under the header as a scrubber. It has the same play, speed and Back to now
  controls, and you can click or drag it to pick a moment.

## 0.17.0
- Live: the Inverters gauge is now a **split dial**. Zero is at 12 o'clock. The
  solar inverters fill anticlockwise to their combined AC rating, one shade each,
  over the sun available. The battery inverter fills clockwise through its
  short-term bands to its top rating, supplying or charging. Both arms share one
  square-root scale, so small night loads stay visible and the shorter arm is the
  smaller inverter.

## 0.16.2
- Live: the battery inverter ring no longer marks its top rating; the ring's end is
  the maximum.

## 0.16.1
- Live: the load gauge is now **Inverters**, with one ring per inverter.
  - The outer ring is the battery inverter: what it supplies (load minus solar)
    or the surplus it charges from, against its continuous and short-term ratings.
    AC-coupled, those limits apply to the battery inverter's share, not the whole
    load, so in sunlight the house can draw the sun plus 7.5 kW.
  - Each solar inverter gets its own ring: delivered and available against its AC
    rating.

## 0.16.0
- Battery settings: the fixed **Surge** and **Peak** fields are replaced by a list
  of **short-term ratings** (kW for a duration), so an inverter with several, like
  the SP PRO's 8 kW/60 min, 11.25 kW/30 min, 13 kW/60 s and 18 kW/30 s, can be
  entered in full. Existing surge/peak values are converted automatically.
- The Live load gauge marks every rating, shades the band above continuous darker
  as the allowed time gets shorter, and says how long a load above continuous may
  run.

## 0.15.5
- The timeline's projection includes the battery inverter's own draw, on top of
  the AC load. The brain learns it from its recording: the median of battery
  discharge minus AC load while there's no sun (~40 W on an SP PRO, ~1 kWh a day).
  Overnight drain was under-projected without it. `/api/timeline` reports it as
  `overheadKw`.

## 0.15.4
- Live: "not needed" and "already served" dispatch entries have their own Show/Hide
  buttons.

## 0.15.3
- A charge rung below its target with no solar left to charge from is now shown
  as **below target**, not "charging". "Charging" means it's actually taking power.

## 0.15.2
- Live: "not needed" dispatch entries (condition is 0) are hidden by default too,
  alongside "already served". One button under the list shows both.

## 0.15.1
- Live: dispatch entries that an earlier entry already served are hidden by
  default. A button under the list shows them; entry numbers stay as in the policy.

## 0.15.0
- New Live page. A timeline at the top shows the last 24 h, recorded by the brain
  itself (one sample a minute, kept across restarts), and the next 24 h, projected
  from the solar forecast, the last day's load and the dispatch list. Click or drag
  it to see any moment; **Replay** plays the last day at 60× until it reaches now.
- Under it, three panels for the moment being viewed: a battery ring with the floors
  and the charge/discharge rate, a load gauge against solar available and the
  inverter's continuous/surge/peak ratings, and the loads running and shed. They
  replace the tiles, the battery bar and the solar arrays card.
- Battery settings gain optional **Surge** and **Peak** kW ratings for the load gauge.
- New `GET /api/timeline`. Series colours follow the validated palette (solar
  blue, battery green, load orange).

## 0.14.0
- Solar forecast: the brain reads the hourly forecasts attached to solar in
  Home Assistant's Energy dashboard (Forecast.Solar, Solcast, ...), summed across
  every plane. No setting needed; add a forecast integration and attach it to
  each solar source.
- `autonomy` now plans for the worse of today's and tomorrow's forecast totals,
  like the simulator's worst-day lookahead; the `forecast` variable uses the next
  24 h. The "Solar forecast today" entity is now an optional override.

## 0.13.0
- Removed Cloudflare Access support: the `cloudflare_access` option and the
  service-token headers on SP PRO bridge requests. The add-on Configuration screen
  now holds only the log level and MQTT.

## 0.12.0
- The add-on Configuration screen now holds only the log level, MQTT and the
  Cloudflare Access token. Everything else is in the web panel's Settings tab.
- The old option fields (kept since 0.9.0 so existing installs could copy them into
  settings.json) are removed. If you're upgrading from before 0.9.0, install 0.11.x
  first so your settings are copied, or re-enter them in Settings.

## 0.11.1
- Settings: **Save settings** sits directly under the settings it saves, above the
  battery, inverter and load cards (each of which has its own Save).
- "Devices" is called **Loads** in the panel. It's still `devices` in policy.json.

## 0.11.0
- **The battery and solar inverters are tiles**, each with a name and an
  **integration** that decides how it's read. Picking one reveals its fields:
  - Battery: SP PRO bridge / Home Assistant (SoC, power, load and energy entity
    pickers) / none. Capacity, reserve, inverter rating and max charge sit on the tile.
  - Inverters: SP PRO bridge (pick which of its inverters) / Fronius direct (IP, poll
    interval) / Home Assistant (power and energy pickers) / none. Each has its own
    AC rating and array kWp. Add inverter / Save inverters / Remove.
- Fronius inverters polled directly replace the old global "Fronius direct polling"
  section. Its hosts become inverter tiles.
- The loose battery SoC, house load and solar power readings move into the battery
  and inverter tiles. Existing settings are converted on first start (the file is
  rewritten once, previous kept as .bak).
- Home Assistant power and energy entities are converted from their own units
  (W/kW, Wh/kWh). A Home Assistant battery-power entity follows HA's sign
  convention (positive = discharging).
- Delivered solar is the sum of the configured inverters when all are reading.

## 0.10.1
- Settings → Solar inverters has its own **Add inverter** and **Save inverters**
  buttons, like Devices; **Save settings** no longer saves the inverter list.
  Inverters the bridge reports keep a fixed key; rows added by hand, or no longer
  reported, can be edited and removed.

## 0.10.0
- **Solar inverters are configured individually.** Each has its own AC rating and
  array kWp (blank = the inverter's own configured PV peak), in a new Settings →
  Solar inverters table that lists the inverters the bridge reports. This replaces
  the single AC rating and kWp override that applied to every inverter. An existing
  single rating becomes one entry per inverter, once.
- An inverter with no AC rating is capped at its kWp rather than a guessed value,
  and the Live view flags it.

## 0.9.0
- **Settings move into the panel.** A new Settings tab edits everything except
  the log level and secrets, and applies it live without a restart: dry run (going
  live asks for confirmation), tick, battery, readings, the SP PRO bridge, the
  Ecowitt gateway, available solar, autonomy and Fronius polling. Readings use
  **entity pickers** that query Home Assistant, filtered to suitable entities.
- **Devices are edited in the panel** (switch and power-sensor pickers, kW, dwell)
  and stored with the dispatch list in policy.json.
- The add-on Configuration screen keeps only the log level, MQTT and the new
  `cloudflare_access` token. Existing options are copied into
  `/config/settings.json` (and device switches into policy.json) on first start.
  The old option fields remain for now so that copy can happen, and will be
  removed in a later release.

## 0.8.2
- Panel: every reading's age ("source · N s old") also ticks every second, not
  just the "updated" time.

## 0.8.1
- Panel: "updated N s ago" ticks every second, so it's obvious the view is live.
- Autonomy is shown in hours: panel tile, log line and the MQTT sensor (now a
  duration in h). Policy conditions still use days, as the simulator does.

## 0.8.0
- **Available solar.** Off grid the battery inverter throttles AC-coupled solar to the
  load once the battery is full, so delivered PV understates the sun. The brain now
  estimates what each array could give from irradiance × array kWp × a factor it
  learns per inverter and half-hour while the arrays are unthrottled. Dispatch spends
  the larger of delivered and available solar.
- New `ecowitt` source: irradiance from an Ecowitt gateway's local API.
- New MQTT entities: irradiance, solar available (total and per array), solar
  headroom, solar curtailed.
- Panel: Solar shows delivered / available; a Solar arrays card shows each array's
  headroom, learned factor and whether it's throttled.
- **Fix:** the Energy dashboard's battery power was inverted. The bridge reports
  positive while charging; Home Assistant wants positive while discharging.

## 0.7.0
- Solar power and energy per inverter on the Energy dashboard, not combined.

## 0.6.0
- Battery power and energy counters (solar, battery in/out, load, generator) for the
  Energy dashboard.

## 0.5.0
- Reads the bridge's `/fast` window (SoC and load every few seconds) for shedding.
  The default tick is 5 s, and the log is quieter.

## 0.4.0
- MQTT connects with configured credentials, or the Mosquitto add-on's own.

## 0.3.0
- Sidebar panel: live dispatch view and policy editor.

## 0.2.0
- SP PRO bridge (splink) as a source for SoC, load and PV.
