//Behavioral tests of the public API, §1-10, against oracles wherever the platform has one:
//Buffer.indexOf, Buffer.compare, DataView, zlib.crc32, crypto.timingSafeEqual, and the
//published test vectors of Adler-32 and FNV-1a. node --test, no external dependencies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import b from '../src/buf-im.js';

const A = (it) => [...it];
const enc = (s) => new TextEncoder().encode(s);
const dec = (u) => new TextDecoder().decode(u);
const rnd = (n, seed) => { const out = new Uint8Array(n); let x = seed | 0 || 1; for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x >>> 24; } return out; }; //xorshift32

//=== §1 predicates ===
test('teq agrees with timingSafeEqual and reads every byte', () => {
	const a = rnd(64, 1), c = Uint8Array.from(a);
	assert.equal(b.teq(a, c), 1);
	assert.equal(crypto.timingSafeEqual(a, c), true);
	c[63] ^= 1;
	assert.equal(b.teq(a, c), 0);
	assert.equal(b.teq(a, Buffer.from(a)), -1); //same bytes, another kind
	assert.equal(b.teq(a, a.subarray(1)), 0); //length mismatch: 0 at once, no throw
});

//=== §2 search ===
test('find / lfind against Buffer.indexOf / lastIndexOf', () => {
	const hay = Buffer.from('the cat sat on the mat, the end');
	const all = (needle) => { const out = []; let i = -1; while ((i = hay.indexOf(needle, i + 1)) >= 0) out.push(i); return out; };
	assert.deepEqual(A(b.find(hay, 'the')), all('the'));
	assert.deepEqual(A(b.find(hay, 'at')), all('at'));
	assert.deepEqual(A(b.find(hay, 0x20)), all(0x20)); //a byte
	assert.deepEqual(A(b.lfind(hay, 'the')), all('the').reverse());
	assert.equal(b.lfind(hay, 'the').next().value, hay.lastIndexOf('the'));
	assert.deepEqual(A(b.find(hay, 'zzz')), []);
	assert.deepEqual(A(b.find(new Uint8Array(0), 'a')), []);
});
test('find: overlapping vs non-overlapping, many needles in one pass, leftmost-longest', () => {
	assert.deepEqual(A(b.find(enc('aaaa'), 'aa')), [0, 2]);
	assert.deepEqual(A(b.find(enc('aaaa'), 'aa', { all: true })), [0, 1, 2]);
	assert.deepEqual(A(b.find(enc('xabcab'), ['ab', 'bc'])), [1, 4]); //bc at 2 overlaps ab at 1
	assert.deepEqual(A(b.find(enc('xabcab'), ['ab', 'bc'], { all: true })), [1, 2, 4]);
	assert.deepEqual(A(b.find(enc('abcd'), ['ab', 'abc'])), [0]); //the longest at a position
	assert.deepEqual(A(b.find(enc('abcd'), ['ab', 'abc'], { all: true })), [0, 0]);
	//leftmost-longest, properly: the shorter needle completing first does not win
	assert.deepEqual(A(b.find(enc('abcabc'), ['abc', 'c'])), [0, 3]); //not [2, 5]
	assert.deepEqual(A(b.find(enc('bcd'), ['bcd', 'c'])), [0]); //a match starting earlier beats one completing earlier
	assert.deepEqual(A(b.find(enc('abcxc'), ['abcd', 'c'])), [2, 4]); //a candidate that never completes gives way
	assert.deepEqual(A(b.find(enc('abcab'), ['ab', 'c', 'bcd'])), [0, 2, 3]); //matches beginning right after an emitted one are kept
	assert.deepEqual(A(b.find(enc('aXbcXd'), ['Xbc', 'bcXd'])), [1]); //leftmost wins over longer-but-later
	assert.deepEqual(A(b.find(enc('a\r\nb\nc'), ['\r\n', '\n'])), [1, 4]);
	assert.deepEqual(A(b.find([1, 2, 3, 1, 2], [[1, 2], [3]])), [0, 2, 3]); //needles as byte arrays
	assert.deepEqual(A(b.find([1, 2, 3, 1, 2], new Set([enc('')]))), [0, 3]); //any iterable of sources
	assert.deepEqual(A(b.lfind(enc('abcabc'), ['abc', 'bc'])), [3, 0]); //rightmost-longest
});
test('find on every source kind; offsets are bytes of the source', () => {
	const u16 = new Uint16Array([0x0201, 0x0403]); //bytes 01 02 03 04
	assert.deepEqual(A(b.find(u16, [3])), [2]);
	assert.deepEqual(A(b.find(u16.buffer, [2, 3])), [1]);
	assert.deepEqual(A(b.find(new DataView(u16.buffer, 2), [4])), [1]); //relative to the view
});
test('com / comb / ham', () => {
	assert.equal(b.com(enc('hello'), enc('help')), 3);
	assert.equal(b.com(enc('hello'), [enc('help'), enc('he')]), 2); //what all share
	assert.equal(b.com(enc('hello'), enc('xyz')), 0);
	assert.equal(b.com([1, 2], [1, 2]), 2);
	assert.equal(b.comb(enc('testing'), enc('king')), 3);
	assert.equal(b.comb(enc('abc'), [enc('xbc'), enc('c')]), 1);
	assert.equal(b.ham([0xff], [0x0f]), 4);
	assert.equal(b.ham(enc('karolin'), enc('kathrin')), 9);
	assert.equal(b.ham([1, 2], [1, 2]), 0);
	assert.throws(() => b.ham([1], [1, 2]), RangeError);
});

