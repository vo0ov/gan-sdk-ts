import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    GanCube3x3V1,
    GanCube3x3V2,
    GanCube3x3V3,
    GanCube3x3V4,
    GanCube2x2V4,
    UnsupportedFeatureError,
    type CubeOptions,
} from '../src/index.js';
import { GanGen2Protocol } from '../src/cube/protocols/gen2.js';
import { GanGen3Protocol } from '../src/cube/protocols/gen3.js';
import { solvedState } from '../src/cube/state/common.js';
import { SelectedCubeProtocol } from '../src/cube/session.js';
import { GanGen4Protocol } from '../src/cube/protocols/gen4.js';
import {
    COMMANDS,
    COMMAND_251,
    NOTIFICATIONS,
    SERVICES,
    decode,
} from '../src/cube/protocols/codec.js';
import { FakeBle, MAC, batch, moveFrame, gyroPacket, packet4, tlv } from './protocol-fixture.js';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('explicit cube generations', () => {
    it.each([2, 3, 4] as const)(
        'validates only the selected Gen%d service and command UUIDs',
        async (generation) => {
            const ble = new FakeBle(generation);
            const probes = vi.spyOn(ble, 'hasCharacteristic');
            const cube =
                generation === 2
                    ? new GanCube3x3V2(ble, MAC, { gyroscope: true })
                    : generation === 3
                      ? new GanCube3x3V3(ble, MAC)
                      : new GanCube3x3V4(ble, MAC, { gyroscope: true });
            const gyro = vi.fn(),
                battery = vi.fn(),
                moves = vi.fn(),
                connections = vi.fn();
            if ('onGyroscope' in cube) cube.onGyroscope(gyro);
            cube.onBatteryChange(battery);
            cube.onMove(moves);
            cube.onConnectionChange(connections);
            expect(cube.puzzle).toBe('3x3');
            expect(cube.state).toBeNull();
            expect(cube.connectionState).toBe('disconnected');
            await cube.connect();
            expect(cube.connectionState).toBe('connected');
            expect(probes.mock.calls).toEqual([
                [SERVICES[generation], NOTIFICATIONS[generation]],
                [SERVICES[generation], COMMANDS[generation]],
            ]);
            expect(ble.writes.map((w) => w.data[0])).toEqual(
                generation === 2 ? [4, 9] : generation === 3 ? [0x68, 0x68] : [0xdd, 0xdd],
            );
            expect(cube.battery).toBe(42);
            expect(battery).toHaveBeenCalledExactlyOnceWith(42);
            expect(cube.state).toEqual(solvedState('3x3'));
            if (generation !== 3) {
                ble.send(gyroPacket(generation));
                expect(gyro).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0, z: -0, w: 1 });
            }
            await cube.resetState();
            expect(cube.state).toEqual(solvedState('3x3'));
            await cube.disconnect();
            expect(cube.state).toBeNull();
        },
    );

    it('uses the 2x2 command fallback only on the correct service and puzzle', async () => {
        const ble = new FakeBle(4, '2x2');
        ble.hasCharacteristic = async (service, characteristic) =>
            service === SERVICES[4] &&
            (characteristic === NOTIFICATIONS[4] || characteristic === COMMAND_251);
        ble.onWrite = (_data, characteristic) => {
            if (characteristic === COMMANDS[4])
                throw Object.assign(new Error('missing'), { name: 'NotFoundError' });
        };
        const cube = new GanCube2x2V4(ble, MAC, { gyroscope: true });
        const gyro = vi.fn(),
            battery = vi.fn(),
            moves = vi.fn(),
            connections = vi.fn();
        cube.onGyroscope(gyro);
        cube.onBatteryChange(battery);
        cube.onMove(moves);
        cube.onConnectionChange(connections);
        expect(cube.connectionState).toBe('disconnected');
        await cube.connect();
        expect(cube.puzzle).toBe('2x2');
        expect(cube.state).toEqual(solvedState('2x2'));
        expect(cube.battery).toBe(42);
        expect(ble.writes.some((write) => write.characteristic === COMMAND_251)).toBe(true);
        ble.send(gyroPacket(4));
        expect(gyro).toHaveBeenCalledOnce();
        await cube.resetState();
        expect(cube.state).toEqual(solvedState('2x2'));
        await cube.disconnect();
    });

    it.each([
        [2, '3x3'],
        [4, '3x3'],
        [4, '2x2'],
    ] as const)(
        'honors explicit gyro options on Gen%d %s without model discovery',
        async (generation, puzzle) => {
            for (const enabled of [false, true]) {
                const ble = new FakeBle(generation, puzzle);
                const options = { gyroscope: enabled };
                const cube =
                    generation === 2
                        ? new GanCube3x3V2(ble, MAC, options)
                        : puzzle === '2x2'
                          ? new GanCube2x2V4(ble, MAC, options)
                          : new GanCube3x3V4(ble, MAC, options);
                options.gyroscope = !enabled;
                const gyro = vi.fn(),
                    moves = vi.fn();
                const off = cube.onGyroscope(gyro);
                cube.onMove(moves);
                await cube.connect();
                expect(ble.writes).toHaveLength(2);
                // Unsolicited hardware reports cannot change the user setting.
                const hardware = new Uint8Array(20);
                hardware[0] = 0x50;
                ble.send(generation === 2 ? hardware : packet4(tlv(0xfc, [0, 88])));
                ble.send(gyroPacket(generation));
                expect(gyro).toHaveBeenCalledTimes(enabled ? 1 : 0);
                if (!enabled) {
                    ble.send(gyroPacket(generation, [0, 0, 0, 0]));
                    expect(cube.connectionState).toBe('connected');
                    if (generation === 4) {
                        ble.send(packet4(tlv(0xec, [0]), moveFrame(4, 1, 100, 32)));
                    } else {
                        ble.send(batch(1, [1, 0, 0, 0, 0, 0, 0]));
                    }
                    expect(moves).toHaveBeenCalledOnce();
                    expect(cube.state).not.toEqual(solvedState(puzzle));
                }
                const old = ble.callback!;
                await cube.disconnect();
                await cube.connect();
                old(ble.cipher.encrypt(gyroPacket(generation)));
                ble.send(gyroPacket(generation));
                expect(gyro).toHaveBeenCalledTimes(enabled ? 2 : 0);
                off();
                ble.send(gyroPacket(generation));
                expect(gyro).toHaveBeenCalledTimes(enabled ? 2 : 0);
                await cube.disconnect();
            }
        },
    );

    it('requires an explicit boolean option before BLE is opened', () => {
        const ble = new FakeBle(4);
        for (const invalid of [undefined, null, {}, { gyroscope: 'true' }, { gyroscope: 1 }]) {
            const options = invalid as unknown as CubeOptions;
            expect(() => new GanCube3x3V1(ble, options)).toThrow('gyroscope must be a boolean');
            expect(() => new GanCube3x3V2(ble, MAC, options)).toThrow(
                'gyroscope must be a boolean',
            );
            expect(() => new GanCube3x3V4(ble, MAC, options)).toThrow(
                'gyroscope must be a boolean',
            );
            expect(() => new GanCube2x2V4(ble, MAC, options)).toThrow(
                'gyroscope must be a boolean',
            );
        }
        expect(ble.writes).toEqual([]);
    });

    it('rejects unknown layouts, absent MAC and missing commands before any write', async () => {
        for (const [generation, puzzle, mac, kind] of [
            [4, '3x3', MAC, 'unknown'],
            [4, '3x3', undefined, 'MAC'],
            [4, '3x3', MAC, 'command'],
            [4, '2x2', MAC, 'command'],
            [3, '3x3', MAC, 'command'],
        ] as const) {
            const ble = new FakeBle(generation, puzzle);
            if (kind === 'unknown') ble.hasCharacteristic = async () => false;
            if (kind === 'command')
                ble.hasCharacteristic = async (s, c) =>
                    s === SERVICES[generation] && c === NOTIFICATIONS[generation];
            const cube =
                generation === 3
                    ? new GanCube3x3V3(ble, mac as string)
                    : puzzle === '2x2'
                      ? new GanCube2x2V4(ble, mac as string, { gyroscope: false })
                      : new GanCube3x3V4(ble, mac as string, { gyroscope: false });
            await expect(cube.connect()).rejects.toThrow(kind === 'unknown' ? 'GATT layout' : kind);
            expect(cube.connectionState).toBe('disconnected');
            expect(ble.writes).toEqual([]);
        }
        expect(
            () =>
                new SelectedCubeProtocol(4, '4x4' as '3x3', () => new GanGen4Protocol('3x3', MAC)),
        ).toThrow('Invalid puzzle');
    });

    it('never switches to a different generation even if the device exposes another valid layout', async () => {
        for (const [generation, create] of [
            [4, (ble: FakeBle) => new GanCube3x3V1(ble, { gyroscope: false })],
            [4, (ble: FakeBle) => new GanCube3x3V2(ble, MAC, { gyroscope: false })],
            [2, (ble: FakeBle) => new GanCube3x3V3(ble, MAC)],
            [3, (ble: FakeBle) => new GanCube3x3V4(ble, MAC, { gyroscope: false })],
        ] as const) {
            const ble = new FakeBle(generation);
            const subscribe = vi.spyOn(ble, 'subscribe');
            const read = vi.spyOn(ble, 'read');
            const cube = create(ble);
            await expect(cube.connect()).rejects.toThrow('GATT layout');
            expect(cube.connectionState).toBe('disconnected');
            expect(ble.writes).toEqual([]);
            expect(read).not.toHaveBeenCalled();
            expect(subscribe).not.toHaveBeenCalled();
        }
    });

    it('cancels immediately and during asynchronous GATT discovery without continuing stale probes', async () => {
        const protocol = new SelectedCubeProtocol(4, '3x3', () => new GanGen4Protocol('3x3', MAC));
        const ble = new FakeBle(4);
        const emit = vi.fn();
        const immediate = expect(protocol.initialize(ble, emit)).rejects.toMatchObject({
            name: 'AbortError',
        });
        await protocol.dispose();
        await immediate;
        const started = deferred<void>(),
            pending = deferred<boolean>();
        ble.hasCharacteristic = vi.fn(async () => {
            started.resolve();
            return pending.promise;
        });
        const opening = expect(protocol.initialize(ble, emit)).rejects.toMatchObject({
            name: 'AbortError',
        });
        await started.promise;
        await protocol.dispose();
        pending.resolve(true);
        await opening;
        expect(ble.hasCharacteristic).toHaveBeenCalledOnce();
        expect(emit).not.toHaveBeenCalled();
        await expect(protocol.readState()).rejects.toThrow('not initialized');
        await expect(protocol.resetState()).rejects.toBeInstanceOf(UnsupportedFeatureError);
    });

    it('cancels a delayed subscription and ignores old notifications after disposing', async () => {
        const protocol = new SelectedCubeProtocol(4, '3x3', () => new GanGen4Protocol('3x3', MAC));
        const ble = new FakeBle(4);
        const started = deferred<void>(),
            pending = deferred<void>();
        const emit = vi.fn();
        ble.onSubscribe = async () => {
            started.resolve();
            await pending.promise;
        };
        const opening = expect(protocol.initialize(ble, emit)).rejects.toThrow('cancelled');
        await started.promise;
        const callback = ble.callback!;
        await protocol.dispose();
        pending.resolve();
        await opening;
        callback(ble.cipher.encrypt(gyroPacket(4)));
        expect(emit).not.toHaveBeenCalled();
        expect(ble.unsubscribed).toBe(1);
    });

    it.each([2, 3, 4] as const)(
        'retains the internal Gen%d hardware query for protocol research',
        async (generation) => {
            const protocol =
                generation === 2
                    ? new GanGen2Protocol('3x3', MAC)
                    : generation === 3
                      ? new GanGen3Protocol('3x3', MAC)
                      : new GanGen4Protocol('3x3', MAC);
            const ble = new FakeBle(generation);
            await protocol.initialize(ble, vi.fn());
            const result = await protocol.readHardware();
            expect(result).toMatchObject(
                generation === 2
                    ? { model: '', gyroscope: true }
                    : generation === 3
                      ? { model: 'icV2S' }
                      : { model: 'GAN16ui' },
            );
            await protocol.dispose();
        },
    );

    it('reads independently captured hardware replies, including the Gen2 flag', () => {
        for (const [name, generation, model] of [
            ['gan12', 2, 'uiFp 753'],
            ['gan16', 4, 'GAN16ui'],
            ['gani4', 4, 'GANi4'],
        ] as const) {
            const fixture = JSON.parse(
                readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url), 'utf8'),
            ) as { mac: string; frames: { ciphertext: string }[] };
            const ble = new FakeBle(generation, '3x3', fixture.mac);
            const replies = fixture.frames
                .flatMap((frame) =>
                    decode(
                        generation,
                        ble.cipher.decrypt(Uint8Array.from(Buffer.from(frame.ciphertext, 'hex'))),
                        '3x3',
                    ),
                )
                .filter((event) => event.kind === 'hardware');
            expect(replies.length).toBeGreaterThan(0);
            expect(replies.every((reply) => reply.model === model)).toBe(true);
            if (generation === 2) expect(replies[0]?.gyroscope).toBe(true);
        }
        const short = new Uint8Array(16);
        short.set([0x55, 7, 1]);
        expect(decode(3, short, '3x3')).toEqual([]);
        expect(decode(4, packet4(tlv(0xfc, [0])), '3x3')).toEqual([]);
    });
});
