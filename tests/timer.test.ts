import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GanTimerV1, GanTimerV2 } from '../src/index.js';
import { TimerCore as GanTimer } from '../src/timer/core.js';
import { TimerProtocolSession } from '../src/timer/protocols/shared.js';
import {
    EVENTS,
    RECENT,
    RECENT_TAIL,
    SETTINGS,
    SERVICE,
    decodeTiming,
    decodeSettings,
    recentTimes,
    recentHead,
    recentAo5,
    timingCommand,
    lightingCommand,
    clockCommand,
} from '../src/timer/protocols/codec.js';
import { crc16Ccitt } from '../src/internal/crc.js';
import type { BleTransport } from '../src/transport/transport.js';
import type { TimerLightingOptions, TimerBattery } from '../src/timer/types.js';
import type { Unsubscribe } from '../src/types.js';

function packet(...body: number[]): Uint8Array {
    const crc = crc16Ccitt(Uint8Array.from(body));
    return Uint8Array.of(0xfe, body.length + 2, ...body, crc & 255, crc >>> 8);
}
function bits(...fields: [number, number][]): Uint8Array {
    const binary = fields.map(([value, width]) => value.toString(2).padStart(width, '0')).join('');
    return Uint8Array.from(
        binary
            .padEnd(Math.ceil(binary.length / 8) * 8, '0')
            .match(/.{8}/g)
            ?.map((value) => parseInt(value, 2)) ?? [],
    );
}
const battery = bits([2, 3], [3700, 13], [1, 8], [76, 8]);
const lighting = Uint8Array.of(0x21, 1, 1, 2, 3, 4, 5, 6, 9, 7, 8, 9, 10, 11, 12);
const options: TimerLightingOptions = {
    brightness: 3,
    effect: 2,
    touchColor: { r: 10, g: 20, b: 30 },
    timingColor: { r: 40, g: 50, b: 60 },
};
const record = (month = 12, day = 9, hour = 12, minute = 30, second = 20, time = 2387) =>
    bits(
        [5, 3],
        [7, 8],
        [1, 2],
        [month, 4],
        [day, 5],
        [hour, 5],
        [minute, 6],
        [second, 6],
        [time, 23],
    );
