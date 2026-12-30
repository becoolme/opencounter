/**
 * Compact tables behind web and conversion reports. A report over a million rows has to know which
 * visitors and visits it has already counted; JavaScript strings, sets and objects for that take
 * several times the memory of a Worker. These keep the same exact answers in typed arrays.
 */

const PARTITION_BITS = 6;
const PARTITIONS = 1 << PARTITION_BITS;
const FIRST_SLOTS = 16;

/** Slots are found by scaling this many low bits of a hash; the partition comes from the others. */
const SLOT_BITS = 32 - PARTITION_BITS;
const SLOT_SPACE = 2 ** SLOT_BITS;

/** Where a hash starts looking in a table of any size. */
const slotOf = (hash: number, size: number) => Math.floor(((hash & (SLOT_SPACE - 1)) / SLOT_SPACE) * size);
/** Tables hold at most four entries in five slots, and large ones grow by a quarter: slots left empty are memory too. */
const isFull = (used: number, size: number) => (used + 1) * 5 > size * 4;
const grownSize = (size: number) => (size < 1024 ? size * 2 : Math.ceil(size * 1.25));

const CHUNK_BITS = 14;
const CHUNK_MASK = (1 << CHUNK_BITS) - 1;

function mix(h: number): number {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function hashNumber(n: number): number {
  return mix((n | 0) ^ Math.imul((n / 0x1_0000_0000) | 0, 0x9e3779b1));
}

/** A numeric column of zeros that grows by a chunk, so growing never holds two copies of it. */
export class Column {
  private readonly chunks: (Int32Array | Float64Array)[] = [];

  /** `wide` for numbers that may not fit 32 bits. */
  constructor(private readonly wide = false) {}

  get(i: number): number {
    const chunk = this.chunks[i >>> CHUNK_BITS];
    return chunk ? chunk[i & CHUNK_MASK]! : 0;
  }

  set(i: number, value: number): void {
    const at = i >>> CHUNK_BITS;
    while (this.chunks.length <= at) this.chunks.push(this.wide ? new Float64Array(CHUNK_MASK + 1) : new Int32Array(CHUNK_MASK + 1));
    this.chunks[at]![i & CHUNK_MASK] = value;
  }

  get bytes(): number {
    return this.chunks.length * (CHUNK_MASK + 1) * (this.wide ? 8 : 4);
  }
}

/**
 * A set of non-negative integers, or a map from them to int32 values, in partitions that grow one at
 * a time: growing one copies a sixty-fourth of the table.
 */
export class NumberMap {
  private readonly keys: Float64Array[] = Array.from({ length: PARTITIONS }, () => new Float64Array(FIRST_SLOTS));
  private readonly values: Int32Array[] | null;
  private readonly used = new Int32Array(PARTITIONS);

  constructor(kind: "map" | "set") {
    this.values = kind === "map" ? this.keys.map((keys) => new Int32Array(keys.length)) : null;
  }

  /** The value of a key, or -1. */
  get(key: number): number {
    const hash = hashNumber(key);
    const part = hash >>> SLOT_BITS;
    const keys = this.keys[part]!;
    for (let slot = slotOf(hash, keys.length); ; slot = slot + 1 === keys.length ? 0 : slot + 1) {
      const found = keys[slot]!;
      if (found === 0) return -1;
      if (found === key + 1) return this.values ? this.values[part]![slot]! : 0;
    }
  }

  /** Adds a key that is not there yet; false when it already is, and keeps its value then. */
  add(key: number, value = 0): boolean {
    const hash = hashNumber(key);
    const part = hash >>> SLOT_BITS;
    if (isFull(this.used[part]!, this.keys[part]!.length)) this.grow(part);
    const keys = this.keys[part]!;
    for (let slot = slotOf(hash, keys.length); ; slot = slot + 1 === keys.length ? 0 : slot + 1) {
      const found = keys[slot]!;
      if (found === key + 1) return false;
      if (found !== 0) continue;
      keys[slot] = key + 1;
      if (this.values) this.values[part]![slot] = value;
      this.used[part]! += 1;
      return true;
    }
  }

  private grow(part: number): void {
    const oldKeys = this.keys[part]!;
    const oldValues = this.values?.[part];
    const keys = new Float64Array(grownSize(oldKeys.length));
    const values = oldValues ? new Int32Array(keys.length) : null;
    for (let i = 0; i < oldKeys.length; i++) {
      const key = oldKeys[i]!;
      if (key === 0) continue;
      let slot = slotOf(hashNumber(key - 1), keys.length);
      while (keys[slot] !== 0) slot = slot + 1 === keys.length ? 0 : slot + 1;
      keys[slot] = key;
      if (values) values[slot] = oldValues![i]!;
    }
    this.keys[part] = keys;
    if (values) this.values![part] = values;
  }

  get bytes(): number {
    return this.keys.reduce((n, keys) => n + keys.length * (this.values ? 12 : 8), 0);
  }
}

const ARENA_CHUNK = 256 * 1024;
/** Strings this table hands back as they were given, so frequent values are not decoded each time. */
const CACHED_STRINGS = 1024;

/** Distinct strings numbered from 0 in order of arrival, kept as bytes. */
export class StringTable {
  private readonly chunks: Uint8Array[] = [];
  private free = 0;
  /** Chunk number times ARENA_CHUNK, plus the place in the chunk; a longer chunk holds one string, at 0. */
  private readonly placeOf = new Column();
  private readonly hashOf = new Column();
  private readonly slots: Int32Array[] = Array.from({ length: PARTITIONS }, () => new Int32Array(FIRST_SLOTS));
  private readonly used = new Int32Array(PARTITIONS);
  private readonly cache: string[] = [];
  private arenaBytes = 0;
  size = 0;

  /** The number of a string, or -1 when it was never added. */
  find(text: string): number {
    return this.locate(text, hashText(text), false);
  }

  /** The number of a string, added when it is new. */
  intern(text: string): number {
    return this.locate(text, hashText(text), true);
  }

  private locate(text: string, hash: number, add: boolean): number {
    const part = hash >>> SLOT_BITS;
    if (add && isFull(this.used[part]!, this.slots[part]!.length)) this.grow(part);
    const slots = this.slots[part]!;
    for (let slot = slotOf(hash, slots.length); ; slot = slot + 1 === slots.length ? 0 : slot + 1) {
      const found = slots[slot]!;
      if (found === 0) {
        if (!add) return -1;
        const id = this.append(text, hash);
        slots[slot] = id + 1;
        this.used[part]! += 1;
        return id;
      }
      if (this.hashOf.get(found - 1) === (hash | 0) && this.equals(found - 1, text)) return found - 1;
    }
  }

  private grow(part: number): void {
    const old = this.slots[part]!;
    const slots = new Int32Array(grownSize(old.length));
    for (const id of old) {
      if (id === 0) continue;
      let slot = slotOf(this.hashOf.get(id - 1), slots.length);
      while (slots[slot] !== 0) slot = slot + 1 === slots.length ? 0 : slot + 1;
      slots[slot] = id;
    }
    this.slots[part] = slots;
  }

  // An entry is its length and width in 4 bytes, then one byte per code unit, or two when one needs it.
  private append(text: string, hash: number): number {
    let wide = 0;
    for (let i = 0; i < text.length && !wide; i++) if (text.charCodeAt(i) > 0xff) wide = 1;
    const need = 4 + (text.length << wide);
    let chunk = this.chunks.at(-1);
    if (!chunk || chunk.length > ARENA_CHUNK || this.free + need > chunk.length) {
      chunk = new Uint8Array(Math.max(ARENA_CHUNK, need));
      this.chunks.push(chunk);
      this.arenaBytes += chunk.length;
      this.free = 0;
    }
    const id = this.size++;
    this.placeOf.set(id, (this.chunks.length - 1) * ARENA_CHUNK + this.free);
    this.hashOf.set(id, hash | 0);
    let at = this.free;
    const header = text.length * 2 + wide;
    chunk[at++] = header;
    chunk[at++] = header >>> 8;
    chunk[at++] = header >>> 16;
    chunk[at++] = header >>> 24;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      chunk[at++] = code;
      if (wide) chunk[at++] = code >>> 8;
    }
    this.free = at;
    if (id < CACHED_STRINGS) this.cache.push(text);
    return id;
  }

  private equals(id: number, text: string): boolean {
    const place = this.placeOf.get(id);
    const chunk = this.chunks[Math.floor(place / ARENA_CHUNK)]!;
    let at = place % ARENA_CHUNK;
    const header = readHeader(chunk, at);
    if (header >>> 1 !== text.length) return false;
    at += 4;
    if (header & 1) {
      for (let i = 0; i < text.length; i++, at += 2) if ((chunk[at]! | (chunk[at + 1]! << 8)) !== text.charCodeAt(i)) return false;
    } else {
      for (let i = 0; i < text.length; i++, at++) if (chunk[at] !== text.charCodeAt(i)) return false;
    }
    return true;
  }

  get(id: number): string {
    if (id < this.cache.length) return this.cache[id]!;
    const place = this.placeOf.get(id);
    const chunk = this.chunks[Math.floor(place / ARENA_CHUNK)]!;
    let at = place % ARENA_CHUNK;
    const header = readHeader(chunk, at);
    const length = header >>> 1;
    at += 4;
    let out = "";
    for (let i = 0; i < length; i++) out += String.fromCharCode(header & 1 ? chunk[at + 2 * i]! | (chunk[at + 2 * i + 1]! << 8) : chunk[at + i]!);
    return out;
  }

  get bytes(): number {
    return this.arenaBytes + this.placeOf.bytes + this.hashOf.bytes + this.slots.reduce((n, slots) => n + slots.length * 4, 0);
  }
}

