import { readBits } from '../../internal/bits.js';
import { crc16Ccitt } from '../../internal/crc.js';
import { stateFromCubies } from '../state/common.js';
import type { CubeState, Face, Move, Puzzle, Quaternion } from '../types.js';

export type Generation = 2 | 3 | 4;
export type Decoded<P extends Puzzle> =
    | { kind: 'state'; state: CubeState<P>; serial: number }
    | { kind: 'move'; move: Move; serial: number; time: number }
    | { kind: 'batch'; serial: number; moves: ReadonlyArray<{ move: Move; elapsed: number }> }
    | { kind: 'gyro'; rotation: Quaternion }
    | { kind: 'battery'; level: number }
    | { kind: 'hardware'; model: string; gyroscope?: boolean }
    | { kind: 'reset'; result: number | null }
    | { kind: 'disconnect' };
export type RequestKind = 'state' | 'battery' | 'reset' | 'hardware';

export const SERVICES = {
    2: '6e400001-b5a3-f393-e0a9-e50e24dc4179',
    3: '8653000a-43e6-47b7-9cb0-5fc21d4ae340',
    4: '00000010-0000-fff7-fff6-fff5fff4fff0',
} as const;
export const NOTIFICATIONS = {
    2: '28be4cb6-cd67-11e9-a32f-2a2ae2dbcce4',
    3: '8653000b-43e6-47b7-9cb0-5fc21d4ae340',
    4: '0000fff6-0000-1000-8000-00805f9b34fb',
} as const;
export const COMMANDS = {
    2: '28be4a4a-cd67-11e9-a32f-2a2ae2dbcce4',
    3: '8653000c-43e6-47b7-9cb0-5fc21d4ae340',
    4: '0000fff5-0000-1000-8000-00805f9b34fb',
} as const;
export const COMMAND_251 = '0000fff7-0000-1000-8000-00805f9b34fb';

export function command(generation: Generation, kind: RequestKind): Uint8Array {
    const reset = [0x05, 0x39, 0x77, 0, 0, 1, 0x23, 0x45, 0x67, 0x89, 0xab, 0, 0];
    const prefixes = {
        2: { state: [4], battery: [9], hardware: [5], reset: [0x0a, ...reset] },
        3: {
            state: [0x68, 1],
            battery: [0x68, 7],
            hardware: [0x68, 4],
            reset: [0x68, 5, ...reset],
        },
        4: {
            state: [0xdd, 4, 0, 0xed, 0, 0],
            battery: [0xdd, 4, 0, 0xef, 0, 0],
            hardware: [0xdf, 3, 0, 0, 0],
            reset: [0xd2, 0x0d, ...reset],
        },
    };
    const result = new Uint8Array(generation === 3 ? 16 : 20);
    result.set(prefixes[generation][kind]);
    return result;
}

function little(data: Uint8Array, byte: number, width: 2 | 4): number {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return width === 2 ? view.getUint16(byte, true) : view.getUint32(byte, true);
}

function move(face: number, direction: number): Move {
    const faces: readonly Face[] = ['U', 'R', 'F', 'D', 'L', 'B'];
    const name = faces[face];
    if (name === undefined || direction > 1) throw new RangeError('Invalid GAN move');
    return `${name}${direction === 1 ? "'" : ''}`;
}

function quaternion(data: Uint8Array, offset: number): Quaternion {
    const component = (bit: number): number => {
        const value = readBits(data, bit, 16);
        return ((value & 0x7fff) / 0x7fff) * (value & 0x8000 ? -1 : 1);
    };
    const w = component(offset),
        x = component(offset + 16);
    const y = component(offset + 32),
        z = component(offset + 48);
    const norm = Math.hypot(w, x, y, z);
    if (norm < 0.8 || norm > 1.2) throw new RangeError('Invalid GAN quaternion');
    return Object.freeze({ x: x / norm, y: z / norm, z: -y / norm, w: w / norm });
}

function state<P extends Puzzle>(data: Uint8Array, generation: Generation, puzzle: P): Decoded<P> {
    const offset = generation === 2 ? 12 : generation === 3 ? 40 : 32;
    const cp = Array.from({ length: 7 }, (_, i) => readBits(data, offset + 3 * i, 3));
    cp.push(28 - cp.reduce((a, b) => a + b, 0));
    const co = Array.from({ length: generation === 2 ? 7 : 8 }, (_, i) =>
        readBits(data, offset + 21 + 2 * i, 2),
    );
    if (generation === 2) co.push((3 - (co.reduce((a, b) => a + b, 0) % 3)) % 3);
    const serial =
        generation === 2 ? readBits(data, 4, 8) : little(data, generation === 3 ? 3 : 2, 2);
    if (puzzle === '2x2')
        return { kind: 'state', serial, state: stateFromCubies(puzzle, { cp, co }) };
    const edgeOffset = offset + (generation === 2 ? 35 : 37);
    const ep = Array.from({ length: 11 }, (_, i) => readBits(data, edgeOffset + 4 * i, 4));
    ep.push(66 - ep.reduce((a, b) => a + b, 0));
    const eo = Array.from({ length: generation === 2 ? 11 : 12 }, (_, i) =>
        readBits(data, edgeOffset + 44 + i, 1),
    );
    if (generation === 2) eo.push(eo.reduce((a, b) => a + b, 0) % 2);
    return { kind: 'state', serial, state: stateFromCubies(puzzle, { cp, co, ep, eo }) };
}

