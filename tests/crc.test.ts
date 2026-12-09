import { describe, expect, it } from 'vitest';
import { crc16Ccitt } from '../src/internal/crc.js';

describe('CRC-16/CCITT-FALSE', () => {
    it('matches standard check vectors and empty messages', () => {
        const data = new TextEncoder().encode('123456789');
        expect(crc16Ccitt(data)).toBe(0x29b1);
        expect(crc16Ccitt(data, 0)).toBe(0x31c3);
        expect(crc16Ccitt(new Uint8Array())).toBe(0xffff);
        expect(crc16Ccitt(Uint8Array.of(0))).toBe(0xe1f0);
    });
    it('supports incremental packet checksums and byte-offset views', () => {
        const data = Uint8Array.of(0x1, 0x2, 0x3, 0x4, 0x5);
        expect(crc16Ccitt(data.subarray(2), crc16Ccitt(data.subarray(0, 2)))).toBe(
            crc16Ccitt(data),
        );
    });
    it.each([-1, 65536, 1.5, NaN])('rejects initial value %s', (initial) => {
        expect(() => crc16Ccitt(new Uint8Array(), initial)).toThrow(RangeError);
    });
});
