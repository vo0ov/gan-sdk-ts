import { describe, expect, it } from 'vitest';
import { command, decode } from '../src/cube/protocols/codec.js';
import {
    batch,
    batteryPacket,
    bits,
    gyroPacket,
    moveFrame,
    movePacket,
    packet4,
    statePacket,
    tlv,
} from './protocol-fixture.js';

const SOLVED = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';
describe('GAN binary protocol formats', () => {
    it('encodes every documented command without padding mutation', () => {
        expect([...command(2, 'state')]).toEqual([4, ...Array<number>(19).fill(0)]);
        expect([...command(2, 'battery')].slice(0, 2)).toEqual([9, 0]);
        expect([...command(2, 'reset')].slice(0, 14)).toEqual([
            10, 5, 57, 119, 0, 0, 1, 35, 69, 103, 137, 171, 0, 0,
        ]);
        expect([...command(3, 'state')]).toEqual([0x68, 1, ...Array<number>(14).fill(0)]);
        expect([...command(3, 'battery')].slice(0, 3)).toEqual([0x68, 7, 0]);
        expect([...command(3, 'reset')].slice(0, 5)).toEqual([0x68, 5, 5, 57, 119]);
        expect([...command(4, 'state')].slice(0, 6)).toEqual([0xdd, 4, 0, 0xed, 0, 0]);
        expect([...command(4, 'battery')].slice(0, 6)).toEqual([0xdd, 4, 0, 0xef, 0, 0]);
        expect([...command(4, 'reset')].slice(0, 6)).toEqual([0xd2, 13, 5, 57, 119, 0]);
    });
    it.each([2, 3, 4] as const)('decodes legal Gen%d state and battery', (generation) => {
        expect(decode(generation, statePacket(generation, 9), '3x3')).toEqual([
            { kind: 'state', serial: 9, state: { puzzle: '3x3', facelets: SOLVED } },
        ]);
        expect(decode(generation, batteryPacket(generation, 61), '3x3')).toEqual([
            { kind: 'battery', level: 61 },
        ]);
        expect(() => decode(generation, batteryPacket(generation, 101), '3x3')).toThrow('battery');
    });
    it('decodes all 2x2 corners, including odd permutation without fictitious edges', () => {
        const data = statePacket(4, 123, [1, 0, 2, 3, 4, 5, 6, 7]);
        const event = decode(4, data, '2x2')[0];
        expect(event?.kind).toBe('state');
        if (event?.kind === 'state') expect(event.state.facelets).toHaveLength(24);
        expect(() => decode(4, data, '3x3')).toThrow();
    });
    it('validates transmitted corner twists, permutations, and edge flips', () => {
        const bad = statePacket(4, 1, [0, 0, 2, 3, 4, 5, 6, 7]);
        expect(() => decode(4, bad, '3x3')).toThrow();
        expect(() =>
            decode(4, statePacket(4, 1, undefined, [0, 0, 0, 0, 0, 0, 0, 1]), '3x3'),
        ).toThrow();
        const frame = statePacket(4).slice(0, 16);
        bits(frame, 124, 1, 1);
        expect(() => decode(4, packet4(frame), '3x3')).toThrow();
    });
    it.each([2, 4] as const)('maps and normalizes signed-magnitude Gen%d gyro', (generation) => {
        const event = decode(
            generation,
            gyroPacket(generation, [0, 0, 0x8000 + 32767, 0]),
            '3x3',
        )[0];
        expect(event).toEqual({ kind: 'gyro', rotation: { x: 0, y: 0, z: 1, w: 0 } });
        expect(() => decode(generation, gyroPacket(generation, [0, 0, 0, 0]), '3x3')).toThrow(
            'quaternion',
        );
        expect(() =>
            decode(generation, gyroPacket(generation, [32767, 32767, 32767, 32767]), '3x3'),
        ).toThrow('quaternion');
    });
    it('decodes all seven Gen2 history entries without fabricating a timestamp', () => {
        const event = decode(2, batch(255), '3x3')[0];
        expect(event).toEqual({
            kind: 'batch',
            serial: 255,
            moves: [
                { move: 'U', elapsed: 10 },
                { move: "R'", elapsed: 20 },
                { move: 'F', elapsed: 30 },
                { move: "D'", elapsed: 40 },
                { move: 'L', elapsed: 50 },
                { move: "B'", elapsed: 60 },
                { move: 'U', elapsed: 70 },
            ],
        });
        expect(() => decode(2, batch(1, [6]), '3x3')).toThrow('move');
        expect(decode(2, new Uint8Array(16).fill(0xd0), '3x3')).toEqual([{ kind: 'disconnect' }]);
        expect(decode(2, new Uint8Array(20).fill(0x50), '3x3')).toEqual([
            { kind: 'hardware', model: 'PPPPPPPP', gyroscope: false },
        ]);
        expect(decode(2, new Uint8Array(20).fill(0x60), '3x3')).toEqual([]);
        expect(() => decode(2, new Uint8Array(15), '3x3')).toThrow('length');
        expect(() => decode(2, new Uint8Array(21), '3x3')).toThrow('length');
        expect(() => decode(2, batch(1).slice(0, 16), '3x3')).toThrow();
    });
    it.each([3, 4] as const)('decodes Gen%d move clock and full 16-bit counter', (generation) => {
        expect(decode(generation, movePacket(generation, 65535, 0xffffffff, 32, 1), '3x3')).toEqual(
            [{ kind: 'move', serial: 65535, time: 0xffffffff, move: "R'" }],
        );
        expect(() => decode(generation, movePacket(generation, 1, 0, 3), '3x3')).toThrow('move');
        expect(() => decode(generation, movePacket(generation, 1, 0, 2, 2), '3x3')).toThrow('move');
    });
    it('rejects malformed Gen3 headers, lengths and truncation', () => {
        expect(() => decode(3, new Uint8Array(15), '3x3')).toThrow('header');
        expect(() => decode(3, new Uint8Array(256), '3x3')).toThrow('header');
        expect(() => decode(3, new Uint8Array(20), '3x3')).toThrow('header');
        const malformed = movePacket(3, 1, 1);
        malformed[2] = 0;
        expect(() => decode(3, malformed, '3x3')).toThrow('Truncated');
        malformed[2] = 18;
        expect(() => decode(3, malformed, '3x3')).toThrow('Truncated');
        malformed[2] = 6;
        expect(() => decode(3, malformed, '3x3')).toThrow('move length');
        malformed[1] = 0x11;
        expect(decode(3, malformed, '3x3')).toEqual([{ kind: 'disconnect' }]);
        malformed[1] = 0x06;
        expect(decode(3, malformed, '3x3')).toEqual([]);
        malformed[1] = 2;
        expect(() => decode(3, malformed, '3x3')).toThrow();
    });
    it('parses atomic Gen4 multi-TLV transactions, CRC and ignored extension types', () => {
        const joined = packet4(moveFrame(4, 1, 10), moveFrame(4, 2, 20, 8, 1));
        expect(decode(4, joined, '3x3')).toEqual([
            { kind: 'move', serial: 1, time: 10, move: 'U' },
            { kind: 'move', serial: 2, time: 20, move: "F'" },
        ]);
        expect(decode(4, packet4(tlv(0xd2, [0, 0, 0, 0]), tlv(0xea, [0])), '3x3')).toEqual([
            { kind: 'reset', result: 0 },
            { kind: 'disconnect' },
        ]);
        expect(decode(4, packet4(tlv(0xfe, [0, 0x10])), '3x3')).toEqual([]);
        expect(decode(4, batteryPacket(4, 55, 1), '3x3')).toEqual([]);
        joined[0] = 2;
        expect(() => decode(4, joined, '3x3')).toThrow('CRC');
        expect(() => decode(4, new Uint8Array(15), '3x3')).toThrow('length');
        expect(() => decode(4, new Uint8Array(256), '3x3')).toThrow('length');
        expect(() => decode(4, packet4(tlv(1, [0, 0])), '3x3')).toThrow('move length');
        expect(() => decode(4, packet4(new Uint8Array([1, 50])), '3x3')).toThrow('Truncated');
        expect(decode(4, packet4(tlv(0xd2, [1]), tlv(0x11, [3, 0, 0, 0, 0, 0, 0])), '3x3')).toEqual(
            [{ kind: 'reset', result: 1 }],
        );
        expect(decode(4, packet4(tlv(0xd2, [255])), '3x3')).toEqual([
            { kind: 'reset', result: 255 },
        ]);
        expect(() => decode(4, packet4(tlv(0xd2, [0, 0])), '3x3')).toThrow(
            'Truncated GAN Gen4 reset result',
        );
    });
});
