//Core: the byte model (every source kind), the 0 / 1 / -1 convention, source adapters, the
//configuration factory, priming (synchronous validation), and the shape of the exports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import b, { bufim, _bufim } from '../src/buf-im.js';

const A = (it) => [...it];
const enc = (s) => new TextEncoder().encode(s);

//=== exports ===
test('exports: singleton, class, factory', () => {
	assert.ok(b instanceof bufim); //default is a ready instance
	assert.equal(typeof bufim, 'function');
	assert.equal(typeof _bufim, 'function');
	assert.equal(typeof bufim.use, 'function');
	const pub = Object.getOwnPropertyNames(bufim.prototype).filter((k) => k !== 'constructor' && !k.startsWith('_'));
	assert.equal(pub.length, 66); //the README's count
});

//=== the byte model (point 2): every source kind is a run of bytes ===
test('sources: Uint8Array, Buffer, any view, ArrayBuffer, Array<number>', () => {
	const u8 = new Uint8Array([1, 0, 2, 0]);
	assert.equal(b.sum(u8), 3);
	assert.equal(b.sum(Buffer.from(u8)), 3);
	assert.equal(b.sum(new Uint16Array(u8.buffer)), 3); //the bytes it sits on
	assert.equal(b.sum(new DataView(u8.buffer)), 3);
	assert.equal(b.sum(u8.buffer), 3);
	assert.equal(b.sum([1, 0, 2, 0]), 3);
	assert.equal(b.sum(new Int8Array([-1])), 255); //bytes, not element values
	assert.equal(b.sum(new Float32Array([1])), 0x3f + 0x80); //00 00 80 3f on a little-endian machine
});
test('a view is only its own window on the buffer', () => {
	const big = new Uint8Array([9, 9, 1, 2, 9]);
	const win = big.subarray(2, 4);
	assert.equal(b.eq(win, [1, 2]), -1);
	assert.equal(b.sum(new DataView(big.buffer, 2, 2)), 3);
});
test('an array is coerced exactly as new Uint8Array(array) would', () => {
	assert.equal(b.eq([256, -1, NaN, 1.5], new Uint8Array([256, -1, NaN, 1.5])), -1);
	assert.equal(b.sum([256, -1]), 255);
});
test('strings are not sources; a string needle is its utf-8 bytes', () => {
	assert.throws(() => b.sum('abc'), TypeError);
	assert.deepEqual(A(b.find(enc('héllo'), 'é')), [1]);
	assert.deepEqual(A(b.find(enc('héllo'), [0xc3, 0xa9])), [1]);
});
test('unsupported source — TypeError, at the call', () => {
	assert.throws(() => b.eq(1, 2), TypeError);
	assert.throws(() => b.ulen(null), TypeError);
	assert.throws(() => b.find({}, 1), TypeError);
	assert.throws(() => b.cat([1]), TypeError);
});

