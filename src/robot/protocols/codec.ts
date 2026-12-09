import type { RobotLightingColor, RobotMove } from '../types.js';

const suffix = '-0000-1000-8000-00805f9b34fb';
export const SERVICE = '0000fff0' + suffix;
export const STATUS = '0000fff2' + suffix;
export const MOVES = '0000fff3' + suffix;
export const CONTROL = '0000fff4' + suffix;
export const INFO = '0000180a' + suffix;
export const MODEL = '00002a24' + suffix;
export const PACKET_MOVES = 36;
const codes: readonly RobotMove[] = [
    'R',
    'R2',
    "R'",
    'F',
    'F2',
    "F'",
    'D',
    'D2',
    "D'",
    'L',
    'L2',
    "L'",
    'B',
    'B2',
    "B'",
];

export type RobotProtocolEvent =
    | { readonly type: 'button' }
    | {
          readonly type: 'status';
          readonly lighting: RobotLightingColor | null;
          readonly clawReady: boolean;
      }
    | { readonly type: 'invalidStatus' };

export function encodeMoves(moves: readonly RobotMove[]): Uint8Array {
    if (moves.length < 1 || moves.length > PACKET_MOVES)
        throw new RangeError('Robot packet requires 1 to 36 moves');
    const result = new Uint8Array(18).fill(255);
    moves.forEach((move, index) => {
        const code = codes.indexOf(move);
        if (code < 0) throw new Error('Invalid physical robot move: ' + move);
        const byte = index >>> 1;
        const previous = Number(result[byte]);
        result[byte] = index % 2 === 0 ? (code << 4) | 15 : (previous & 240) | code;
    });
    return result;
}

export function decodeMoves(data: Uint8Array): readonly RobotMove[] {
    if (data.length < 1 || data.length > 18) throw new Error('Invalid robot packet length');
    const moves: RobotMove[] = [];
    let ended = false;
    for (const byte of data) {
        for (const code of [byte >>> 4, byte & 15]) {
            if (code === 15) {
                ended = true;
                continue;
            }
            if (ended) throw new Error('Move after robot packet terminator');
            moves.push(codes[code] as RobotMove);
        }
    }
    return Object.freeze(moves);
}

export function decodeRemaining(data: Uint8Array): number {
    const remaining = data[0];
    if (remaining === undefined || remaining > PACKET_MOVES)
        throw new Error('Invalid robot queue status');
    return remaining;
}

export function lightingCommand(color: RobotLightingColor): Uint8Array {
    switch (color) {
        case 'green':
            return Uint8Array.of(3, 0, 255, 0);
        case 'blue':
            return Uint8Array.of(3, 0, 0, 255);
        default:
            throw new RangeError('Robot lighting color must be green or blue');
    }
}

function decodeLighting(r: number, g: number, b: number): RobotLightingColor | null {
    switch ((r << 16) | (g << 8) | b) {
        case 0x00ff00:
            return 'green';
        case 0x0000ff:
            return 'blue';
        default:
            return null;
    }
}

export function decodeEvent(data: Uint8Array): RobotProtocolEvent | null {
    if (data[0] === 2) return { type: 'button' };
    if (data[0] !== 3) return null;
    const [, r, g, b, , claw] = data;
    if (r === undefined || g === undefined || b === undefined || claw === undefined)
        return { type: 'invalidStatus' };
    return {
        type: 'status',
        lighting: decodeLighting(r, g, b),
        clawReady: claw === 0,
    };
}