//=== §3 counters ===
test('ulen / popcnt / clz / ctz / sum / xsum', () => {
	assert.equal(b.ulen([1, 1, 2, 3, 3]), 3);
	assert.equal(b.ulen([]), 0);
	assert.equal(b.ulen(rnd(10000, 3)), 256);
	assert.equal(b.popcnt([0xff, 0x01, 0x00]), 9);
	assert.equal(b.popcnt(new Uint8Array(0)), 0);
	assert.equal(b.clz([0, 0x0f]), 12);
	assert.equal(b.clz([0x80]), 0);
	assert.equal(b.clz([0, 0]), 16);
	assert.equal(b.clz([]), 0);
	assert.equal(b.ctz([0x10, 0]), 12);
	assert.equal(b.ctz([1]), 0);
	assert.equal(b.ctz([0, 0, 0]), 24);
	assert.equal(b.sum([1, 2, 3]), 6);
	assert.equal(b.xsum([1, 2, 3]), 0);
	assert.equal(b.xsum(enc('$GPGGA')), 0x24 ^ 0x47 ^ 0x50 ^ 0x47 ^ 0x47 ^ 0x41);
});
test('ent / freq', () => {
	assert.equal(b.ent([]), 0);
	assert.equal(b.ent([7, 7, 7, 7]), 0);
	assert.equal(b.ent([0, 1, 2, 3]), 2);
	assert.equal(b.ent([0, 1, 2, 3], 4), 1); //in base 4
	const all = new Uint8Array(256).map((_, i) => i);
	assert.equal(b.ent(all), 8);
	assert.ok(b.ent(zlib.gzipSync(rnd(20000, 5))) > 7.5); //compressed data is near 8
	assert.ok(b.ent(enc('the quick brown fox jumps over the lazy dog')) < 5);
	const f = b.freq([1, 1, 2]);
	assert.ok(f instanceof Uint32Array);
	assert.equal(f.length, 256);
	assert.equal(f[1], 2);
	assert.equal(f[2], 1);
	assert.equal(f[0], 0);
	assert.throws(() => b.ent([1], 1), RangeError);
});

//=== §4 runs ===
test('consc / rconsc / cons / rcons / consg / rconsg / ubyte', () => {
	const r = [0, 0, 0, 1, 1, 2];
	assert.equal(b.consc(r), 3);
	assert.equal(b.rconsc(r), 1);
	assert.equal(b.consc([]), 0);
	assert.deepEqual(A(b.cons(r)), [0, 1, 2]);
	assert.deepEqual(A(b.rcons(r)), [2, 1, 0]);
	assert.deepEqual(A(b.consg(r)), [3, 2, 1]);
	assert.deepEqual(A(b.rconsg(r)), [1, 2, 3]);
	assert.deepEqual(A(b.cons(r, 2)), [0, 1]);
	assert.deepEqual(A(b.consg([])), []);
	assert.deepEqual(A(b.ubyte([3, 3, 1, 3, 2, 1])), [3, 1, 2]);
	assert.deepEqual(A(b.ubyte([3, 3, 1, 3, 2, 1], 2)), [3, 1]);
	assert.deepEqual(A(b.ubyte(new Uint8Array(0))), []);
	assert.equal(A(b.ubyte(rnd(5000, 9))).length, 256);
});

