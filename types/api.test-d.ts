// Type-level test: exercises the public surface so `tsc --noEmit` fails if the declarations
// drift. Not executed at runtime; imports resolve ./buf-im.js -> ./buf-im.d.ts.
import b, { bufim, _bufim } from './buf-im.js';
import type { Source, Target, Needles, Trit, Adapter } from './buf-im.js';

// helper to assert a static type without runtime effect
declare function expect<T>(value: T): void;

const u8 = new Uint8Array([1, 2, 3]);
const dv = new DataView(u8.buffer);
const f32 = new Float32Array(2);
const ab = new ArrayBuffer(8);
const arr: number[] = [1, 2, 3];

// every built-in source kind is accepted
expect<Trit>(b.eq(u8, dv));
expect<Trit>(b.eq(f32, ab));
expect<Trit>(b.ne(arr, u8));
expect<Trit>(b.ge(u8, [1, 2]));
expect<Trit>(b.le(u8, 'abc' as unknown as Source)); // a string is NOT a source; only cast to prove the type is a Source
expect<-1 | 0 | 1>(b.cmp(u8, arr));
expect<Trit>(b.teq(u8, u8));

// search: needles are a byte, a string, a source, or many
expect<IterableIterator<number>>(b.find(u8, 2));
expect<IterableIterator<number>>(b.find(u8, '\r\n', { all: true }));
expect<IterableIterator<number>>(b.find(u8, [1, 2]));
expect<IterableIterator<number>>(b.lfind(u8, [u8, 'x', 7]));
expect<IterableIterator<number>>(b.find(u8, new Set(['a', 'b'])));
expect<number>(b.com(u8, arr));
expect<number>(b.comb(u8, [u8, arr]));
expect<number>(b.ham(u8, u8));

// counters
expect<number>(b.ulen(u8, 8));
expect<number>(b.popcnt(dv));
expect<number>(b.clz(ab));
expect<number>(b.ctz(arr));
expect<number>(b.ent(u8, 10));
expect<Uint32Array>(b.freq(u8));
expect<number>(b.sum(u8));
expect<number>(b.xsum(u8));

// runs
expect<number>(b.consc(u8));
expect<number>(b.rconsc(u8, 3));
expect<IterableIterator<number>>(b.cons(u8));
expect<IterableIterator<number>>(b.consg(u8, 2));
expect<IterableIterator<number>>(b.ubyte(u8, 4));

// bits
expect<0 | 1>(b.bit(u8, 3));
expect<number>(b.bits(u8, 4, 12, { lsb: true }));
expect<Uint8Array>(b.setbit(u8, 0, true));
expect<number[]>(b.setbits(arr, 0, 8, 255));
expect<DataView>(b.setbit(dv, 0, 1, { lsb: false }));

// integers and varints
expect<number>(b.uint(u8, 0, 3, { le: true }));
expect<number>(b.int(u8, 0, 2));
expect<bigint>(b.buint(u8, 0, 16));
expect<bigint>(b.bint(dv, 0, 8));
expect<Uint8Array>(b.putuint(u8, 0, 2, 65535));
expect<Uint8Array>(b.putint(u8, 0, 8, -1n, { le: true }));
expect<number>(b.uvar(u8, 0));
expect<number>(b.svar(u8, 0));
expect<bigint>(b.buvar(u8, 0));
expect<number>(b.varlen(u8, 0));
expect<number>(b.varsize(300));
expect<number>(b.varsize(-1n, { signed: true }));
expect<number>(b.putuvar(u8, 0, 300));
expect<number>(b.putsvar(arr, 0, -300));

// checksums: fnv1a's return type follows `bits`
expect<number>(b.crc32(u8));
expect<number>(b.crc32(u8, { init: 0 }));
expect<number>(b.adler32(dv, { init: 1 }));
expect<number>(b.fnv1a(u8));
expect<number>(b.fnv1a(u8, { bits: 32 }));
expect<bigint>(b.fnv1a(u8, { bits: 64 }));

// views and splitting: pieces follow the source
expect<Uint8Array>(b.bytes(f32));
expect<Uint8Array>(b.bytes(arr));
expect<IterableIterator<Uint8Array>>(b.split(u8, ','));
expect<IterableIterator<Uint8Array>>(b.split(dv));
expect<IterableIterator<number[]>>(b.split(arr, 0, { limit: 2 }));
expect<IterableIterator<number>>(b.splitn(u8, [10, 13]));
expect<IterableIterator<Uint8Array>>(b.chunk(u8, 2));
expect<IterableIterator<number[]>>(b.chunk(arr, 2));
expect<IterableIterator<number>>(b.chunkn(u8, 2));
expect<Uint8Array>(b.trim(u8));
expect<Uint8Array>(b.ltrim(u8, 0));
expect<DataView | Uint8Array>(b.rtrim(dv, ' \t'));
expect<number[]>(b.trim(arr, [0]));
expect<Uint8Array>(b.cat([u8, arr, dv]));
expect<Trit>(b.overlap(u8, dv));

// in place: the target comes back as its own type
expect<Uint8Array>(b.xor(u8, [1]));
expect<Uint8Array>(b.and(u8, 0x0f));
expect<number[]>(b.or(arr, u8));
expect<Uint8Array>(b.fill(u8, 'ab'));
expect<DataView>(b.not(dv));
expect<Uint8Array>(b.swap(u8, 2));

// detection and second tier
expect<0 | 2 | 3 | 4>(b.bom(u8));
expect<string | undefined>(b.magic(u8));
expect<IterableIterator<string>>(b.dump(u8, { width: 8, offset: 0x100 }));
expect<IterableIterator<number>>(b.hash(u8, 4));

// the class, the factory, registration
expect<bufim>(b);
expect<bufim>(_bufim());
expect<bufim>(_bufim({ sum(x: Source) { return 0; } }));
class Ring { constructor(public data: Uint8Array) {} }
const adapter: Adapter<Ring> = { size: (r) => r.data.length, at: (r, i) => r.data[i]!, view: (r) => r.data };
expect<typeof Ring>(bufim.use(Ring, adapter));

// aliases are usable
const src: Source = new Int16Array(2);
const dst: Target = new Uint8Array(2);
const nd: Needles = [[1, 2], 'x'];
expect<Trit>(b.eq(src, dst));
expect<IterableIterator<number>>(b.find(src, nd));

// -- negative cases: these MUST error --
// @ts-expect-error a string is not a source
b.eq('abc', u8);
// @ts-expect-error a plain number is not a source
b.ulen(42);
// @ts-expect-error a readonly array is not a writable target
b.xor(arr as readonly number[], 1);
// @ts-expect-error the width of a bit field is a number
b.bits(u8, 0, '8');
// @ts-expect-error fnv1a with bits: 64 is a bigint, not a number
expect<number>(b.fnv1a(u8, { bits: 64 }));
// @ts-expect-error the engine's option is { all }, not { overlapping }
b.find(u8, 1, { overlapping: true });
// @ts-expect-error a bit value is 0, 1 or a boolean
b.setbit(u8, 0, 2);
// @ts-expect-error an unknown method in overrides
_bufim({ nope() {} });
