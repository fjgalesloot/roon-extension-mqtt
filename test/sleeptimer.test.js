"use strict";
/*
 * Tests for roon-sleeptimer.js against a SIMULATED Roon Core.
 *
 * The fake Core below speaks the protocol as roon-sleeptimer.js and the ported
 * lib/roon-direct expect it (handshake, GETSVC, DEFTYPE/PUSHOBJ/UPDATEOBJ,
 * CALL, PING). It proves the plumbing, the lifecycle and the isolation; it
 * does NOT prove that a real Roon Core behaves this way. That needs the live
 * tests in the README.
 *
 * Run: npm test
 */
const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const { FrameParser, encodeRequest, encodeResponse } = require("../lib/roon-direct/frame");
const { BinaryWriter, BinaryReader } = require("../lib/roon-direct/wire");
const { dotnetGuidBytes } = require("../lib/roon-direct/brokerid");
const st = require("../roon-sleeptimer");

const CORE_ID = "2a5c1a6e-1b2c-4d3e-8f90-0123456789ab";
const ZONE_ID = Buffer.from("1601e5a1c0ffee0123456789abcdef01", "hex");
const EPOCH_TICKS = 621355968000000000n;
const NS = "Sooloos.Broker.Api.Zone";
const MEMBERS = [
  ["Sooloos.Broker.Api.ZoneId " + NS + "::ZoneId", 4],               // Sooid
  ["string " + NS + "::DisplayName", 20],                            // String
  ["bool " + NS + "::IsSleepTimerEnabled", 2],                       // Bool
  ["int? " + NS + "::SleepTimerDurationMinutes", 10],                // NullableInt
  ["System.DateTime " + NS + "::SleepTimerExpiration", 8],           // DateTime
];

const okBody = () => new BinaryWriter().string("Success").toBuffer();

