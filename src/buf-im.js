//=== LIBRARY-WIDE CONVENTIONS ===
//
//1. PHILOSOPHY. buf-im adds only what a Uint8Array lacks. subarray, set, fill(byte),
//   indexOf(byte), copyWithin, reverse, DataView's 8/16/32/64-bit reads, TextEncoder — all of
//   that is already there and nothing here duplicates it. What is here is what you keep
//   hand-writing (with bugs) or reaching for Node's Buffer to get: sub-array search, memcmp,
//   constant-time equality, bit fields at a bit offset, 3-, 6- and 16-byte integers, LEB128,
//   CRC-32, splitting without copying, byte histograms, a hex dump.
//
//2. BYTES ARE BYTES. A source is a run of bytes and nothing else: a Uint8Array (a Node Buffer
//   is one) as it is; any other ArrayBufferView (Int8Array, Uint16Array, Float32Array, DataView,
//   BigInt64Array, ...) as the bytes it sits on, [byteOffset, byteOffset + byteLength); an
//   ArrayBuffer or SharedArrayBuffer as all of its bytes; an Array<number> as byte VALUES,
//   coerced exactly as new Uint8Array(array) coerces them (& 0xff, NaN -> 0). No element types,
//   no endianness of the source's own elements: a Uint16Array([1]) is the two bytes 01 00 on a
//   little-endian machine, and the library says so instead of pretending otherwise. Comparing
//   typed arrays element by element, by value, is arr-im's job, not this one's.
//
//3. RETURN CODES of the predicates (eq / ne / ge / le / teq): the ANSWER is zero or non-zero,
//   the SIGN is the kind. 0 — no. 1 — yes, and both sources are of the same kind (the same
//   constructor). -1 — yes, but the kinds differ: the same bytes seen through a Uint8Array and
//   a DataView, a Buffer and a plain Uint8Array, a buffer and an array. -1 is truthy, so
//   if (b.eq(x, y)) reads as expected, while "same bytes" and "same bytes AND same kind" stay
//   distinguishable without a second call. cmp is the exception: it is a comparator
//   (-1 / 0 / 1 by content, like memcmp) and ignores kind.
//
//4. PLUGGABLE DATA SOURCE. The core never touches a source directly — only through an adapter
//   resolved ONCE per call: size(src), at(src, i) -> byte, put(src, i, byte) for the writers,
//   view(src) -> a Uint8Array over the same memory, or null for a source with no memory to
//   share. Register your own type with bufim.use(ctor, adapter) and the whole method family
//   works with it. Non-Uint8Array views and ArrayBuffers are normalized to a Uint8Array overlay
//   at the public boundary (one small wrapper object, never a copy of the bytes), so the hot
//   loops see two adapters at most and stay monomorphic enough for V8 to inline.
//
//5. ERRORS AND PRIMING. TypeError — wrong type. RangeError — an offset, width or count out of
//   range, or no room to write. A generator's body does not run until the first next(), so
//   validation inside it would fire later, in the consumer's stack. Every public "generator"
//   here is an ordinary method that validates, crosses one dummy `yield` barrier and returns the
//   generator already positioned at the first real value: bad input throws WHEN YOU CALL, like
//   an ordinary function. Cost: one idle yield per call, zero per element.
//
//6. INTERNAL GENERATORS YIELD ONE NUMBER. A boundary, an index, a length, a byte — never a pair,
//   never an object. Public methods with the n suffix (splitn, chunkn) expose those raw
//   boundaries; their twins (split, chunk) turn them into zero-copy subarray views.
//
//7. SATURATION. Counters with a cap (ulen, consc, rconsc) return Infinity once the cap is
//   reached: an honest "at least this many", never confused with a real count that happens to
//   equal the cap. max < 1 throws: such a call is a bug at the call site.
//
//8. BIT NUMBERING is MSB-first: bit 0 is the most significant bit of byte 0, as in every network
//   protocol, bitstream format and RFC diagram. { lsb: true } switches to LSB-first for the
//   formats that fill bytes from the low end (DEFLATE, some codecs). Multi-byte integers are
//   big-endian by default (network order); { le: true } reads and writes little-endian. LEB128
//   is little-endian by definition and takes no option.
//
//9. THE ONLY WRITERS are the in-place family (xor, and, or, not, fill, swap) and the setters
//   (setbit, setbits, putuint, putint, putuvar, putsvar). They write into the caller's own
//   memory, allocate nothing, return the target (the setters of variable width return the end
//   offset), and check everything BEFORE the first write, so a source is never left
//   half-written. Everything else reads.
//
//10. ALLOCATION. The engine allocates at the boundary only: the Uint8Array of cat and of
//   bytes(array), the Uint32Array(256) of freq (entropy needs all the counts at once), the
//   automaton of a needle set (built once, cached), the lines of dump. A question — "equal?",
//   "how many distinct bytes?", "does it start with the magic?" — allocates nothing.
//
//11. THE CLASS IS A VTABLE. Every internal call goes through this._helper(...), never through a
//   direct function reference, so a method replaced in a configured instance (_bufim(overrides))
//   is replaced everywhere it is used. The flip side: configurations must be few and long-lived.
//   Create them at module load and reuse them; past ~4 distinct classes the internal call sites
//   go megamorphic and the inlining that makes the loops cheap is gone.

//=========================================================================
//=== SOURCE ADAPTERS (point 4)
//=========================================================================

const U8 = Object.freeze({ size: (b) => b.length, at: (b, i) => b[i], put: (b, i, v) => { b[i] = v; }, view: (b) => b });
//an array is a run of byte VALUES: & 0xff is exactly what new Uint8Array(array) does
const ARR = Object.freeze({ size: (a) => a.length, at: (a, i) => a[i] & 0xff, put: (a, i, v) => { a[i] = v; }, view: () => null });

const REG = new Map(); //Map<constructor, adapter> — user sources
const ACS = new Map(); //cache of Aho-Corasick automata, see _ac
const AC_MAX = 16;
const DENSE_MAX = 4096; //nodes; a dense automaton costs 512 B per node (Uint16 rows), at most 2 MB each
const U8ENC = new TextEncoder(); //string needles, separators and fill patterns are their utf-8 bytes
const SAB = typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer : null;

//popcount of every byte value. 256 bytes, built once: popcnt and ham index it per byte.
const POP8 = new Uint8Array(256);
for (let i = 1; i < 256; i++) POP8[i] = POP8[i >> 1] + (i & 1);

//the default trim set: ASCII whitespace, the same six bytes String.prototype.trim would strip
//from ASCII text. A 256-bit bitmap in eight int32 words; a custom set builds the same shape.
const WS = new Int32Array(8);
for (const b of [9, 10, 11, 12, 13, 32]) WS[b >> 5] |= 1 << (b & 31);

let CRC_T = null; //CRC-32 table, materialized on the first crc32() call

