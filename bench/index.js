// Indicative microbenchmarks. `npm run bench`. Absolute numbers are machine-specific;
// what is portable is the SHAPE of the result.
//
// buf-im is NOT trying to out-run Buffer's C++ for a single-needle search or a memcmp on
// a Node Buffer — that is native code and it wins, as it should. buf-im wins where the
// native idiom is forced to do work you did not ask for: allocate every piece to read the
// first one, run one full scan per needle, encode to hex to count something, or copy a
// buffer to concatenate two views. And it does the same thing in a browser, where Buffer
// does not exist. These are the cases below, plus two honest "par" lines.
import b from '../src/buf-im.js';
import zlib from 'node:zlib';

let sink = 0; // defeats dead-code elimination

function opsPerSec(fn) {
	for (let i = 0; i < 200; i++) sink += fn() | 0; // warmup / JIT
	let n = 1;
	for (;;) {
		const t0 = process.hrtime.bigint();
		for (let i = 0; i < n; i++) sink += fn() | 0;
		const dt = Number(process.hrtime.bigint() - t0) / 1e9;
		if (dt > 0.25) return n / dt;
		n *= 2;
	}
}

const fmt = (x) => x >= 1e6 ? (x / 1e6).toFixed(1) + 'M' : x >= 1e3 ? (x / 1e3).toFixed(0) + 'k' : x.toFixed(0);
const pad = (x, w) => String(x).padStart(w);

function run(cases) {
	console.log(`buf-im bench — node ${process.version}\n`);
	console.log(`${'case'.padEnd(36)}${pad('buf-im', 9)}${pad('native', 9)}${pad('speedup', 10)}  the native way`);
	console.log('-'.repeat(100));
	for (const c of cases) {
		const a = opsPerSec(c.bufim);
		const n = opsPerSec(c.native);
		const r = a / n;
		console.log(`${c.name.padEnd(36)}${pad(fmt(a) + '/s', 9)}${pad(fmt(n) + '/s', 9)}${pad(r.toFixed(r >= 1 ? 1 : 2) + 'x', 10)}  ${c.note}`);
	}
	console.log('-'.repeat(100));
	console.log('higher speedup = buf-im faster. Results vary by machine and V8 version.');
}

// --- inputs ---
let seed = 7;
const rnd = (n) => { const out = new Uint8Array(n); let x = seed; for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out[i] = x >>> 24; } seed = x; return out; };
const enc = (s) => new TextEncoder().encode(s);
const line = 'GET /index.html HTTP/1.1\r\nHost: example.com\r\nAccept: */*\r\n';
const log = enc(line.repeat(2000));                    // ~110 KB of lines
const blob = rnd(64 * 1024);                            // 64 KB of noise
const blobBuf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
const twin = Uint8Array.from(blob);
// 400 needles: real header names + synthetic ones. Aho-Corasick scans ONCE, at a cost flat in
// the needle count; indexOf pays one full (native, very fast) scan per needle.
const needles = ['Host:', 'Accept:', 'Cookie:', 'Range:', 'GET ', 'POST ', 'HTTP/1.1', 'HTTP/2']
	.concat(Array.from({ length: 392 }, (_, i) => 'X-Hdr-' + i.toString(36) + ':'));
const needleBufs = needles.map((s) => Buffer.from(s));
const logBuf = Buffer.from(log.buffer, log.byteOffset, log.byteLength);
const pieces = Array.from({ length: 64 }, (_, i) => blob.subarray(i * 1024, (i + 1) * 1024));

run([
	{
		name: 'first line of a 110 KB log',
		note: 'lazy split   vs   split every line',
		bufim: () => { for (const p of b.split(log)) return p.length; return 0; },
		native: () => logBuf.toString('latin1').split('\n')[0].length,
	},
	{
		name: 'find any of 400 needles (1 pass)',
		note: 'Aho-Corasick   vs   400× Buffer.indexOf',
		bufim: () => { let k = 0; for (const _ of b.find(log, needles)) k++; return k; },
		native: () => {
			let k = 0;
			for (const nd of needleBufs) { let i = -1; while ((i = logBuf.indexOf(nd, i + 1)) >= 0) k++; }
			return k;
		},
	},
	{
		name: 'distinct byte values of 64 KB',
		note: 'bitmap   vs   new Set(bytes).size',
		bufim: () => b.ulen(blob),
		native: () => new Set(blob).size,
	},
	{
		name: 'entropy of 64 KB',
		note: 'histogram   vs   Map counts + reduce',
		bufim: () => b.ent(blob) | 0,
		native: () => {
			const m = new Map();
			for (const x of blob) m.set(x, (m.get(x) ?? 0) + 1);
			let h = 0;
			for (const c of m.values()) { const p = c / blob.length; h -= p * Math.log2(p); }
			return h | 0;
		},
	},
	{
		name: 'read a 48-bit big-endian int',
		note: 'uint(6)   vs   two DataView reads + math',
		bufim: () => b.uint(blob, 8, 6),
		native: () => { const dv = new DataView(blob.buffer, blob.byteOffset); return dv.getUint16(8) * 2 ** 32 + dv.getUint32(10); },
	},
	{
		name: 'trim 64 KB of noise',
		note: 'zero-copy view   vs   toString().trim()',
		bufim: () => b.trim(blob).length,
		native: () => blobBuf.toString('latin1').trim().length,
	},
	{
		name: 'concatenate 64 × 1 KB views',
		note: 'cat   vs   Buffer.concat (honest par)',
		bufim: () => b.cat(pieces).length,
		native: () => Buffer.concat(pieces).length,
	},
	{
		name: 'crc32 of 64 KB',
		note: 'table   vs   zlib.crc32 (native C, wins)',
		bufim: () => b.crc32(blob),
		native: () => zlib.crc32(blob),
	},
	{
		name: 'eq of two 64 KB buffers',
		note: 'byte loop   vs   Buffer.equals (native C, wins)',
		bufim: () => b.eq(blob, twin),
		native: () => blobBuf.equals(twin) ? 1 : 0,
	},
]);

if (sink === Number.MIN_SAFE_INTEGER) console.log(sink); // keep sink live