/** A fake Core: one zone, the sleep timer, and the protocol's bones. */
function fakeCore(opts = {}) {
  const expectedId = opts.brokerId || dotnetGuidBytes(CORE_ID);
  const state = { enabled: false, minutes: null, expiresMs: 0, calls: [], sockets: new Set(), handshakes: 0, refused: 0 };
  const zoneOid = 4242n;
  function zoneBody() {
    const f = new BinaryWriter();
    f.flexInt(1).sooid(ZONE_ID);
    f.flexInt(2).string("Kamer");
    if (state.enabled) f.flexInt(3).boolean(true);           // left out at its default (false)
    if (state.minutes !== null) f.flexInt(4).integer(1).integer(state.minutes);
    if (state.enabled) f.flexInt(5).long((1n << 62n) | (BigInt(state.expiresMs) * 10000n + EPOCH_TICKS));
    f.flexInt(0);
    return new BinaryWriter().long(zoneOid).flexInt(7).bytes(f.toBuffer()).toBuffer();
  }
  function pushZone(sock, cmd) { sock.write(encodeRequest(cmd, zoneBody(), null)); }
  const server = net.createServer((sock) => {
    state.sockets.add(sock);
    sock.on("close", () => state.sockets.delete(sock));
    sock.on("error", () => {});
    let step = 0, pending = Buffer.alloc(0);
    const parser = new FrameParser();
    sock.on("data", (d) => {
      if (step < 3) {
        pending = Buffer.concat([pending, d]);
        if (step === 0 && pending.length >= 38) {
          state.handshakes++;
          const id = pending.subarray(6, 22);
          pending = pending.subarray(38);
          if (!id.equals(expectedId)) { state.refused++; sock.end(Buffer.from("ROON\x01\xff", "latin1")); return; }
          sock.write(Buffer.from("ROON\x01\x80", "latin1"));
          step = 1;
        }
        if (step === 1 && pending.length >= 6) {
          pending = pending.subarray(6);
          sock.write(Buffer.concat([Buffer.from("ROON\x01\x82", "latin1"), crypto.randomBytes(16)]));
          step = 2;
        }
        if (step === 2 && pending.length > 0) {
          // the ConnectRequest; answer with a ConnectResponse (here: an empty PING without request id)
          pending = Buffer.alloc(0);
          sock.write(Buffer.from([0x01, 0x00]));
          step = 3;
        }
        return;
      }
      for (const f of parser.push(d)) {
        if (f.cmd === 1 && f.rid !== null) { sock.write(encodeResponse(f.rid, Buffer.alloc(0))); continue; } // PING
        if (f.cmd === 2) {                                                                                   // GETSVC
          const tdef = new BinaryWriter().flexInt(7).string(NS).flexInt(MEMBERS.length);
          for (const [n, t] of MEMBERS) tdef.string(n).integer(t);
          sock.write(encodeRequest(7, tdef.toBuffer(), null));
          pushZone(sock, 3);
          sock.write(encodeResponse(f.rid, Buffer.concat([okBody(), new BinaryWriter().long(1n).toBuffer()])));
          continue;
        }
        if (f.cmd === 3) {                                                                                   // CALL
          const r = new BinaryReader(f.body);
          const oid = r.long(); r.flexInt();
          const on = r.optionalBoolean(); const mins = r.optionalInteger();
          state.calls.push({ oid, on, mins });
          if (opts.refuseCalls) { sock.write(encodeResponse(f.rid, new BinaryWriter().string("NotAllowed").toBuffer())); continue; }
          if (on) { state.enabled = true; state.minutes = mins; state.expiresMs = Date.now() + mins * 60000; }
          else { state.enabled = false; }
          pushZone(sock, 5);
          sock.write(encodeResponse(f.rid, okBody()));
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    port: server.address().port, state,
    /** A change made "in the Roon app": the Core pushes the Zone. */
    appSets(mins) {
      if (mins) { state.enabled = true; state.minutes = mins; state.expiresMs = Date.now() + mins * 60000; } else state.enabled = false;
      for (const s of state.sockets) pushZone(s, 5);
    },
    dropAll() { for (const s of state.sockets) s.destroy(); },
    close() { for (const s of state.sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  })));
}

const FAST = { RETRY_FIRST_MS: 100, RETRY_MAX_MS: 200, SETTLE_MS: 1000, QUIET_MS: 100, FLUSH_MS: 20, CONFIRM_MS: 1000, KEEPALIVE_MS: 200, CALL_TIMEOUT_MS: 1000 };

function harness(port) {
  const events = { avail: [], states: [] };
  const timer = st.createSleepTimer({
    port, timing: FAST, log: () => {},
    onAvailability: (a, why) => events.avail.push({ a, why }),
    onZoneState: (id, s) => events.states.push({ id, s }),
  });
  return { timer, events };
}

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error("timed out waiting");
}

test("parseMinutes", () => {
  assert.strictEqual(st.parseMinutes("off"), 0);
  assert.strictEqual(st.parseMinutes("0"), 0);
  assert.strictEqual(st.parseMinutes(" 30 "), 30);
  assert.strictEqual(st.parseMinutes("720"), 720);
  assert.strictEqual(st.parseMinutes("721"), null);
  assert.strictEqual(st.parseMinutes("-5"), null);
  assert.strictEqual(st.parseMinutes("1.5"), null);
  assert.strictEqual(st.parseMinutes("abc"), null);
});

test("utcFromBinary decodes a .NET UTC DateTime.ToBinary()", () => {
  const ms = Date.UTC(2026, 11, 2, 22, 15, 0);
  const bin = (1n << 62n) | (BigInt(ms) * 10000n + EPOCH_TICKS);
  assert.strictEqual(st.utcFromBinary(bin), "2026-12-02T22:15:00.000Z");
  assert.strictEqual(st.utcFromBinary(BigInt(ms) * 10000n + EPOCH_TICKS), null); // Kind unspecified
});

test("SetSleepTimer arguments: on is (true, minutes), off is (false, null)", () => {
  assert.strictEqual(st.sleepArgs(30).toString("hex"), "01011e");
  assert.strictEqual(st.sleepArgs(0).toString("hex"), "0000");
});

test("connects, reads state, sets and cancels the timer, follows app changes", async () => {
  const core = await fakeCore();
  const { timer, events } = harness(core.port);
  const zoneId = ZONE_ID.toString("hex");
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID });
    await until(() => timer.status().available);
    await until(() => events.states.length >= 1);
    assert.deepStrictEqual(events.states[0], { id: zoneId, s: { enabled: false, minutes: null, expires: null } });

    let r = await timer.set(zoneId, 30);
    assert.ok(r.ok && r.seen, JSON.stringify(r));
    assert.strictEqual(r.state.minutes, 30);
    await until(() => events.states.some((e) => e.s.enabled && e.s.minutes === 30));
    const exp = Date.parse(events.states[events.states.length - 1].s.expires);
    assert.ok(Math.abs(exp - (Date.now() + 30 * 60000)) < 5000);

    r = await timer.set(zoneId, 0);
    assert.ok(r.ok && r.seen, JSON.stringify(r));
    await until(() => { const l = events.states[events.states.length - 1]; return !l.s.enabled && l.s.minutes === 30 && l.s.expires === null; });

    core.appSets(45);   // set in the Roon app
    await until(() => events.states.some((e) => e.s.enabled && e.s.minutes === 45));
    assert.deepStrictEqual(core.state.calls.map((c) => [c.on, c.mins]), [[true, 30], [false, null]]);

    r = await timer.set("00", 15);
    assert.strictEqual(r.ok, false);
  } finally { timer.stop("test end"); await core.close(); }
});

