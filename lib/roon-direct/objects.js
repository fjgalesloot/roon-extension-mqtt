// Copied from Rouen (https://github.com/meltface-80/Rouen, lib/roon-direct/objects.js),
// MIT, (c) 2026 Lewis Menzies; itself ported from arthursoares/roon-api-reverse-engineering,
// MIT, (c) 2026 Arthur Soares. See LICENSE in this directory.
// Trimmed for roon-extension-mqtt: only the object graph and the helpers the sleep timer needs.
// The decoding itself (DEFTYPE, PUSHOBJ, PUSHSTUB, UPDATEOBJ, property types) is Rouen's, unchanged.
"use strict";
/*
 * objects.js — the object graph the Core pushes: type declarations (DEFTYPE:
 * an id, a name, ordered members with their property types) and objects
 * (PUSHOBJ / PUSHSTUB / UPDATEOBJ: an object id, a type id, sparse fields).
 * Because DEFTYPE gives every member's property type, any pushed object can be
 * read without a type registered here.
 *
 * The graph holds at most `maxObjects` objects and stops taking more past it
 * (`overflowed` says so).
 *
 * Rouen's rule (proven on its owner's server): a push that carries a Zone's
 * `ZoneId`, or an Endpoint's `EndpointId`, is the whole object, and a member
 * it leaves out has gone back to its default — so it is dropped, not kept from
 * before. Every other push lays its fields over what is held.
 */
const { BinaryReader } = require("./wire");

/** The property types, in the Core's order (PropertyType). */
const P = Object.freeze({
  Int: 0, Long: 1, Bool: 2, Guid: 3, Sooid: 4, Double: 5, Float: 6, Char: 7, DateTime: 8, Enum: 9,
  NullableInt: 10, NullableLong: 11, NullableBool: 12, NullableGuid: 13, NullableSooid: 14,
  NullableDouble: 15, NullableFloat: 16, NullableChar: 17, NullableDateTime: 18, NullableEnum: 19,
  String: 20, ByteArray: 21, Message: 22, Object: 23, LengthPrefixed: 24,
});

const IDENTITY = Object.freeze({ Zone: "ZoneId", Endpoint: "EndpointId" });
const shortType = (t) => t.replace(/^(?:Sooloos|Roon)\.Broker\.Api\./, "");
function carriesIdentity(typeName, fields) {
  const id = IDENTITY[shortType(typeName)];
  if (!id) return false;
  return Object.keys(fields).some((k) => k.endsWith("::" + id));
}

const DATALIST = /(?:^|\.)DataList<(.+)>$/;
const COLLECTION = /(^|\.)(DataList|Query|VirtualQuery)<|\.Query$/;
// DataList enum adapters the installed API reads with ReadInteger.
const INTEGER_ENUMS = ["DsdStrategy", "MediaSource", "TidalStreamFormat", "QobuzStreamFormat", "KKBoxStreamFormat", "NugsStreamFormat"];
const PRIMITIVES = { string: P.String, int: P.Int, long: P.Long, double: P.Double, float: P.Float, "System.DateTime": P.DateTime };
function codecFor(el) {
  if (PRIMITIVES[el] !== undefined) return PRIMITIVES[el];
  return INTEGER_ENUMS.some((n) => el === `Sooloos.Broker.Api.${n}` || el === `Roon.Broker.Api.${n}`) ? P.Int : P.Object;
}

class ObjectGraph {
  /** @param {number} [maxObjects] */
  constructor(maxObjects = 200000) {
    this.types = new Map();
    this.objects = new Map();
    this.maxObjects = maxObjects;
    this.overflowed = false;
    /** Pushes that could not be read at all (their headers cut short). */
    this.decodeErrors = 0;
    /** Told of every object pushed: (object, the fields this push carried, cmd). */
    this.watchers = new Set();
  }

  /** One pushed frame. True when it was a type or an object. */
  ingest(frame) {
    if (frame.isResponse) return false;
    const r = new BinaryReader(frame.body);
    try {
      switch (frame.cmd) {
        case 7: this.defineType(r); return true;           // DEFTYPE
        case 3: this.pushObj(r, true, 3); return true;     // PUSHOBJ
        case 4: this.pushObj(r, false, 4); return true;    // PUSHSTUB (no fields)
        case 5: this.pushObj(r, true, 5); return true;     // UPDATEOBJ
        default: return false;
      }
    } catch (e) {
      this.decodeErrors++;
      return false;
    }
  }

