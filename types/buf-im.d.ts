// Type declarations for buf-im. Hand-authored: the runtime is untyped ESM by design (bytes in
// the core, one adapter per source kind), so declarations are maintained here rather than
// emitted from JSDoc. Kept in lockstep with src/buf-im.js.

/** A run of bytes the engine can read: a Uint8Array (a Node Buffer is one) as it is, any other
 * ArrayBufferView or an ArrayBuffer as the bytes it sits on, an Array<number> as byte values
 * (coerced as `new Uint8Array(array)` would). Register more with {@link bufim.use}. */
export type Source = ArrayBufferView | ArrayBufferLike | readonly number[];

/** A writable source: the in-place family and the setters write into it. */
export type Target = ArrayBufferView | ArrayBufferLike | number[];

/** One needle: a byte value, a string (its utf-8 bytes), or a source. */
export type Needle = number | string | Source;

/** One needle, or an iterable of them — many needles are searched in a single pass.
 * An Array of numbers is one needle (byte values); an Array of anything else is a collection. */
export type Needles = Needle | Iterable<Needle>;

/** 0 = no; 1 = yes, same kind; -1 = yes, different kinds. */
export type Trit = -1 | 0 | 1;

/** Adapter describing how to read (and optionally write) a custom source. */
export interface Adapter<T = any> {
	/** Number of bytes. */
	size(src: T): number;
	/** The byte at `i`, 0..255. */
	at(src: T, i: number): number;
	/** Write a byte; absent for a read-only source. */
	put?(src: T, i: number, byte: number): void;
	/** A Uint8Array over the same memory, or `null` when there is none to share. */
	view?(src: T): Uint8Array | null;
}

export interface FindOptions {
	/** Emit every match including nested and overlapping ones. Default: non-overlapping, leftmost-longest. */
	all?: boolean;
}
export interface SplitOptions {
	/** Stop after this many pieces; the remainder becomes the last piece. */
	limit?: number;
}
export interface BitOptions {
	/** LSB-first bit numbering (bit 0 is the least significant bit of byte 0). Default MSB-first. */
	lsb?: boolean;
}
export interface EndianOptions {
	/** Little-endian byte order. Default big-endian (network order). */
	le?: boolean;
}
export interface ChainOptions {
	/** The checksum of the preceding bytes, to sum a stream piece by piece. */
	init?: number;
}
export interface FnvOptions {
	/** 32 (a number, default) or 64 (a BigInt). */
	bits?: 32 | 64;
}
export interface VarsizeOptions {
	/** Size of the zigzag-encoded signed varint instead of the unsigned one. */
	signed?: boolean;
}
export interface DumpOptions {
	/** Bytes per line. Default 16. */
	width?: number;
	/** Address of the first byte. Default 0. */
	offset?: number;
}

/**
 * The engine. The default export is a ready-to-use singleton instance; this class is
 * exported for {@link bufim.use}, subclassing (see {@link _bufim}) and `instanceof` checks.
 */
export declare class bufim {
	// -- 1. predicates: 0 = no, 1 = yes same kind, -1 = yes different kinds --
	/** Equal bytes. */
	eq(a: Source, b: Source): Trit;
	/** Different bytes: `ne(a, b) === 0` exactly when `eq(a, b) !== 0`. */
	ne(a: Source, b: Source): Trit;
	/** `a` starts with `b` (and is at least as long). Not a lexicographic order — that is {@link cmp}. */
	ge(a: Source, b: Source): Trit;
	/** `a` is a prefix of `b` (and is at most as long). */
	le(a: Source, b: Source): Trit;
	/** memcmp: `-1 / 0 / 1` by unsigned bytes, then by length. Kind is ignored. */
	cmp(a: Source, b: Source): -1 | 0 | 1;
	/** Constant-time equality for secrets. A length mismatch returns 0 at once; lengths are not hidden. */
	teq(a: Source, b: Source): Trit;

	// -- 2. search and compare --
	/** Byte offsets of every match, left to right. Many needles are searched in one pass. */
	find(buf: Source, target: Needles, opts?: FindOptions): IterableIterator<number>;
	/** Byte offsets of every match, right to left. */
	lfind(buf: Source, target: Needles, opts?: FindOptions): IterableIterator<number>;
	/** Length of the common prefix in bytes; `b` may be many sources. */
	com(a: Source, b: Source | Iterable<Source>): number;
	/** Length of the common suffix in bytes. */
	comb(a: Source, b: Source | Iterable<Source>): number;
	/** Hamming distance in bits between two sources of equal length. */
	ham(a: Source, b: Source): number;

