import { readBits } from '../../internal/bits.js';
import { crc16Ccitt } from '../../internal/crc.js';
import type {
    RGB,
    TimerBattery,
    TimerLighting,
    TimerLightingOptions,
    TimerRecord,
    TimerState,
} from '../types.js';

const uuid = (id: string): string => `0000${id}-0000-1000-8000-00805f9b34fb`;
export const SERVICE = uuid('fff0');
export const EVENTS = uuid('fff5');
export const SETTINGS = uuid('fff7');
export const RECENT = uuid('fff2');
export const RECENT_TAIL = uuid('fff3');

export type TimingFrame =
    | { kind: 'state'; state: TimerState; time: number | null }
    | { kind: 'current'; running: boolean; time: number | null }
    | { kind: 'lowBattery' }
    | { kind: 'ignored' };

export type RecordFields = Omit<TimerRecord, 'year'>;
export type SettingsFrame =
    | { kind: 'clock' | 'delete'; success: boolean }
    | { kind: 'lighting'; value: TimerLighting }
    | { kind: 'battery'; value: TimerBattery }
    | { kind: 'count'; count: number }
    | { kind: 'year'; year: number }
    | { kind: 'records'; index: number; records: readonly RecordFields[] }
    | { kind: 'ignored' };

function duration(bytes: Uint8Array, offset: number): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const minutes = view.getUint8(offset);
    const seconds = view.getUint8(offset + 1);
    const milliseconds = view.getUint16(offset + 2, true);
    if (seconds >= 60 || milliseconds >= 1000) throw new RangeError('Invalid timer duration');
    return minutes * 60000 + seconds * 1000 + milliseconds;
}

export function recentHead(data: Uint8Array): readonly number[] {
    if (data.length < 16) throw new RangeError('Truncated timer recent times');
    return Object.freeze(Array.from({ length: 4 }, (_, i) => duration(data, i * 4)));
}

function recentTail(data: Uint8Array): readonly [number, number, number] {
    if (data.length < 12) throw new RangeError('Truncated timer recent history');
    return [duration(data, 0), duration(data, 4), duration(data, 8)];
}

export function recentTimes(head: Uint8Array, tail: Uint8Array): readonly number[] {
    const [fourth, fifth] = recentTail(tail);
    return Object.freeze(
        [...recentHead(head), fourth, fifth].filter((time) => time > 0).slice(0, 5),
    );
}

export function recentAo5(data: Uint8Array): number | null {
    const [, , time] = recentTail(data);
    return time === 0 ? null : time;
}

export function timingCommand(opcode: 1 | 2): Uint8Array {
    const body = Uint8Array.of(opcode);
    const crc = crc16Ccitt(body);
    return Uint8Array.of(0xfe, 3, opcode, crc & 255, crc >>> 8);
}

export function decodeTiming(data: Uint8Array): TimingFrame {
    if (data.length < 5 || data[0] !== 0xfe) throw new RangeError('Invalid timer header');
    if (data[1] !== data.length - 2 && !(data[2] === 3 && data[1] === 4 && data.length === 10))
        throw new RangeError('Invalid timer length');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (crc16Ccitt(data.subarray(2, -2)) !== view.getUint16(data.length - 2, true))
        throw new RangeError('Timer CRC mismatch');
    const opcode = data[2];
    if (opcode !== 1 && opcode !== 3) return { kind: 'ignored' };
    if (data.length !== 6 && data.length !== 10) throw new RangeError('Invalid timer event length');
    const status = view.getUint8(3);
    const time = data.length === 10 ? duration(data, 4) : null;
    if (opcode === 3) return { kind: 'current', running: status === 1, time };
    if (status === 8) return { kind: 'lowBattery' };
    const states: readonly TimerState[] = [
        'ready',
        'handsOff',
        'running',
        'stopped',
        'idle',
        'handsOn',
        'finished',
    ];
    const state = states[status - 1];
    return state === undefined ? { kind: 'ignored' } : { kind: 'state', state, time };
}

export function decodeSettings(data: Uint8Array): SettingsFrame {
    let position = 0;
    const read = (width: number): number => {
        const value = readBits(data, position, width);
        position += width;
        return value;
    };
    const rgb = (): RGB => Object.freeze({ r: read(8), g: read(8), b: read(8) });
    switch (read(3)) {
        case 0:
            return { kind: 'clock', success: read(1) === 1 };
        case 1: {
            const current = read(5);
            const presets = Object.freeze(
                Array.from({ length: 2 }, () =>
                    Object.freeze({
                        mode: read(8),
                        touchColor: rgb(),
                        timingColor: rgb(),
                    }),
                ),
            );
            return { kind: 'lighting', value: Object.freeze({ current, presets }) };
        }
        case 2: {
            const voltage = read(13),
                type = read(8),
                percent = read(8);
            if (percent > 100) throw new RangeError('Invalid timer battery percentage');
            return { kind: 'battery', value: Object.freeze({ voltage, type, percent }) };
        }
        case 3:
            return { kind: 'count', count: read(14) };
        case 4:
            return { kind: 'year', year: 2022 + read(6) };
        case 5: {
            const index = read(8),
                count = read(2);
            const records = Array.from({ length: count }, () => {
                const month = read(4),
                    day = read(5),
                    hour = read(5),
                    minute = read(6),
                    second = read(6),
                    time = read(23);
                if (
                    month < 1 ||
                    month > 12 ||
                    day < 1 ||
                    day > 31 ||
                    hour > 23 ||
                    minute > 59 ||
                    second > 59
                )
                    throw new RangeError('Invalid timer record date');
                return { month, day, hour, minute, second, time };
            });
            return { kind: 'records', index, records };
        }
        case 6:
            return { kind: 'delete', success: read(1) === 1 };
        default:
            return { kind: 'ignored' };
    }
}

export function lightingCommand(options: TimerLightingOptions): Uint8Array {
    const { brightness, effect, touchColor, timingColor } = options;
    if (![1, 2, 3].includes(brightness) || ![1, 2, 3].includes(effect))
        throw new RangeError('Timer lighting brightness and effect must be 1–3');
    const values = [
        touchColor.r,
        touchColor.g,
        touchColor.b,
        timingColor.r,
        timingColor.g,
        timingColor.b,
    ];
    if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 255))
        throw new RangeError('Timer lighting colors must be bytes');
    return Uint8Array.of(1, brightness + (effect - 1) * 3, ...values);
}

export function clockCommand(date: Date): Uint8Array {
    const year = date.getFullYear() - 2022;
    if (!Number.isFinite(year) || year < 0 || year > 63)
        throw new RangeError('Unsupported timer date');
    return Uint8Array.of(
        0,
        year,
        date.getMonth() + 1,
        date.getDate(),
        date.getHours(),
        date.getMinutes(),
        date.getSeconds(),
    );
}