//file signatures for magic(): [name, offset, bytes]. Longer and more specific first where two
//share a prefix. RIFF containers and the ISO base media 'ftyp' box are dispatched in code.
const MAGIC = [
	['png', 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
	['jpeg', 0, [0xff, 0xd8, 0xff]],
	['gif', 0, [0x47, 0x49, 0x46, 0x38]],
	['bmp', 0, [0x42, 0x4d]],
	['tiff', 0, [0x49, 0x49, 0x2a, 0x00]],
	['tiff', 0, [0x4d, 0x4d, 0x00, 0x2a]],
	['ico', 0, [0x00, 0x00, 0x01, 0x00]],
	['cur', 0, [0x00, 0x00, 0x02, 0x00]],
	['psd', 0, [0x38, 0x42, 0x50, 0x53]],
	['jxl', 0, [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]],
	['jxl', 0, [0xff, 0x0a]],
	['pdf', 0, [0x25, 0x50, 0x44, 0x46]],
	['zip', 0, [0x50, 0x4b, 0x03, 0x04]],
	['zip', 0, [0x50, 0x4b, 0x05, 0x06]],
	['zip', 0, [0x50, 0x4b, 0x07, 0x08]],
	['gzip', 0, [0x1f, 0x8b]],
	['bzip2', 0, [0x42, 0x5a, 0x68]],
	['xz', 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]],
	['zstd', 0, [0x28, 0xb5, 0x2f, 0xfd]],
	['lz4', 0, [0x04, 0x22, 0x4d, 0x18]],
	['7z', 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
	['rar', 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]],
	['ar', 0, [0x21, 0x3c, 0x61, 0x72, 0x63, 0x68, 0x3e]],
	['tar', 257, [0x75, 0x73, 0x74, 0x61, 0x72]],
	['iso', 32769, [0x43, 0x44, 0x30, 0x30, 0x31]],
	['elf', 0, [0x7f, 0x45, 0x4c, 0x46]],
	['exe', 0, [0x4d, 0x5a]],
	['macho', 0, [0xfe, 0xed, 0xfa, 0xce]],
	['macho', 0, [0xfe, 0xed, 0xfa, 0xcf]],
	['macho', 0, [0xce, 0xfa, 0xed, 0xfe]],
	['macho', 0, [0xcf, 0xfa, 0xed, 0xfe]],
	['wasm', 0, [0x00, 0x61, 0x73, 0x6d]],
	['sqlite', 0, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00]],
	['mp3', 0, [0x49, 0x44, 0x33]],
	['mp3', 0, [0xff, 0xfb]],
	['mp3', 0, [0xff, 0xf3]],
	['mp3', 0, [0xff, 0xf2]],
	['flac', 0, [0x66, 0x4c, 0x61, 0x43]],
	['ogg', 0, [0x4f, 0x67, 0x67, 0x53]],
	['matroska', 0, [0x1a, 0x45, 0xdf, 0xa3]],
	['flv', 0, [0x46, 0x4c, 0x56, 0x01]],
	['woff', 0, [0x77, 0x4f, 0x46, 0x46]],
	['woff2', 0, [0x77, 0x4f, 0x46, 0x32]],
	['ttf', 0, [0x00, 0x01, 0x00, 0x00]],
	['otf', 0, [0x4f, 0x54, 0x54, 0x4f]],
	['rtf', 0, [0x7b, 0x5c, 0x72, 0x74, 0x66]],
	['xml', 0, [0x3c, 0x3f, 0x78, 0x6d, 0x6c]],
	['pcap', 0, [0xd4, 0xc3, 0xb2, 0xa1]],
	['pcap', 0, [0xa1, 0xb2, 0xc3, 0xd4]],
	['pcapng', 0, [0x0a, 0x0d, 0x0d, 0x0a]],
];

class bufim {

	//=========================================================================
	//=== 0. INFRASTRUCTURE. All the real code lives here.
	//=== The public methods below are compositions. Every call goes through this (point 11).
	//=========================================================================

	//--- 0.1 data source ---

	//the kind of a source for the sign of the predicates (point 3): its constructor, taken from
	//the argument as given, BEFORE normalization — a DataView stays a DataView here.
	_kind(src) { return src == null ? src : src.constructor; }

	//normalization (point 4): a non-Uint8Array view or an ArrayBuffer becomes a Uint8Array over the
	//same memory. A Uint8Array, an array and a registered type pass through untouched. Anything
	//else passes through too — _adapter is the one that says no.
	_norm(src) {
		if (src instanceof Uint8Array || Array.isArray(src)) return src;
		if (ArrayBuffer.isView(src)) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
		if (src instanceof ArrayBuffer || (SAB !== null && src instanceof SAB)) return new Uint8Array(src);
		return src;
	}

	//registry of source adapters. Resolved once per public call (after _norm), the result stored
	//in a local variable and passed onward as the adp parameter.
	_adapter(src) {
		if (src instanceof Uint8Array) return U8;
		if (Array.isArray(src)) return ARR;
		if (src != null) {
			const a = REG.get(src.constructor);
			if (a) return a;
		}
		throw new TypeError(`buf-im: unsupported source ${src === null ? 'null' : typeof src}. A source is an ArrayBufferView, an ArrayBuffer or an Array of bytes; register another type via bufim.use(ctor, adapter)`);
	}

	//an adapter that can write (point 9). put is optional in a registered adapter; a read-only
	//source in a writer is a TypeError, not a silent no-op.
	_writable(src, adp) {
		if (typeof adp.put !== 'function') throw new TypeError(`buf-im: ${src.constructor?.name ?? 'source'} is read-only (its adapter has no put)`);
		return adp;
	}

	//registering your own type. Static, not an instance method: the registry is process-wide,
	//otherwise two instances would see different type sets and point 4 would stop working.
	static use(ctor, adapter) {
		if (typeof ctor !== 'function') throw new TypeError('buf-im: use(ctor, adapter) — ctor must be a constructor');
		if (!adapter || typeof adapter.size !== 'function' || typeof adapter.at !== 'function') {
			throw new TypeError('buf-im: an adapter must have size(src) and at(src, i)');
		}
		if (adapter.put != null && typeof adapter.put !== 'function') throw new TypeError('buf-im: adapter.put must be a function');
		if (adapter.view != null && typeof adapter.view !== 'function') throw new TypeError('buf-im: adapter.view must be a function');
		REG.set(ctor, Object.freeze({
			size: adapter.size, at: adapter.at,
			put: adapter.put ?? null,
			view: adapter.view ?? (() => null),
		}));
		return ctor;
	}

	//--- 0.2 pieces and needles ---

	//[a, b) of a source as its own kind of piece: a zero-copy subarray for anything with memory,
	//a slice for an array (there is no memory to share), a fresh Uint8Array for a registered type
	//without a view. The one place that decides what a "piece" is: split, chunk and trim agree.
	_piece(src, adp, a, b) {
		const v = adp.view(src);
		if (v !== null) return v.subarray(a, b);
		if (Array.isArray(src)) return src.slice(a, b);
		const out = new Uint8Array(b - a);
		for (let i = a; i < b; i++) out[i - a] = adp.at(src, i);
		return out;
	}

	//one needle as an Int32Array of bytes: a byte value, a string (its utf-8 bytes), or any source.
	//Empty needles are rejected: they would match everywhere and hang the automaton.
	_needle(t) {
		if (typeof t === 'number') {
			if (!Number.isInteger(t) || t < 0 || t > 255) throw new RangeError(`buf-im: a byte needle must be an integer 0..255, got ${t}`);
			return Int32Array.of(t);
		}
		if (typeof t === 'string') {
			if (t.length === 0) throw new TypeError('buf-im: an empty needle');
			return Int32Array.from(U8ENC.encode(t));
		}
		const src = this._norm(t), adp = this._adapter(src), n = adp.size(src);
		if (n === 0) throw new TypeError('buf-im: an empty needle');
		const a = new Int32Array(n);
		for (let i = 0; i < n; i++) a[i] = adp.at(src, i);
		return a;
	}

	//is `t` ONE source / needle, or a collection of them? A number, a string, anything with memory
	//and a registered type are one. An Array is one when it holds numbers (byte values) and a
	//collection when it holds anything else. Any other iterable is a collection.
	_isOne(t) {
		if (typeof t === 'number' || typeof t === 'string') return true;
		if (Array.isArray(t)) return t.length === 0 || typeof t[0] === 'number';
		if (ArrayBuffer.isView(t) || t instanceof ArrayBuffer || (SAB !== null && t instanceof SAB)) return true;
		if (t != null && REG.has(t.constructor)) return true;
		return false;
	}

	//normalize a needle set to an array of Int32Array (for _ac). The cache key of the automaton is
	//built from these numbers, so it is injective by construction.
	_needles(target) {
		const list = [];
		if (this._isOne(target)) list.push(this._needle(target));
		else if (target != null && typeof target[Symbol.iterator] === 'function') for (const t of target) list.push(this._needle(t));
		else throw new TypeError('buf-im: a needle must be a byte, a string, a source, or an iterable of them');
		if (list.length === 0) throw new TypeError('buf-im: empty needle set');
		return list;
	}

	//a set of byte values as a 256-bit bitmap: a byte, a string (its utf-8 bytes) or a source.
	//trim, ltrim and rtrim test membership with one shift and one AND per byte.
	_set(chars) {
		if (chars == null) return WS;
		const map = new Int32Array(8);
		for (const b of this._needle(chars)) map[b >> 5] |= 1 << (b & 31);
		return map;
	}

	//--- 0.3 Aho-Corasick (the core of find, lfind, split, splitn) ---