function battery<P extends Puzzle>(level: number): Decoded<P> {
    if (level > 100) throw new RangeError('Invalid GAN battery level');
    return { kind: 'battery', level };
}

function model(data: Uint8Array): string {
    return new TextDecoder().decode(data).replace(/\0/g, '').trim();
}

function gen2<P extends Puzzle>(data: Uint8Array, puzzle: P, gyroscope: boolean): Decoded<P>[] {
    if (data.length < 16 || data.length > 20)
        throw new RangeError('Invalid GAN Gen2 packet length');
    switch (readBits(data, 0, 4)) {
        case 1:
            return gyroscope ? [{ kind: 'gyro', rotation: quaternion(data, 4) }] : [];
        case 2:
            return [
                {
                    kind: 'batch',
                    serial: readBits(data, 4, 8),
                    moves: Array.from({ length: 7 }, (_, i) => ({
                        move: move(readBits(data, 12 + i * 5, 4), readBits(data, 16 + i * 5, 1)),
                        elapsed: readBits(data, 47 + i * 16, 16),
                    })),
                },
            ];
        case 4:
            return [state(data, 2, puzzle)];
        case 5:
            return [
                {
                    kind: 'hardware',
                    model: model(data.subarray(5, 13)),
                    gyroscope: readBits(data, 104, 1) === 1,
                },
            ];
        case 9:
            return [battery(readBits(data, 8, 8))];
        case 0x0d:
            return [{ kind: 'disconnect' }];
        default:
            return [];
    }
}

function gen3<P extends Puzzle>(data: Uint8Array, puzzle: P): Decoded<P>[] {
    if (data.length < 16 || data.length > 255 || data[0] !== 0x55)
        throw new RangeError('Invalid GAN Gen3 header');
    const length = readBits(data, 16, 8);
    if (length === 0 || length > data.length - 3) throw new RangeError('Truncated GAN Gen3 event');
    const frame = data.slice(0, length + 3);
    switch (frame[1]) {
        case 1:
            if (length !== 7) throw new RangeError('Invalid GAN Gen3 move length');
            return [
                {
                    kind: 'move',
                    serial: little(frame, 7, 2),
                    time: little(frame, 3, 4),
                    move: move(
                        [2, 32, 8, 1, 16, 4].indexOf(readBits(frame, 74, 6)),
                        readBits(frame, 72, 2),
                    ),
                },
            ];
        case 2:
            return [state(frame, 3, puzzle)];
        case 7:
            if (frame.length < 11) return [];
            return [{ kind: 'hardware', model: model(frame.subarray(4, 9)) }];
        case 0x10:
            return [battery(readBits(frame, 24, 8))];
        case 0x11:
            return [{ kind: 'disconnect' }];
        default:
            return [];
    }
}

function gen4<P extends Puzzle>(data: Uint8Array, puzzle: P, gyroscope: boolean): Decoded<P>[] {
    if (data.length < 16 || data.length > 255)
        throw new RangeError('Invalid GAN Gen4 packet length');
    if (crc16Ccitt(data.subarray(0, -2)) !== little(data, data.length - 2, 2)) {
        throw new RangeError('GAN Gen4 CRC mismatch');
    }
    const decoded: Decoded<P>[] = [];
    let offset = 0;
    while (offset < data.length - 2) {
        if (data.subarray(offset, -2).every((byte) => byte === 0)) break;
        const opcode = readBits(data, offset * 8, 8);
        const length = readBits(data, (offset + 1) * 8, 8);
        if (offset + length + 2 > data.length - 2) throw new RangeError('Truncated GAN Gen4 event');
        const frame = data.slice(offset, offset + length + 2);
        switch (opcode) {
            case 1:
                if (length !== 7) throw new RangeError('Invalid GAN Gen4 move length');
                decoded.push({
                    kind: 'move',
                    serial: little(frame, 6, 2),
                    time: little(frame, 2, 4),
                    move: move(
                        [2, 32, 8, 1, 16, 4].indexOf(readBits(frame, 66, 6)),
                        readBits(frame, 64, 2),
                    ),
                });
                break;
            case 0xed:
                decoded.push(state(frame, 4, puzzle));
                break;
            case 0xec:
                if (gyroscope) decoded.push({ kind: 'gyro', rotation: quaternion(frame, 16) });
                break;
            case 0xfc:
                if (length > 1) decoded.push({ kind: 'hardware', model: model(frame.subarray(3)) });
                break;
            case 0xef:
                if (readBits(frame, 16, 8) === 0)
                    decoded.push(battery(readBits(frame, (1 + length) * 8, 8)));
                break;
            case 0xd2:
                if (length !== 1 && length < 4)
                    throw new RangeError('Truncated GAN Gen4 reset result');
                decoded.push({
                    kind: 'reset',
                    result: length === 1 ? readBits(frame, 16, 8) : little(frame, 2, 4),
                });
                break;
            case 0xea:
                decoded.push({ kind: 'disconnect' });
                break;
        }
        offset += length + 2;
    }
    return decoded;
}

export function decode<P extends Puzzle>(
    generation: Generation,
    data: Uint8Array,
    puzzle: P,
    gyroscope = true,
): Decoded<P>[] {
    if (generation === 2) return gen2(data, puzzle, gyroscope);
    if (generation === 3) return gen3(data, puzzle);
    return gen4(data, puzzle, gyroscope);
}
