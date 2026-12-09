import { createCipheriv } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GanCube3x3V1, GanCube2x2V4 } from '../src/index.js';
import { GanGen1Protocol } from '../src/cube/protocols/gen1.js';
import type { ProtocolEvent } from '../src/cube/protocols/protocol.js';
import { applyMove, solvedState } from '../src/cube/state/common.js';
import type { BleTransport } from '../src/transport/transport.js';

const SUFFIX = '-0000-1000-8000-00805f9b34fb';
const KEY10 = [198, 202, 21, 223, 79, 110, 19, 182, 119, 13, 230, 89, 58, 175, 186, 162];
const KEY11 = [67, 226, 91, 214, 125, 220, 120, 216, 7, 96, 163, 218, 130, 60, 1, 241];

function encrypted(plain: Uint8Array, key: Uint8Array): Uint8Array {
    const result = plain.slice();
    const block = (offset: number): void => {
        const cipher = createCipheriv('aes-128-ecb', key, null);
        cipher.setAutoPadding(false);
        result.set(
            Buffer.concat([cipher.update(result.subarray(offset, offset + 16)), cipher.final()]),
            offset,
        );
    };
    block(0);
    if (result.length > 16) block(result.length - 16);
    return result;
}
function encodeFacelets(facelets: string): Uint8Array {
    const result = new Uint8Array(18);
    for (let face = 0; face < 6; face++) {
        let bits = 0;
        for (let cell = 0; cell < 9; cell++)
            if (cell !== 4) bits = bits * 8 + 'URFDLB'.indexOf(facelets.charAt(face * 9 + cell));
        const offset = face * 3;
        result[offset ^ 1] = bits >>> 16;
        result[(offset + 1) ^ 1] = bits >>> 8;
        result[(offset + 2) ^ 1] = bits;
    }
    return result;
}
class Gen1Transport implements BleTransport {
    firmware = Uint8Array.of(1, 0, 8);
    hardware = Uint8Array.of(0, 1, 2, 3, 4, 5);
    state = new Uint8Array(19);
    timing = new Uint8Array(19);
    facelets = encodeFacelets(solvedState('3x3').facelets);
    battery = new Uint8Array(16);
    intercept: ((characteristic: string) => Promise<Uint8Array | undefined>) | undefined;
    reads: string[] = [];
    async hasCharacteristic(service: string, characteristic: string): Promise<boolean> {
        return (
            service.startsWith('0000fff0') &&
            ['fff2', 'fff5', 'fff6', 'fff7'].some((uuid) =>
                characteristic.startsWith('0000' + uuid),
            )
        );
    }
    connect = vi.fn(async () => undefined);
    disconnect = vi.fn(async () => undefined);
    write = vi.fn(async () => undefined);
    subscribe = vi.fn(async () => () => undefined);
    onDisconnect = vi.fn(() => () => undefined);
    key(): Uint8Array {
        return Uint8Array.from(
            (this.firmware[1] === 0 ? KEY10 : KEY11).map((value, index) =>
                index < 6 ? (value + Number(this.hardware[5 - index])) & 255 : value,
            ),
        );
    }
    async read(_service: string, characteristic: string): Promise<Uint8Array> {
        this.reads.push(characteristic);
        const special = await this.intercept?.(characteristic);
        if (special) return special;
        if (characteristic.startsWith('00002a28')) return this.firmware.slice();
        if (characteristic.startsWith('00002a23')) return this.hardware.slice();
        const data = characteristic.startsWith('0000fff5')
            ? this.state
            : characteristic.startsWith('0000fff6')
              ? this.timing
              : characteristic.startsWith('0000fff2')
                ? this.facelets
                : this.battery;
        return encrypted(data, this.key());
    }
    moves(serial: number, codes: number[], intervals: number[]): void {
        this.state[12] = serial;
        codes.forEach((value, index) => {
            this.state[19 - codes.length + index] = value;
        });
        const view = new DataView(this.timing.buffer);
        intervals.forEach((value, index) =>
            view.setUint16(19 - 2 * intervals.length + 2 * index, value, true),
        );
    }
}
const active: GanGen1Protocol[] = [];
function make(puzzle?: '3x3'): GanGen1Protocol {
    const value = new GanGen1Protocol(puzzle);
    active.push(value);
    return value;
}
async function ready(transport = new Gen1Transport()): Promise<{
    protocol: GanGen1Protocol;
    transport: Gen1Transport;
    events: ProtocolEvent<'3x3'>[];
}> {
    const protocol = make('3x3');
    const events: ProtocolEvent<'3x3'>[] = [];
    await protocol.initialize(transport, (event) => events.push(event));
    await protocol.readState();
    return { protocol, transport, events };
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve = (_value: T): void => undefined;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
beforeEach(async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10000);
});
afterEach(async () => {
    await Promise.all(active.splice(0).map((protocol) => protocol.dispose()));
    vi.useRealTimers();
});

