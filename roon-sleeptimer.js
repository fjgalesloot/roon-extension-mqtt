"use strict";
/*
 * roon-sleeptimer.js — EXPERIMENTAL: Roon's own, built-in sleep timer per zone,
 * through Roon's private protocol (Sooloos.Broker.Remoting, TCP 9332).
 *
 * The official Roon API has no sleep timer. Roon's own apps set it with
 * Sooloos.Broker.Api.Zone::SetSleepTimer(bool?, int?) and read it from the
 * Zone object (IsSleepTimerEnabled, SleepTimerDurationMinutes,
 * SleepTimerExpiration). This module talks that protocol, using a small subset
 * of Rouen's lib/roon-direct (https://github.com/meltface-80/Rouen, MIT),
 * which is a port of arthursoares/roon-api-reverse-engineering (MIT). See
 * lib/roon-direct/LICENSE.
 *
 * The protocol is unofficial and undocumented and may change with any Roon
 * release. Roon's CTO warned it is not hardened for third-party use. So:
 *   - one persistent connection, never one per command, and no polling of the
 *     Core: state is read from the Zone objects the Core pushes;
 *   - the only calls ever made are GETSVC on the root service (which makes the
 *     Core push its object graph) and Zone::SetSleepTimer; plus the protocol's
 *     own keepalive PING (the Core drops a connection silent for ~30 s);
 *   - reconnects back off (30 s doubling to 5 min); a Core that refuses the
 *     handshake three openings in a row is left alone until the extension is
 *     re-paired or its settings are saved;
 *   - the connection is renewed once a night (04:00) so whatever the Core holds
 *     for it stays bounded;
 *   - nothing here may throw into the rest of the extension: every failure is
 *     caught, logged and reported through onAvailability.
 */
const { RoonConnection } = require("./lib/roon-direct/connection");
const { RemotingClient } = require("./lib/roon-direct/remoting");
const { ObjectGraph, field } = require("./lib/roon-direct/objects");
const { brokerIdCandidates } = require("./lib/roon-direct/brokerid");
const { BinaryWriter } = require("./lib/roon-direct/wire");

/** The root service (stable across Cores, per the upstream projects). */
const ROOT_SERVICE = Buffer.from("bcd36e8478a3e111b2725b4a6188709b", "hex");
const SIG_SET_SLEEP_TIMER = "Sooloos.Broker.Api.Zone::SetSleepTimer(bool?, int?, Base.ResultCallback)";

const PORT = 9332;
const CALL_TIMEOUT_MS = 10 * 1000;
const KEEPALIVE_MS = 10 * 1000;
const SETTLE_MS = 8 * 1000;          // longest wait for the graph after GETSVC root
const QUIET_MS = 500;                // graph considered complete after this long without new objects
const RETRY_FIRST_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const STABLE_MS = 10 * 60 * 1000;    // a session up this long resets the backoff
const HEALTH_MS = 60 * 1000;
const RECONNECT_HOUR = 4;
const MAX_OBJECTS = 100000;
const CONFIRM_MS = 3000;             // how long a set waits to see the Zone show it
const FLUSH_MS = 250;                // Zone pushes are coalesced this long before state is published
const MAX_REFUSED = 3;
const MAX_MINUTES = 720;

/** .NET's ticks (100 ns) at 1970-01-01. */
const EPOCH_TICKS = 621355968000000000n;

/**
 * A .NET DateTime.ToBinary() of a UTC time (bits 62–63 the Kind, 1 for UTC;
 * the rest 100 ns ticks since 0001-01-01) as an ISO 8601 string, or null.
 * (Rouen's zone-settings.js utcFromBinary.)
 */
function utcFromBinary(v) {
  let b;
  try { b = BigInt(v); } catch (e) { return null; }
  if (b < 0n || (b >> 62n) !== 1n) return null;
  const ms = (b & ((1n << 62n) - 1n)) - EPOCH_TICKS;
  return new Date(Number(ms / 10000n)).toISOString();
}

const hex = (v) => (Buffer.isBuffer(v) ? v.toString("hex") : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : null);