test("the Core refusing a call is reported, not thrown", async () => {
  const core = await fakeCore({ refuseCalls: true });
  const { timer } = harness(core.port);
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID });
    await until(() => timer.status().available);
    const r = await timer.set(ZONE_ID.toString("hex"), 30);
    assert.strictEqual(r.ok, false);
    assert.match(r.why, /NotAllowed/);
  } finally { timer.stop("test end"); await core.close(); }
});

test("a wrong broker id: unavailable, gives up after 3 refused openings, never throws", async () => {
  const core = await fakeCore({ brokerId: Buffer.alloc(16, 7) });
  const { timer, events } = harness(core.port);
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID });
    await until(() => events.avail.some((e) => /gave up/.test(e.why)));
    assert.strictEqual(timer.status().available, false);
    assert.strictEqual(timer.status().running, false);
    // core_id tried in .NET order and as written, three openings each
    assert.strictEqual(core.state.handshakes, 6);
  } finally { timer.stop("test end"); await core.close(); }
});

test("a manual broker id override is used first", async () => {
  const id = Buffer.alloc(16, 9);
  const core = await fakeCore({ brokerId: id });
  const { timer } = harness(core.port);
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID, override: id.toString("hex") });
    await until(() => timer.status().available);
    assert.strictEqual(core.state.refused, 0);
  } finally { timer.stop("test end"); await core.close(); }
});

test("reconnects after the Core drops the connection", async () => {
  const core = await fakeCore();
  const { timer, events } = harness(core.port);
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID });
    await until(() => timer.status().available);
    core.dropAll();
    await until(() => events.avail.some((e) => !e.a && /closed/.test(e.why)));
    await until(() => timer.status().available);
    assert.ok(core.state.handshakes >= 2);
  } finally { timer.stop("test end"); await core.close(); }
});

test("an unreachable Core: unavailable, retried, never throws", async () => {
  const srv = net.createServer(); await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port; await new Promise((r) => srv.close(r));
  const { timer, events } = harness(port);
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID });
    await until(() => events.avail.some((e) => /could not reach/.test(e.why)));
    assert.strictEqual(timer.status().running, true);
    const r = await timer.set(ZONE_ID.toString("hex"), 30);
    assert.strictEqual(r.ok, false);
  } finally { timer.stop("test end"); }
});

test("restarting while an opening is still running opens for the new settings", async () => {
  const core = await fakeCore();
  const { timer } = harness(core.port);
  try {
    timer.start({ host: "127.0.0.1", coreId: CORE_ID, override: "00".repeat(16) });   // refused first candidate, still opening
    timer.start({ host: "127.0.0.1", coreId: CORE_ID });                             // settings saved meanwhile
    await until(() => timer.status().available);
  } finally { timer.stop("test end"); await core.close(); }
});