describe('GAN Gen1 encrypted polling protocol (synthetic wire fixtures)', () => {
    it('initializes without writes or a fabricated solved state, then reads an atomic snapshot', async () => {
        const transport = new Gen1Transport();
        transport.facelets = encodeFacelets(applyMove(solvedState('3x3'), 'R').facelets);
        const protocol = make();
        const events = vi.fn();
        await protocol.initialize(transport, events);
        expect(transport.reads).toEqual([`00002a28${SUFFIX}`, `00002a23${SUFFIX}`]);
        expect(await protocol.readState()).toEqual(applyMove(solvedState('3x3'), 'R'));
        expect(events).not.toHaveBeenCalled();
        expect(transport.write).not.toHaveBeenCalled();
        expect(transport.subscribe).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(1);
    });
    it('uses the second firmware key family with reversed hardware salt', async () => {
        const transport = new Gen1Transport();
        transport.firmware = Uint8Array.of(1, 1, 0);
        const { protocol } = await ready(transport);
        expect(await protocol.readState()).toEqual(solvedState('3x3'));
    });
    it.each([Uint8Array.of(1, 0), Uint8Array.of(1, 0, 7), Uint8Array.of(2, 0, 0)])(
        'rejects unsupported firmware %s',
        async (firmware) => {
            const transport = new Gen1Transport();
            transport.firmware = firmware;
            await expect(make().initialize(transport, vi.fn())).rejects.toThrow(/firmware/);
            expect(vi.getTimerCount()).toBe(0);
        },
    );
    it('rejects malformed hardware and unsupported puzzle', async () => {
        const transport = new Gen1Transport();
        transport.hardware = Uint8Array.of(1, 2);
        await expect(make().initialize(transport, vi.fn())).rejects.toThrow(/identifier/);
        expect(() => Reflect.construct(GanGen1Protocol, ['2x2'])).toThrow(/3x3/);
    });
    it('rejects uninitialized reads and unsupported hardware reset', async () => {
        const protocol = make();
        await expect(protocol.readState()).rejects.toThrow(/not initialized/);
        await expect(protocol.readBattery()).rejects.toThrow(/not initialized/);
        await expect(protocol.resetState()).rejects.toThrow(/not supported/);
    });
    it('reads battery and rejects invalid percentages', async () => {
        const { protocol, transport } = await ready();
        transport.battery[7] = 87;
        expect(await protocol.readBattery()).toBe(87);
        transport.battery[7] = 101;
        await expect(protocol.readBattery()).rejects.toThrow(/percentage/);
    });
    it('decodes six buffered moves oldest-first, including doubles, and preserves real timing deltas', async () => {
        const { protocol, transport, events } = await ready();
        transport.moves(6, [0, 3, 6, 9, 12, 16], [10, 20, 30, 40, 50, 60]);
        await vi.advanceTimersByTimeAsync(30);
        const moves = events.filter((event) => event.type === 'move');
        expect(moves.map((event) => event.move.move)).toEqual(['U', 'R', 'F', 'D', 'L', 'B2']);
        expect(moves.map((event) => event.move.timestamp)).toEqual([
            9830, 9850, 9880, 9920, 9970, 10030,
        ]);
        let expected = solvedState('3x3');
        for (const move of moves) {
            expected = applyMove(expected, move.move.move);
            expect(move.state).toEqual(expected);
        }
        transport.moves(7, [2], [40]);
        await vi.advanceTimersByTimeAsync(30);
        expect(events.filter((event) => event.type === 'move').at(-1)?.move).toEqual({
            move: "U'",
            timestamp: 10070,
        });
        await protocol.dispose();
        expect(vi.getTimerCount()).toBe(0);
    });
    it('handles counter wrap and duplicates without repeating moves', async () => {
        const transport = new Gen1Transport();
        transport.state[12] = 255;
        const { events } = await ready(transport);
        transport.moves(0, [3], [0]);
        await vi.advanceTimersByTimeAsync(60);
        expect(events.filter((event) => event.type === 'move')).toHaveLength(1);
    });
    it('normalizes gyro coordinates and ignores impossible values', async () => {
        const { transport, events } = await ready();
        new DataView(transport.state.buffer).setInt16(2, -16384, true);
        await vi.advanceTimersByTimeAsync(30);
        expect(events).toEqual([{ type: 'gyroscope', rotation: { x: 0, y: 0, z: 1, w: 0 } }]);
        new DataView(transport.state.buffer).setInt16(0, 16384, true);
        await vi.advanceTimersByTimeAsync(30);
        expect(events).toHaveLength(1);
    });
    it.each([7, 255])(
        'signals a gap of %i moves without silently truncating history',
        async (count) => {
            const { transport, events } = await ready();
            transport.state[12] = count;
            await vi.advanceTimersByTimeAsync(100);
            expect(events.filter((event) => event.type === 'desync')).toHaveLength(1);
            expect(events.filter((event) => event.type === 'move')).toHaveLength(0);
            expect(vi.getTimerCount()).toBe(0);
        },
    );
    it('rejects malformed move codes', async () => {
        const { transport, events } = await ready();
        transport.moves(1, [255], [10]);
        await vi.advanceTimersByTimeAsync(30);
        expect(events.at(-1)?.type).toBe('desync');
    });
    it('does not apply mismatched timing from an in-flight turn', async () => {
        const { transport, events } = await ready();
        transport.moves(1, [3], [10]);
        transport.intercept = async (characteristic) => {
            if (characteristic.startsWith('0000fff6')) transport.state[12] = 2;
            return undefined;
        };
        await vi.advanceTimersByTimeAsync(30);
        expect(events.filter((event) => event.type === 'move')).toHaveLength(0);
        expect(events.filter((event) => event.type === 'desync')).toHaveLength(0);
    });
    it('rejects missing intra-batch timing and missing timing after a prior move', async () => {
        const first = await ready();
        first.transport.moves(2, [0, 3], [10, 0]);
        await vi.advanceTimersByTimeAsync(30);
        expect(first.events.at(-1)?.type).toBe('desync');
        const second = await ready();
        second.transport.moves(1, [0], [30]);
        await vi.advanceTimersByTimeAsync(30);
        second.transport.moves(3, [0, 3], [0, 20]);
        await vi.advanceTimersByTimeAsync(30);
        expect(second.events.at(-1)?.type).toBe('desync');
    });
    it('re-anchors the observed timestamp after a single-move interval overflow', async () => {
        const { transport, events } = await ready();
        transport.moves(1, [0], [10]);
        await vi.advanceTimersByTimeAsync(30);
        transport.moves(2, [3], [0]);
        await vi.advanceTimersByTimeAsync(30);
        expect(events.filter((event) => event.type === 'move').at(-1)?.move.timestamp).toBe(10060);
    });
    it('bounds unstable state acquisition and retries if the cube stops moving', async () => {
        const transport = new Gen1Transport();
        let reads = 0;
        transport.intercept = async (characteristic) => {
            if (characteristic.startsWith('0000fff5')) {
                ++reads;
                if (reads <= 4) transport.state[12] = Number(transport.state[12]) + 1;
            }
            return undefined;
        };
        const protocol = make();
        await protocol.initialize(transport, vi.fn());
        expect(await protocol.readState()).toEqual(solvedState('3x3'));
        expect(reads).toBe(6);
        transport.intercept = async (characteristic) => {
            if (characteristic.startsWith('0000fff5'))
                transport.state[12] = Number(transport.state[12]) + 1;
            return undefined;
        };
        await expect(protocol.readState()).rejects.toThrow(/moved while reading/);
    });
    it('rejects invalid colors and structurally illegal facelets', async () => {
        const first = new Gen1Transport();
        first.facelets.fill(255);
        const a = make();
        await a.initialize(first, vi.fn());
        await expect(a.readState()).rejects.toThrow(/color/);
        const second = new Gen1Transport();
        second.facelets.fill(0);
        const b = make();
        await b.initialize(second, vi.fn());
        await expect(b.readState()).rejects.toThrow();
    });
    it('rejects a truncated decoded state packet', async () => {
        const transport = new Gen1Transport();
        transport.state = new Uint8Array(16);
        const protocol = make();
        await protocol.initialize(transport, vi.fn());
        await expect(protocol.readState()).rejects.toThrow(/Truncated/);
    });
    it('coalesces reads and prevents stale initialization from surviving dispose', async () => {
        const transport = new Gen1Transport();
        const blocked = deferred<Uint8Array>();
        transport.intercept = async (characteristic) =>
            characteristic.startsWith('00002a28') ? blocked.promise : undefined;
        const protocol = make();
        const initializing = protocol.initialize(transport, vi.fn());
        const rejected = expect(initializing).rejects.toMatchObject({ name: 'AbortError' });
        await protocol.dispose();
        blocked.resolve(Uint8Array.of(1, 0, 8));
        await rejected;
        transport.intercept = undefined;
        await protocol.initialize(transport, vi.fn());
        const one = protocol.readState();
        const two = protocol.readState();
        expect(one).toBe(two);
        await one;
    });
    it('cancels a queued state read before any GATT access', async () => {
        const { protocol, transport } = await ready();
        const reading = protocol.readState();
        const checked = expect(reading).rejects.toThrow(/not initialized/);
        await protocol.dispose();
        await checked;
        expect(transport.reads.filter((value) => value.startsWith('0000fff2'))).toHaveLength(1);
    });
    it('ignores a late failure and an old state request after a new session starts', async () => {
        const { protocol, transport } = await ready();
        const blocked = deferred<Uint8Array>();
        transport.intercept = async (characteristic) =>
            characteristic.startsWith('0000fff5') ? blocked.promise : undefined;
        const old = protocol.readState();
        const checked = expect(old).rejects.toMatchObject({ name: 'AbortError' });
        await Promise.resolve();
        await Promise.resolve();
        await protocol.dispose();
        transport.intercept = undefined;
        await protocol.initialize(transport, vi.fn());
        const current = protocol.readState();
        blocked.resolve(encrypted(transport.state, transport.key()));
        await checked;
        expect(await current).toEqual(solvedState('3x3'));
    });
    it('recovers after a poll read failure only when explicitly resynchronized', async () => {
        const { protocol, transport, events } = await ready();
        transport.intercept = async () => {
            throw new Error('radio unavailable');
        };
        await vi.advanceTimersByTimeAsync(30);
        expect(events.at(-1)?.type).toBe('desync');
        expect(vi.getTimerCount()).toBe(0);
        transport.intercept = undefined;
        await protocol.readState();
        expect(vi.getTimerCount()).toBe(1);
    });
    it('does not send the rest of a batch after a synchronous disconnect callback', async () => {
        const transport = new Gen1Transport();
        const protocol = make();
        const events: ProtocolEvent<'3x3'>[] = [];
        await protocol.initialize(transport, (event) => {
            events.push(event);
            if (event.type === 'move') void protocol.dispose();
        });
        await protocol.readState();
        transport.moves(2, [0, 3], [20, 30]);
        await vi.advanceTimersByTimeAsync(30);
        expect(events.filter((event) => event.type === 'move')).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('does not run queued polls or deliver an old battery result after disposal', async () => {
        const { protocol, transport, events } = await ready();
        const blocked = deferred<Uint8Array>();
        transport.intercept = async (characteristic) =>
            characteristic.startsWith('0000fff7') ? blocked.promise : undefined;
        const battery = protocol.readBattery();
        const checked = expect(battery).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(30);
        await protocol.dispose();
        blocked.resolve(encrypted(transport.battery, transport.key()));
        await checked;
        await Promise.resolve();
        expect(events).toEqual([]);
    });
});

it('rejects queued old-session work even after a new cipher is ready', async () => {
    const { protocol, transport } = await ready();
    const blocked = deferred<Uint8Array>();
    transport.intercept = async (characteristic) =>
        characteristic.startsWith('0000fff7') ? blocked.promise : undefined;
    const battery = protocol.readBattery();
    const batteryError = expect(battery).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    await Promise.resolve();
    const snapshot = protocol.readState();
    const stateError = expect(snapshot).rejects.toMatchObject({ name: 'AbortError' });
    await protocol.dispose();
    transport.intercept = undefined;
    await protocol.initialize(transport, vi.fn());
    blocked.resolve(encrypted(transport.battery, transport.key()));
    await batteryError;
    await stateError;
    expect(await protocol.readState()).toEqual(solvedState('3x3'));
});

it('suppresses an in-flight poll result after disconnect', async () => {
    const { protocol, transport, events } = await ready();
    const blocked = deferred<Uint8Array>();
    transport.intercept = async (characteristic) =>
        characteristic.startsWith('0000fff5') ? blocked.promise : undefined;
    await vi.advanceTimersByTimeAsync(30);
    await protocol.dispose();
    blocked.resolve(encrypted(transport.state, transport.key()));
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
});

describe('explicit legacy cube generation', () => {
    it.each([true, false])(
        'honors explicit gyro option %s without querying the model',
        async (enabled) => {
            const transport = new Gen1Transport();
            transport.intercept = async (characteristic) => {
                if (characteristic.startsWith('00002a24'))
                    throw new Error('model query not allowed');
                return undefined;
            };
            transport.battery[7] = 73;
            const options = { gyroscope: enabled };
            const cube = new GanCube3x3V1(transport, options);
            options.gyroscope = !enabled;
            expect(cube.puzzle).toBe('3x3');
            expect(cube.state).toBeNull();
            expect(cube.connectionState).toBe('disconnected');
            const moves = vi.fn(),
                batteries = vi.fn(),
                connections = vi.fn(),
                rotations = vi.fn();
            cube.onMove(moves);
            cube.onBatteryChange(batteries);
            cube.onConnectionChange(connections);
            cube.onGyroscope(rotations);
            await cube.connect();
            expect(cube.battery).toBe(73);
            expect(batteries).toHaveBeenCalledExactlyOnceWith(73);
            expect(cube.state).toEqual(solvedState('3x3'));
            expect('resetState' in cube).toBe(false);
            expect(cube.connectionState).toBe('connected');
            expect(transport.write).not.toHaveBeenCalled();
            expect(transport.reads.some((c) => c.startsWith('00002a24'))).toBe(false);
            await vi.advanceTimersByTimeAsync(30);
            expect(rotations).toHaveBeenCalledTimes(enabled ? 1 : 0);
            new DataView(transport.state.buffer).setInt16(0, 8192, true);
            transport.moves(1, [3], [10]);
            await vi.advanceTimersByTimeAsync(30);
            expect(rotations).toHaveBeenCalledTimes(enabled ? 2 : 0);
            expect(moves).toHaveBeenCalledOnce();
            expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
            await cube.disconnect();
            expect(vi.getTimerCount()).toBe(0);
        },
    );

    it('rejects the legacy layout when a Gen4 2x2 class is selected', async () => {
        const cube = new GanCube2x2V4(new Gen1Transport(), '00:11:22:33:44:55', {
            gyroscope: true,
        });
        await expect(cube.connect()).rejects.toThrow('GATT layout');
    });
});