/** The sleep timer as a Zone object holds it. A member left out of a whole Zone is at its default. */
function sleepStateOf(z) {
  const enabled = field(z, "IsSleepTimerEnabled") === true;
  return {
    enabled,
    minutes: num(field(z, "SleepTimerDurationMinutes")),
    expires: enabled ? utcFromBinary(field(z, "SleepTimerExpiration")) : null,
  };
}

/**
 * The Zone the official API names by its zone_id (the hex of the Zone's ZoneId
 * bytes). A zone remade comes as a new object with the same ZoneId; the newest
 * is the last the graph took in.
 */
function zoneById(graph, zoneId) {
  const want = String(zoneId).toLowerCase();
  return graph.ofType("Zone").filter((o) => o.loaded && hex(field(o, "ZoneId")) === want).pop();
}

/** SetSleepTimer's arguments: on is (true, minutes), off is (false, null). */
function sleepArgs(minutes) {
  // A nullable bool is one byte (0 false, 1 true, 2 null); a nullable int is a
  // presence byte, then the int (Rouen's zone-controls.js).
  const w = new BinaryWriter();
  return (minutes > 0 ? w.integer(1).integer(1).integer(minutes) : w.integer(0).integer(0)).toBuffer();
}

/**
 * Parses an MQTT payload into whole minutes (0 = off), or null when invalid.
 * Accepts "off", "false", "0" and whole numbers 1–720.
 */
function parseMinutes(payload) {
  const s = String(payload).trim().toLowerCase();
  if (s === "off" || s === "false") return 0;
  if (!/^\d+$/.test(s)) return null;
  const m = parseInt(s, 10);
  return m >= 0 && m <= MAX_MINUTES ? m : null;
}