//=== §5 bits ===
test('bit / bits, MSB-first and LSB-first', () => {
	const u = new Uint8Array([0b10110000, 0b00000001]);
	assert.equal(b.bit(u, 0), 1);
	assert.equal(b.bit(u, 1), 0);
	assert.equal(b.bit(u, 2), 1);
	assert.equal(b.bit(u, 15), 1);
	assert.equal(b.bit(u, 8), 0);
	assert.equal(b.bit(u, 0, { lsb: true }), 0);
	assert.equal(b.bit(u, 4, { lsb: true }), 1); //0b10110000: bit 4 from the low end
	assert.equal(b.bit(u, 8, { lsb: true }), 1);
	assert.equal(b.bits(u, 0, 4), 0b1011);
	assert.equal(b.bits(u, 2, 4), 0b1100);
	assert.equal(b.bits(u, 4, 12), 0b000000000001); //across the byte boundary
	assert.equal(b.bits(u, 0, 16), 0xb001);
	assert.equal(b.bits([0b00001101], 0, 4, { lsb: true }), 13);
	assert.equal(b.bits([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 3, 53), 2 ** 53 - 1); //53 bits stay exact
	assert.throws(() => b.bit(u, 16), RangeError);
	assert.throws(() => b.bit(u, -1), RangeError);
	assert.throws(() => b.bit(u, 1.5), TypeError);
	assert.throws(() => b.bits(u, 0, 54), RangeError);
	assert.throws(() => b.bits(u, 10, 8), RangeError);
});
test('setbit / setbits round-trip and refuse what does not fit', () => {
	const u = new Uint8Array(2);
	assert.equal(b.setbit(u, 0, 1), u);
	assert.equal(u[0], 0x80);
	b.setbit(u, 0, 0);
	b.setbit(u, 15, true);
	assert.deepEqual([...u], [0, 1]);
	b.setbit(u, 15, false, { lsb: false });
	b.setbit(u, 0, 1, { lsb: true });
	assert.deepEqual([...u], [1, 0]);
	u.fill(0);
	b.setbits(u, 4, 8, 0xab);
	assert.deepEqual([...u], [0x0a, 0xb0]);
	assert.equal(b.bits(u, 4, 8), 0xab);
	u.fill(0);
	b.setbits(u, 0, 8, 0b00001101, { lsb: true });
	assert.equal(u[0], 0b00001101);
	assert.equal(b.bits(u, 0, 8, { lsb: true }), 0b00001101);
	const arr = [0, 0];
	b.setbits(arr, 8, 8, 255);
	assert.deepEqual(arr, [0, 255]);
	const dv = new DataView(new ArrayBuffer(1));
	assert.equal(b.setbit(dv, 7, 1), dv); //a DataView is writable through its bytes
	assert.equal(dv.getUint8(0), 1);
	assert.throws(() => b.setbit(u, 0, 2), TypeError);
	assert.throws(() => b.setbits(u, 0, 4, 16), RangeError);
	assert.throws(() => b.setbits(u, 0, 4, -1), RangeError);
});

//=== §6 integers ===
test('uint / int / buint / bint against DataView', () => {
	const u = new Uint8Array([0x01, 0x02, 0x03, 0xff, 0xff, 0xfe, 0x80, 0x00]);
	const dv = new DataView(u.buffer);
	assert.equal(b.uint(u, 0, 2), dv.getUint16(0));
	assert.equal(b.uint(u, 0, 2, { le: true }), dv.getUint16(0, true));
	assert.equal(b.uint(u, 0, 4), dv.getUint32(0));
	assert.equal(b.uint(u, 0, 4, { le: true }), dv.getUint32(0, true));
	assert.equal(b.int(u, 3, 2), dv.getInt16(3));
	assert.equal(b.int(u, 2, 4, { le: true }), dv.getInt32(2, true));
	assert.equal(b.int(u, 6, 1), dv.getInt8(6));
	assert.equal(b.buint(u, 0, 8), dv.getBigUint64(0));
	assert.equal(b.bint(u, 0, 8, { le: true }), dv.getBigInt64(0, true));
	//widths DataView does not have
	assert.equal(b.uint(u, 0, 3), 0x010203);
	assert.equal(b.uint(u, 0, 3, { le: true }), 0x030201);
	assert.equal(b.int(u, 3, 3), -2);
	assert.equal(b.uint(u, 0, 6), 0x010203fffffe);
	assert.equal(b.buint(u, 0, 6), 0x010203fffffen);
	assert.equal(b.buint(new Uint8Array(16).fill(0xff), 0, 16), (1n << 128n) - 1n);
	assert.equal(b.bint(new Uint8Array(16).fill(0xff), 0, 16), -1n);
	assert.equal(b.uint([1, 2], 1, 1), 2);
	assert.throws(() => b.uint(u, 0, 7), RangeError); //a number holds 6 bytes; use buint
	assert.throws(() => b.uint(u, 6, 3), RangeError);
	assert.throws(() => b.uint(u, 0, 0), RangeError);
	assert.throws(() => b.buint(u, -1, 2), RangeError);
});
test('putuint / putint round-trip through DataView and fail fast', () => {
	const u = new Uint8Array(8), dv = new DataView(u.buffer);
	assert.equal(b.putuint(u, 0, 4, 0xdeadbeef), u);
	assert.equal(dv.getUint32(0), 0xdeadbeef);
	b.putuint(u, 0, 4, 0xdeadbeef, { le: true });
	assert.equal(dv.getUint32(0, true), 0xdeadbeef);
	b.putint(u, 0, 2, -2);
	assert.equal(dv.getInt16(0), -2);
	b.putint(u, 0, 8, -2n);
	assert.equal(dv.getBigInt64(0), -2n);
	b.putuint(u, 0, 8, 2n ** 64n - 1n, { le: true });
	assert.equal(dv.getBigUint64(0, true), 2n ** 64n - 1n);
	b.putuint(u, 0, 3, 0x010203);
	assert.deepEqual([...u.subarray(0, 3)], [1, 2, 3]);
	b.putuint(u, 0, 6, 2 ** 48 - 1);
	assert.equal(b.uint(u, 0, 6), 2 ** 48 - 1);
	b.putuint(u, 2, 2, 258n); //a BigInt for a narrow field is fine
	assert.equal(b.uint(u, 2, 2), 258);
	const arr = [0, 0];
	b.putint(arr, 0, 2, -1);
	assert.deepEqual(arr, [255, 255]);
	assert.throws(() => b.putuint(u, 0, 1, 256), RangeError);
	assert.throws(() => b.putuint(u, 0, 1, -1), RangeError);
	assert.throws(() => b.putint(u, 0, 1, 128), RangeError);
	assert.throws(() => b.putint(u, 0, 1, -129), RangeError);
	assert.throws(() => b.putuint(u, 0, 8, 5), TypeError); //a number past 6 bytes: pass a BigInt
	assert.throws(() => b.putuint(u, 0, 2, 1.5), TypeError);
	assert.throws(() => b.putuint(u, 7, 2, 1), RangeError);
});
test('varints: LEB128 encode / decode, zigzag, sizes, BigInt', () => {
	const u = new Uint8Array(16);
	//protobuf's own example: 300 is ac 02
	assert.equal(b.putuvar(u, 0, 300), 2);
	assert.deepEqual([...u.subarray(0, 2)], [0xac, 0x02]);
	assert.equal(b.uvar(u, 0), 300);
	assert.equal(b.varlen(u, 0), 2);
	assert.equal(b.varsize(300), 2);
	for (const v of [0, 1, 127, 128, 16383, 16384, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
		const end = b.putuvar(u, 3, v);
		assert.equal(end, 3 + b.varsize(v));
		assert.equal(b.uvar(u, 3), v);
		assert.equal(b.varlen(u, 3), end - 3);
		assert.equal(b.buvar(u, 3), BigInt(v));
	}
	//zigzag: 0 -1 1 -2 2 ... as protobuf sint
	for (const [v, z] of [[0, 0], [-1, 1], [1, 2], [-2, 3], [2, 4], [2147483647, 4294967294], [-2147483648, 4294967295]]) {
		assert.equal(b.putsvar(u, 0, v), b.varsize(z));
		assert.equal(b.uvar(u, 0), z);
		assert.equal(b.svar(u, 0), v);
		assert.equal(b.varsize(v, { signed: true }), b.varsize(z));
	}
	//BigInt: u64 max is 10 bytes
	assert.equal(b.putuvar(u, 0, 2n ** 64n - 1n), 10);
	assert.equal(b.buvar(u, 0), 2n ** 64n - 1n);
	assert.equal(b.varsize(2n ** 64n - 1n), 10);
	assert.equal(b.putsvar(u, 0, -(2n ** 63n)), 10);
	assert.equal(b.buvar(u, 0), 2n ** 64n - 1n);
	assert.throws(() => b.uvar(u, 0), RangeError); //past 2^53 - 1: use buvar
	assert.throws(() => b.uvar([0x80, 0x80], 0), RangeError); //runs past the end
	assert.throws(() => b.varlen([0x80], 0), RangeError);
	assert.throws(() => b.varsize(-1), RangeError);
	assert.throws(() => b.varsize(1.5), TypeError);
	assert.throws(() => b.putuvar(new Uint8Array(1), 0, 300), RangeError); //no room
	assert.throws(() => b.putsvar(u, 0, 2 ** 52), RangeError); //zigzag would lose bits: pass a BigInt
	const arr = [0, 0, 0];
	assert.equal(b.putuvar(arr, 1, 200), 3);
	assert.deepEqual(arr, [0, 0xc8, 0x01]);
});

//=== §7 checksums ===
test('crc32 against zlib.crc32, chained', () => {
	for (const s of ['', 'a', 'abc', 'The quick brown fox jumps over the lazy dog']) {
		assert.equal(b.crc32(enc(s)), zlib.crc32(s));
	}
	const big = rnd(70000, 7);
	assert.equal(b.crc32(big), zlib.crc32(big));
	assert.equal(b.crc32(big.subarray(1000), { init: b.crc32(big.subarray(0, 1000)) }), zlib.crc32(big));
	assert.equal(b.crc32(new DataView(big.buffer, 8, 100)), zlib.crc32(big.subarray(8, 108)));
	assert.equal(b.crc32([...enc('abc')]), zlib.crc32('abc'));
	assert.equal(b.crc32(enc('123456789')), 0xcbf43926); //the check value of the CRC catalogue
});
test('adler32 and fnv1a against their published vectors', () => {
	assert.equal(b.adler32(enc('Wikipedia')), 0x11e60398);
	assert.equal(b.adler32(new Uint8Array(0)), 1);
	const big = rnd(100000, 11);
	assert.equal(b.adler32(big.subarray(50000), { init: b.adler32(big.subarray(0, 50000)) }), b.adler32(big));
	assert.equal(b.fnv1a(new Uint8Array(0)), 0x811c9dc5);
	assert.equal(b.fnv1a(enc('a')), 0xe40c292c);
	assert.equal(b.fnv1a(enc('foobar')), 0xbf9cf968);
	assert.equal(b.fnv1a(new Uint8Array(0), { bits: 64 }), 0xcbf29ce484222325n);
	assert.equal(b.fnv1a(enc('a'), { bits: 64 }), 0xaf63dc4c8601ec8cn);
	assert.equal(b.fnv1a(enc('foobar'), { bits: 64 }), 0x85944171f73967e8n);
	assert.throws(() => b.fnv1a(enc('a'), { bits: 128 }), RangeError);
});

//=== §8 views and splitting ===
test('bytes: the same memory for anything that has it, a copy for an array', () => {
	const f32 = new Float32Array([1]);
	const v = b.bytes(f32);
	assert.ok(v instanceof Uint8Array);
	assert.equal(v.buffer, f32.buffer);
	assert.equal(v.length, 4);
	const u8 = new Uint8Array(3);
	assert.equal(b.bytes(u8), u8); //as it is
	assert.equal(b.bytes(u8.buffer).length, 3);
	assert.equal(b.bytes(new DataView(u8.buffer, 1)).byteOffset, 1);
	const copy = b.bytes([1, 2, 3]);
	assert.deepEqual([...copy], [1, 2, 3]);
	assert.equal(b.bytes(Buffer.from('x')).constructor, Buffer); //a Buffer is a Uint8Array: untouched
});
test('split / splitn: zero-copy pieces, separators of every kind, line breaks, limit', () => {
	const src = enc('a,b,,c');
	const parts = A(b.split(src, ','));
	assert.deepEqual(parts.map(dec), ['a', 'b', '', 'c']);
	assert.equal(parts[0].buffer, src.buffer); //a view, not a copy
	assert.deepEqual(A(b.splitn(src, ',')), [0, 1, 2, 3, 4, 4, 5, 6]);
	assert.deepEqual(A(b.split(src, 0x2c)).map(dec), ['a', 'b', '', 'c']); //a byte
	assert.deepEqual(A(b.split(src, [0x2c])).map(dec), ['a', 'b', '', 'c']); //a byte array
	assert.deepEqual(A(b.split(enc('a::b;c'), ['::', ';'])).map(dec), ['a', 'b', 'c']); //many separators
	assert.deepEqual(A(b.split(enc('a::b:c'), ['::', ':'])).map(dec), ['a', 'b', 'c']); //the longest separator wins, whatever the order
	assert.deepEqual(A(b.split(enc('a::b:c'), [':', '::'])).map(dec), ['a', 'b', 'c']);
	assert.deepEqual(A(b.split(enc('l1\r\nl2\nl3\r'))).map(dec), ['l1', 'l2', 'l3', '']); //line breaks; \r\n is one
	assert.deepEqual(A(b.split(src, ',', { limit: 2 })).map(dec), ['a', 'b,,c']);
	assert.deepEqual(A(b.split(src, ',', { limit: 1 })).map(dec), ['a,b,,c']);
	assert.deepEqual(A(b.split(enc(''), ',')).map(dec), ['']);
	assert.deepEqual(A(b.split(enc(','), ',')).map(dec), ['', '']);
	assert.deepEqual(A(b.split([1, 0, 2], 0)), [[1], [2]]); //an array yields slices
	assert.deepEqual(A(b.split(new DataView(src.buffer), ',')).map(dec), ['a', 'b', '', 'c']);
	assert.deepEqual(A(b.split(src.buffer, ',')).map(dec), ['a', 'b', '', 'c']);
});
test('chunk / chunkn', () => {
	const src = enc('abcde');
	assert.deepEqual(A(b.chunk(src, 2)).map(dec), ['ab', 'cd', 'e']);
	assert.equal(A(b.chunk(src, 2))[0].buffer, src.buffer);
	assert.deepEqual(A(b.chunkn(src, 2)), [0, 2, 4, 5]);
	assert.deepEqual(A(b.chunkn(src, 5)), [0, 5]);
	assert.deepEqual(A(b.chunkn(src, 9)), [0, 5]);
	assert.deepEqual(A(b.chunkn([], 2)), [0]);
	assert.deepEqual(A(b.chunk([], 2)), []);
	assert.deepEqual(A(b.chunk([1, 2, 3], 2)), [[1, 2], [3]]);
});
test('trim / ltrim / rtrim: zero-copy, custom sets, identity when untouched', () => {
	const src = enc(' \t hi \n');
	const t = b.trim(src);
	assert.equal(dec(t), 'hi');
	assert.equal(t.buffer, src.buffer);
	assert.equal(dec(b.ltrim(src)), 'hi \n');
	assert.equal(dec(b.rtrim(src)), ' \t hi');
	assert.deepEqual(b.trim([0, 0, 1, 0], 0), [1]); //a byte
	assert.deepEqual([...b.trim(enc('xxhixx'), 'x')], [...enc('hi')]); //a string: its bytes
	assert.deepEqual([...b.trim(enc('xyhiyx'), enc('xy'))], [...enc('hi')]); //a source: the set of its bytes
	assert.deepEqual([...b.trim(enc('abcba'), [0x61, 0x62])], [...enc('c')]);
	assert.equal(b.trim(enc('   ')).length, 0);
	assert.equal(b.trim(new Uint8Array(0)).length, 0);
	const clean = enc('hi');
	assert.equal(b.trim(clean), clean);
	assert.equal(b.trim(enc('  hi')).byteOffset, 2);
});
test('cat / overlap', () => {
	const out = b.cat([enc('ab'), [99], new Uint16Array([0x6564]), new DataView(enc('f').buffer)]);
	assert.ok(out instanceof Uint8Array);
	assert.equal(dec(out), 'abcdef');
	assert.equal(b.cat([]).length, 0);
	assert.equal(b.cat(new Set([enc('x')])).length, 1);
	const buf = new Uint8Array(10);
	assert.equal(b.overlap(buf, buf), 1);
	assert.equal(b.overlap(buf, buf.subarray(0)), 1); //the same range through another object
	assert.equal(b.overlap(buf, buf.subarray(2)), -1);
	assert.equal(b.overlap(buf.subarray(0, 5), buf.subarray(5)), 0); //adjacent
	assert.equal(b.overlap(buf.subarray(0, 6), buf.subarray(5)), -1);
	assert.equal(b.overlap(buf, new Uint8Array(10)), 0);
	assert.equal(b.overlap(buf, new DataView(buf.buffer)), 1);
	assert.equal(b.overlap(buf, buf.buffer), 1);
	assert.equal(b.overlap(new Uint16Array(buf.buffer, 2, 2), buf.subarray(3, 4)), -1);
	const arr = [1];
	assert.equal(b.overlap(arr, arr), 1);
	assert.equal(b.overlap(arr, [1]), 0);
	assert.equal(b.overlap(arr, buf), 0);
});

//=== §9 in place ===
test('xor / and / or / not / fill / swap write in place and return the target', () => {
	const m = enc('hello');
	assert.equal(b.xor(m, [0x20]), m);
	assert.equal(dec(m), 'HELLO');
	b.xor(m, 0x20);
	assert.equal(dec(m), 'hello');
	//a WebSocket frame: the 4-byte mask repeats
	const frame = enc('mask me please'), key = [1, 2, 3, 4];
	b.xor(frame, key);
	assert.notEqual(dec(frame), 'mask me please');
	b.xor(frame, key);
	assert.equal(dec(frame), 'mask me please');
	assert.deepEqual(b.and([0xff, 0x0f], [0xf0]), [0xf0, 0x00]);
	assert.deepEqual(b.or([0x01, 0x02], [0x10, 0x20, 0x40]), [0x11, 0x22]); //the pattern is cut, never extended
	assert.deepEqual([...b.not(new Uint8Array([0x0f, 0x00]))], [0xf0, 0xff]);
	assert.equal(dec(b.fill(new Uint8Array(5), 'ab')), 'ababa');
	assert.deepEqual([...b.fill(new Uint8Array(3), 7)], [7, 7, 7]);
	assert.deepEqual([...b.fill(new Uint8Array(4), new Uint8Array([1, 2, 3]))], [1, 2, 3, 1]);
	assert.deepEqual([...b.swap(new Uint8Array([1, 2, 3, 4]), 2)], [2, 1, 4, 3]);
	assert.deepEqual([...b.swap(new Uint8Array([1, 2, 3, 4]), 4)], [4, 3, 2, 1]);
	const u16 = new Uint16Array([0x0102]);
	b.swap(u16, 2); //the endianness of a whole typed array, in place
	assert.equal(u16[0], 0x0201);
	const dv = new DataView(new ArrayBuffer(2));
	assert.equal(b.fill(dv, 0xaa), dv);
	assert.equal(dv.getUint16(0), 0xaaaa);
	assert.throws(() => b.xor(new Uint8Array(1), []), TypeError); //an empty pattern
	assert.throws(() => b.swap(new Uint8Array(3), 2), RangeError);
	assert.throws(() => b.swap(new Uint8Array(2), 1), RangeError);
});

//=== §10 detection and second tier ===
test('bom', () => {
	assert.equal(b.bom([0xef, 0xbb, 0xbf, 0x41]), 3);
	assert.equal(b.bom([0xff, 0xfe, 0x41, 0x00]), 2);
	assert.equal(b.bom([0xfe, 0xff, 0x00, 0x41]), 2);
	assert.equal(b.bom([0xff, 0xfe, 0x00, 0x00, 0x41]), 4);
	assert.equal(b.bom([0x00, 0x00, 0xfe, 0xff, 0x41]), 4);
	assert.equal(b.bom([0x41]), 0);
	assert.equal(b.bom([]), 0);
	assert.equal(b.bom([0xef, 0xbb]), 0); //a truncated one is not a BOM
});
test('magic', () => {
	assert.equal(b.magic([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'png');
	assert.equal(b.magic([0xff, 0xd8, 0xff, 0xe0]), 'jpeg');
	assert.equal(b.magic(enc('GIF89a')), 'gif');
	assert.equal(b.magic(enc('%PDF-1.7')), 'pdf');
	assert.equal(b.magic([0x50, 0x4b, 0x03, 0x04]), 'zip');
	assert.equal(b.magic(zlib.gzipSync(enc('x'))), 'gzip');
	assert.equal(b.magic(enc('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
	assert.equal(b.magic(enc('RIFF\0\0\0\0WAVEfmt ')), 'wav');
	assert.equal(b.magic(enc('RIFF\0\0\0\0AVI LIST')), 'avi');
	assert.equal(b.magic(enc('RIFF\0\0\0\0ACON')), 'riff');
	assert.equal(b.magic(enc('\0\0\0\x18ftypisom')), 'mp4');
	assert.equal(b.magic(enc('\0\0\0\x18ftypavif')), 'avif');
	assert.equal(b.magic(enc('\0\0\0\x18ftypheic')), 'heic');
	assert.equal(b.magic(enc('\0\0\0\x14ftypqt  ')), 'mov');
	assert.equal(b.magic([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), 'wasm');
	assert.equal(b.magic([0x7f, 0x45, 0x4c, 0x46]), 'elf');
	assert.equal(b.magic(enc('MZ\x90\0')), 'exe');
	assert.equal(b.magic(enc('SQLite format 3\0')), 'sqlite');
	assert.equal(b.magic(enc('ID3\x03')), 'mp3');
	assert.equal(b.magic(enc('OggS')), 'ogg');
	assert.equal(b.magic(enc('wOF2')), 'woff2');
	assert.equal(b.magic(enc('<?xml version="1.0"?>')), 'xml');
	const tar = new Uint8Array(512); tar.set(enc('ustar'), 257);
	assert.equal(b.magic(tar), 'tar');
	assert.equal(b.magic(enc('hello')), undefined);
	assert.equal(b.magic([]), undefined);
	assert.equal(b.magic([0x89, 0x50]), undefined); //too short to claim
	assert.equal(b.magic(new DataView(zlib.gzipSync(enc('x')).buffer)), 'gzip'); //any source
});
test('dump: hexdump -C layout', () => {
	const lines = A(b.dump(enc('Hello, world! 0123456789')));
	assert.equal(lines.length, 2);
	assert.equal(lines[0], '00000000  48 65 6c 6c 6f 2c 20 77  6f 72 6c 64 21 20 30 31  |Hello, world! 01|');
	assert.equal(lines[1], '00000010  32 33 34 35 36 37 38 39                           |23456789|');
	assert.deepEqual(A(b.dump([0, 0xff, 0x7f, 0x20], { width: 4, offset: 0x1000 })), ['00001000  00 ff 7f 20  |... |']);
	assert.deepEqual(A(b.dump([])), []);
	assert.equal(A(b.dump(new Uint8Array(17)))[1], '00000010  00                                                |.|');
});
test('hash: rolling windows, equal content gives equal hashes', () => {
	const h = A(b.hash(enc('abcab'), 2));
	assert.equal(h.length, 4);
	assert.equal(h[0], h[3]); //'ab' twice
	assert.notEqual(h[0], h[1]);
	assert.deepEqual(A(b.hash(enc('ab'), 3)), []); //shorter than the window
	assert.equal(A(b.hash(enc('abc'), 3)).length, 1);
	//the rolling value equals the direct value of every window
	const src = rnd(300, 13), direct = (i, n) => { let x = 0; for (let k = 0; k < n; k++) x = (x * 257 + src[i + k]) % 1000000007; return x; };
	const rolled = A(b.hash(src, 16));
	for (let i = 0; i < rolled.length; i += 37) assert.equal(rolled[i], direct(i, 16));
	assert.equal(A(b.hash(src, 1)).length, 300);
});

//=== differential: find / lfind / split against a brute-force leftmost-longest reference ===
test('find, lfind, split and splitn agree with a brute-force leftmost-longest reference on random inputs', () => {
	let x = 12345; //xorshift32, fixed seed: the same 800 cases every run
	const r = (n) => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) % n; };
	const starts = (t, s, nd) => { if (s + nd.length > t.length) return false; for (let k = 0; k < nd.length; k++) if (t[s + k] !== nd[k]) return false; return true; };
	const longest = (t, s, nds) => Math.max(...nds.filter((nd) => starts(t, s, nd)).map((nd) => nd.length));
	const ref = (t, nds) => { const out = []; let pos = 0; while (pos < t.length) { let found = -1, L = 0; for (let s = pos; s < t.length && found < 0; s++) for (const nd of nds) if (starts(t, s, nd) && nd.length > L) { found = s; L = nd.length; } if (found < 0) break; out.push(found); pos = found + L; } return out; };
	const refAll = (t, nds) => { const out = []; for (let s = 0; s < t.length; s++) for (const nd of nds) if (starts(t, s, nd)) out.push(s); return out.sort((p, q) => p - q); };
	for (let t = 0; t < 800; t++) {
		const alpha = 2 + r(3), n = r(40), text = Array.from({ length: n }, () => r(alpha));
		const seen = new Set(), nds = [];
		for (let j = 1 + r(5); j > 0; j--) { const nd = Array.from({ length: 1 + r(5) }, () => r(alpha)); if (!seen.has(nd.join(','))) { seen.add(nd.join(',')); nds.push(nd); } }
		const label = JSON.stringify({ text, nds });
		const exp = ref(text, nds);
		assert.deepEqual(A(b.find(text, nds)), exp, 'find ' + label);
		assert.deepEqual(A(b.find(text, nds, { all: true })).sort((p, q) => p - q), refAll(text, nds), 'all ' + label);
		const rt = [...text].reverse(), rn = nds.map((nd) => [...nd].reverse());
		assert.deepEqual(A(b.lfind(text, nds)), ref(rt, rn).map((s) => n - s - longest(rt, s, rn)), 'lfind ' + label);
		const pieces = [], bounds = A(b.splitn(text, nds));
		let pos = 0;
		for (const s of exp) { pieces.push(text.slice(pos, s)); pos = s + longest(text, s, nds); }
		pieces.push(text.slice(pos));
		assert.deepEqual(A(b.split(text, nds)), pieces, 'split ' + label);
		assert.equal(bounds.length, pieces.length * 2, 'splitn ' + label);
	}
});