  defineType(r) {
    const id = r.flexInt();
    const name = r.string() || "";
    const count = r.flexInt();
    const members = [];
    for (let i = 0; i < count; i++) members.push({ name: r.string() || "", propType: r.integer() });
    this.types.set(id, { id, name, members });
  }

  pushObj(r, populate, cmd) {
    const oid = r.long();
    const typeId = r.flexInt();
    const def = this.types.get(typeId);
    const typeName = def ? def.name : `#${typeId}`;
    const fields = {};
    let complete = true;
    if (populate && def) {
      const dl = DATALIST.exec(typeName);
      if (dl) {
        const codec = codecFor(dl[1]);
        const count = r.integer();
        const items = [];
        for (let i = 0; i < count && r.remaining > 0; i++) {
          try { items.push(this.readValue(r, codec)); } catch (e) { break; }
        }
        fields.$count = items.length === count ? count : -1;
        fields.$items = items;
      } else if (COLLECTION.test(typeName)) {
        let count = 0;
        for (;;) {
          const idx = r.flexInt();
          if (idx === 0) break;
          if (idx === 1) count = r.integer();
          else break;
        }
        const items = [];
        for (let i = 0; i < count && r.remaining > 0; i++) {
          try { items.push(this.readValue(r, P.Object)); } catch (e) { break; }
        }
        fields.$count = count;
        fields.$items = items;
      } else {
        for (;;) {
          const idx = r.flexInt();
          if (idx === 0) break;
          const m = def.members[idx - 1];
          if (!m) { complete = false; break; }
          try { fields[m.name] = this.readValue(r, m.propType); } catch (e) { complete = false; break; }
        }
      }
    }
    const key = oid.toString();
    const known = this.objects.get(key);
    if (known) {
      if (populate) {
        if (complete && carriesIdentity(typeName, fields)) for (const k of Object.keys(known.fields)) if (!(k in fields)) delete known.fields[k];
        Object.assign(known.fields, fields);
        known.loaded = known.loaded || !!def;
      }
      for (const w of this.watchers) w(known, fields, cmd);
      return;
    }
    if (this.objects.size >= this.maxObjects) { this.overflowed = true; return; }
    const o = { oid, typeId, typeName, fields, loaded: populate && !!def };
    this.objects.set(key, o);
    for (const w of this.watchers) w(o, fields, cmd);
  }

  readValue(r, t) {
    switch (t) {
      case P.Int: case P.Char: case P.Enum: return r.integer();
      case P.Long: case P.DateTime: return r.long();
      case P.Bool: return r.boolean();
      case P.Guid: return r.guid();
      case P.Sooid: return r.sooid();
      case P.Double: return r.double();
      case P.Float: return r.float();
      case P.NullableInt: case P.NullableChar: case P.NullableEnum: return r.optionalInteger();
      case P.NullableLong: case P.NullableDateTime: return r.optionalLong();
      case P.NullableBool: return r.optionalBoolean();
      case P.NullableGuid: return r.optionalGuid();
      case P.NullableSooid: return r.optionalSooid();
      case P.NullableDouble: return r.optionalDouble();
      case P.NullableFloat: return r.optionalFloat();
      case P.String: return r.string();
      case P.ByteArray: case P.Message: return r.byteArray();
      case P.LengthPrefixed: return r.bytes(r.integer());
      case P.Object: {
        const marker = r.long();
        if (marker === 1n) {
          const tid = r.integer();
          const sub = new BinaryReader(r.bytes(r.integer()));
          const def = this.types.get(tid);
          if (!def) return { $inline: tid };
          const obj = { $type: def.name };
          for (;;) {
            const idx = sub.flexInt();
            if (idx === 0) break;
            const m = def.members[idx - 1];
            if (!m) break;
            obj[m.name] = this.readValue(sub, m.propType);
          }
          return obj;
        }
        return marker === 0n ? null : { $ref: marker };
      }
      default: throw new Error(`unknown property type ${t}`);
    }
  }

  get(oid) { return this.objects.get(oid.toString()); }

  /** Every object whose type is this short name. */
  ofType(short) {
    const tail = "." + short;
    return [...this.objects.values()].filter((o) => o.typeName === short || o.typeName.endsWith(tail));
  }
}

/** A member read by the end of its full name ("…::Count"): the Core names members "type Namespace.Type::Member". */
function field(o, member) {
  if (!o) return undefined;
  const tail = "::" + member;
  for (const k of Object.keys(o.fields)) if (k.endsWith(tail)) return o.fields[k];
  return undefined;
}

module.exports = { ObjectGraph, P, field, shortType, carriesIdentity };