function msUntilHour(hour, now) {
  const next = new Date(now.getTime());
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** Whether a failed opening means the Core answered and said no (as opposed to not being reachable). */
const isRefusal = (msg) => /refused the handshake|other than ROON|closed the connection during the handshake/.test(msg);

/**
 * @param {object} opts
 * @param {(line: string) => void} [opts.log]
 * @param {(zoneId: string, state: { enabled: boolean, minutes: number|null, expires: string|null }) => void} [opts.onZoneState]
 * @param {(available: boolean, reason: string) => void} [opts.onAvailability]
 * @param {number} [opts.port]  for tests
 * @param {object} [opts.timing] for tests: overrides of the constants above
 */
function createSleepTimer(opts = {}) {
  const T = Object.assign({ CALL_TIMEOUT_MS, KEEPALIVE_MS, SETTLE_MS, QUIET_MS, RETRY_FIRST_MS, RETRY_MAX_MS, STABLE_MS,
    HEALTH_MS, CONFIRM_MS, FLUSH_MS }, opts.timing || {});
  const port = opts.port || PORT;
  const log = (line) => { try { (opts.log || console.log)("[sleep-timer] " + line); } catch (e) { /* logging must never throw */ } };
  const safe = (fn) => (...a) => { try { fn(...a); } catch (e) { log("callback failed: " + (e && e.stack || e)); } };
  const onZoneState = safe(opts.onZoneState || (() => {}));
  const onAvailabilityCb = safe(opts.onAvailability || (() => {}));

  let running = false, opening = false, gen = 0;
  let target = null;                // { host, coreId, override }
  let current = null;               // { gen, conn, remoting, graph, up, since }
  let retryMs = T.RETRY_FIRST_MS, refusedOpenings = 0, lastDecodeErrors = 0;
  let retryTimer = null, nightTimer = null, healthTimer = null, flushTimer = null;
  let available = null, reason = "";
  const lastStates = new Map();     // zone_id -> JSON of the state last emitted
  const expiryTimers = new Map();   // zone_id -> timer
  const dirty = new Set();          // zone object ids pushed since the last flush
  const wanted = new Map();         // zone_id -> minutes, the latest set asked for
  let chain = Promise.resolve();

  const later = (fn, ms) => { const t = setTimeout(() => { try { fn(); } catch (e) { log("timer failed: " + (e && e.stack || e)); } }, ms); if (t.unref) t.unref(); return t; };

  function setAvailable(isUp, why) {
    if (available === isUp && reason === why) return;
    available = isUp; reason = why;
    log((isUp ? "available: " : "unavailable: ") + why);
    onAvailabilityCb(isUp, why);
  }

  function clearSessionTimers() {
    if (nightTimer) { clearTimeout(nightTimer); nightTimer = null; }
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    for (const t of expiryTimers.values()) clearTimeout(t);
    expiryTimers.clear();
    dirty.clear();
  }

  function closeSession(s, why) {
    try { s.remoting.failPending(why); } catch (e) { /* already failed */ }
    try { s.conn.close(); } catch (e) { /* already closed */ }
  }

  /**
   * The session went, or an opening failed. Another opening follows unless
   * stopped. `soonMs`: planned, reopen after that long without growing the backoff.
   */
  function down(why, soonMs) {
    const s = current;
    current = null;
    clearSessionTimers();
    if (s) {
      if (Date.now() - s.since >= T.STABLE_MS) retryMs = T.RETRY_FIRST_MS;
      closeSession(s, why);
    }
    setAvailable(false, why);
    if (!running) return;
    if (retryTimer) clearTimeout(retryTimer);
    const wait = soonMs !== undefined ? soonMs : retryMs;
    if (soonMs === undefined) retryMs = Math.min(T.RETRY_MAX_MS, retryMs * 2);
    log(`reconnecting in ${Math.round(wait / 1000)} s`);
    retryTimer = later(() => { retryTimer = null; open(); }, wait);
  }

  async function openSession(host, id) {
    const conn = new RoonConnection({ host, port, serverBrokerId: id, handshakeMs: T.CALL_TIMEOUT_MS });
    const remoting = new RemotingClient(conn, { timeoutMs: T.CALL_TIMEOUT_MS, maxInFlight: 2 });
    const graph = new ObjectGraph(MAX_OBJECTS);
    remoting.onPush = (f) => { try { graph.ingest(f); } catch (e) { graph.decodeErrors++; } };
    conn.onclosed = () => remoting.failPending("the connection closed");
    try { await conn.connect(); }
    catch (e) { try { conn.close(); } catch (e2) { /* closed */ } throw e; }
    remoting.startKeepalive(T.KEEPALIVE_MS);
    return { conn, remoting, graph };
  }

  async function open() {
    if (!running || opening || current || !target) return;
    opening = true;
    const t = target;
    try { await opened(t); }
    catch (e) { log("opening failed unexpectedly: " + (e && e.stack || e)); if (running && !current) down("internal error: " + (e && e.message || e)); }
    finally {
      opening = false;
      // Restarted (settings saved, Core re-paired) while this opening ran: open for the new target now.
      if (running && target && target !== t && !current && !retryTimer) open();
    }
  }

  async function opened(t) {
    if (!t.host) { setAvailable(false, "the Core's address is not known"); return; }
    const candidates = brokerIdCandidates({ coreId: t.coreId, override: t.override });
    if (!candidates.length) { setAvailable(false, "no server broker id: the Core id is not a UUID and no override is set"); return; }
    let s0 = null;
    const errors = [];
    for (const c of candidates) {
      try {
        s0 = await openSession(t.host, c.id);
        log(`connected to ${t.host}:${port} with broker id ${c.id.toString("hex")} (${c.label})`);
        break;
      } catch (e) {
        errors.push(`${c.label}: ${e && e.message || e}`);
      }
      if (!running || target !== t) return;
    }
    if (!running || target !== t) { if (s0) closeSession(s0, "stopped"); return; }
    if (!s0) {
      const refused = errors.every(isRefusal);
      if (refused) refusedOpenings++; else refusedOpenings = 0;
      const why = (refused ? "the Core refused the connection" : "could not reach the Core") + " (" + errors.join("; ") + ")";
      if (refused && refusedOpenings >= MAX_REFUSED) {
        running = false;
        setAvailable(false, why + `; gave up after ${MAX_REFUSED} refused openings — save the extension settings or re-pair to try again`);
        return;
      }
      down(why);
      return;
    }
    refusedOpenings = 0;
    const s = { gen: ++gen, conn: s0.conn, remoting: s0.remoting, graph: s0.graph, up: false, since: Date.now() };
    current = s;
    const prior = s.conn.onclosed;
    s.conn.onclosed = () => { prior(); if (current === s) down("the connection closed"); };
    s.graph.watchers.add((o) => {
      if (current !== s || !o.typeName.endsWith(".Zone")) return;
      dirty.add(o.oid.toString());
      if (s.up && !flushTimer) flushTimer = later(() => { flushTimer = null; flush(s); }, T.FLUSH_MS);
    });
    try {
      const res = await s.remoting.getService(ROOT_SERVICE);
      if (current !== s) return;
      log(`root service is object ${res}; reading the Core's object graph`);
      // Wait for the graph to settle: no new objects for QUIET_MS, at most SETTLE_MS.
      const end = Date.now() + T.SETTLE_MS;
      let last = -1, changed = Date.now();
      while (current === s && Date.now() < end) {
        const n = s.graph.objects.size;
        if (n !== last) { last = n; changed = Date.now(); } else if (n > 0 && Date.now() - changed >= T.QUIET_MS) break;
        await new Promise((r) => later(r, 50));
      }
      if (current !== s) return;
    } catch (e) {
      if (current === s) down("reading the root service failed: " + (e && e.message || e));
      return;
    }
    s.up = true;
    const zones = s.graph.ofType("Zone").filter((o) => o.loaded).length;
    log(`session ${s.gen} up: ${s.graph.objects.size} objects, ${zones} zone(s)`);
    if (!zones) log("warning: the Core pushed no Zone objects; sleep timer state cannot be read");
    nightTimer = later(() => { nightTimer = null; if (current === s) { log("nightly reconnect"); down("nightly reconnect", 5000); } }, msUntilHour(RECONNECT_HOUR, new Date()));
    healthTimer = setInterval(() => { try { if (current === s) check(s); } catch (e) { log("health check failed: " + e); } }, T.HEALTH_MS);
    if (healthTimer.unref) healthTimer.unref();
    setAvailable(true, `connected (session ${s.gen}, ${zones} zone(s))`);
    lastStates.clear();
    for (const z of s.graph.ofType("Zone")) dirty.add(z.oid.toString());
    flush(s);
  }

  /** Whether the session can still be trusted; if not, a fresh one (with backoff). */
  function check(s) {
    const k = s.remoting.keepalive;
    if (s.remoting.uncertain) down("a call went unanswered: " + s.remoting.uncertain);
    else if (s.graph.overflowed) down(`the Core's object graph passed ${MAX_OBJECTS} objects`);
    else if (k.answered && k.missed >= 3) down("the Core stopped answering keepalives");
    else if (s.graph.decodeErrors !== lastDecodeErrors) {
      lastDecodeErrors = s.graph.decodeErrors;
      log(`${s.graph.decodeErrors} message(s) from the Core could not be decoded (ignored)`);
    }
  }

  /** Publishes the sleep timer state of every zone pushed since the last flush, when it changed. */
  function flush(s) {
    if (current !== s || !s.up) return;
    const ids = new Set();
    for (const oid of dirty) {
      const o = s.graph.objects.get(oid);
      const id = o && hex(field(o, "ZoneId"));
      if (id) ids.add(id);
    }
    dirty.clear();
    for (const id of ids) emitZone(s, id);
  }

  function emitZone(s, zoneId) {
    const z = zoneById(s.graph, zoneId);
    if (!z) return;
    const st = sleepStateOf(z);
    const json = JSON.stringify(st);
    if (lastStates.get(zoneId) === json) return;
    lastStates.set(zoneId, json);
    onZoneState(zoneId, st);
    // Re-read the (local) graph just after the timer should have run out, in
    // case the Core does not push the Zone then. Nothing is asked of the Core.
    const old = expiryTimers.get(zoneId);
    if (old) { clearTimeout(old); expiryTimers.delete(zoneId); }
    if (st.enabled && st.expires) {
      const ms = Math.min(Math.max(Date.parse(st.expires) - Date.now() + 5000, 1000), 24 * 3600 * 1000);
      expiryTimers.set(zoneId, later(() => {
        expiryTimers.delete(zoneId);
        if (current !== s) return;
        lastStates.delete(zoneId);
        emitZone(s, zoneId);
        const now = zoneById(s.graph, zoneId);
        if (now && sleepStateOf(now).enabled) log(`zone ${zoneId}: timer should have expired, but the Core still reports it enabled`);
      }, ms));
    }
  }

  async function doSet(zoneId, minutes) {
    const s = current;
    if (!s || !s.up) return { ok: false, why: "not connected to the Core: " + reason };
    if (s.remoting.uncertain) return { ok: false, why: "the connection is being renewed" };
    const z = zoneById(s.graph, zoneId);
    if (!z) return { ok: false, why: "the Core's object graph has no Zone with this zone_id" };
    let res;
    try { res = await s.remoting.call(z.oid, SIG_SET_SLEEP_TIMER, sleepArgs(minutes)); }
    catch (e) {
      if (current === s) later(() => { if (current === s) check(s); }, 0);
      return { ok: false, why: "SetSleepTimer failed: " + (e && e.message || e) };
    }
    if (!res.success) return { ok: false, why: `the Core refused SetSleepTimer (${res.status})` };
    // Believed when the Zone, as the Core pushes it, shows it.
    const shows = (st) => (minutes > 0 ? st.enabled && st.minutes === minutes : !st.enabled);
    const end = Date.now() + T.CONFIRM_MS;
    for (;;) {
      const zz = current === s ? zoneById(s.graph, zoneId) : null;
      if (zz && shows(sleepStateOf(zz))) { flush(s); return { ok: true, seen: true, state: sleepStateOf(zz) }; }
      if (Date.now() >= end || current !== s) break;
      await new Promise((r) => later(r, 100));
    }
    return { ok: true, seen: false, why: `the Core accepted it, but the zone did not show it within ${T.CONFIRM_MS / 1000} s` };
  }

  return {
    /**
     * Connect (or keep connected) to the paired Core.
     * @param {{ host: string, coreId: string, override?: string }} t
     */
    start(t) {
      try {
        const same = target && running && target.host === t.host && target.coreId === t.coreId && (target.override || "") === (t.override || "");
        if (same) { if (!current && !opening && !retryTimer) open(); return; }
        this.stop("restarting");
        target = { host: t.host, coreId: t.coreId, override: t.override || "" };
        running = true; refusedOpenings = 0; retryMs = T.RETRY_FIRST_MS;
        setAvailable(false, "connecting");
        open();
      } catch (e) { log("start failed: " + (e && e.stack || e)); }
    },
    /** Close and stay closed. */
    stop(why) {
      try {
        running = false;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (current) down(why || "stopped");
        else setAvailable(false, why || "stopped");
        target = null;
      } catch (e) { log("stop failed: " + (e && e.stack || e)); }
    },
    /**
     * Set the sleep timer of a zone: whole minutes 1–720, 0 is off. Requests
     * run one at a time; a newer request for the same zone replaces one still
     * waiting. Never rejects.
     * @returns {Promise<{ ok: boolean, seen?: boolean, why?: string, state?: object, skipped?: boolean }>}
     */
    set(zoneId, minutes) {
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_MINUTES) return Promise.resolve({ ok: false, why: `minutes must be a whole number 0–${MAX_MINUTES}` });
      const id = String(zoneId).toLowerCase();
      wanted.set(id, minutes);
      const p = chain.then(() => {
        if (!wanted.has(id)) return { ok: true, skipped: true, why: "replaced by a newer request" };
        const m = wanted.get(id);
        wanted.delete(id);
        return doSet(id, m);
      }).catch((e) => ({ ok: false, why: "internal error: " + (e && e.message || e) }));
      chain = p;
      return p;
    },
    /** The zone's sleep timer as last read, or null. */
    read(zoneId) {
      const s = current;
      if (!s || !s.up) return null;
      const z = zoneById(s.graph, zoneId);
      return z ? sleepStateOf(z) : null;
    },
    /** Emit the state of this zone again (e.g. after MQTT reconnected, or a zone appeared). */
    republish(zoneId) {
      const s = current;
      if (!s || !s.up) return;
      lastStates.delete(String(zoneId).toLowerCase());
      try { emitZone(s, String(zoneId).toLowerCase()); } catch (e) { log("republish failed: " + e); }
    },
    status() { return { running, up: !!(current && current.up), available: !!available, reason }; },
  };
}

module.exports = { createSleepTimer, parseMinutes, utcFromBinary, sleepStateOf, sleepArgs, MAX_MINUTES };