//=== the sign is the kind (point 3) ===
test('eq: 1 same bytes same kind, -1 same bytes different kinds, 0 different bytes', () => {
	const u8 = new Uint8Array([1, 2, 3]);
	assert.equal(b.eq(u8, new Uint8Array([1, 2, 3])), 1);
	assert.equal(b.eq(u8, Buffer.from([1, 2, 3])), -1); //Buffer is a subclass: another kind
	assert.equal(b.eq(u8, new DataView(u8.buffer)), -1);
	assert.equal(b.eq(u8, u8.buffer), -1);
	assert.equal(b.eq(u8, [1, 2, 3]), -1);
	assert.equal(b.eq([1, 2, 3], [1, 2, 3]), 1);
	assert.equal(b.eq(u8, [1, 2, 4]), 0);
	assert.equal(b.eq(u8, [1, 2]), 0);
	assert.equal(b.eq(new Uint16Array([1]), [1, 0]), -1); //its bytes, little-endian, another kind
	assert.ok(b.eq(u8, [1, 2, 3])); //-1 is truthy: if (b.eq(a, c)) reads as "equal"
});
test('ne is the polarity flip of eq: 0 exactly when eq is non-zero', () => {
	const u8 = new Uint8Array([1, 2, 3]);
	for (const other of [new Uint8Array([1, 2, 3]), [1, 2, 3], [1, 2, 4], new Uint8Array([9]), new DataView(u8.buffer)]) {
		assert.equal(b.ne(u8, other) === 0, b.eq(u8, other) !== 0);
	}
	assert.equal(b.ne(u8, new Uint8Array([1, 2, 4])), 1); //differ, same kind
	assert.equal(b.ne(u8, [1, 2, 4]), -1); //differ, different kinds
});
test('ge / le: prefix match with a length constraint, not an order', () => {
	const u8 = new Uint8Array([1, 2, 3]);
	assert.equal(b.ge(u8, new Uint8Array([1, 2])), 1);
	assert.equal(b.ge(u8, [1, 2]), -1);
	assert.equal(b.ge(u8, [2]), 0);
	assert.equal(b.ge(u8, [1, 2, 3, 4]), 0); //shorter than b — cannot start with it
	assert.equal(b.le(new Uint8Array([1]), u8), 1);
	assert.equal(b.le([1], u8), -1);
	assert.equal(b.le(u8, new Uint8Array([1])), 0);
	assert.equal(b.ge(u8, new Uint8Array([1, 2, 3])), 1); //equal counts as both
	assert.equal(b.le(u8, new Uint8Array([1, 2, 3])), 1);
	assert.equal(b.ge(u8, new Uint8Array(0)), 1); //everything starts with nothing
});
test('cmp is a comparator and ignores kind', () => {
	assert.equal(b.cmp([1, 2], new Uint8Array([1, 2])), 0);
	assert.equal(b.cmp([1, 2], [1, 3]), -1);
	assert.equal(b.cmp([1, 3], [1, 2]), 1);
	assert.equal(b.cmp([1, 2, 3], [1, 2]), 1); //longer wins on a common prefix
	assert.equal(b.cmp([], [0]), -1);
	assert.equal(b.cmp([0xff], [0x7f]), 1); //unsigned
	const list = [enc('b'), enc('ab'), enc('a'), enc('')].sort((x, y) => b.cmp(x, y)).map((x) => new TextDecoder().decode(x));
	assert.deepEqual(list, ['', 'a', 'ab', 'b']);
	//the oracle: Buffer.compare agrees on random inputs
	for (let t = 0; t < 200; t++) {
		const x = Buffer.from(Array.from({ length: t % 5 }, () => (t * 31) % 3)), y = Buffer.from(Array.from({ length: (t * 7) % 5 }, () => (t * 17) % 3));
		assert.equal(b.cmp(x, y), Buffer.compare(x, y));
	}
});

//=== custom sources (point 4) ===
test('registering a custom type via use()', () => {
	class Ring { constructor(data, start) { this.data = data; this.start = start; } }
	const ret = bufim.use(Ring, {
		size: (r) => r.data.length,
		at: (r, i) => r.data[(r.start + i) % r.data.length],
	});
	assert.equal(ret, Ring); //use returns the constructor
	const r = new Ring(new Uint8Array([3, 4, 1, 2]), 2);
	assert.equal(b.eq(r, [1, 2, 3, 4]), -1);
	assert.deepEqual(A(b.find(r, [3, 4])), [2]);
	assert.deepEqual(A(b.split(r, 2)).map((p) => [...p]), [[1], [3, 4]]); //no view: pieces are fresh Uint8Arrays
	assert.throws(() => b.xor(r, 1), TypeError); //no put: read-only
	assert.equal(b.overlap(r, r), 1); //identity only
	assert.equal(b.overlap(r, new Ring(r.data, 0)), 0);
});
test('a custom type with put and view is writable and zero-copy', () => {
	class Box { constructor(u8) { this.u8 = u8; } }
	bufim.use(Box, { size: (x) => x.u8.length, at: (x, i) => x.u8[i], put: (x, i, v) => { x.u8[i] = v; }, view: (x) => x.u8 });
	const box = new Box(new Uint8Array([1, 2, 3, 4]));
	assert.equal(b.xor(box, [0xff]), box); //the target comes back
	assert.deepEqual([...box.u8], [254, 253, 252, 251]);
	assert.equal(b.bytes(box), box.u8); //the view itself
	assert.equal(b.trim(box, 254).buffer, box.u8.buffer);
});
test('use() rejects a broken adapter', () => {
	assert.throws(() => bufim.use(42, {}), TypeError);
	assert.throws(() => bufim.use(class X {}, { size: 1 }), TypeError);
	assert.throws(() => bufim.use(class X {}, { size: () => 0, at: () => 0, put: 5 }), TypeError);
});