	//one pass over the input, searching all needles of the set at once. Built once per set and
	//CACHED by it. Storage — flat Int32Array: transitions sorted by byte and found by binary
	//search, no 256-slot row per node. For a single needle it degenerates into KMP.
	_ac(needles) {
		let key = '';
		for (const n of needles) key += n.join(',') + ';';
		const hit = ACS.get(key);
		if (hit) { ACS.delete(key); ACS.set(key, hit); return hit; } //LRU: refresh
		const kids = [new Map()];
		const len = [0];
		let maxLen = 0;
		for (const n of needles) {
			let node = 0;
			for (let i = 0; i < n.length; i++) {
				const ch = n[i];
				let nxt = kids[node].get(ch);
				if (nxt === undefined) {
					nxt = kids.length;
					kids.push(new Map());
					len.push(0);
					kids[node].set(ch, nxt);
				}
				node = nxt;
			}
			if (n.length > len[node]) len[node] = n.length;
			if (n.length > maxLen) maxLen = n.length;
		}
		const n = kids.length;
		const fail = new Int32Array(n);
		const out = new Int32Array(n); //length of the needle ending here; 0 — none
		const outNext = new Int32Array(n).fill(-1); //chain of shorter matches
		for (let i = 0; i < n; i++) out[i] = len[i];
		const queue = new Int32Array(n);
		let qh = 0, qt = 0;
		for (const [, v] of kids[0]) { fail[v] = 0; queue[qt++] = v; }
		while (qh < qt) {
			const u = queue[qh++];
			outNext[u] = out[fail[u]] ? fail[u] : outNext[fail[u]];
			for (const [ch, v] of kids[u]) {
				let f = fail[u];
				for (;;) {
					const t = kids[f].get(ch);
					if (t !== undefined) { fail[v] = t; break; }
					if (f === 0) { fail[v] = 0; break; }
					f = fail[f];
				}
				queue[qt++] = v;
			}
		}
		let total = 0;
		for (let i = 0; i < n; i++) total += kids[i].size;
		const start = new Int32Array(n + 1);
		const chars = new Int32Array(total);
		const nodes = new Int32Array(total);
		let k = 0;
		for (let i = 0; i < n; i++) {
			start[i] = k;
			const pairs = [...kids[i].entries()].sort((a, b) => a[0] - b[0]);
			for (const [ch, v] of pairs) { chars[k] = ch; nodes[k] = v; k++; }
		}
		start[n] = k;
		//--- a dense DFA for all but huge automata: delta[node * 256 + byte], fail links resolved
		//at build time, so a step is ONE array read. Uint16 rows (node ids stay below 65536 by the
		//DENSE_MAX bound), 512 B per node; past DENSE_MAX nodes the sparse transitions stay and a
		//step is a binary search plus fail links — the same answers, more slowly.
		let delta = null;
		if (n <= DENSE_MAX) {
			delta = new Uint16Array(n * 256);
			for (const [ch, v] of kids[0]) delta[ch] = v;
			for (let q = 0; q < qt; q++) { //BFS order: fail[u] is always shallower, so its row is complete
				const u = queue[q], row = u * 256, frow = fail[u] * 256;
				for (let ch = 0; ch < 256; ch++) { const v = kids[u].get(ch); delta[row + ch] = v !== undefined ? v : delta[frow + ch]; }
			}
		}
		const ac = Object.freeze({ start, chars, nodes, fail, out, outNext, maxLen, delta });
		if (ACS.size >= AC_MAX) ACS.delete(ACS.keys().next().value);
		ACS.set(key, ac);
		return ac;
	}

	//one automaton step: from `node` on byte ch. The dense table when there is one; otherwise down
	//the fail links until a transition or the root.
	_step(ac, node, ch) {
		if (ac.delta !== null) return ac.delta[node * 256 + ch];
		for (;;) {
			let lo = ac.start[node], hi = ac.start[node + 1] - 1;
			while (lo <= hi) {
				const mid = (lo + hi) >> 1, c = ac.chars[mid];
				if (ch < c) hi = mid - 1;
				else if (ch > c) lo = mid + 1;
				else return ac.nodes[mid];
			}
			if (node === 0) return 0;
			node = ac.fail[node];
		}
	}

	//non-overlapping matches as a flat stream of boundaries (point 6): start0, end0, start1, end1, ...
	//LEFTMOST-LONGEST, properly: a match is emitted only once no other match can start at or
	//before its start — a competitor starting at s' <= start ends by s' + maxLen, so after index
	//start + maxLen - 1 the candidate is settled. Scanning then RESTARTS at the candidate's end
	//with a fresh automaton state, re-reading at most maxLen - 1 bytes, so nothing that begins
	//after the match is lost. With a single needle the candidate settles the moment it completes
	//and nothing is re-read. Coordinates are those of the traversal: for rev the source is read
	//from the end and [start, end) counts from the end. The core of find, lfind, split, splitn.
	//THE HOT LOOPS ARE PLAIN METHODS, NOT GENERATORS. V8 optimizes a generator's body far less
	//aggressively than an ordinary function, and a per-byte loop inside one ran six times slower
	//than the same loop outside. So the generators below only hand out results: each calls a
	//scanner that runs the tight loop from st.i, returns the next result and leaves the resume
	//point in `st` (one small object per call, nothing per byte).
	*_matches(src, adp, ac, rev) {
		const st = { i: 0, ce: 0 };
		for (;;) {
			const s = this._nextMatch(src, adp, ac, rev, st);
			if (s < 0) return;
			yield s; yield st.ce;
		}
	}
	//the next settled match from st.i, as its start (st.ce = its end), or -1. Every scan starts
	//with a fresh automaton state at st.i, which is where the previous match ended: that IS the
	//restart, and it also makes matches that reach back before st.i impossible.
	_nextMatch(src, adp, ac, rev, st) {
		const size = adp.size(src), maxLen = ac.maxLen, gap = st.i;
		let node = 0, cand = false, cs = 0, ce = 0;
		for (let i = gap; i < size; i++) {
			node = this._step(ac, node, adp.at(src, rev ? size - 1 - i : i));
			let best = 0; //the longest match ending here that does not reach before the restart point
			for (let o = ac.out[node] ? node : ac.outNext[node]; o >= 0; o = ac.outNext[o]) {
				const L = ac.out[o];
				if (L > best && i + 1 - L >= gap) best = L;
			}
			if (best) {
				const s = i + 1 - best;
				if (!cand || s < cs || (s === cs && i + 1 > ce)) { cand = true; cs = s; ce = i + 1; }
			}
			if (cand && i >= cs + maxLen - 1) break; //settled: nothing can start at or before cs any more
		}
		//the end of the input settles a pending candidate too
		if (!cand) { st.i = size; return -1; }
		st.i = ce; st.ce = ce;
		return cs;
	}

	//line breaks as the same flat stream of boundaries: CR LF, LF or CR, each ONE boundary.
	*_breaks(src, adp) {
		const st = { i: 0, ce: 0 };
		for (;;) {
			const s = this._nextBreak(src, adp, st);
			if (s < 0) return;
			yield s; yield st.ce;
		}
	}
	_nextBreak(src, adp, st) {
		const size = adp.size(src);
		for (let i = st.i; i < size; i++) {
			const u = adp.at(src, i);
			if (u === 13) { st.ce = st.i = (i + 1 < size && adp.at(src, i + 1) === 10) ? i + 2 : i + 1; return i; }
			if (u === 10) { st.ce = st.i = i + 1; return i; }
		}
		st.i = size;
		return -1;
	}
	//every match including nested and overlapping ones, in order of completion: the next
	//position (from st.i) whose automaton state completes at least one needle. The generator
	//walks that state's chain of completed needles itself.
	_nextHit(src, adp, ac, rev, st) {
		const size = adp.size(src);
		let node = st.node;
		for (let i = st.i; i < size; i++) {
			node = this._step(ac, node, adp.at(src, rev ? size - 1 - i : i));
			if (ac.out[node] || ac.outNext[node] >= 0) { st.i = i + 1; st.node = node; return i; }
		}
		st.i = size; st.node = node;
		return -1;
	}

	//--- 0.4 transducers and terminals ---

	//count limit. A separate link so max does not get smeared across every method.
	*_take(nums, max) {
		if (max === Infinity) { yield* nums; return; }
		let i = 0;
		for (const n of nums) {
			yield n;
			if (++i >= max) return;
		}
	}

	//priming (point 5): cross the barrier so that validation inside the generator fires
	//synchronously, in the caller's stack.
	_prime(g) {
		g.next();
		return g;
	}