	// -- 3. counters --
	/** Distinct byte values; `Infinity` once `max` is reached. */
	ulen(buf: Source, max?: number): number;
	/** Set bits in the whole run. */
	popcnt(buf: Source): number;
	/** Leading zero bits, from the MSB of byte 0. */
	clz(buf: Source): number;
	/** Trailing zero bits, from the LSB of the last byte. */
	ctz(buf: Source): number;
	/** Shannon entropy per byte (0..8 in base 2). */
	ent(buf: Source, base?: number): number;
	/** Byte histogram: the count of each value. */
	freq(buf: Source): Uint32Array;
	/** Arithmetic sum of the bytes. */
	sum(buf: Source): number;
	/** Xor of all bytes, 0..255. */
	xsum(buf: Source): number;

	// -- 4. runs of identical bytes --
	/** Length of the first run; `Infinity` once `max` is reached. */
	consc(buf: Source, max?: number): number;
	/** Length of the last run. */
	rconsc(buf: Source, max?: number): number;
	/** The byte of each run, from the start / from the end. */
	cons(buf: Source, max?: number): IterableIterator<number>;
	rcons(buf: Source, max?: number): IterableIterator<number>;
	/** The length of each run, from the start / from the end. */
	consg(buf: Source, max?: number): IterableIterator<number>;
	rconsg(buf: Source, max?: number): IterableIterator<number>;
	/** Distinct byte values in order of first appearance. */
	ubyte(buf: Source, max?: number): IterableIterator<number>;

	// -- 5. bits (MSB-first unless { lsb: true }) --
	/** Bit `i` as 0 / 1. */
	bit(buf: Source, i: number, opts?: BitOptions): 0 | 1;
	/** `n` bits (1..53) starting at bit offset `off`, as an unsigned number. */
	bits(buf: Source, off: number, n: number, opts?: BitOptions): number;
	/** Set bit `i` in place; returns the target. */
	setbit<T extends Target>(buf: T, i: number, v: 0 | 1 | boolean, opts?: BitOptions): T;
	/** Write `value` into the `n`-bit field at bit offset `off`, in place; `RangeError` before any write if it does not fit. */
	setbits<T extends Target>(buf: T, off: number, n: number, value: number, opts?: BitOptions): T;

	// -- 6. integers of any width (big-endian unless { le: true }) --
	/** Unsigned `n`-byte integer (n ≤ 6) at `off`, as a number. */
	uint(buf: Source, off: number, n: number, opts?: EndianOptions): number;
	/** Signed, two's complement (n ≤ 6). */
	int(buf: Source, off: number, n: number, opts?: EndianOptions): number;
	/** Unsigned `n`-byte integer of any width, as a BigInt. */
	buint(buf: Source, off: number, n: number, opts?: EndianOptions): bigint;
	/** Signed, two's complement, any width. */
	bint(buf: Source, off: number, n: number, opts?: EndianOptions): bigint;
	/** Write an unsigned integer into `n` bytes, in place: a number for n ≤ 6, a BigInt for any n. Returns the target. */
	putuint<T extends Target>(buf: T, off: number, n: number, value: number | bigint, opts?: EndianOptions): T;
	/** Write a signed integer, two's complement. */
	putint<T extends Target>(buf: T, off: number, n: number, value: number | bigint, opts?: EndianOptions): T;
	/** Unsigned LEB128 varint at `off`, as a number (`RangeError` past 2^53 − 1). */
	uvar(buf: Source, off: number): number;
	/** Zigzag-encoded signed varint (protobuf `sint`). */
	svar(buf: Source, off: number): number;
	/** Unsigned varint of any length, as a BigInt. */
	buvar(buf: Source, off: number): bigint;
	/** Encoded length in bytes of the varint at `off`. */
	varlen(buf: Source, off: number): number;
	/** Bytes needed to encode `value`; `{ signed: true }` for a zigzag varint. */
	varsize(value: number | bigint, opts?: VarsizeOptions): number;
	/** Write an unsigned varint at `off`; returns the offset just past it. */
	putuvar(buf: Target, off: number, value: number | bigint): number;
	/** Write a zigzag-encoded signed varint; returns the offset just past it. */
	putsvar(buf: Target, off: number, value: number | bigint): number;

