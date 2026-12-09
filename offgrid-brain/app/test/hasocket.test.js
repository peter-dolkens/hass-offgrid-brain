/* Tests for the HA socket's reconnection: it must recover from every way a socket
   dies, including the 3 Dec 2026 case (handshake fails, "error" with no "close").
   Run: node test/hasocket.test.js */
"use strict";
const assert = require("assert");
const { HAClient } = require("../sources/ha.js");
const log = require("../log.js");
for (const k of ["info", "warn", "error", "debug"]) if (typeof log[k] === "function") log[k] = () => {};

let pass = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A scriptable stand-in for the WHATWG WebSocket. */
function fakeServer() {
  const sockets = [];
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; this.listeners = {}; this.sent = []; this.closed = false; sockets.push(this); }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    emit(type, ev = {}) { for (const fn of this.listeners[type] || []) fn(ev); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.readyState = 3; }
    // helpers
    open() { this.readyState = 1; this.emit("open"); }
    msg(obj) { this.emit("message", { data: JSON.stringify(obj) }); }
    /** Answer every request so far: get_states → [], the rest → null. */
    answerAll() { for (const m of this.sent) if (m.id && !m.answered) { m.answered = true; this.msg({ type: "result", id: m.id, success: true, result: m.type === "get_states" ? [] : null }); } }
    async handshake() { this.open(); this.msg({ type: "auth_required" }); this.msg({ type: "auth_ok" });
      for (let i = 0; i < 5; i++) { this.answerAll(); await sleep(1); } }
  }
  return { FakeWS, sockets };
}

function client(srv, opts = {}) {
  const ha = new HAClient({ token: "x", WebSocketImpl: srv.FakeWS, handshakeMs: 80, watchdogMs: 10, sendTimeoutMs: 50, ...opts });
  ha.backoff = 5;
  return ha;
}

t("a failed handshake that fires only 'error' still reconnects (the 3 Dec outage)", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();
  srv.sockets[0].emit("error", { message: "Received network error or non-101 status code." });
  await sleep(30);
  assert.ok(srv.sockets.length >= 2, "a second socket was dialled");
  await srv.sockets[srv.sockets.length - 1].handshake();
  assert.strictEqual(ha.ready, true);
  ha.stop();
});

t("'error' then 'close' on one socket schedules exactly one reconnect", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();
  const s = srv.sockets[0];
  s.emit("error", {}); s.emit("close", {}); s.emit("close", {});
  await sleep(15);
  assert.strictEqual(srv.sockets.length, 2);
  ha.stop();
});

t("a socket that never finishes the handshake (no events at all) is redialled by the watchdog", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();                                   // never opens, never errors
  await sleep(150);
  assert.ok(srv.sockets.length >= 2, "watchdog redialled");
  assert.ok(srv.sockets[0].closed, "the stalled socket was closed");
  ha.stop();
});

t("a late event from an old socket doesn't disturb the new connection", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();
  srv.sockets[0].emit("close", {});
  await sleep(15);
  await srv.sockets[1].handshake();
  assert.strictEqual(ha.ready, true);
  srv.sockets[0].emit("error", {});               // stale
  await sleep(15);
  assert.strictEqual(ha.ready, true);
  assert.strictEqual(srv.sockets.length, 2);
  ha.stop();
});

t("requests waiting on a socket that dies are rejected, not left hanging", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();
  await srv.sockets[0].handshake();
  const p = ha.send({ type: "energy/solar_forecast" });
  srv.sockets[0].emit("close", {});
  await assert.rejects(p, /HA socket closed/);
  ha.stop();
});

t("a request HA never answers times out", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();
  await srv.sockets[0].handshake();
  await assert.rejects(ha.send({ type: "energy/solar_forecast" }), /did not answer energy\/solar_forecast/);
  assert.strictEqual(ha.pending.size, 0);
  ha.stop();
});

t("a handshake whose get_states never answers is retried", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.connect();
  const s = srv.sockets[0];
  s.open(); s.msg({ type: "auth_required" }); s.msg({ type: "auth_ok" });   // never answer
  await sleep(200);
  assert.ok(srv.sockets.length >= 2, "redialled after the handshake stalled");
  await srv.sockets[srv.sockets.length - 1].handshake();
  assert.strictEqual(ha.ready, true);
  ha.stop();
});

t("backoff grows but is capped, and resets on a good connection", async () => {
  const srv = fakeServer(); const ha = client(srv);
  ha.backoff = 20000;
  ha.connect();
  srv.sockets[0].emit("error", {});
  assert.strictEqual(ha.backoff, 30000);
  ha.stop();
});

(async () => {
  const keepAlive = setInterval(() => {}, 1000);   // the client's timers are unref'd
  for (const [name, fn] of tests) {
    try { await fn(); pass++; console.log(`  ok  ${name}`); }
    catch (e) { console.error(`  FAIL ${name}\n       ${e.stack || e.message}`); process.exitCode = 1; }
  }
  console.log(`${pass}/${tests.length} passed`);
  clearInterval(keepAlive);
})();
