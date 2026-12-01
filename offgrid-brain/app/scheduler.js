/* When the brain evaluates, and when it publishes.

   The decision is made as soon as a newer reading arrives (the splink bridge's fast
   window advancing), not on the next fixed tick: with a 3 s poll and a 5 s tick out
   of step, ~40% of fast readings were never used and a change waited ~4 s on
   average (~8.5 s at worst) for a tick to see it.

   Publishing to MQTT / Home Assistant stays on the fixed cadence, so the recorder's
   load doesn't grow with the evaluation rate. The exception is a change in what the
   brain decided (a load shed or restored, safe mode, ...): that is published
   straight away.

   The fixed timer is still the fallback. When no evaluation has started for a whole
   interval (the bridge is down, or its readings stopped advancing) the timer
   evaluates, so stale readings still age into safe mode on time.

   Evaluations never overlap. A request that arrives while one is running is
   remembered (several collapse into one) and run as soon as it finishes, so a fresh
   reading is never dropped, only coalesced with the next. */
"use strict";

const SLACK_MS = 250;   // timer jitter: an evaluation this close to a full interval ago counts as "a whole interval"

class Evaluator {
  /**
   * @param {object} o
   * @param {(job) => Promise<{signature: string} | null>} o.evaluate  one evaluation; returns
   *        the record to publish (its signature names what was decided), or null
   * @param {(record) => void} o.publish   send a record to MQTT / Home Assistant
   * @param {number} o.intervalMs          the publish cadence, and the fallback evaluation interval
   * @param {() => number} [o.now]
   * @param {(e) => void} [o.onError]
   */
  constructor({ evaluate, publish, intervalMs, now = () => Date.now(), onError = () => {} }) {
    Object.assign(this, { evaluate, publishFn: publish, intervalMs, now, onError });
    this.running = null;          // the promise of the evaluation loop in progress
    this.pending = null;          // a job requested while one was running
    this.lastStartAt = -Infinity; // when the last evaluation started
    this.last = null;             // the last evaluation's record
    this.publishedSig = null;     // the signature last published
    this.lastPublishAt = -Infinity;
  }

  /** Ask for an evaluation. job: { reason, publish (force publishing), meta }.
      Returns a promise that settles once it (or the run it was folded into) is done. */
  request(reason, { publish = false, meta = null } = {}) {
    const job = { reason, publish: !!publish, meta, requestedAt: this.now() };
    if (this.running) {
      const p = this.pending;
      // The newest reading wins; a forced publish is never lost by being folded in.
      this.pending = p ? { ...job, publish: p.publish || job.publish, meta: job.meta || p.meta } : job;
      return this.running;
    }
    this.running = this._loop(job);
    return this.running;
  }

  async _loop(job) {
    try {
      while (job) {
        this.lastStartAt = this.now();
        let rec = null;
        try { rec = await this.evaluate(job); } catch (e) { this.onError(e); }
        if (rec) {
          this.last = rec;
          // A change in what was decided goes out now; otherwise wait for the cadence.
          if (job.publish || rec.signature !== this.publishedSig) this.publish();
        }
        job = this.pending;
        this.pending = null;
      }
    } finally { this.running = null; }
  }

  publish() {
    if (!this.last) return;
    this.publishedSig = this.last.signature;
    this.lastPublishAt = this.now();
    try { this.publishFn(this.last); } catch (e) { this.onError(e); }
  }

  /** The fixed-interval timer. Evaluates (and publishes) when nothing has evaluated
      for a whole interval; otherwise publishes the latest evaluation. */
  timer() {
    if (this.now() - this.lastStartAt >= this.intervalMs - SLACK_MS) return this.request("tick", { publish: true });
    this.publish();
    return Promise.resolve();
  }
}

module.exports = { Evaluator, SLACK_MS };