const recent = Uint8Array.of(0, 2, 0x83, 1, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const recentTail = new Uint8Array(12);
const count = (n: number) => bits([3, 3], [n, 14]);
const year = bits([4, 3], [4, 6]);
const missing = () => Object.assign(new Error('Missing characteristic'), { name: 'NotFoundError' });

class Transport implements BleTransport {
    readonly callbacks = new Map<string, (data: Uint8Array) => void>();
    readonly oldCallbacks: ((data: Uint8Array) => void)[] = [];
    readonly disconnects = new Set<() => void>();
    settings = true;
    async hasCharacteristic(service: string, characteristic: string): Promise<boolean> {
        return (
            service === SERVICE &&
            (characteristic === EVENTS ||
                characteristic === RECENT ||
                characteristic === RECENT_TAIL ||
                (characteristic === SETTINGS && this.settings))
        );
    }
    count = 1;
    response: ((channel: string, data: Uint8Array) => void) | null = null;
    connect = vi.fn(async (): Promise<void> => {});
    disconnect = vi.fn(async (): Promise<void> => {
        this.drop();
    });
    read = vi.fn(async (service: string, characteristic: string): Promise<Uint8Array> => {
        expect(service).toBe(SERVICE);
        if (characteristic === RECENT_TAIL) return recentTail;
        expect(characteristic).toBe(RECENT);
        return recent;
    });
    subscribe = vi.fn(
        async (
            service: string,
            channel: string,
            callback: (data: Uint8Array) => void,
        ): Promise<Unsubscribe> => {
            expect(service).toBe(SERVICE);
            if (channel === SETTINGS && !this.settings) throw missing();
            this.callbacks.set(channel, callback);
            this.oldCallbacks.push(callback);
            return () => {
                this.callbacks.delete(channel);
            };
        },
    );
    onDisconnect = vi.fn((cb: () => void): Unsubscribe => {
        this.disconnects.add(cb);
        return () => {
            this.disconnects.delete(cb);
        };
    });
    emit(channel: string, data: Uint8Array) {
        this.callbacks.get(channel)?.(data);
    }
    drop() {
        for (const cb of [...this.disconnects]) cb();
    }
    write = vi.fn(
        async (service: string, channel: string, data: Uint8Array, ack: boolean): Promise<void> => {
            expect(service).toBe(SERVICE);
            expect(ack).toBe(true);
            if (this.response) {
                this.response(channel, data);
                return;
            }
            if (channel === EVENTS) this.emit(EVENTS, packet(3, 0));
            else if (data[0] === 2) this.emit(SETTINGS, battery);
            else if (data[0] === 1 && data[1] === 0) this.emit(SETTINGS, lighting);
            else if (data[0] === 3 && data[1] === 2) this.emit(SETTINGS, count(this.count));
            else if (data[0] === 3 && data[1] === 1) {
                this.emit(SETTINGS, year);
                this.emit(SETTINGS, record());
            } else if (data[0] === 6) {
                this.count = 0;
                this.emit(SETTINGS, Uint8Array.of(0xd0));
            } else if (data[0] === 0) this.emit(SETTINGS, Uint8Array.of(0x10));
        },
    );
}
function fixture(gen: 1 | 2 = 2) {
    const transport = new Transport();
    transport.settings = gen === 2;
    const protocol = new TimerProtocolSession(gen === 2);
    const timer = new GanTimer(transport, protocol);
    return { transport, protocol, timer };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('timer wire format', () => {
    it('replays the independently published physical timer trace including reset payload', async () => {
        const { timer, transport } = fixture(1);
        const starts = vi.fn(),
            stops = vi.fn(),
            states = vi.fn();
        timer.onStart(starts);
        timer.onStop(stops);
        timer.onStateChange(states);
        await timer.connect();
        const frames = [
            'fe 08 01 05 00 00 00 00 e7 68',
            'fe 04 01 06 f8 4e',
            'fe 04 01 02 7c 0e',
            'fe 04 01 06 f8 4e',
            'fe 04 01 01 1f 3e',
            'fe 04 01 03 5d 1e',
            'fe 08 01 04 00 02 83 01 3c f2',
            'fe 04 01 07 d9 5e',
            'fe 08 01 05 00 02 83 01 6d 58',
        ];
        for (const frame of frames)
            transport.emit(
                EVENTS,
                Uint8Array.from(frame.split(' ').map((value) => parseInt(value, 16))),
            );
        expect(starts).toHaveBeenCalledOnce();
        expect(stops).toHaveBeenCalledExactlyOnceWith(2387);
        expect(states.mock.calls.flat()).toEqual([
            'idle',
            'handsOn',
            'handsOff',
            'handsOn',
            'ready',
            'running',
            'stopped',
            'finished',
            'idle',
        ]);
        expect(timer.elapsed).toBe(0);
        await timer.disconnect();
    });

    it('decodes a published stop and the common state notifications', () => {
        expect(decodeTiming(Uint8Array.of(0xfe, 8, 1, 4, 0, 2, 0x83, 1, 0x3c, 0xf2))).toEqual({
            kind: 'state',
            state: 'stopped',
            time: 2387,
        });
        const states = ['ready', 'handsOff', 'running', 'stopped', 'idle', 'handsOn', 'finished'];
        for (const [i, state] of states.entries())
            expect(decodeTiming(packet(1, i + 1))).toEqual({ kind: 'state', state, time: null });
        expect(decodeTiming(packet(1, 8))).toEqual({ kind: 'lowBattery' });
        expect(decodeTiming(packet(1, 99))).toEqual({ kind: 'ignored' });
        expect(decodeTiming(packet(3, 1, 0, 2, 0x83, 1))).toEqual({
            kind: 'current',
            running: true,
            time: 2387,
        });
        expect(decodeTiming(packet(3, 0))).toEqual({ kind: 'current', running: false, time: null });
        expect(decodeTiming(packet(2, 1))).toEqual({ kind: 'ignored' });
        expect(timingCommand(2)).toEqual(packet(2));
        expect(timingCommand(1)).toEqual(packet(1));
        expect(recentHead(recent)).toEqual([2387, 3000, 0, 0]);
        expect(recentTimes(recent, recentTail)).toEqual([2387, 3000]);
        expect(recentAo5(recentTail)).toBeNull();
        expect(recentHead(Uint8Array.of(...recent, 0))).toEqual([2387, 3000, 0, 0]);
    });
    it('accepts the physical V1 current reply with a short declared length and full CRC', () => {
        const observed = Uint8Array.of(0xfe, 4, 3, 0, 0, 0, 0, 0, 0xf0, 0xc0);
        expect(decodeTiming(observed)).toEqual({ kind: 'current', running: false, time: 0 });
        const running = packet(3, 1, 0, 2, 0x83, 1);
        running[1] = 4;
        expect(decodeTiming(running)).toEqual({ kind: 'current', running: true, time: 2387 });
        const corrupt = observed.slice();
        corrupt[4] = 1;
        expect(() => decodeTiming(corrupt)).toThrow('CRC');
        const wrongOpcode = packet(1, 4, 0, 2, 0x83, 1);
        wrongOpcode[1] = 4;
        expect(() => decodeTiming(wrongOpcode)).toThrow('length');
        const wrongLength = observed.slice();
        wrongLength[1] = 5;
        expect(() => decodeTiming(wrongLength)).toThrow('length');
        expect(() => decodeTiming(observed.subarray(0, 9))).toThrow('length');
    });
    it('connects to V1 without FFF7 using the captured current reply before write completion', async () => {
        const { timer, transport } = fixture(1);
        transport.settings = false;
        const changes = vi.fn();
        const starts = vi.fn();
        const stops = vi.fn();
        timer.onConnectionChange(changes);
        timer.onStart(starts);
        timer.onStop(stops);
        transport.response = (channel, data) => {
            expect(channel).toBe(EVENTS);
            expect(data).toEqual(Uint8Array.of(0xfe, 3, 2, 0xb2, 0xc1));
            transport.emit(EVENTS, Uint8Array.of(0xfe, 4, 3, 0, 0, 0, 0, 0, 0xf0, 0xc0));
        };
        await timer.connect();
        expect(timer.connectionState).toBe('connected');

        expect(timer.state).toBeNull();
        expect(transport.disconnect).not.toHaveBeenCalled();
        expect(changes.mock.calls.flat()).toEqual(['connecting', 'connected']);
        transport.emit(EVENTS, packet(1, 3));
        transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
        expect(starts).toHaveBeenCalledOnce();
        expect(stops).toHaveBeenCalledExactlyOnceWith(2387);
        await timer.disconnect();
    });
    it('replays V1 notifications with repeated idle and ready and no handsOn', async () => {
        const { timer, transport } = fixture(1);
        transport.settings = false;
        const states = vi.fn(),
            starts = vi.fn(),
            stops = vi.fn();
        timer.onStateChange(states);
        timer.onStart(starts);
        timer.onStop(stops);
        await timer.connect();
        const emit = (hex: string) =>
            transport.emit(
                EVENTS,
                Uint8Array.from(hex.split(' ').map((value) => parseInt(value, 16))),
            );
        emit('FE 08 01 05 00 00 00 00 E7 68');
        emit('FE 08 01 05 00 00 00 00 E7 68');
        emit('FE 04 01 02 7C 0E');
        expect(timer.elapsed).toBe(0);
        for (let i = 0; i < 30; i++) emit('FE 04 01 01 1F 3E');
        expect(timer.state).toBe('ready');
        expect(timer.elapsed).toBe(0);
        emit('FE 04 01 03 5D 1E');
        await vi.advanceTimersByTimeAsync(1000);
        expect(timer.elapsed).toBe(1000);
        emit('FE 08 01 04 00 01 22 02 40 B5');
        emit('FE 04 01 07 D9 5E');
        expect(timer.elapsed).toBe(1546);
        emit('FE 08 01 05 00 01 22 02 11 1F');
        expect(timer.elapsed).toBe(0);
        expect(states.mock.calls.flat()).toEqual([
            'idle',
            'idle',
            'handsOff',
            ...Array(30).fill('ready'),
            'running',
            'stopped',
            'finished',
            'idle',
        ]);
        expect(starts).toHaveBeenCalledOnce();
        expect(stops).toHaveBeenCalledExactlyOnceWith(1546);
        await timer.disconnect();
    });
    it('rejects incorrect headers, lengths, CRC and impossible durations', () => {
        expect(() => decodeTiming(new Uint8Array())).toThrow('header');
        expect(() => decodeTiming(Uint8Array.of(0, 3, 1, 0, 0))).toThrow('header');
        expect(() => decodeTiming(Uint8Array.of(0xfe, 4, 1, 0, 0))).toThrow('length');
        expect(() => decodeTiming(Uint8Array.of(0xfe, 3, 1, 0, 0))).toThrow('CRC');
        expect(() => decodeTiming(packet(1))).toThrow('event length');
        expect(() => decodeTiming(packet(1, 4, 0, 60, 0, 0))).toThrow('duration');
        expect(() => decodeTiming(packet(1, 4, 0, 1, 0xe8, 3))).toThrow('duration');
        expect(() => recentHead(new Uint8Array(15))).toThrow('Truncated');
        expect(() => recentTimes(recent, new Uint8Array(11))).toThrow('Truncated');
        expect(() => recentAo5(new Uint8Array(11))).toThrow('Truncated');
    });
    it('decodes every settings opcode and encodes all nine lighting modes', () => {
        expect(decodeSettings(Uint8Array.of(0x10))).toEqual({ kind: 'clock', success: true });
        expect(decodeSettings(Uint8Array.of(0))).toEqual({ kind: 'clock', success: false });
        expect(decodeSettings(Uint8Array.of(0xd0))).toEqual({ kind: 'delete', success: true });
        expect(decodeSettings(Uint8Array.of(0xc0))).toEqual({ kind: 'delete', success: false });
        expect(decodeSettings(Uint8Array.of(0xe0))).toEqual({ kind: 'ignored' });
        expect(decodeSettings(battery)).toEqual({
            kind: 'battery',
            value: { voltage: 3700, type: 1, percent: 76 },
        });
        expect(decodeSettings(count(16383))).toEqual({ kind: 'count', count: 16383 });
        expect(decodeSettings(year)).toEqual({ kind: 'year', year: 2026 });
        expect(decodeSettings(record())).toEqual({
            kind: 'records',
            index: 7,
            records: [{ month: 12, day: 9, hour: 12, minute: 30, second: 20, time: 2387 }],
        });
        expect(decodeSettings(lighting)).toMatchObject({
            kind: 'lighting',
            value: {
                current: 1,
                presets: [
                    {
                        mode: 1,
                        touchColor: { r: 1, g: 2, b: 3 },
                        timingColor: { r: 4, g: 5, b: 6 },
                    },
                    { mode: 9 },
                ],
            },
        });
        for (const brightness of [1, 2, 3] as const)
            for (const effect of [1, 2, 3] as const)
                expect([...lightingCommand({ ...options, brightness, effect })]).toEqual([
                    1,
                    brightness + (effect - 1) * 3,
                    10,
                    20,
                    30,
                    40,
                    50,
                    60,
                ]);
        expect([...clockCommand(new Date(2026, 11, 9, 12, 30, 20))]).toEqual([
            0, 4, 12, 9, 12, 30, 20,
        ]);
    });
    it('rejects truncated or invalid settings and commands', () => {
        expect(() => decodeSettings(Uint8Array.of(0x20))).toThrow();
        expect(() => decodeSettings(bits([2, 3], [3700, 13], [1, 8], [101, 8]))).toThrow('battery');
        for (const args of [
            [0, 9, 12, 30, 20],
            [13, 9, 12, 30, 20],
            [12, 0, 12, 30, 20],
            [12, 0, 12, 30, 20],
            [12, 9, 24, 30, 20],
            [12, 9, 12, 60, 20],
            [12, 9, 12, 30, 60],
        ] as const)
            expect(() => decodeSettings(record(...args))).toThrow('date');
        expect(() => lightingCommand({ ...options, brightness: 0 as 1 })).toThrow('1–3');
        expect(() => lightingCommand({ ...options, effect: 4 as 3 })).toThrow('1–3');
        for (const r of [-1, 256, 0.5])
            expect(() => lightingCommand({ ...options, touchColor: { r, g: 0, b: 0 } })).toThrow(
                'bytes',
            );
        for (const date of [new Date(NaN), new Date(2021, 0, 1), new Date(2086, 0, 1)])
            expect(() => clockCommand(date)).toThrow('date');
    });
});

describe('standalone GAN timer', () => {
    it.each([1, 2] as const)(
        'supports generation %s with independent timing and settings',
        async (gen) => {
            const { timer, transport } = fixture(gen);
            const states = vi.fn(),
                starts = vi.fn(),
                stops = vi.fn(),
                connections = vi.fn(),
                batteries = vi.fn();
            const off = timer.onStateChange(states);
            timer.onStart(starts);
            timer.onStop(stops);
            timer.onConnectionChange(connections);
            timer.onBatteryChange(batteries);
            expect(timer.state).toBeNull();
            expect(timer.elapsed).toBeNull();
            expect(timer.battery).toBeNull();
            expect(timer.batteryInfo).toBeNull();

            await timer.disconnect();
            const first = timer.connect();
            expect(timer.connect()).toBe(first);
            await first;
            await timer.connect();
            expect(timer.connectionState).toBe('connected');
            expect(timer.state).toBeNull();
            expect(timer.battery).toBe(gen === 2 ? 76 : null);
            expect(timer.batteryInfo).toEqual(
                gen === 2 ? { voltage: 3700, type: 1, percent: 76 } : null,
            );

            for (const n of [5, 6, 2, 6, 1, 3, 3]) transport.emit(EVENTS, packet(1, n));
            expect(starts).toHaveBeenCalledTimes(1);
            expect(timer.state).toBe('running');
            await vi.advanceTimersByTimeAsync(500);
            expect(timer.elapsed).toBeGreaterThanOrEqual(500);
            transport.emit(EVENTS, packet(1, 3, 0, 1, 0, 0));
            transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            transport.emit(EVENTS, packet(1, 4));
            transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            expect(stops).toHaveBeenCalledExactlyOnceWith(2387);
            expect(timer.elapsed).toBe(2387);
            transport.emit(EVENTS, packet(1, 7));
            expect(timer.elapsed).toBe(2387);
            transport.emit(EVENTS, packet(1, 5));
            expect(timer.elapsed).toBe(0);
            expect(await timer.getRecentTimes()).toEqual([2387, 3000]);
            expect(await timer.getAo5()).toBeNull();
            if (gen === 2) {
                expect(await timer.getLighting()).toMatchObject({ current: 1 });
                await timer.setLighting(options);
                expect(transport.write).toHaveBeenCalledWith(
                    SERVICE,
                    SETTINGS,
                    lightingCommand(options),
                    true,
                );
                await timer.setClock(new Date(2026, 11, 9, 12, 30, 20));
                expect(await timer.getRecordCount()).toBe(1);
                expect(await timer.getRecords()).toEqual({
                    expectedCount: 1,
                    records: [
                        {
                            year: 2026,
                            month: 12,
                            day: 9,
                            hour: 12,
                            minute: 30,
                            second: 20,
                            time: 2387,
                        },
                    ],
                    verification: 'count-only',
                });

                await expect(
                    timer.clearRecords({ confirmDeletion: false as true }),
                ).rejects.toThrow('Confirm');
                await timer.clearRecords({ confirmDeletion: true });
                expect(await timer.getRecords()).toEqual({
                    expectedCount: 0,
                    records: [],
                    verification: 'count-only',
                });
            }
            await vi.advanceTimersByTimeAsync(60000);
            if (gen === 2) expect(batteries).toHaveBeenCalledExactlyOnceWith(76);
            else expect(batteries).not.toHaveBeenCalled();
            off();
            off();
            const closed = timer.disconnect();
            expect(timer.disconnect()).toBe(closed);
            await closed;
            expect(timer.connectionState).toBe('disconnected');
            expect(timer.state).toBeNull();
            expect(timer.battery).toBeNull();
            expect(transport.callbacks.size).toBe(0);
            expect(transport.disconnects.size).toBe(0);
            expect(connections.mock.calls.flat()).toEqual([
                'connecting',
                'connected',
                'disconnected',
            ]);
            expect(vi.getTimerCount()).toBe(0);
            await expect(timer.getRecentTimes()).rejects.toThrow('not connected');
            await expect(timer.getAo5()).rejects.toThrow('not connected');
        },
    );
    it('supports basic timing without FFF7 and never invents a stop result', async () => {
        const { timer, transport } = fixture(1);
        transport.settings = false;
        await timer.connect();

        expect(timer.battery).toBeNull();
        const stop = vi.fn(),
            start = vi.fn();
        timer.onStop(stop);
        timer.onStart(start);
        transport.emit(EVENTS, packet(1, 3));
        transport.emit(EVENTS, packet(1, 4));
        expect(timer.elapsed).toBeNull();
        expect(stop).not.toHaveBeenCalled();
        transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
        expect(stop).toHaveBeenCalledExactlyOnceWith(2387);
        transport.emit(EVENTS, packet(1, 3));
        transport.emit(EVENTS, packet(1, 7));
        expect(timer.elapsed).toBeNull();
        await timer.disconnect();
    });
    it('can join a running timer without fabricating a start', async () => {
        const { timer, transport } = fixture();
        transport.response = (channel) => {
            if (channel === EVENTS) transport.emit(EVENTS, packet(3, 1, 0, 2, 0x83, 1));
            else transport.emit(SETTINGS, battery);
        };
        const start = vi.fn();
        timer.onStart(start);
        await timer.connect();
        expect(timer.state).toBe('running');
        expect(timer.elapsed).toBe(2387);
        expect(start).not.toHaveBeenCalled();
        await timer.disconnect();
    });
    it('uses the captured running snapshot at notification time even when the write rejects', async () => {
        const { timer, transport } = fixture(1);
        transport.settings = false;
        const starts = vi.fn(),
            stops = vi.fn(),
            states = vi.fn();
        timer.onStart(starts);
        timer.onStop(stops);
        timer.onStateChange(states);
        transport.write.mockImplementationOnce(async () => {
            transport.emit(EVENTS, Uint8Array.of(0xfe, 8, 3, 1, 0, 2, 0xb7, 2, 0x19, 0xa3));
            expect(timer.state).toBe('running');
            expect(timer.elapsed).toBe(2695);
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            transport.emit(EVENTS, Uint8Array.of(0xfe, 8, 3, 1, 0, 2, 0xb7, 2, 0x19, 0xa3));
            throw new Error('GATT write failed after device reply');
        });
        const opening = timer.connect();
        await vi.advanceTimersByTimeAsync(100);
        await opening;
        expect(timer.connectionState).toBe('connected');
        expect(timer.state).toBe('running');
        expect(timer.elapsed).toBe(2795);
        expect(starts).not.toHaveBeenCalled();
        transport.emit(EVENTS, Uint8Array.of(0xfe, 8, 1, 4, 0, 5, 0x11, 3, 0x67, 0x29));
        expect(stops).toHaveBeenCalledExactlyOnceWith(5785);
        expect(timer.elapsed).toBe(5785);
        expect(states.mock.calls.flat()).toEqual(['running', 'stopped']);
        await timer.disconnect();
    });
    it('does not resurrect a stopped timer if the current response arrives after the stop', async () => {
        const { timer, transport } = fixture(1);
        transport.settings = false;
        transport.write.mockImplementationOnce(async () => {
            transport.emit(EVENTS, packet(1, 4, 0, 5, 0x11, 3));
            transport.emit(EVENTS, packet(3, 1, 0, 2, 0xb7, 2));
        });
        await timer.connect();
        expect(timer.state).toBe('stopped');
        expect(timer.elapsed).toBe(5785);
        await timer.disconnect();
    });
    it('keeps elapsed unknown for a running snapshot without duration', async () => {
        const { timer, transport } = fixture();
        transport.response = (channel) => {
            if (channel === EVENTS) transport.emit(EVENTS, packet(3, 1));
            else transport.emit(SETTINGS, battery);
        };
        await timer.connect();
        expect(timer.state).toBe('running');
        expect(timer.elapsed).toBeNull();
        await timer.disconnect();
    });
    it('recovers on a disconnect and rejects old notifications', async () => {
        const { timer, transport } = fixture();
        const changes = vi.fn(),
            stops = vi.fn();
        timer.onConnectionChange(changes);
        timer.onStop(stops);
        await timer.connect();
        const old = transport.oldCallbacks[0];
        transport.emit(EVENTS, packet(1, 3));
        transport.drop();
        expect(timer.connectionState).toBe('reconnecting');
        expect(timer.elapsed).toBeNull();
        await timer.connect();
        old?.(packet(1, 4, 0, 2, 0x83, 1));
        expect(stops).not.toHaveBeenCalled();
        expect(changes.mock.calls.flat()).toEqual([
            'connecting',
            'connected',
            'reconnecting',
            'connected',
        ]);
        transport.emit(EVENTS, packet(1, 3));
        transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
        expect(stops).toHaveBeenCalledTimes(1);
        await timer.disconnect();
    });
    it('recovers on malformed timing and exhausts five failed attempts', async () => {
        const { timer, transport } = fixture();
        await timer.connect();
        transport.connect.mockRejectedValue(new Error('offline'));
        transport.emit(EVENTS, Uint8Array.of(1));
        expect(timer.connectionState).toBe('reconnecting');
        await vi.advanceTimersByTimeAsync(4000);
        expect(timer.connectionState).toBe('disconnected');
        expect(transport.connect).toHaveBeenCalledTimes(6);
        await timer.disconnect();
    });
    it('rejects a failed initial connection or subscription and can try again', async () => {
        const { timer, transport } = fixture();
        transport.connect.mockRejectedValueOnce(new Error('no BLE'));
        await expect(timer.connect()).rejects.toThrow('no BLE');
        transport.subscribe.mockRejectedValueOnce(new Error('cannot subscribe'));
        await expect(timer.connect()).rejects.toThrow('cannot subscribe');
        await timer.connect();
        await timer.disconnect();
    });
    it('cancels a stalled connection and reconnects after explicit disconnect', async () => {
        const { timer, transport } = fixture();
        transport.connect.mockImplementationOnce(() => new Promise(() => undefined));
        const attempt = timer.connect();
        const failed = expect(attempt).rejects.toThrow('cancelled');
        await vi.advanceTimersByTimeAsync(0);
        const disconnect = timer.disconnect();
        const next = timer.connect();
        await failed;
        await disconnect;
        await next;
        expect(timer.connectionState).toBe('connected');
        await timer.disconnect();
    });
    it('rejects an interrupted settings request and never sends its queued mutation', async () => {
        const { timer, transport } = fixture();
        await timer.connect();
        transport.response = () => undefined;
        const request = timer.getLighting(),
            queued = timer.setClock(new Date(2026, 0, 1));
        const fail1 = expect(request).rejects.toThrow(),
            fail2 = expect(queued).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(0);
        await timer.disconnect();
        await fail1;
        await fail2;
        expect(
            transport.write.mock.calls.some(
                ([, channel, bytes]) => channel === SETTINGS && bytes[0] === 0,
            ),
        ).toBe(false);
    });
    it('rejects settings errors without stopping live timing', async () => {
        const { timer, transport } = fixture();
        await timer.connect();
        transport.response = (channel) => transport.emit(channel, Uint8Array.of(0x20));
        await expect(timer.getLighting()).rejects.toThrow();
        expect(timer.connectionState).toBe('connected');
        transport.response = () => undefined;
        const request = timer.getLighting();
        const failure = expect(request).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(3000);
        await failure;
        transport.emit(EVENTS, packet(1, 3));
        expect(timer.state).toBe('running');
        await timer.disconnect();
    });
    it('rejects refused clock and deletion, or nonzero count after deletion', async () => {
        const { timer, transport } = fixture();
        await timer.connect();
        transport.response = (_, bytes) =>
            transport.emit(SETTINGS, bytes[0] === 0 ? Uint8Array.of(0) : Uint8Array.of(0xc0));
        await expect(timer.setClock(new Date(2026, 0, 1))).rejects.toThrow('rejected');
        await expect(timer.clearRecords({ confirmDeletion: true })).rejects.toThrow('rejected');
        transport.response = (_, bytes) =>
            transport.emit(SETTINGS, bytes[0] === 6 ? Uint8Array.of(0xd0) : count(1));
        await expect(timer.clearRecords({ confirmDeletion: true })).rejects.toThrow('not cleared');
        await timer.disconnect();
    });
    it('rejects invalid record streams, missing year and excess records', async () => {
        const { timer, transport } = fixture();
        await timer.connect();
        transport.response = (_, bytes) =>
            transport.emit(SETTINGS, bytes[1] === 2 ? count(1) : record());
        await expect(timer.getRecords()).rejects.toThrow('before year');
        transport.response = (_, bytes) => {
            if (bytes[1] === 2) transport.emit(SETTINGS, count(1));
            else {
                transport.emit(SETTINGS, year);
                transport.emit(SETTINGS, record(2, 30));
            }
        };
        await expect(timer.getRecords()).rejects.toThrow('date');
        transport.response = (_, bytes) => {
            if (bytes[1] === 2) transport.emit(SETTINGS, count(1));
            else {
                transport.emit(SETTINGS, year);
                transport.emit(SETTINGS, record());
                transport.emit(SETTINGS, record());
            }
        };
        await expect(timer.getRecords()).rejects.toThrow('count');
        await timer.disconnect();
    });
});

describe('timer session boundaries', () => {
    it('rejects direct operations before initialization and cancelled initialization', async () => {
        const { protocol, transport } = fixture();
        await expect(protocol.readRecentTimes()).rejects.toThrow('not initialized');
        await expect(protocol.readAo5()).rejects.toThrow('not initialized');
        const opening = protocol.initialize(transport, vi.fn());
        await protocol.dispose();
        await expect(opening).rejects.toThrow('cancelled');
        transport.subscribe.mockRejectedValueOnce(new Error('mandatory channel failure'));
        await expect(protocol.initialize(transport, vi.fn())).rejects.toThrow('mandatory');
        transport.subscribe
            .mockImplementationOnce(async () => () => undefined)
            .mockRejectedValueOnce(new Error('optional channel failure'));
        await expect(protocol.initialize(transport, vi.fn())).rejects.toThrow('optional');
        await protocol.dispose();
    });
    it('disposes a delayed subscription and attempts every cleanup even if one throws', async () => {
        const { protocol, transport } = fixture();
        let finish: (unsubscribe: Unsubscribe) => void = () => undefined;
        transport.subscribe.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const opening = protocol.initialize(transport, vi.fn());
        await vi.advanceTimersByTimeAsync(0);
        await protocol.dispose();
        const unsubscribe = vi.fn();
        finish(unsubscribe);
        await expect(opening).rejects.toThrow('cancelled');
        expect(unsubscribe).toHaveBeenCalledOnce();
        const second = vi.fn();
        transport.subscribe
            .mockResolvedValueOnce(() => {
                throw new Error('cleanup');
            })
            .mockResolvedValueOnce(second);
        await protocol.initialize(transport, vi.fn());
        await expect(protocol.dispose()).rejects.toThrow('Failed to dispose');
        expect(second).toHaveBeenCalledOnce();
    });
    it('handles irrelevant notifications in every request and collects multiple records', async () => {
        const { timer, transport } = fixture();
        transport.response = (channel, bytes) => {
            if (channel === EVENTS) {
                transport.emit(channel, packet(1, 8));
                transport.emit(channel, packet(1, 5));
                transport.emit(channel, packet(3, 1));
                return;
            }
            transport.emit(channel, Uint8Array.of(0xe0));
            if (bytes[0] === 2) transport.emit(channel, battery);
            else if (bytes[0] === 1) transport.emit(channel, lighting);
            else if (bytes[0] === 0) transport.emit(channel, Uint8Array.of(0x10));
            else if (bytes[0] === 6) {
                transport.count = 0;
                transport.emit(channel, Uint8Array.of(0xd0));
            } else if (bytes[1] === 2) transport.emit(channel, count(transport.count));
            else {
                transport.emit(channel, year);
                transport.emit(channel, record());
                transport.emit(channel, record(12, 10));
            }
        };
        transport.count = 2;
        const low = vi.fn();
        timer.onLowBattery(low);
        await timer.connect();
        expect(timer.state).toBe('idle');
        expect(timer.lowBatteryWarning).toBe(true);
        expect(low).not.toHaveBeenCalled();
        transport.emit(EVENTS, packet(1, 8));
        expect(low).toHaveBeenCalledOnce();
        transport.emit(SETTINGS, Uint8Array.of(0x20)); // unsolicited malformed settings
        expect(await timer.getLighting()).toMatchObject({ current: 1 });
        expect((await timer.getRecords()).records).toHaveLength(2);
        await timer.setClock(new Date(2026, 0, 1));
        await timer.clearRecords({ confirmDeletion: true });
        await timer.disconnect();
    });
    it.each([1, 2] as const)(
        'latches a real low battery warning for the current generation %s session',
        async (generation) => {
            const { timer, transport } = fixture(generation);
            transport.settings = generation === 2;
            expect(timer.lowBatteryWarning).toBe(false);
            const low = vi.fn(() => {
                expect(timer.lowBatteryWarning).toBe(true);
            });
            timer.onLowBattery(low);
            await timer.connect();
            expect(timer.lowBatteryWarning).toBe(false);
            const before = timer.battery;
            const old = transport.oldCallbacks[0];
            transport.emit(EVENTS, packet(1, 3));
            transport.emit(EVENTS, packet(1, 8));
            expect(timer.lowBatteryWarning).toBe(true);
            expect(timer.state).toBe('running');
            expect(timer.battery).toBe(before);
            expect(low).toHaveBeenCalledOnce();
            transport.emit(EVENTS, packet(1, 8));
            expect(low).toHaveBeenCalledTimes(2);
            transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            transport.emit(EVENTS, packet(1, 5));
            expect(timer.lowBatteryWarning).toBe(true);
            await timer.connect();
            expect(timer.lowBatteryWarning).toBe(true);
            transport.drop();
            expect(timer.lowBatteryWarning).toBe(false);
            await timer.connect();
            expect(timer.lowBatteryWarning).toBe(false);
            old?.(packet(1, 8));
            expect(timer.lowBatteryWarning).toBe(false);
            transport.emit(EVENTS, packet(1, 8));
            expect(timer.lowBatteryWarning).toBe(true);
            await timer.disconnect();
            expect(timer.lowBatteryWarning).toBe(false);
            await timer.connect();
            expect(timer.lowBatteryWarning).toBe(false);
            await timer.disconnect();
        },
    );
    it('rejects optional read failures but keeps live events active', async () => {
        const { timer, transport } = fixture();
        transport.response = () => undefined;
        const opening = timer.connect();
        await vi.advanceTimersByTimeAsync(6000);
        await opening;
        expect(timer.connectionState).toBe('connected');
        expect(timer.battery).toBeNull();
        await timer.disconnect();
    });
    it('rejects disconnect or malformed timing during the initial handshake', async () => {
        const { timer, transport } = fixture();
        transport.response = (channel) => {
            if (channel === EVENTS) transport.drop();
        };
        await expect(timer.connect()).rejects.toThrow();
        transport.response = (channel) => {
            if (channel === EVENTS) transport.emit(channel, Uint8Array.of(1));
        };
        await expect(timer.connect()).rejects.toThrow();
        expect(timer.connectionState).toBe('disconnected');
    });
    it('cancels immediately and during recovery delay without leaking a session', async () => {
        const { timer, transport } = fixture();
        const opening = timer.connect();
        const failed = expect(opening).rejects.toThrow('cancelled');
        await timer.disconnect();
        await failed;
        await timer.connect();
        transport.connect.mockRejectedValue(new Error('offline'));
        transport.drop();
        await vi.advanceTimersByTimeAsync(0);
        await timer.disconnect();
        expect(timer.connectionState).toBe('disconnected');
        expect(vi.getTimerCount()).toBe(0);
    });
    it('does not restart when a state listener explicitly disconnects on recovery', async () => {
        const { timer, transport } = fixture();
        await timer.connect();
        transport.emit(EVENTS, packet(1, 3));
        let closing: Promise<void> | undefined;
        timer.onStateChange((state) => {
            if (state === null) closing = timer.disconnect();
        });
        transport.drop();
        await closing;
        await vi.advanceTimersByTimeAsync(0);
        expect(timer.connectionState).toBe('disconnected');
        expect(transport.connect).toHaveBeenCalledOnce();
    });
    it('ignores old protocol callbacks and stops event delivery on reentrant disconnect', async () => {
        const { timer, transport, protocol } = fixture();
        const init = vi.spyOn(protocol, 'initialize');
        await timer.connect();
        const old = init.mock.calls[0]?.[1];
        const oldDisconnect = [...transport.disconnects][0];
        const starts = vi.fn();
        timer.onStart(starts);
        let closing: Promise<void> | undefined;
        const off = timer.onStateChange((state) => {
            if (state === 'running') closing = timer.disconnect();
        });
        transport.emit(EVENTS, packet(1, 3));
        await closing;
        off();
        expect(starts).not.toHaveBeenCalled();
        old?.({ type: 'state', state: 'running', time: null });
        oldDisconnect?.();
        expect(timer.state).toBeNull();
        await timer.connect();
        await timer.disconnect();
    });
    it('reports all cleanup failures and leaves state disconnected', async () => {
        const { timer, transport, protocol } = fixture();
        transport.onDisconnect.mockReturnValueOnce(() => {
            throw new Error('listener cleanup');
        });
        await timer.connect();
        vi.spyOn(protocol, 'dispose').mockRejectedValueOnce(new Error('protocol cleanup'));
        transport.disconnect.mockRejectedValueOnce(new Error('transport cleanup'));
        await expect(timer.disconnect()).rejects.toThrow('Failed to disconnect');
        expect(timer.connectionState).toBe('disconnected');
        await protocol.dispose();
    });
    it('does not schedule a battery poll when connected listener disconnects', async () => {
        const { timer } = fixture();
        let closed: Promise<void> | undefined;
        timer.onConnectionChange((state) => {
            if (state === 'connected') closed = timer.disconnect();
        });
        await timer.connect();
        await closed;
        expect(vi.getTimerCount()).toBe(0);
    });
    it('rejects results from a completed operation whose session was replaced', async () => {
        const { timer, protocol } = fixture();
        await timer.connect();
        let finish: (values: readonly number[]) => void = () => undefined;
        vi.spyOn(protocol, 'readRecentTimes').mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        const reading = timer.getRecentTimes();
        const rejected = expect(reading).rejects.toThrow('cancelled');
        await timer.disconnect();
        finish([1, 2, 3, 4]);
        await rejected;
    });
    it('ignores old battery completion after reconnect without cancelling new battery polling', async () => {
        const { timer, transport, protocol } = fixture();
        await timer.connect();
        let finish: (value: TimerBattery) => void = () => undefined;
        const spy = vi.spyOn(protocol, 'readBattery').mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        await vi.advanceTimersByTimeAsync(60000);
        transport.drop();
        await timer.connect();
        finish({ voltage: 3500, type: 1, percent: 20 });
        await vi.advanceTimersByTimeAsync(0);
        expect(timer.battery).toBe(76);
        await vi.advanceTimersByTimeAsync(60000);
        expect(spy).toHaveBeenCalledTimes(3);
        await timer.disconnect();
    });
    it('does not rewind a running timer when its initial snapshot is delayed', async () => {
        const { timer, transport } = fixture(1);
        transport.response = (channel) => {
            transport.emit(channel, packet(1, 3));
            setTimeout(() => transport.emit(channel, packet(3, 1, 0, 0, 100, 0)), 500);
        };
        const connecting = timer.connect();
        await vi.advanceTimersByTimeAsync(500);
        await connecting;
        expect(timer.elapsed).toBe(500);
        await timer.disconnect();
    });
    it('accepts a current reply while already running without generating a new start', async () => {
        const { timer, transport } = fixture();
        transport.response = (channel) => {
            if (channel === EVENTS) {
                transport.emit(channel, packet(1, 3));
                transport.emit(channel, packet(3, 1, 0, 2, 0x83, 1));
            } else transport.emit(channel, battery);
        };
        const start = vi.fn();
        timer.onStart(start);
        await timer.connect();
        expect(timer.state).toBe('running');
        expect(timer.elapsed).toBe(2387);
        expect(start).not.toHaveBeenCalled();
        await timer.disconnect();
    });
});

describe('explicit public timer generations', () => {
    it.each([GanTimerV1, GanTimerV2])(
        'emits a button event for each live idle packet without inventing presses',
        async (Timer) => {
            const transport = new Transport();
            const timer = new Timer(transport);
            const presses = vi.fn(() => {
                expect(timer.state).toBe('idle');
                expect(timer.elapsed).toBe(0);
            });
            const off = timer.onButton(presses);
            await timer.connect();
            expect(presses).not.toHaveBeenCalled();
            for (const status of [6, 2, 6, 2, 1, 3, 4, 7, 8])
                transport.emit(EVENTS, packet(1, status));
            expect(presses).not.toHaveBeenCalled();
            transport.emit(EVENTS, packet(1, 5, 0, 2, 0x83, 1));
            transport.emit(EVENTS, packet(1, 5, 0, 0, 0, 0));
            transport.emit(EVENTS, packet(1, 5, 0, 0, 0, 0));
            expect(presses).toHaveBeenCalledTimes(3);
            off();
            off();
            transport.emit(EVENTS, packet(1, 5));
            expect(presses).toHaveBeenCalledTimes(3);
            await timer.disconnect();
            expect(presses).toHaveBeenCalledTimes(3);
        },
    );

    it.each([GanTimerV1, GanTimerV2])(
        'forwards every live state notification, but reports one start and stop per solve',
        async (Timer) => {
            const transport = new Transport();
            const timer = new Timer(transport);
            const states = vi.fn();
            const starts = vi.fn();
            const stops = vi.fn();
            const low = vi.fn();
            timer.onStateChange(states);
            timer.onStart(starts);
            timer.onStop(stops);
            timer.onLowBattery(low);
            await timer.connect();
            expect(states).not.toHaveBeenCalled();
            for (const status of [5, 5, 6, 6, 2, 2, 5, 5, 1, 1, 3, 3])
                transport.emit(EVENTS, packet(1, status));
            expect(states.mock.calls.flat()).toEqual([
                'idle',
                'idle',
                'handsOn',
                'handsOn',
                'handsOff',
                'handsOff',
                'idle',
                'idle',
                'ready',
                'ready',
                'running',
                'running',
            ]);
            expect(starts).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(500);
            transport.emit(EVENTS, packet(1, 3));
            expect(timer.elapsed).toBe(500);
            for (let i = 0; i < 2; i++) transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            transport.emit(EVENTS, packet(1, 7));
            transport.emit(EVENTS, packet(1, 7));
            expect(states.mock.calls.flat().slice(-5)).toEqual([
                'running',
                'stopped',
                'stopped',
                'finished',
                'finished',
            ]);
            expect(starts).toHaveBeenCalledOnce();
            expect(stops).toHaveBeenCalledExactlyOnceWith(2387);
            expect(timer.elapsed).toBe(2387);
            transport.emit(EVENTS, packet(1, 8));
            transport.emit(EVENTS, packet(1, 8));
            expect(low).toHaveBeenCalledTimes(2);
            transport.emit(EVENTS, packet(1, 99));
            expect(states.mock.calls.flat().at(-1)).toBe('finished');
            transport.emit(EVENTS, packet(1, 5));
            transport.emit(EVENTS, packet(1, 3));
            transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            expect(starts).toHaveBeenCalledTimes(2);
            expect(stops.mock.calls.flat()).toEqual([2387, 2387]);
            await timer.disconnect();
            expect(states.mock.calls.flat().at(-1)).toBeNull();
            const count = states.mock.calls.length;
            await timer.disconnect();
            expect(states).toHaveBeenCalledTimes(count);
        },
    );

    it.each([GanTimerV1, GanTimerV2])(
        'reads five observed hardware results and the hardware Ao5 through the shared protocol',
        async (Timer) => {
            const transport = new Transport();
            const timer = new Timer(transport);
            await timer.connect();
            const observedHead = Uint8Array.from(
                Buffer.from('0000000000041601000237020001a101', 'hex'),
            );
            const observedTail = Uint8Array.from(Buffer.from('00019e03000120010001ca03', 'hex'));
            transport.read.mockImplementation(async (_service, channel) =>
                channel === RECENT ? observedHead : observedTail,
            );
            const [times, ao5, repeated] = await Promise.all([
                timer.getRecentTimes(),
                timer.getAo5(),
                timer.getRecentTimes(),
            ]);
            expect(times).toEqual([4278, 2567, 1417, 1926, 1288]);
            expect(ao5).toBe(1970);
            expect(repeated).toEqual(times);
            expect(Object.isFrozen(times)).toBe(true);
            expect(transport.read.mock.calls.map(([, channel]) => channel)).toEqual([
                RECENT,
                RECENT_TAIL,
                RECENT_TAIL,
                RECENT,
                RECENT_TAIL,
            ]);
            transport.read.mockImplementation(
                async (_service, channel) => new Uint8Array(channel === RECENT ? 16 : 12),
            );
            expect(await timer.getRecentTimes()).toEqual([]);
            expect(await timer.getAo5()).toBeNull();
            await timer.disconnect();
        },
    );

    it('includes the unsaved display result without returning six times or treating Ao5 as a solve', () => {
        const head = Uint8Array.of(0, 2, 0, 0, 0, 4, 0, 0, 0, 3, 0, 0, 0, 5, 0, 0);
        const tail = Uint8Array.of(0, 1, 0, 0, 0, 6, 0, 0, 0, 3, 0, 0);
        expect(recentTimes(head, tail)).toEqual([2000, 4000, 3000, 5000, 1000]);
        expect(recentAo5(tail)).toBe(3000);
        expect(recentTimes(new Uint8Array(16), new Uint8Array(12))).toEqual([]);
        const duplicate = Uint8Array.of(0, 2, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 5, 0, 0);
        expect(recentTimes(duplicate, tail)).toEqual([2000, 2000, 3000, 5000, 1000]);
    });

    it('rejects a missing FFF3 without inventing results or breaking timer connection', async () => {
        const transport = new Transport();
        const timer = new GanTimerV1(transport);
        await timer.connect();
        transport.read.mockImplementation(async (_service, channel) => {
            if (channel === RECENT_TAIL) throw missing();
            return recent;
        });
        await expect(timer.getRecentTimes()).rejects.toMatchObject({ name: 'NotFoundError' });
        await expect(timer.getAo5()).rejects.toMatchObject({ name: 'NotFoundError' });
        expect(timer.connectionState).toBe('connected');
        await timer.disconnect();
    });

    it.each([GanTimerV1, GanTimerV2])(
        'starts each measurement from zero and preserves the exact stop value',
        async (Timer) => {
            const transport = new Transport();
            const timer = new Timer(transport);
            const stops = vi.fn();
            timer.onStop(stops);
            await timer.connect();
            transport.emit(EVENTS, packet(1, 3));
            expect(timer.elapsed).toBe(0);
            await vi.advanceTimersByTimeAsync(500);
            expect(timer.elapsed).toBe(500);
            transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            expect(timer.elapsed).toBe(2387);
            await vi.advanceTimersByTimeAsync(200);
            expect(timer.elapsed).toBe(2387);
            transport.emit(EVENTS, packet(1, 7));
            expect(timer.elapsed).toBe(2387);
            transport.emit(EVENTS, packet(1, 3));
            expect(timer.elapsed).toBe(0);
            await vi.advanceTimersByTimeAsync(700);
            expect(timer.elapsed).toBe(700);
            transport.emit(EVENTS, packet(1, 4, 0, 1, 0x11, 0));
            expect(timer.elapsed).toBe(1017);
            expect(stops.mock.calls.flat()).toEqual([2387, 1017]);
            await timer.disconnect();
            expect(timer.elapsed).toBeNull();
        },
    );
    it.each([GanTimerV1, GanTimerV2])(
        'keeps running elapsed monotonic across delayed and wrapped duration updates',
        async (Timer) => {
            const transport = new Transport();
            const timer = new Timer(transport);
            const starts = vi.fn();
            const stops = vi.fn();
            timer.onStart(starts);
            timer.onStop(stops);
            await timer.connect();
            transport.emit(EVENTS, packet(1, 3));
            await vi.advanceTimersByTimeAsync(500);
            transport.emit(EVENTS, packet(1, 3, 0, 0, 100, 0));
            expect(timer.elapsed).toBe(500);
            transport.emit(EVENTS, packet(1, 3, 0, 1, 0, 0));
            expect(timer.elapsed).toBe(1000);
            await vi.advanceTimersByTimeAsync(600000);
            transport.emit(EVENTS, packet(1, 3, 0, 1, 0, 0));
            expect(timer.elapsed).toBe(601000);
            expect(starts).toHaveBeenCalledOnce();
            transport.emit(EVENTS, packet(1, 4, 0, 1, 0, 0));
            expect(timer.elapsed).toBe(1000);
            expect(stops).toHaveBeenCalledExactlyOnceWith(1000);
            await timer.disconnect();
        },
    );
    it('V1 never inspects FFF7, polls no battery, and exposes only basic timing', async () => {
        for (const settings of [false, true]) {
            const transport = new Transport();
            transport.settings = settings;
            const has = vi.spyOn(transport, 'hasCharacteristic');
            const timer = new GanTimerV1(transport);
            const stop = vi.fn(),
                start = vi.fn(),
                state = vi.fn(),
                low = vi.fn(),
                connection = vi.fn();
            timer.onStop(stop);
            timer.onStart(start);
            timer.onStateChange(state);
            timer.onLowBattery(low);
            timer.onConnectionChange(connection);
            expect(timer.connectionState).toBe('disconnected');
            expect(timer.state).toBeNull();
            expect(timer.elapsed).toBeNull();
            await timer.connect();
            expect(has.mock.calls).toEqual([
                [SERVICE, EVENTS],
                [SERVICE, RECENT],
            ]);
            expect(transport.subscribe.mock.calls.map(([, channel]) => channel)).toEqual([EVENTS]);
            expect(timer.lowBatteryWarning).toBe(false);
            transport.emit(EVENTS, packet(1, 8));
            expect(timer.lowBatteryWarning).toBe(true);
            expect(low).toHaveBeenCalledOnce();
            transport.emit(EVENTS, packet(1, 3));
            transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
            expect(timer.state).toBe('stopped');
            expect(timer.elapsed).toBe(2387);
            expect(start).toHaveBeenCalledOnce();
            expect(stop).toHaveBeenCalledExactlyOnceWith(2387);
            expect(state).toHaveBeenCalled();
            expect(await timer.getRecentTimes()).toEqual([2387, 3000]);
            expect(await timer.getAo5()).toBeNull();
            await vi.advanceTimersByTimeAsync(120_000);
            expect(transport.write.mock.calls.map(([, channel]) => channel)).toEqual([EVENTS]);
            expect(vi.getTimerCount()).toBe(0);
            await timer.disconnect();
            expect(connection.mock.calls.flat()).toEqual([
                'connecting',
                'connected',
                'disconnected',
            ]);
        }
    });

    it('V2 requires FFF7, reads battery, and does not probe lighting or records', async () => {
        const transport = new Transport();
        const timer = new GanTimerV2(transport);
        const batteryChanged = vi.fn(),
            state = vi.fn(),
            stop = vi.fn(),
            start = vi.fn(),
            low = vi.fn(),
            connections = vi.fn();
        timer.onBatteryChange(batteryChanged);
        timer.onStateChange(state);
        timer.onStop(stop);
        timer.onStart(start);
        timer.onLowBattery(low);
        timer.onConnectionChange(connections);
        expect(timer.connectionState).toBe('disconnected');
        expect(timer.battery).toBeNull();
        expect(timer.batteryInfo).toBeNull();
        expect(timer.state).toBeNull();
        expect(timer.elapsed).toBeNull();
        expect(timer.lowBatteryWarning).toBe(false);
        await timer.connect();
        expect(
            transport.write.mock.calls.map(([, channel, bytes]) => [channel, [...bytes]]),
        ).toEqual([
            [EVENTS, [0xfe, 3, 2, 0xb2, 0xc1]],
            [SETTINGS, [2]],
        ]);
        expect(timer.battery).toBe(76);
        expect(timer.batteryInfo?.percent).toBe(76);
        expect(batteryChanged).toHaveBeenCalledExactlyOnceWith(76);
        transport.emit(EVENTS, packet(1, 8));
        expect(timer.lowBatteryWarning).toBe(true);
        expect(low).toHaveBeenCalledOnce();
        transport.emit(EVENTS, packet(1, 3));
        transport.emit(EVENTS, packet(1, 4, 0, 2, 0x83, 1));
        expect(timer.state).toBe('stopped');
        expect(timer.elapsed).toBe(2387);
        expect(start).toHaveBeenCalledOnce();
        expect(stop).toHaveBeenCalledExactlyOnceWith(2387);
        expect(state).toHaveBeenCalled();
        expect(await timer.getRecentTimes()).toEqual([2387, 3000]);
        expect(await timer.getAo5()).toBeNull();
        expect(await timer.getLighting()).toMatchObject({ current: 1 });
        await timer.setLighting(options);
        expect(await timer.getRecordCount()).toBe(1);
        expect((await timer.getRecords()).records).toHaveLength(1);
        await timer.setClock(new Date(2026, 11, 9, 12, 30, 20));
        await timer.clearRecords({ confirmDeletion: true });
        expect(await timer.getRecordCount()).toBe(0);
        await timer.disconnect();
        expect(connections.mock.calls.flat()).toEqual(['connecting', 'connected', 'disconnected']);
        expect(batteryChanged.mock.calls.flat()).toEqual([76, null]);
    });

    it('keeps V2 connected on a failed individual settings response without removing its API', async () => {
        const transport = new Transport();
        const timer = new GanTimerV2(transport);
        await timer.connect();
        transport.response = (channel, data) => {
            if (channel === EVENTS) transport.emit(EVENTS, packet(3, 0));
            else if (data[0] === 2) transport.emit(SETTINGS, battery);
            else if (data[0] === 3) transport.emit(SETTINGS, count(1));
        };
        const failed = expect(timer.getLighting()).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(3000);
        await failed;
        expect(timer.connectionState).toBe('connected');
        expect(await timer.getRecordCount()).toBe(1);
        transport.response = null;
        expect(await timer.getLighting()).toMatchObject({ current: 1 });
        await timer.disconnect();
    });

    it('rejects missing required characteristics before any subscriptions or writes', async () => {
        for (const [Constructor, missingChannels] of [
            [GanTimerV1, [EVENTS, RECENT]],
            [GanTimerV2, [EVENTS, RECENT, SETTINGS]],
        ] as const) {
            for (const channel of missingChannels) {
                const transport = new Transport();
                transport.hasCharacteristic = async (_service, candidate) => candidate !== channel;
                const timer = new Constructor(transport);
                await expect(timer.connect()).rejects.toThrow('Missing required');
                expect(timer.connectionState).toBe('disconnected');
                expect(timer.state).toBeNull();
                expect(transport.subscribe).not.toHaveBeenCalled();
                expect(transport.write).not.toHaveBeenCalled();
            }
        }
    });

    it('cancels a pending validation of required GATT without subscribing', async () => {
        const protocol = new TimerProtocolSession(true);
        const transport = new Transport();
        const emit = vi.fn();
        let release!: (v: boolean) => void, started!: () => void;
        const pending = new Promise<boolean>((r) => {
            release = r;
        });
        const entered = new Promise<void>((r) => {
            started = r;
        });
        transport.hasCharacteristic = vi.fn(async () => {
            started();
            return pending;
        });
        const opening = expect(protocol.initialize(transport, emit)).rejects.toThrow();
        await entered;
        await protocol.dispose();
        release(true);
        await opening;
        expect(transport.hasCharacteristic).toHaveBeenCalledOnce();
        expect(transport.subscribe).not.toHaveBeenCalled();
        await expect(protocol.readCurrent()).rejects.toThrow('not initialized');
    });
});
