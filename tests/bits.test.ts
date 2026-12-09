import { describe, expect, it } from 'vitest';
import { readBits } from '../src/internal/bits.js';

describe('MSB-first bit reader', () => {
    it('reads within bytes, across boundaries and from nonzero byte offsets', () => {
        const data = Uint8Array.of(0xff, 0xab, 0xcd, 0xef, 0xff).subarray(1, 4);
        expect(readBits(data, 0, 4)).toBe(0xa);
        expect(readBits(data, 4, 12)).toBe(0xbcd);
        expect(readBits(data, 0, 24)).toBe(0xabcdef);
        expect(readBits(data, 23, 1)).toBe(1);
        expect(readBits(data, 24, 0)).toBe(0);
        expect(readBits(new Uint8Array(), 0, 0)).toBe(0);
    });
    it('keeps safe-integer precision for wide fields', () => {
        expect(readBits(new Uint8Array(8).fill(0xff), 3, 53)).toBe(Number.MAX_SAFE_INTEGER);
        expect(readBits(new Uint8Array(8).fill(0x00), 3, 53)).toBe(0);
    });
    it.each([
        [0.5, 1],
        [-1, 1],
        [0, 0.5],
        [0, -1],
        [0, 54],
        [7, 2],
        [Number.NaN, 1],
        [0, Number.POSITIVE_INFINITY],
    ])('rejects range start=%s count=%s', (start, count) => {
        expect(() => readBits(Uint8Array.of(0), start, count)).toThrow(RangeError);
    });
});