function hashText(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return mix(h);
}

function readHeader(chunk: Uint8Array, at: number): number {
  return (chunk[at]! | (chunk[at + 1]! << 8) | (chunk[at + 2]! << 16) | (chunk[at + 3]! << 24)) >>> 0;
}

/** More groups than any report may have, so a member and its group make one number. */
const GROUP_SPACE = 8192;

/**
 * Which members (visitors or visits, by number) were already seen in which groups. Most have one
 * group only, which is a column; the rest go to a map.
 */
export class GroupMembers {
  private readonly first = new Column();
  private readonly others = new NumberMap("set");

  /** Whether this is the member's first time in the group. */
  add(member: number, group: number): boolean {
    const first = this.first.get(member);
    if (first === group + 1) return false;
    if (first !== 0) return this.others.add(member * GROUP_SPACE + group);
    this.first.set(member, group + 1);
    return true;
  }

  get bytes(): number {
    return this.first.bytes + this.others.bytes;
  }
}

/** Where a visitor counts for the first time, as bits of what `VisitorCounter.add` returns. */
export const NEW_IN_REPORT = 1;
export const NEW_IN_POINT = 2;
export const NEW_IN_GROUP = 4;

/** Tells the distinct visitors of a report, of each of its points and of each of its groups. */
export class VisitorCounter {
  private readonly visitors = new StringTable();
  private readonly lastPoint = new Column();
  private readonly groups = new GroupMembers();

  /** Where the visitor is new. Points must never go back from one call to the next; a group may be null. */
  add(visitor: string, point: number, group: number | null): number {
    const before = this.visitors.size;
    const id = this.visitors.intern(visitor);
    let found = this.visitors.size === before ? 0 : NEW_IN_REPORT;
    if (this.lastPoint.get(id) !== point + 1) {
      this.lastPoint.set(id, point + 1);
      found |= NEW_IN_POINT;
    }
    if (group !== null && this.groups.add(id, group)) found |= NEW_IN_GROUP;
    return found;
  }

  get bytes(): number {
    return this.visitors.bytes + this.lastPoint.bytes + this.groups.bytes;
  }
}