	//max validation, identical across the counters and iterators.
	_max(max) {
		if (typeof max !== 'number' || Number.isNaN(max)) throw new TypeError('buf-im: max must be a number');
		if (max < 1) throw new RangeError(`buf-im: max must be >= 1, got ${max}`);
		return max;
	}

	//a non-negative integer argument (offsets, widths, counts).
	_uint(v, what) {
		if (typeof v !== 'number' || !Number.isInteger(v)) throw new TypeError(`buf-im: ${what} must be an integer, got ${v}`);
		if (v < 0) throw new RangeError(`buf-im: ${what} must be >= 0, got ${v}`);
		return v;
	}

	//[off, off + n) must lie inside the source
	_span(adp, src, off, n) {
		this._uint(off, 'offset');
		const size = adp.size(src);
		if (off + n > size) throw new RangeError(`buf-im: [${off}, ${off + n}) is outside a source of ${size} bytes`);
	}

	//the byte histogram: the one deliberate allocation of the counters (point 10)
	_hist(src, adp) {
		const h = new Uint32Array(256);
		const size = adp.size(src);
		for (let i = 0; i < size; i++) h[adp.at(src, i)]++;
		return h;
	}

	//does the source carry exactly these bytes at `off`? Used by bom and magic; allocates nothing.
	_has(src, adp, off, bytes) {
		if (off + bytes.length > adp.size(src)) return false;
		for (let i = 0; i < bytes.length; i++) if (adp.at(src, off + i) !== bytes[i]) return false;
		return true;
	}


	//=========================================================================
	//=== 1. PREDICATES. 0 / 1 / -1 (point 3). Kinds are compared as given, bytes after normalization.
	//=========================================================================

	//the same bytes, whatever the kinds
	_equal(a, b) {
		a = this._norm(a); b = this._norm(b);
		const A = this._adapter(a), B = this._adapter(b);
		const n = A.size(a);
		if (n !== B.size(b)) return false;
		for (let i = 0; i < n; i++) if (A.at(a, i) !== B.at(b, i)) return false;
		return true;
	}
	//does `a` start with `b`?
	_starts(a, b) {
		a = this._norm(a); b = this._norm(b);
		const A = this._adapter(a), B = this._adapter(b);
		const n = B.size(b);
		if (n > A.size(a)) return false;
		for (let i = 0; i < n; i++) if (A.at(a, i) !== B.at(b, i)) return false;
		return true;
	}

	//equal bytes: 0 no; 1 yes, same kind; -1 yes, different kinds
	eq(a, b) { const k = this._kind(a) === this._kind(b); return this._equal(a, b) ? (k ? 1 : -1) : 0; }
	//different bytes: 0 no (the bytes are equal); 1 yes, same kind; -1 yes, different kinds.
	//The polarity flip of eq: ne(a, b) === 0 exactly when eq(a, b) !== 0.
	ne(a, b) { const k = this._kind(a) === this._kind(b); return this._equal(a, b) ? 0 : (k ? 1 : -1); }
	//a starts with b (a is at least as long): 0 no; 1 yes, same kind; -1 yes, different kinds.
	//Not a lexicographic order — that is cmp. This is "prefix match + length constraint" in one call.
	ge(a, b) { const k = this._kind(a) === this._kind(b); return this._starts(a, b) ? (k ? 1 : -1) : 0; }
	//a is a prefix of b (a is at most as long)
	le(a, b) { const k = this._kind(a) === this._kind(b); return this._starts(b, a) ? (k ? 1 : -1) : 0; }

	//memcmp: -1 / 0 / 1 by unsigned bytes, then by length. A comparator for sort; kind is ignored.
	cmp(a, b) {
		a = this._norm(a); b = this._norm(b);
		const A = this._adapter(a), B = this._adapter(b);
		const la = A.size(a), lb = B.size(b), n = la < lb ? la : lb;
		for (let i = 0; i < n; i++) {
			const x = A.at(a, i), y = B.at(b, i);
			if (x !== y) return x < y ? -1 : 1;
		}
		return la === lb ? 0 : la < lb ? -1 : 1;
	}

	//constant-time equality for secrets (MACs, tokens): every byte of both sources is read and
	//folded into one accumulator whatever the data, so the time does not depend on WHERE they
	//differ. The lengths and the kinds are not secrets: a length mismatch returns 0 at once, as
	//crypto.timingSafeEqual would throw. Same 0 / 1 / -1 as eq.
	teq(a, b) {
		const k = this._kind(a) === this._kind(b);
		a = this._norm(a); b = this._norm(b);
		const A = this._adapter(a), B = this._adapter(b);
		const n = A.size(a);
		if (n !== B.size(b)) return 0;
		let d = 0;
		for (let i = 0; i < n; i++) d |= A.at(a, i) ^ B.at(b, i);
		return d === 0 ? (k ? 1 : -1) : 0;
	}


	//=========================================================================
	//=== 2. SEARCH AND COMPARE
	//=========================================================================