	// -- 7. checksums --
	/** CRC-32 (IEEE 802.3), unsigned; `{ init }` chains pieces of a stream. */
	crc32(buf: Source, opts?: ChainOptions): number;
	/** Adler-32 (zlib); `{ init }` chains (default 1). */
	adler32(buf: Source, opts?: ChainOptions): number;
	/** FNV-1a: 32 bits as a number, or `{ bits: 64 }` as a BigInt. */
	fnv1a(buf: Source, opts?: { bits?: 32 }): number;
	fnv1a(buf: Source, opts: { bits: 64 }): bigint;

	// -- 8. views and splitting --
	/** The bytes of anything as a Uint8Array over the same memory; an array comes back as a copy. */
	bytes(src: Source): Uint8Array;
	/** Lazy zero-copy pieces. `sep` absent: line breaks (`\r\n` | `\n` | `\r` as one). Arrays yield slices. */
	split<T extends Source>(buf: T, sep?: Needles | null, opts?: SplitOptions): IterableIterator<T extends readonly number[] ? number[] : Uint8Array>;
	/** Boundaries instead of pieces: a flat stream `start0, end0, start1, end1, …`. */
	splitn(buf: Source, sep?: Needles | null, opts?: SplitOptions): IterableIterator<number>;
	/** Fixed-size zero-copy pieces, the last one shorter. */
	chunk<T extends Source>(buf: T, size: number): IterableIterator<T extends readonly number[] ? number[] : Uint8Array>;
	/** The boundaries `0, size, 2·size, …, length`; piece k is `[b[k], b[k+1])`. */
	chunkn(buf: Source, size: number): IterableIterator<number>;
	/** Strip a byte set from both edges as a zero-copy view; ASCII whitespace by default. The source itself when nothing was trimmed. */
	trim<T extends Source>(buf: T, chars?: Needle | null): T | (T extends readonly number[] ? number[] : Uint8Array);
	ltrim<T extends Source>(buf: T, chars?: Needle | null): T | (T extends readonly number[] ? number[] : Uint8Array);
	rtrim<T extends Source>(buf: T, chars?: Needle | null): T | (T extends readonly number[] ? number[] : Uint8Array);
	/** Concatenation into one new Uint8Array of exactly the right size. */
	cat(bufs: Iterable<Source>): Uint8Array;
	/** Do two sources share memory? 0 no; 1 the very same range; -1 an overlap that is not the same range. */
	overlap(a: Source, b: Source): Trit;

	// -- 9. in place: the target is written and returned; the pattern repeats --
	xor<T extends Target>(dst: T, src: Needle): T;
	and<T extends Target>(dst: T, src: Needle): T;
	or<T extends Target>(dst: T, src: Needle): T;
	/** Overwrite with the pattern repeated: a byte, a string (utf-8) or a source. */
	fill<T extends Target>(dst: T, pattern: Needle): T;
	/** Invert every bit. */
	not<T extends Target>(dst: T): T;
	/** Reverse the bytes of every `width`-byte word (the endianness swap of a whole array). */
	swap<T extends Target>(dst: T, width: number): T;

	// -- 10. detection and second tier --
	/** Byte length of a leading BOM: 3 (utf-8), 2 (utf-16), 4 (utf-32), or 0. */
	bom(buf: Source): 0 | 2 | 3 | 4;
	/** The file format named by the signature (`'png'`, `'zip'`, `'pdf'`, `'wasm'`, …), or `undefined`. */
	magic(buf: Source): string | undefined;
	/** `hexdump -C` lines, lazily. */
	dump(buf: Source, opts?: DumpOptions): IterableIterator<string>;
	/** Rolling Rabin–Karp hash of every `n`-byte window. */
	hash(buf: Source, n?: number): IterableIterator<number>;

	// -- registration --
	/** Register a custom source type, process-wide. Returns `ctor`. */
	static use<T>(ctor: new (...args: any[]) => T, adapter: Adapter<T>): new (...args: any[]) => T;
}

/**
 * Build a configured instance. No argument returns the default singleton. With `overrides`
 * (a map of method name → function, where `super.method()` reaches the original) returns a
 * frozen instance of a subclass, cached by the `overrides` object. Create configurations once,
 * at module load, and keep them few.
 */
export function _bufim(overrides?: Partial<Record<keyof bufim, (...args: any[]) => any>>): bufim;

/** The ready-to-use singleton. */
declare const b: bufim;
export default b;