//=== priming: validation is SYNCHRONOUS, before the first next() (point 5) ===
test('priming: errors fly from the call, not during iteration', () => {
	assert.throws(() => b.find([1], []), TypeError); //empty needle
	assert.throws(() => b.find([1], ''), TypeError);
	assert.throws(() => b.find(5, 1), TypeError); //broken source
	assert.throws(() => b.find([1], 256), RangeError); //not a byte
	assert.throws(() => b.split([1], 1, { limit: 0 }), RangeError);
	assert.throws(() => b.chunk([1], 0), RangeError);
	assert.throws(() => b.cons([1], 0), RangeError); //max < 1
	assert.throws(() => b.ubyte([1], NaN), TypeError);
	assert.throws(() => b.dump([1], { width: 0 }), RangeError);
	assert.throws(() => b.hash([1], 0), RangeError);
	//and a valid call yields lazily: an iterator, not an array
	const it = b.find([1, 2, 1], 1);
	assert.equal(typeof it.next, 'function');
	assert.deepEqual(A(it), [0, 2]);
});

//=== saturation (point 7) ===
test('Infinity once a cap is reached — never a real count that equals the cap', () => {
	assert.equal(b.ulen([1, 2, 3], 3), Infinity);
	assert.equal(b.ulen([1, 2, 3], 4), 3);
	assert.equal(b.consc([0, 0, 0, 1], 3), Infinity);
	assert.equal(b.consc([0, 0, 0, 1], 4), 3);
	assert.equal(b.rconsc([1, 0, 0], 2), Infinity);
});

//=== the writers never leave a source half-written (point 9) ===
test('fail fast: a write that cannot complete throws before the first byte changes', () => {
	const u8 = new Uint8Array([7, 7, 7]);
	assert.throws(() => b.putuint(u8, 1, 3, 1), RangeError); //[1, 4) is outside
	assert.throws(() => b.putuint(u8, 0, 1, 256), RangeError);
	assert.throws(() => b.setbits(u8, 0, 4, 16), RangeError);
	assert.throws(() => b.putuvar(u8, 2, 300), RangeError); //needs 2 bytes, 1 left
	assert.throws(() => b.swap(u8, 2), RangeError);
	assert.deepEqual([...u8], [7, 7, 7]);
});

//=== the _bufim factory (point 11) ===
test('_bufim: no argument — the same singleton, for free', () => {
	assert.equal(_bufim(), b);
	assert.equal(_bufim({}), b);
});
test('_bufim: overrides replaces a method, super reaches the original, everywhere', () => {
	const seen = [];
	const traced = _bufim({ _equal(x, y) { seen.push(1); return super._equal(x, y); } });
	assert.equal(traced.eq([1], [1]), 1); //eq goes through the traced _equal
	assert.equal(traced.ne([1], [2]), 1);
	assert.equal(seen.length, 2);
	assert.ok(traced instanceof bufim);
	assert.equal(traced.sum([1, 2]), 3); //the non-overridden still works
	assert.ok(Object.isFrozen(traced));
});
test('_bufim: the same overrides object -> the same instance', () => {
	const ov = { sum() { return 999; } };
	assert.equal(_bufim(ov), _bufim(ov));
	assert.equal(_bufim(ov).sum([1]), 999);
	assert.equal(b.sum([1]), 1); //the singleton is untouched
});
test('_bufim: an unknown name / a non-function — TypeError', () => {
	assert.throws(() => _bufim({ bogus() {} }), TypeError);
	assert.throws(() => _bufim({ sum: 5 }), TypeError);
});

//=== inputs of readers are never touched; identity is kept where nothing changed ===
test('readers do not mutate; trim returns the source itself when nothing was trimmed', () => {
	const u8 = new Uint8Array([1, 2, 3]);
	b.find(u8, 2).next(); b.crc32(u8); b.ent(u8); A(b.split(u8, 2)); b.cmp(u8, u8);
	assert.deepEqual([...u8], [1, 2, 3]);
	assert.equal(b.trim(u8), u8);
	const dv = new DataView(u8.buffer);
	assert.equal(b.trim(dv), dv);
	const arr = [1, 2];
	assert.equal(b.trim(arr), arr);
});