	//all occurrences lazily, byte offsets. target — a byte, a string (utf-8), a source, or an
	//iterable of them: many needles are searched in ONE pass. Non-overlapping and leftmost-longest
	//by default (see _matches): with needles 'ab' and 'abc', 'abcd' yields one match, the longer;
	//opts.all — every match including nested and overlapping ones, in order of completion.
	//lfind — right to left (the needles are reversed, the source is read backwards; nothing is
	//materialized), rightmost-longest.
	find(buf, target, opts) { return this._prime(this._gfind(buf, target, false, opts?.all === true)); }
	lfind(buf, target, opts) { return this._prime(this._gfind(buf, target, true, opts?.all === true)); }
	*_gfind(buf, target, rev, all) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		let needles = this._needles(target);
		if (rev) needles = needles.map((a) => Int32Array.from(a).reverse());
		const ac = this._ac(needles);
		yield; //barrier (point 5)
		const size = adp.size(buf);
		if (all) {
			//every match, in order of completion, including nested and overlapping ones
			const st = { i: 0, node: 0 };
			for (;;) {
				const k = this._nextHit(buf, adp, ac, rev, st);
				if (k < 0) return;
				for (let o = ac.out[st.node] ? st.node : ac.outNext[st.node]; o >= 0; o = ac.outNext[o]) {
					const L = ac.out[o];
					yield rev ? size - 1 - k : k + 1 - L;
				}
			}
		}
		//non-overlapping, leftmost-longest (rightmost-longest for rev): the forward start of each
		const it = this._matches(buf, adp, ac, rev);
		for (let s = it.next(); !s.done; s = it.next()) {
			const e = it.next().value;
			yield rev ? size - e : s.value;
		}
	}

	//length of the common prefix / suffix in bytes. b — one source or an iterable of sources: the
	//answer is what ALL of them share, and reading stops at the first divergence.
	com(a, b) { return this._com(a, b, false); }
	comb(a, b) { return this._com(a, b, true); }
	_com(a, b, back) {
		a = this._norm(a);
		const A = this._adapter(a);
		const la = A.size(a);
		let best = la;
		const one = (x) => {
			x = this._norm(x);
			const X = this._adapter(x);
			const lx = X.size(x), n = lx < best ? lx : best;
			let i = 0;
			if (back) while (i < n && A.at(a, la - 1 - i) === X.at(x, lx - 1 - i)) i++;
			else while (i < n && A.at(a, i) === X.at(x, i)) i++;
			if (i < best) best = i;
		};
		if (this._isOne(b)) one(b);
		else if (b != null && typeof b[Symbol.iterator] === 'function') { for (const x of b) { one(x); if (best === 0) break; } }
		else throw new TypeError('buf-im: b must be a source or an iterable of sources');
		return best;
	}

	//Hamming distance in BITS between two sources of equal length: popcount of the xor.
	//Perceptual hashes, error-correcting codes, fuzzy fingerprints.
	ham(a, b) {
		a = this._norm(a); b = this._norm(b);
		const A = this._adapter(a), B = this._adapter(b);
		const n = A.size(a);
		if (n !== B.size(b)) throw new RangeError(`buf-im: ham needs equal lengths, got ${n} and ${B.size(b)}`);
		let d = 0;
		for (let i = 0; i < n; i++) d += POP8[A.at(a, i) ^ B.at(b, i)];
		return d;
	}


	//=========================================================================
	//=== 3. COUNTERS. Nothing is materialized (freq is the deliberate exception).
	//=========================================================================

	//distinct byte values; Infinity once max is reached (point 7). A 256-bit bitmap, no Set.
	ulen(buf, max = Infinity) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		max = this._max(max);
		const seen = new Int32Array(8);
		const size = adp.size(buf);
		let n = 0;
		for (let i = 0; i < size; i++) {
			const b = adp.at(buf, i), w = b >> 5, m = 1 << (b & 31);
			if (seen[w] & m) continue;
			seen[w] |= m;
			if (++n >= max) return Infinity;
		}
		return n;
	}
	//set bits in the whole run
	popcnt(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const size = adp.size(buf);
		let n = 0;
		for (let i = 0; i < size; i++) n += POP8[adp.at(buf, i)];
		return n;
	}
	//leading zero BITS, from the MSB of byte 0; a run of zeros gives its full bit length
	clz(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const size = adp.size(buf);
		for (let i = 0; i < size; i++) {
			const b = adp.at(buf, i);
			if (b !== 0) return i * 8 + Math.clz32(b) - 24;
		}
		return size * 8;
	}
	//trailing zero bits, from the LSB of the last byte
	ctz(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const size = adp.size(buf);
		for (let i = size - 1; i >= 0; i--) {
			const b = adp.at(buf, i);
			if (b !== 0) return (size - 1 - i) * 8 + 31 - Math.clz32(b & -b);
		}
		return size * 8;
	}
	//Shannon entropy per byte: 0 for a constant run, 8 for uniform bytes (base 2). Compressed
	//and encrypted data sit near 8, text near 4-5. Empty input is 0.
	ent(buf, base = 2) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		if (typeof base !== 'number' || !(base > 1)) throw new RangeError(`buf-im: base must be a number > 1, got ${base}`);
		const size = adp.size(buf);
		if (size === 0) return 0;
		const h = this._hist(buf, adp);
		//H = log(n) - sum(c * log(c)) / n, in the requested base directly: log2 and log10 are exact
		//where a ratio of natural logs is not, so 256 distinct bytes give exactly 8.
		const lg = base === 2 ? Math.log2 : base === 10 ? Math.log10 : (x) => Math.log(x) / Math.log(base);
		let S = 0;
		for (let b = 0; b < 256; b++) { const c = h[b]; if (c > 1) S += c * lg(c); }
		const H = lg(size) - S / size;
		return H < 0 ? 0 : H;
	}
	//the histogram itself: Uint32Array(256), count of each byte value. One allocation, on purpose.
	freq(buf) { buf = this._norm(buf); return this._hist(buf, this._adapter(buf)); }
	//arithmetic sum of the bytes (exact well past any realistic length)
	sum(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const size = adp.size(buf);
		let s = 0;
		for (let i = 0; i < size; i++) s += adp.at(buf, i);
		return s;
	}
	//xor of all bytes: the one-byte checksum of NMEA, SPI and serial protocols
	xsum(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const size = adp.size(buf);
		let x = 0;
		for (let i = 0; i < size; i++) x ^= adp.at(buf, i);
		return x;
	}


	//=========================================================================
	//=== 4. RUNS — consecutive identical bytes. 00 00 00 ff ff is two runs: 00×3, ff×2.
	//=========================================================================

	//length of the first / last run; Infinity once max is reached (point 7)
	consc(buf, max = Infinity) { return this._consc(buf, max, false); }
	rconsc(buf, max = Infinity) { return this._consc(buf, max, true); }
	_consc(buf, max, rev) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		max = this._max(max);
		const size = adp.size(buf);
		if (size === 0) return 0;
		const first = adp.at(buf, rev ? size - 1 : 0);
		let n = 0;
		for (let i = 0; i < size; i++) {
			if (adp.at(buf, rev ? size - 1 - i : i) !== first) break;
			if (++n >= max) return Infinity;
		}
		return n;
	}
	//one number per run (point 6): mode 1 — the byte of the run, mode 2 — its length
	*_gruns(buf, max, rev, mode) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		max = this._max(max);
		yield; //barrier (point 5)
		const size = adp.size(buf);
		let runs = 0, cur = -1, len = 0;
		for (let i = 0; i < size; i++) {
			const b = adp.at(buf, rev ? size - 1 - i : i);
			if (b === cur) { len++; continue; }
			if (len) { yield mode === 1 ? cur : len; if (++runs >= max) return; }
			cur = b; len = 1;
		}
		if (len) yield mode === 1 ? cur : len;
	}
	//the byte of each run / the length of each run, from the start (r — from the end)
	cons(buf, max = Infinity) { return this._prime(this._gruns(buf, max, false, 1)); }
	rcons(buf, max = Infinity) { return this._prime(this._gruns(buf, max, true, 1)); }
	consg(buf, max = Infinity) { return this._prime(this._gruns(buf, max, false, 2)); }
	rconsg(buf, max = Infinity) { return this._prime(this._gruns(buf, max, true, 2)); }
	//distinct byte values in order of first appearance; stops reading once max are in hand
	ubyte(buf, max = Infinity) { return this._prime(this._gubyte(buf, max)); }
	*_gubyte(buf, max) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		max = this._max(max);
		yield; //barrier (point 5)
		const seen = new Int32Array(8);
		const size = adp.size(buf);
		let n = 0;
		for (let i = 0; i < size; i++) {
			const b = adp.at(buf, i), w = b >> 5, m = 1 << (b & 31);
			if (seen[w] & m) continue;
			seen[w] |= m;
			yield b;
			if (++n >= max) return;
		}
	}


	//=========================================================================
	//=== 5. BITS. MSB-first numbering (point 8); opts.lsb for LSB-first. n <= 53 keeps a number exact.
	//=========================================================================

	//the shift that isolates bit i inside its byte, for the active numbering
	_shift(i, lsb) { return lsb ? (i & 7) : 7 - (i & 7); }
	_bitspan(adp, src, off, n) {
		this._uint(off, 'bit offset');
		if (!Number.isInteger(n) || n < 1 || n > 53) throw new RangeError(`buf-im: a bit field is 1..53 bits, got ${n}`);
		const bits = adp.size(src) * 8;
		if (off + n > bits) throw new RangeError(`buf-im: bits [${off}, ${off + n}) are outside a source of ${bits} bits`);
	}

	//bit i as 0 / 1
	bit(buf, i, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._bitspan(adp, buf, i, 1);
		return (adp.at(buf, i >> 3) >> this._shift(i, opts?.lsb === true)) & 1;
	}
	//n bits starting at bit offset `off`, as an unsigned number. MSB-first: the first bit read is
	//the most significant; LSB-first: the first bit read is the least significant.
	bits(buf, off, n, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._bitspan(adp, buf, off, n);
		const lsb = opts?.lsb === true;
		let v = 0;
		if (lsb) { let w = 1; for (let i = off; i < off + n; i++, w *= 2) v += ((adp.at(buf, i >> 3) >> (i & 7)) & 1) * w; }
		else for (let i = off; i < off + n; i++) v = v * 2 + ((adp.at(buf, i >> 3) >> (7 - (i & 7))) & 1);
		return v;
	}
	//set bit i to v (0 / 1 / boolean) in place; returns the target
	setbit(buf, i, v, opts) {
		const src = buf;
		buf = this._norm(buf);
		const adp = this._writable(buf, this._adapter(buf));
		this._bitspan(adp, buf, i, 1);
		if (typeof v !== 'boolean' && v !== 0 && v !== 1) throw new TypeError(`buf-im: a bit is 0, 1 or a boolean, got ${v}`);
		const m = 1 << this._shift(i, opts?.lsb === true), k = i >> 3, cur = adp.at(buf, k);
		adp.put(buf, k, v ? cur | m : cur & ~m & 0xff);
		return src;
	}
	//write `value` into the n-bit field at bit offset `off`, in place; value must fit (RangeError
	//before any write). Returns the target.
	setbits(buf, off, n, value, opts) {
		const src = buf;
		buf = this._norm(buf);
		const adp = this._writable(buf, this._adapter(buf));
		this._bitspan(adp, buf, off, n);
		if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`buf-im: value must be an integer, got ${value}`);
		if (value < 0 || value >= 2 ** n) throw new RangeError(`buf-im: ${value} does not fit in ${n} bits`);
		const lsb = opts?.lsb === true;
		for (let k = 0; k < n; k++) {
			//MSB-first: bit off+k carries weight 2^(n-1-k); LSB-first: weight 2^k
			const bitv = Math.floor(value / 2 ** (lsb ? k : n - 1 - k)) % 2;
			const i = off + k, m = 1 << this._shift(i, lsb), cur = adp.at(buf, i >> 3);
			adp.put(buf, i >> 3, bitv ? cur | m : cur & ~m & 0xff);
		}
		return src;
	}


	//=========================================================================
	//=== 6. INTEGERS OF ANY WIDTH. Big-endian by default, opts.le for little-endian (point 8).
	//=== uint/int give a number for n <= 6 (48 bits, always exact); buint/bint give a BigInt for any n.
	//=========================================================================

	_width(n, max) {
		if (!Number.isInteger(n) || n < 1 || n > max) throw new RangeError(`buf-im: width must be an integer 1..${max}, got ${n}`);
		return n;
	}
	//unsigned n-byte integer at `off`
	uint(buf, off, n, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._width(n, 6);
		this._span(adp, buf, off, n);
		let v = 0;
		if (opts?.le === true) for (let k = n - 1; k >= 0; k--) v = v * 256 + adp.at(buf, off + k);
		else for (let k = 0; k < n; k++) v = v * 256 + adp.at(buf, off + k);
		return v;
	}
	//signed, two's complement
	int(buf, off, n, opts) {
		const u = this.uint(buf, off, n, opts), half = 2 ** (8 * n - 1);
		return u >= half ? u - 2 * half : u;
	}
	buint(buf, off, n, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._width(n, Infinity);
		this._span(adp, buf, off, n);
		let v = 0n;
		if (opts?.le === true) for (let k = n - 1; k >= 0; k--) v = (v << 8n) | BigInt(adp.at(buf, off + k));
		else for (let k = 0; k < n; k++) v = (v << 8n) | BigInt(adp.at(buf, off + k));
		return v;
	}
	bint(buf, off, n, opts) {
		const u = this.buint(buf, off, n, opts), half = 1n << BigInt(8 * n - 1);
		return u >= half ? u - 2n * half : u;
	}
	//write an unsigned integer into n bytes at `off`, in place. A number is accepted for n <= 6,
	//a BigInt for any n; a value that does not fit is a RangeError before any write. Returns the target.
	putuint(buf, off, n, value, opts) { return this._put(buf, off, n, value, opts, false); }
	//signed, two's complement: -2^(8n-1) <= value < 2^(8n-1)
	putint(buf, off, n, value, opts) { return this._put(buf, off, n, value, opts, true); }
	_put(buf, off, n, value, opts, signed) {
		const src = buf;
		buf = this._norm(buf);
		const adp = this._writable(buf, this._adapter(buf));
		this._width(n, Infinity);
		this._span(adp, buf, off, n);
		const le = opts?.le === true;
		if (typeof value === 'bigint') {
			const full = 1n << BigInt(8 * n), half = full >> 1n;
			if (signed ? (value < -half || value >= half) : (value < 0n || value >= full)) throw new RangeError(`buf-im: ${value}n does not fit in ${n} ${signed ? 'signed' : 'unsigned'} byte(s)`);
			let v = value < 0n ? value + full : value;
			for (let k = 0; k < n; k++) { adp.put(buf, le ? off + k : off + n - 1 - k, Number(v & 0xffn)); v >>= 8n; }
			return src;
		}
		if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`buf-im: value must be an integer or a BigInt, got ${value}`);
		if (n > 6) throw new TypeError(`buf-im: a number is exact up to 6 bytes; pass a BigInt for a ${n}-byte field`);
		const full = 2 ** (8 * n), half = full / 2;
		if (signed ? (value < -half || value >= half) : (value < 0 || value >= full)) throw new RangeError(`buf-im: ${value} does not fit in ${n} ${signed ? 'signed' : 'unsigned'} byte(s)`);
		let v = value < 0 ? value + full : value;
		for (let k = 0; k < n; k++) { adp.put(buf, le ? off + k : off + n - 1 - k, v % 256); v = Math.floor(v / 256); }
		return src;
	}

	//--- LEB128 varints: 7 bits per byte, low group first, the high bit says "more" ---

	//unsigned varint at `off`, as a number (RangeError past 2^53 - 1: use buvar)
	uvar(buf, off) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._uint(off, 'offset');
		const size = adp.size(buf);
		let v = 0, w = 1, i = off;
		for (;;) {
			if (i >= size) throw new RangeError(`buf-im: varint at ${off} runs past the end of the source`);
			const b = adp.at(buf, i++);
			v += (b & 0x7f) * w;
			if ((b & 0x80) === 0) break;
			w *= 128;
			if (i - off === 8) throw new RangeError(`buf-im: varint at ${off} exceeds 2^53 - 1; use buvar`);
		}
		if (v > Number.MAX_SAFE_INTEGER) throw new RangeError(`buf-im: varint at ${off} exceeds 2^53 - 1; use buvar`);
		return v;
	}
	//signed varint, zigzag-encoded (protobuf sint32/sint64): 0, -1, 1, -2, 2, ...
	svar(buf, off) {
		const u = this.uvar(buf, off);
		return u % 2 === 1 ? -(u + 1) / 2 : u / 2;
	}
	//unsigned varint of any length, as a BigInt
	buvar(buf, off) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._uint(off, 'offset');
		const size = adp.size(buf);
		let v = 0n, sh = 0n, i = off;
		for (;;) {
			if (i >= size) throw new RangeError(`buf-im: varint at ${off} runs past the end of the source`);
			const b = adp.at(buf, i++);
			v |= BigInt(b & 0x7f) << sh;
			if ((b & 0x80) === 0) return v;
			sh += 7n;
		}
	}
	//encoded length in bytes of the varint at `off`
	varlen(buf, off) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		this._uint(off, 'offset');
		const size = adp.size(buf);
		for (let i = off; i < size; i++) if ((adp.at(buf, i) & 0x80) === 0) return i - off + 1;
		throw new RangeError(`buf-im: varint at ${off} runs past the end of the source`);
	}
	//zigzag: a signed value as the unsigned one LEB128 stores. Numbers stay exact below 2^52.
	_zigzag(value) {
		if (typeof value === 'bigint') return value >= 0n ? value << 1n : ((-value) << 1n) - 1n;
		if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`buf-im: value must be an integer or a BigInt, got ${value}`);
		if (Math.abs(value) >= 2 ** 52) throw new RangeError(`buf-im: |${value}| >= 2^52 loses bits in zigzag; pass a BigInt`);
		return value >= 0 ? value * 2 : -value * 2 - 1;
	}
	//bytes needed to encode `value` (number or BigInt); opts.signed — as a zigzag varint
	varsize(value, opts) {
		if (opts?.signed === true) value = this._zigzag(value);
		if (typeof value === 'bigint') {
			if (value < 0n) throw new RangeError(`buf-im: an unsigned varint cannot hold ${value}n`);
			let n = 1;
			for (let v = value >> 7n; v > 0n; v >>= 7n) n++;
			return n;
		}
		if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`buf-im: value must be an integer or a BigInt, got ${value}`);
		if (value < 0) throw new RangeError(`buf-im: an unsigned varint cannot hold ${value}`);
		if (value > Number.MAX_SAFE_INTEGER) throw new RangeError(`buf-im: ${value} exceeds 2^53 - 1; pass a BigInt`);
		let n = 1;
		for (let v = Math.floor(value / 128); v > 0; v = Math.floor(v / 128)) n++;
		return n;
	}
	//write an unsigned varint at `off`, in place; RangeError before any write when it does not
	//fit. Returns the offset just past the last byte written — the next field starts there.
	putuvar(buf, off, value) {
		buf = this._norm(buf);
		const adp = this._writable(buf, this._adapter(buf));
		const n = this.varsize(value);
		this._span(adp, buf, off, n);
		if (typeof value === 'bigint') {
			let v = value;
			for (let k = 0; k < n; k++) { adp.put(buf, off + k, Number(v & 0x7fn) | (k < n - 1 ? 0x80 : 0)); v >>= 7n; }
		} else {
			let v = value;
			for (let k = 0; k < n; k++) { adp.put(buf, off + k, (v % 128) | (k < n - 1 ? 0x80 : 0)); v = Math.floor(v / 128); }
		}
		return off + n;
	}
	//zigzag-encoded signed varint
	putsvar(buf, off, value) { return this.putuvar(buf, off, this._zigzag(value)); }


	//=========================================================================
	//=== 7. CHECKSUMS. Non-cryptographic; for integrity and hashing, not for security.
	//=========================================================================

	//CRC-32 (IEEE 802.3, reflected, polynomial 0xEDB88320): zip, png, gzip, Ethernet. opts.init —
	//the crc of the preceding bytes, so a stream is summed piece by piece: crc32(b, { init: crc32(a) })
	//equals crc32 of a followed by b. The table is built on first use.
	crc32(buf, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		if (CRC_T === null) {
			CRC_T = new Int32Array(256);
			for (let i = 0; i < 256; i++) {
				let c = i;
				for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
				CRC_T[i] = c;
			}
		}
		let c = (opts?.init ?? 0) ^ -1;
		const size = adp.size(buf);
		for (let i = 0; i < size; i++) c = CRC_T[(c ^ adp.at(buf, i)) & 0xff] ^ (c >>> 8);
		return (c ^ -1) >>> 0;
	}
	//Adler-32 (zlib). opts.init — the previous adler32 for chaining (default 1).
	adler32(buf, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const init = opts?.init ?? 1;
		let a = init & 0xffff, b = init >>> 16;
		const size = adp.size(buf);
		for (let i = 0; i < size;) {
			const end = Math.min(size, i + 5552); //the largest block that cannot overflow 2^32 before the modulo
			for (; i < end; i++) { a += adp.at(buf, i); b += a; }
			a %= 65521; b %= 65521;
		}
		return ((b << 16) | a) >>> 0;
	}
	//FNV-1a: 32 bits as a number (default), or { bits: 64 } as a BigInt. Hash tables, bloom filters,
	//cheap fingerprints.
	fnv1a(buf, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const bits = opts?.bits ?? 32;
		const size = adp.size(buf);
		if (bits === 32) {
			let h = 0x811c9dc5;
			for (let i = 0; i < size; i++) h = Math.imul(h ^ adp.at(buf, i), 0x01000193);
			return h >>> 0;
		}
		if (bits === 64) {
			const M = (1n << 64n) - 1n;
			let h = 0xcbf29ce484222325n;
			for (let i = 0; i < size; i++) h = ((h ^ BigInt(adp.at(buf, i))) * 0x100000001b3n) & M;
			return h;
		}
		throw new RangeError(`buf-im: fnv1a bits must be 32 or 64, got ${bits}`);
	}


	//=========================================================================
	//=== 8. VIEWS AND SPLITTING — pieces without copying
	//=========================================================================

	//the bytes of anything, as a Uint8Array over the SAME memory: a Uint8Array as it is, any other
	//view or an ArrayBuffer as an overlay, a registered type through its adapter. An array has no
	//memory to share and comes back as a copy.
	bytes(src) {
		const b = this._norm(src);
		const adp = this._adapter(b);
		const v = adp.view(b);
		return v !== null ? v : this._piece(b, adp, 0, adp.size(b));
	}

	//LAZY split into zero-copy pieces (point 6). sep — a byte, a string (utf-8), a source, an
	//iterable of them (one automaton pass), or absent: line breaks, \r\n | \n | \r as ONE boundary.
	//opts.limit — at most N pieces, the remainder as the last one. Pieces are views for anything
	//with memory and slices for an array.
	split(buf, sep, opts) { return this._prime(this._gsplit(buf, sep, opts, true)); }
	//boundaries instead of pieces: a flat stream start0, end0, start1, end1, ... Parsing with no allocations.
	splitn(buf, sep, opts) { return this._prime(this._gsplit(buf, sep, opts, false)); }
	*_gsplit(buf, sep, opts, pieces) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const limit = opts?.limit;
		if (limit != null && (!Number.isInteger(limit) || limit < 1)) throw new RangeError(`buf-im: limit must be an integer >= 1, got ${limit}`);
		const ac = sep == null ? null : this._ac(this._needles(sep));
		yield; //barrier (point 5)
		const size = adp.size(buf);
		const it = ac === null ? this._breaks(buf, adp) : this._matches(buf, adp, ac, false);
		let start = 0, count = 0;
		for (let m = it.next(); !m.done; m = it.next()) {
			const mStart = m.value, mEnd = it.next().value;
			if (limit != null && count >= limit - 1) break; //the remainder as the last piece
			if (pieces) yield this._piece(buf, adp, start, mStart); else { yield start; yield mStart; }
			count++;
			start = mEnd;
		}
		if (pieces) yield this._piece(buf, adp, start, size); else { yield start; yield size; }
	}

	//fixed-size pieces: zero-copy views of `size` bytes, the last one shorter
	chunk(buf, size) { return this._prime(this._gchunk(buf, size, true)); }
	//the boundaries: 0, size, 2·size, ..., length — piece k is [b[k], b[k+1]). An Arrow-style
	//offset stream: one number per boundary, nothing per piece.
	chunkn(buf, size) { return this._prime(this._gchunk(buf, size, false)); }
	*_gchunk(buf, size, pieces) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		if (!Number.isInteger(size) || size < 1) throw new RangeError(`buf-im: chunk size must be an integer >= 1, got ${size}`);
		yield; //barrier (point 5)
		const n = adp.size(buf);
		if (!pieces) yield 0;
		for (let a = 0; a < n; a += size) {
			const b = a + size < n ? a + size : n;
			yield pieces ? this._piece(buf, adp, a, b) : b;
		}
	}

	//strip a set of bytes from both edges / the left / the right, as a zero-copy view (a slice for
	//an array). chars — a byte, a string (its utf-8 bytes) or a source; default: ASCII whitespace.
	//The source itself comes back when nothing was trimmed.
	trim(buf, chars) { return this._trim(buf, chars, true, true); }
	ltrim(buf, chars) { return this._trim(buf, chars, true, false); }
	rtrim(buf, chars) { return this._trim(buf, chars, false, true); }
	_trim(buf, chars, left, right) {
		const src = buf;
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const set = this._set(chars);
		const size = adp.size(buf);
		let a = 0, b = size;
		if (left) while (a < b) { const c = adp.at(buf, a); if (set[c >> 5] & (1 << (c & 31))) a++; else break; }
		if (right) while (b > a) { const c = adp.at(buf, b - 1); if (set[c >> 5] & (1 << (c & 31))) b--; else break; }
		return a === 0 && b === size ? src : this._piece(buf, adp, a, b);
	}

	//concatenation into ONE new Uint8Array of exactly the right size: the allocation Buffer.concat
	//does, without Buffer. `bufs` — an iterable of sources.
	cat(bufs) {
		if (bufs == null || typeof bufs[Symbol.iterator] !== 'function') throw new TypeError('buf-im: cat needs an iterable of sources');
		const parts = [];
		let total = 0;
		for (const x of bufs) { const b = this._norm(x); const adp = this._adapter(b); parts.push(b); total += adp.size(b); }
		const out = new Uint8Array(total);
		let at = 0;
		for (const b of parts) {
			const adp = this._adapter(b), v = adp.view(b), n = adp.size(b);
			if (v !== null) out.set(v, at);
			else for (let i = 0; i < n; i++) out[at + i] = adp.at(b, i);
			at += n;
		}
		return out;
	}

	//do two sources share memory? 0 — no; 1 — the very same range (same buffer, offset and
	//length); -1 — they overlap without being the same range (one inside the other, or a partial
	//overlap). Arrays share memory only with themselves. The question `set` and `copyWithin`
	//quietly assume you already answered.
	overlap(a, b) {
		if (a === b) return 1;
		const A = this._norm(a), B = this._norm(b);
		const va = this._adapter(A).view(A), vb = this._adapter(B).view(B);
		if (va === null || vb === null) return 0;
		if (va.buffer !== vb.buffer) return 0;
		const a0 = va.byteOffset, a1 = a0 + va.byteLength, b0 = vb.byteOffset, b1 = b0 + vb.byteLength;
		if (a0 === b0 && a1 === b1) return 1;
		return a0 < b1 && b0 < a1 ? -1 : 0;
	}


	//=========================================================================
	//=== 9. IN PLACE (point 9). The target is written and returned; the pattern repeats.
	//=========================================================================

	//dst[i] op= src[i mod src.length]: a mask, a one-time pad, a WebSocket frame key
	xor(dst, src) { return this._inplace(dst, src, 0); }
	and(dst, src) { return this._inplace(dst, src, 1); }
	or(dst, src) { return this._inplace(dst, src, 2); }
	//overwrite dst with the pattern repeated: a byte, a string (utf-8) or a source
	fill(dst, pattern) { return this._inplace(dst, pattern, 3); }
	_inplace(dst, src, op) {
		const out = dst;
		dst = this._norm(dst);
		const D = this._writable(dst, this._adapter(dst));
		const pat = this._needle(src); //validated, non-empty, as byte values
		const n = D.size(dst), m = pat.length;
		for (let i = 0, j = 0; i < n; i++, j = j + 1 === m ? 0 : j + 1) {
			const p = pat[j];
			D.put(dst, i, op === 0 ? D.at(dst, i) ^ p : op === 1 ? D.at(dst, i) & p : op === 2 ? D.at(dst, i) | p : p);
		}
		return out;
	}
	//invert every bit
	not(dst) {
		const out = dst;
		dst = this._norm(dst);
		const D = this._writable(dst, this._adapter(dst));
		const n = D.size(dst);
		for (let i = 0; i < n; i++) D.put(dst, i, ~D.at(dst, i) & 0xff);
		return out;
	}
	//reverse the bytes of every `width`-byte word: the endianness swap of a whole array
	//(Buffer.swap16/32/64, for any width and any source). The length must be a multiple of width.
	swap(dst, width) {
		const out = dst;
		dst = this._norm(dst);
		const D = this._writable(dst, this._adapter(dst));
		if (!Number.isInteger(width) || width < 2) throw new RangeError(`buf-im: swap width must be an integer >= 2, got ${width}`);
		const n = D.size(dst);
		if (n % width !== 0) throw new RangeError(`buf-im: ${n} bytes is not a multiple of ${width}`);
		for (let a = 0; a < n; a += width) {
			for (let i = a, j = a + width - 1; i < j; i++, j--) {
				const t = D.at(dst, i);
				D.put(dst, i, D.at(dst, j));
				D.put(dst, j, t);
			}
		}
		return out;
	}


	//=========================================================================
	//=== 10. DETECTION AND SECOND TIER
	//=========================================================================

	//byte length of a leading byte-order mark: 3 (utf-8), 2 (utf-16 LE / BE), 4 (utf-32 LE / BE), or 0
	bom(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		if (this._has(buf, adp, 0, [0xef, 0xbb, 0xbf])) return 3;
		if (this._has(buf, adp, 0, [0xff, 0xfe, 0x00, 0x00]) || this._has(buf, adp, 0, [0x00, 0x00, 0xfe, 0xff])) return 4;
		if (this._has(buf, adp, 0, [0xff, 0xfe]) || this._has(buf, adp, 0, [0xfe, 0xff])) return 2;
		return 0;
	}
	//the file format by its signature ('png', 'zip', 'pdf', 'wasm', ...), or undefined. A sniff of
	//the first bytes, not a parser: it names what the header claims.
	magic(buf) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		if (this._has(buf, adp, 0, [0x52, 0x49, 0x46, 0x46])) { //RIFF: the form type at 8 tells them apart
			if (this._has(buf, adp, 8, [0x57, 0x45, 0x42, 0x50])) return 'webp';
			if (this._has(buf, adp, 8, [0x57, 0x41, 0x56, 0x45])) return 'wav';
			if (this._has(buf, adp, 8, [0x41, 0x56, 0x49, 0x20])) return 'avi';
			return 'riff';
		}
		if (this._has(buf, adp, 4, [0x66, 0x74, 0x79, 0x70])) { //ISO base media: 'ftyp' then the brand
			if (this._has(buf, adp, 8, [0x61, 0x76, 0x69]) ) return 'avif'; //avif, avis
			if (this._has(buf, adp, 8, [0x68, 0x65, 0x69]) || this._has(buf, adp, 8, [0x68, 0x65, 0x76]) || this._has(buf, adp, 8, [0x6d, 0x69, 0x66, 0x31]) || this._has(buf, adp, 8, [0x6d, 0x73, 0x66, 0x31])) return 'heic';
			if (this._has(buf, adp, 8, [0x71, 0x74, 0x20, 0x20])) return 'mov';
			return 'mp4';
		}
		for (let i = 0; i < MAGIC.length; i++) {
			const m = MAGIC[i];
			if (this._has(buf, adp, m[1], m[2])) return m[0];
		}
		return undefined;
	}
	//hexdump -C, lazily, one line per `width` bytes (default 16): offset, hex bytes grouped by
	//eight, printable ASCII in |bars|. opts.offset — the address of the first byte (default 0).
	//Strings at the boundary, on purpose: this one is for eyes.
	dump(buf, opts) { return this._prime(this._gdump(buf, opts)); }
	*_gdump(buf, opts) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		const width = opts?.width ?? 16, base = opts?.offset ?? 0;
		if (!Number.isInteger(width) || width < 1) throw new RangeError(`buf-im: dump width must be an integer >= 1, got ${width}`);
		this._uint(base, 'offset');
		yield; //barrier (point 5)
		const size = adp.size(buf);
		const cols = width * 3 + (width > 8 ? Math.floor((width - 1) / 8) : 0);
		for (let off = 0; off < size; off += width) {
			let hex = '', asc = '';
			const end = off + width < size ? off + width : size;
			for (let i = off; i < end; i++) {
				const b = adp.at(buf, i);
				if (i > off && (i - off) % 8 === 0) hex += ' ';
				hex += (b < 16 ? '0' : '') + b.toString(16) + ' ';
				asc += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
			}
			yield (base + off).toString(16).padStart(8, '0') + '  ' + hex.padEnd(cols, ' ') + ' |' + asc + '|';
		}
	}
	//rolling Rabin-Karp hash of every n-byte window, the next from the previous in O(1):
	//content-defined chunking, dedup, repeat detection. Yields one number per window, in order.
	hash(buf, n = 2) { return this._prime(this._ghash(buf, n)); }
	*_ghash(buf, n) {
		buf = this._norm(buf);
		const adp = this._adapter(buf);
		if (!Number.isInteger(n) || n < 1) throw new RangeError(`buf-im: window must be an integer >= 1, got ${n}`);
		yield; //barrier (point 5)
		const size = adp.size(buf);
		if (size < n) return;
		//M — a prime < 2^30, B > 255, so h*B and out*bp stay within double precision
		const M = 1000000007, B = 257;
		let bp = 1;
		for (let k = 1; k < n; k++) bp = (bp * B) % M;
		let h = 0;
		for (let i = 0; i < n; i++) h = (h * B + adp.at(buf, i)) % M;
		yield h;
		for (let i = n; i < size; i++) {
			h = ((h - adp.at(buf, i - n) * bp) % M * B + adp.at(buf, i)) % M;
			if (h < 0) h += M;
			yield h;
		}
	}
}

//registry of factory configurations (point 11): the same overrides object -> the same class.
const CONFIGS = new WeakMap();

//THE FACTORY. With no argument — the base singleton, for free. With overrides — a subclass
//instance cached by the object, with the listed methods replaced; super.method() inside an
//override reaches the original. An unknown method name or a non-function is a TypeError:
//a typo must not turn into silently dead code.
export function _bufim(overrides) {
	if (!overrides || Object.keys(overrides).length === 0) return SINGLETON;
	const hit = CONFIGS.get(overrides);
	if (hit) return hit;
	for (const k of Object.keys(overrides)) {
		if (typeof overrides[k] !== 'function') throw new TypeError(`buf-im: overrides.${k} must be a function`);
		if (!(k in bufim.prototype)) throw new TypeError(`buf-im: unknown method '${k}' in overrides`);
	}
	//super.method() inside an object-literal method resolves through the object's prototype; set
	//it to bufim.prototype and super reaches the original without copying anything.
	Object.setPrototypeOf(overrides, bufim.prototype);
	const inst = Object.create(overrides);
	Object.freeze(inst);
	CONFIGS.set(overrides, inst);
	return inst;
}

//the default instance (singleton). An ordinary user needs no new: the default export is a ready
//instance, the class is a named export for use() and instanceof.
const SINGLETON = new bufim();
export default SINGLETON;
export { bufim };
