import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GanRobotV1, GanRobotV2 } from '../src/index.js';
import { applyMove, solvedState } from '../src/cube/state/common.js';
import type { CubeState, Move } from '../src/cube/types.js';
import { compileRobotMoves } from '../src/robot/compiler.js';
import { RobotProtocolSession } from '../src/robot/protocols/shared.js';
import {
    CONTROL,
    INFO,
    MODEL,
    MOVES,
    SERVICE,
    STATUS,
    decodeEvent,
    decodeMoves,
    decodeRemaining,
    encodeMoves,
    lightingCommand,
} from '../src/robot/protocols/codec.js';
import type { RobotMove, RobotLightingColor } from '../src/robot/types.js';
import type { BleCharacteristicProperties, BleTransport } from '../src/transport/transport.js';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
}
const green = 'green';
const hex = (value: string) => Uint8Array.from(Buffer.from(value, 'hex'));
function properties(values: readonly string[]): BleCharacteristicProperties {
    return {
        read: values.includes('read'),
        write: values.includes('write'),
        writeWithoutResponse: values.includes('writeWithoutResponse'),
        notify: values.includes('notify'),
        indicate: values.includes('indicate'),
    };
}
class FakeRobot implements BleTransport {
    model = 'GAN RobotCubeV2';
    props = new Map<string, BleCharacteristicProperties | null>([
        [STATUS, properties(['read'])],
        [MOVES, properties(['read', 'write'])],
        [CONTROL, properties(['write', 'notify'])],
    ]);
    remaining = 0;
    queue: number[] = [];
    last = new Uint8Array(18).fill(255);
    motionPackets: Uint8Array[] = [];
    listeners = new Set<() => void>();
    notifications = new Set<(data: Uint8Array) => void>();
    stale: ((data: Uint8Array) => void) | undefined;
    onWrite: ((packet: Uint8Array) => void | Promise<void>) | undefined;
    connect = vi.fn(async () => {});
    disconnect = vi.fn(async () => {});
    hasCharacteristic = vi.fn(
        async (service: string, characteristic: string) =>
            service === SERVICE && this.props.has(characteristic),
    );
    getCharacteristicProperties = vi.fn(
        async (_service: string, characteristic: string) => this.props.get(characteristic) ?? null,
    );
    read = vi.fn(async (service: string, characteristic: string): Promise<Uint8Array> => {
        if (service === INFO && characteristic === MODEL)
            return new TextEncoder().encode(this.model);
        if (service !== SERVICE) throw new Error('Invalid service');
        if (characteristic === STATUS) return Uint8Array.of(this.queue.shift() ?? this.remaining);
        if (characteristic === MOVES) return this.last.slice();
        throw new Error('Invalid characteristic');
    });
    write = vi.fn(
        async (
            service: string,
            characteristic: string,
            data: Uint8Array,
            withResponse: boolean,
        ) => {
            expect(service).toBe(SERVICE);
            expect(withResponse).toBe(true);
            if (characteristic === MOVES) {
                const packet = Uint8Array.from(data);
                this.motionPackets.push(packet);
                this.last = packet.slice();
                if (this.onWrite) await this.onWrite(packet);
                else this.queue.push(decodeMoves(packet).length, 0, 0, 0, 0, 0);
            } else expect(characteristic).toBe(CONTROL);
        },
    );
    subscribe = vi.fn(
        async (service: string, characteristic: string, callback: (data: Uint8Array) => void) => {
            expect(service).toBe(SERVICE);
            expect(characteristic).toBe(CONTROL);
            this.stale = callback;
            this.notifications.add(callback);
            return () => {
                this.notifications.delete(callback);
            };
        },
    );
    onDisconnect = vi.fn((callback: () => void) => {
        this.listeners.add(callback);
        return () => {
            this.listeners.delete(callback);
        };
    });
    emit(...bytes: number[]) {
        for (const callback of [...this.notifications]) callback(Uint8Array.from(bytes));
    }
    drop() {
        for (const callback of [...this.listeners]) callback();
    }
}
const devices: (GanRobotV1 | GanRobotV2)[] = [];
function setup(fake = new FakeRobot()) {
    const robot = new GanRobotV2(fake);
    devices.push(robot);
    return { robot, fake };
}
async function ready(fake = new FakeRobot()) {
    const result = setup(fake);
    await result.robot.connect();
    return result;
}
async function run<T>(operation: Promise<T>, ms = 2000): Promise<T> {
    const observed = operation.then(
        (value) => ({ value }),
        (error) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(ms);
    const result = await observed;
    if ('error' in result) throw result.error;
    return result.value;
}
async function untilWrite(fake: FakeRobot, n = 1) {
    for (let i = 0; i < 100 && fake.motionPackets.length < n; i++)
        await vi.advanceTimersByTimeAsync(10);
    expect(fake.motionPackets).toHaveLength(n);
}
beforeEach(() =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }),
);
afterEach(async () => {
    for (const device of devices.splice(0))
        await run(
            device.disconnect().catch(() => undefined),
            4000,
        );
    vi.useRealTimers();
});

describe('robot wire format and compiler', () => {
    const physical = [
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
    ] as const;
    it('matches the 15 published motor codes, nibble order, padding and packet boundaries', () => {
        expect(encodeMoves(['F', 'R2', 'D'])).toEqual(hex('316f' + 'ff'.repeat(16)));
        expect(encodeMoves(physical)).toEqual(hex('0123456789abcdef' + 'ff'.repeat(10)));
        expect(decodeMoves(encodeMoves(physical))).toEqual(physical);
        const full = Array<RobotMove>(36).fill('R');
        expect(encodeMoves(full)).toEqual(new Uint8Array(18));
        expect(decodeMoves(encodeMoves(full))).toEqual(full);
        expect(decodeMoves(hex('ff'))).toEqual([]);
        expect(decodeMoves(hex('01'))).toEqual(['R', 'R2']);
        expect(Object.isFrozen(decodeMoves(hex('0f')))).toBe(true);
        expect(() => encodeMoves([])).toThrow('1 to 36');
        expect(() => encodeMoves([...full, 'R'])).toThrow('1 to 36');
        expect(() => encodeMoves(['U' as RobotMove])).toThrow('physical');
        expect(() => decodeMoves(new Uint8Array())).toThrow('length');
        expect(() => decodeMoves(new Uint8Array(19))).toThrow('length');
        expect(() => decodeMoves(hex('f0'))).toThrow('terminator');
        expect(decodeRemaining(Uint8Array.of(36, 255))).toBe(36);
        expect(() => decodeRemaining(Uint8Array.of(37))).toThrow('queue');
        expect(() => decodeRemaining(new Uint8Array())).toThrow('queue');
    });
    it('converts all 18 turns to equivalent physical permutations from a nonsolved state', () => {
        const all: Move[] = [...physical, 'U', 'U2', "U'"];
        const start = (['F', 'R', 'U2', "L'", 'B2'] as const).reduce(applyMove, solvedState('3x3'));
        for (const move of all) {
            const compiled = compileRobotMoves([move]);
            expect(compiled.every((item) => !item.startsWith('U'))).toBe(true);
            expect(compiled.reduce(applyMove, start)).toEqual(applyMove(start, move));
        }
        expect(compileRobotMoves("  R  F\nD' ")).toEqual(['R', 'F', "D'"]);
        expect(compileRobotMoves('')).toEqual([]);
        expect(Object.isFrozen(compileRobotMoves('U'))).toBe(true);
        expect(() => compileRobotMoves('R X')).toThrow('Invalid');
        expect(() => compileRobotMoves(['R3' as Move])).toThrow('Invalid');
        expect(compileRobotMoves('U')).toHaveLength(13);
        expect(compileRobotMoves('U2')).toHaveLength(9);
    });
    it('decodes status, the button and malformed frames without fabricated data', () => {
        expect(lightingCommand('green')).toEqual(hex('0300ff00'));
        expect(lightingCommand('blue')).toEqual(hex('030000ff'));
        for (const value of [
            'red',
            'yellow',
            'off',
            '',
            'Green',
            'BLUE',
            null,
            undefined,
            0,
            {},
            { r: 0, g: 255, b: 0 },
        ])
            expect(() => lightingCommand(value as RobotLightingColor)).toThrow('green or blue');
        expect(decodeEvent(hex('0300ff000000'))).toEqual({
            type: 'status',
            lighting: 'green',

            clawReady: true,
        });
        expect(decodeEvent(hex('030000ff0100'))).toEqual({
            type: 'status',
            lighting: 'blue',

            clawReady: true,
        });
        expect(decodeEvent(hex('02ff'))).toEqual({ type: 'button' });
        expect(decodeEvent(hex('03aabbcc0000'))).toEqual({
            type: 'status',
            lighting: null,

            clawReady: true,
        });
        expect(decodeEvent(hex('030102030102'))).toEqual({
            type: 'status',
            lighting: null,

            clawReady: false,
        });
        for (let length = 1; length < 6; length++) {
            const packet = new Uint8Array(length);
            packet[0] = 3;
            expect(decodeEvent(packet)).toEqual({ type: 'invalidStatus' });
        }
        expect(decodeEvent(hex('04'))).toBeNull();
        expect(decodeEvent(new Uint8Array())).toBeNull();
    });
});

describe('explicit robot generations and state', () => {
    it('V1 uses only its selected protocol even when FFF4 exists', async () => {
        const fake = new FakeRobot();
        fake.model = ' GAN RobotCube\0 ';
        const robot = new GanRobotV1(fake);
        devices.push(robot);
        const connections = vi.fn(),
            states = vi.fn(),
            executions = vi.fn();
        const off = robot.onConnectionChange(connections);
        robot.onStateChange(states);
        robot.onExecutionChange(executions);
        expect(robot.connectionState).toBe('disconnected');
        expect(robot.state).toBeNull();
        expect(robot.lastExecution).toBeNull();
        expect(fake.connect).not.toHaveBeenCalled();
        await robot.disconnect();
        const connecting = robot.connect();
        expect(robot.connect()).toBe(connecting);
        await connecting;
        await robot.connect();
        expect(fake.connect).toHaveBeenCalledOnce();
        expect(robot.state).toEqual({ motion: 'idle', movesRemaining: 0 });
        expect(Object.isFrozen(robot.state)).toBe(true);
        expect(fake.hasCharacteristic.mock.calls).toEqual([
            [SERVICE, STATUS],
            [SERVICE, MOVES],
        ]);
        expect(fake.subscribe).not.toHaveBeenCalled();
        expect(fake.write).not.toHaveBeenCalled();
        expect(await robot.getLastMoves()).toEqual([]);
        expect((await run(robot.turn('D'))).completed).toBe(true);
        expect((await run(robot.execute('F'))).completed).toBe(true);
        expect(executions).toHaveBeenCalled();
        expect(robot.lastExecution?.physicalMoves).toEqual(['F']);
        await run(robot.waitIdle());
        await run(robot.acknowledgeMotionResolved());
        expect(robot.state).toEqual({ motion: 'idle', movesRemaining: 0 });
        expect(fake.motionPackets.map((packet) => decodeMoves(packet))).toEqual([['D'], ['F']]);
        const disconnecting = robot.disconnect();
        expect(robot.disconnect()).toBe(disconnecting);
        await disconnecting;
        expect(connections.mock.calls.flat()).toEqual(['connecting', 'connected', 'disconnected']);
        expect(states).toHaveBeenLastCalledWith(null);
        expect(fake.listeners.size).toBe(0);
        off();
    });
    it('subscribes V2, keeps readings immutable, invalidates a malformed status and emits buttons only', async () => {
        const { robot, fake } = setup();
        const states = vi.fn(),
            buttons = vi.fn();
        const off = robot.onStateChange(states);
        const offButton = robot.onButton(buttons);
        const original = fake.subscribe.getMockImplementation()!;
        fake.subscribe.mockImplementationOnce(async (s, c, cb) => {
            const stop = await original(s, c, cb);
            cb(hex('02ff'));
            cb(hex('0300ff000000'));
            return stop;
        });
        await robot.connect();

        expect(robot.state?.lighting).toEqual(green);
        expect(buttons).not.toHaveBeenCalled();
        expect(fake.write).not.toHaveBeenCalled();
        expect(robot.state).toEqual({
            motion: 'idle',
            movesRemaining: 0,
            lighting: green,
            clawReady: true,
        });
        const count = states.mock.calls.length;
        fake.emit(3, 0, 255, 0, 0, 0);
        fake.emit(3, 0, 255, 0, 1, 0);
        fake.emit(3, 0, 255, 0, 255, 0);
        fake.emit(9);
        fake.emit();
        expect(states).toHaveBeenCalledTimes(count);
        fake.emit(2, 255);
        expect(buttons).toHaveBeenCalledOnce();
        expect(fake.motionPackets).toEqual([]);
        fake.emit(3, 1);
        expect(robot.state).toMatchObject({ lighting: null, clawReady: null });
        fake.emit(3, 1, 2, 3, 1, 1);
        expect(robot.state).toMatchObject({
            lighting: null,

            clawReady: false,
        });
        await robot.setLighting(green);
        expect(fake.write).toHaveBeenCalledExactlyOnceWith(SERVICE, CONTROL, hex('0300ff00'), true);
        expect(robot.state?.lighting).toBeNull();
        await robot.setLighting('blue');
        expect(fake.write).toHaveBeenLastCalledWith(SERVICE, CONTROL, hex('030000ff'), true);
        expect(robot.state?.lighting).toBeNull();
        for (const color of [
            'red',
            'yellow',
            'white',
            'off',
            '#00ff00',
            { r: 0, g: 255, b: 0 },
            null,
        ]) {
            await expect(robot.setLighting(color as RobotLightingColor)).rejects.toThrow(
                'green or blue',
            );
        }
        expect(fake.write).toHaveBeenCalledTimes(2);
        fake.emit(3, 0, 0, 255, 0, 0);
        expect(robot.state?.lighting).toBe('blue');
        fake.emit(3, 255, 0, 0, 1, 0);
        expect(robot.state).toMatchObject({ lighting: null, clawReady: true });
        fake.emit(3, 0, 255, 0, 0, 0);
        expect(robot.state?.lighting).toEqual(green);
        expect(await robot.getLastMoves()).toEqual([]);
        off();
        offButton();
        fake.emit(2, 255);
        expect(buttons).toHaveBeenCalledOnce();
        await robot.disconnect();
        expect(fake.notifications.size).toBe(0);
    });
    it.each([null, properties(['write', 'notify']), properties(['write', 'indicate'])])(
        'V2 accepts the required control channel: %j',
        async (p) => {
            const fake = new FakeRobot();
            fake.props.set(CONTROL, p);
            const { robot } = await ready(fake);
            expect(robot.connectionState).toBe('connected');
            expect(fake.subscribe).toHaveBeenCalledOnce();
            expect(fake.write).not.toHaveBeenCalled();
        },
    );
    it.each([
        properties(['write']),
        properties(['indicate']),
        properties(['notify']),
        properties(['read']),
    ])('V2 rejects an incompatible control channel instead of downgrading: %j', async (p) => {
        const fake = new FakeRobot();
        fake.props.set(CONTROL, p);
        const { robot } = setup(fake);
        await expect(robot.connect()).rejects.toThrow('properties');
        expect(robot.connectionState).toBe('disconnected');
        expect(fake.subscribe).not.toHaveBeenCalled();
        expect(fake.write).not.toHaveBeenCalled();
    });
    it('rejects a missing V2 channel and accepts custom transports without property metadata', async () => {
        const missing = new FakeRobot();
        missing.props.delete(CONTROL);
        const { robot } = setup(missing);
        await expect(robot.connect()).rejects.toThrow('Missing required');
        expect(missing.subscribe).not.toHaveBeenCalled();
        const fake = new FakeRobot();
        const transport: BleTransport = {
            connect: fake.connect,
            disconnect: fake.disconnect,
            hasCharacteristic: fake.hasCharacteristic,
            read: fake.read,
            write: fake.write,
            subscribe: fake.subscribe,
            onDisconnect: fake.onDisconnect,
        };
        const robot2 = new GanRobotV2(transport);
        devices.push(robot2);
        await robot2.connect();
        expect(robot2.connectionState).toBe('connected');
        expect(fake.subscribe).toHaveBeenCalledOnce();
    });
    it('does not silently change versions when the wrong robot is selected', async () => {
        const v2 = new FakeRobot();
        const robot1 = new GanRobotV1(v2);
        devices.push(robot1);
        await expect(robot1.connect()).rejects.toThrow('Incompatible GAN robot model');
        expect(v2.subscribe).not.toHaveBeenCalled();
        const v1 = new FakeRobot();
        v1.model = 'GAN RobotCube';
        const robot2 = new GanRobotV2(v1);
        devices.push(robot2);
        await expect(robot2.connect()).rejects.toThrow('Incompatible GAN robot model');
        expect(v1.subscribe).not.toHaveBeenCalled();
        expect(v1.write).not.toHaveBeenCalled();
        expect(v2.write).not.toHaveBeenCalled();
    });
    it('rejects incompatible, incomplete and malformed GATT without motion', async () => {
        const setups: Array<(f: FakeRobot) => void> = [
            (f) => f.props.delete(STATUS),
            (f) => f.props.delete(MOVES),
            (f) => f.props.set(STATUS, properties([])),
            (f) => f.props.set(MOVES, properties(['write'])),
            (f) => f.props.set(MOVES, properties(['read'])),
            (f) => {
                f.model = 'GAN Smart Timer';
            },
            (f) => {
                f.remaining = 37;
            },
            (f) => {
                f.read.mockRejectedValueOnce(new Error('model read failed'));
            },
            (f) => {
                f.hasCharacteristic.mockRejectedValueOnce(new Error('permission'));
            },
            (f) => {
                f.subscribe.mockRejectedValueOnce(new Error('subscribe failed'));
            },
        ];
        for (const configure of setups) {
            const fake = new FakeRobot();
            configure(fake);
            const { robot } = setup(fake);
            await expect(robot.connect()).rejects.toThrow();
            expect(robot.connectionState).toBe('disconnected');
            expect(robot.state).toBeNull();

            expect(fake.write).not.toHaveBeenCalled();
            expect(fake.listeners.size).toBe(0);
            expect(fake.disconnect).toHaveBeenCalledOnce();
        }
    });
    it('cancels required GATT and model validation without subscribing', async () => {
        const fake = new FakeRobot();
        const abort = new AbortController();
        const pending = deferred<boolean>();
        fake.hasCharacteristic.mockImplementationOnce(() => pending.promise);
        const protocol = new RobotProtocolSession(fake, abort.signal, true);
        const opening = expect(protocol.initialize(vi.fn())).rejects.toMatchObject({
            name: 'AbortError',
        });
        abort.abort();
        pending.resolve(true);
        await opening;
        await expect(protocol.initialize(vi.fn())).rejects.toMatchObject({ name: 'AbortError' });
        const a = new AbortController(),
            q = deferred<Uint8Array>();
        fake.read.mockImplementationOnce(() => q.promise);
        const second = new RobotProtocolSession(fake, a.signal, true);
        const p = expect(second.initialize(vi.fn())).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        a.abort();
        q.resolve(new TextEncoder().encode(fake.model));
        await p;
        expect(fake.subscribe).not.toHaveBeenCalled();
    });
    it('polls queue changes outside operations and avoids duplicate state events', async () => {
        const { robot, fake } = await ready();
        const states = vi.fn();
        robot.onStateChange(states);
        fake.remaining = 3;
        await vi.advanceTimersByTimeAsync(400);
        expect(robot.state).toMatchObject({ motion: 'moving', movesRemaining: 3 });
        await vi.advanceTimersByTimeAsync(400);
        expect(states).toHaveBeenCalledOnce();
        fake.remaining = 0;
        await vi.advanceTimersByTimeAsync(400);
        expect(robot.state).toMatchObject({ motion: 'idle', movesRemaining: 0 });
        expect(states).toHaveBeenCalledTimes(2);
        const reads = fake.read.mock.calls.length;
        await robot.disconnect();
        await vi.advanceTimersByTimeAsync(1000);
        expect(fake.read).toHaveBeenCalledTimes(reads);
    });
});

describe('robot motion', () => {
    it('refuses disconnected operations and invalid moves', async () => {
        const { robot, fake } = setup();
        await expect(robot.execute('R')).rejects.toThrow('not connected');
        await expect(robot.waitIdle()).rejects.toThrow('not connected');
        await expect(robot.getLastMoves()).rejects.toThrow('not connected');
        await expect(robot.setLighting(green)).rejects.toThrow('not connected');
        await expect(robot.acknowledgeMotionResolved()).rejects.toThrow('not connected');
        await robot.connect();
        await expect(robot.turn('R3' as Move)).rejects.toThrow('Invalid');
        await expect(robot.execute('X')).rejects.toThrow('Invalid');
        const abort = new AbortController();
        abort.abort();
        await expect(robot.execute('R', { signal: abort.signal })).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect((await robot.execute('')).completed).toBe(true);
        expect((await robot.execute('', {})).completed).toBe(true);
        expect(fake.write).not.toHaveBeenCalled();
    });
    it('validates the entire algorithm before sending a packet even with non-string JS inputs', async () => {
        const { robot, fake } = await ready();
        const invalid = ['R'] as unknown as Move;
        const algorithm = [...Array<Move>(36).fill('R'), invalid];
        await expect(run(robot.execute(algorithm))).rejects.toThrow('Invalid robot move');
        expect(fake.motionPackets).toHaveLength(0);
        expect(robot.lastExecution).toBeNull();
        await expect(robot.turn(Symbol('R') as unknown as Move)).rejects.toThrow(
            'Invalid robot move',
        );
    });
    it('serializes packets, observes busy queue and waits past stale zero readings', async () => {
        const { robot, fake } = await ready();
        const states = vi.fn(),
            changes = vi.fn();
        robot.onStateChange(states);
        robot.onExecutionChange(changes);
        fake.queue.push(2, 1, 0, 0);
        fake.onWrite = (packet) => {
            fake.queue.push(0, 0, decodeMoves(packet).length, 1, 0, 0, 0, 0, 0);
        };
        const algorithm = [...Array<Move>(35).fill('R'), 'U2', 'F'] as const;
        const expected = compileRobotMoves(algorithm);
        const execution = robot.execute(algorithm);
        await untilWrite(fake);
        expect(robot.state?.motion).toBe('moving');
        await expect(robot.execute('F')).rejects.toThrow('operation is running');
        await expect(robot.getLastMoves()).rejects.toThrow('operation is running');
        await vi.advanceTimersByTimeAsync(100);
        expect(fake.motionPackets).toHaveLength(1);
        const result = await run(execution);
        expect(fake.motionPackets.map((p) => decodeMoves(p).length)).toEqual([36, 9]);
        expect(fake.motionPackets.flatMap((p) => decodeMoves(p))).toEqual(expected);
        expect(result).toEqual({
            physicalMoves: expected,
            packetsTotal: 2,
            packetsSent: 2,
            movesSent: 45,
            completed: true,
            uncertain: false,
        });
        expect(robot.lastExecution).toBe(result);
        expect(Object.isFrozen(result)).toBe(true);
        expect(robot.state?.motion).toBe('idle');
        expect(changes.mock.calls.map(([r]) => r.packetsSent)).toEqual([0, 1, 2, 2]);
        expect(states.mock.calls.some(([s]) => s?.movesRemaining === 36)).toBe(true);
        expect(await robot.getLastMoves()).toEqual(expected.slice(36));
    });
    it('waits for multiple zeroes even for a fast movement that never reports busy', async () => {
        const { robot, fake } = await ready();
        fake.onWrite = () => {};
        const finished = vi.fn();
        const execution = robot.turn('D').then((result) => {
            finished(result);
            return result;
        });
        await untilWrite(fake);
        await vi.advanceTimersByTimeAsync(100);
        expect(finished).not.toHaveBeenCalled();
        expect(robot.state?.motion).toBe('moving');
        expect((await run(execution)).completed).toBe(true);
        expect(fake.motionPackets).toHaveLength(1);
        expect(robot.state?.motion).toBe('idle');
        await run(robot.waitIdle());
        await run(robot.acknowledgeMotionResolved());
    });
    it('ignores the unverified status byte before and during motion', async () => {
        const { robot, fake } = await ready();
        fake.emit(3, 0, 255, 0, 1, 0);
        fake.onWrite = () => {
            fake.queue.push(1, 0, 0, 0, 0, 0);
            fake.emit(3, 0, 255, 0, 255, 0);
        };
        const result = await run(robot.execute(Array<Move>(37).fill('R')));
        expect(result.completed).toBe(true);
        expect(result.uncertain).toBe(false);
        expect(fake.motionPackets).toHaveLength(2);
        expect(robot.state).toEqual({
            motion: 'idle',
            movesRemaining: 0,
            lighting: 'green',
            clawReady: true,
        });
    });
    it('reports non-ready claws without preventing motion', async () => {
        const { robot, fake } = await ready();
        fake.emit(3, 0, 255, 0, 0, 1);
        expect(robot.state?.clawReady).toBe(false);
        expect((await run(robot.turn('D'))).completed).toBe(true);
        expect(fake.motionPackets).toHaveLength(1);
        expect(robot.state?.clawReady).toBe(false);
        expect(robot.state?.motion).toBe('idle');
        expect(robot.lastExecution?.uncertain).toBe(false);
    });
    it('publishes claw changes during execution without interrupting the queue', async () => {
        const { robot, fake } = await ready();
        fake.emit(3, 0, 255, 0, 0, 0);
        const states = vi.fn();
        robot.onStateChange(states);
        fake.onWrite = () => {
            fake.queue.push(1, 0, 0, 0, 0, 0);
            fake.emit(3, 0, 255, 0, 0, 1);
        };
        const result = await run(robot.execute(Array<Move>(37).fill('R')));
        expect(fake.motionPackets).toHaveLength(2);
        expect(result).toMatchObject({
            packetsSent: 2,
            movesSent: 37,
            uncertain: false,
            completed: true,
        });
        expect(states.mock.calls.some(([state]) => state?.clawReady === false)).toBe(true);
        expect(robot.state).toEqual({
            motion: 'idle',
            movesRemaining: 0,
            lighting: 'green',
            clawReady: false,
        });
        fake.emit(3, 0, 255, 0, 0, 0);
        expect(robot.state?.clawReady).toBe(true);
    });
    it('cancels before the first write without poisoning the next execution', async () => {
        const { robot, fake } = await ready();
        fake.remaining = 1;
        const controller = new AbortController();
        const pending = expect(
            robot.execute('D', { signal: controller.signal }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(60);
        controller.abort();
        await pending;
        expect(fake.motionPackets).toHaveLength(0);
        expect(robot.lastExecution?.uncertain).toBe(false);
        fake.remaining = 0;
        expect((await run(robot.turn('D'))).completed).toBe(true);
    });
    it('cancels after ATT write and requires explicit acknowledgement before more moves', async () => {
        const { robot, fake } = await ready();
        fake.onWrite = () => {
            fake.remaining = 1;
        };
        const controller = new AbortController();
        const pending = expect(
            robot.execute(Array<Move>(37).fill('D'), { signal: controller.signal }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        await untilWrite(fake);
        await vi.advanceTimersByTimeAsync(30);
        controller.abort();
        await pending;
        expect(fake.motionPackets).toHaveLength(1);
        expect(robot.lastExecution).toMatchObject({
            packetsSent: 1,
            movesSent: 36,
            completed: false,
            uncertain: true,
        });
        expect(robot.state?.motion).toBe('uncertain');
        await expect(robot.execute('D')).rejects.toThrow('unresolved');
        fake.remaining = 0;
        await run(robot.waitIdle());
        expect(robot.state?.motion).toBe('uncertain');
        await run(robot.acknowledgeMotionResolved());
        expect(robot.state?.motion).toBe('idle');
        expect(robot.lastExecution?.uncertain).toBe(true);
        fake.onWrite = undefined;
        expect((await run(robot.turn("D'"))).completed).toBe(true);
        expect(fake.motionPackets).toHaveLength(2);
    });
    it('never retries rejected or timed-out native writes, even when they settle late', async () => {
        const { robot, fake } = await ready();
        const waiting = deferred<void>();
        fake.onWrite = () => waiting.promise;
        const failed = expect(robot.turn('D')).rejects.toThrow('timed out');
        await untilWrite(fake);
        await run(failed, 8500);
        expect(robot.lastExecution).toMatchObject({
            packetsSent: 0,
            movesSent: 0,
            completed: false,
            uncertain: true,
        });
        expect(robot.state?.motion).toBe('uncertain');
        await expect(robot.acknowledgeMotionResolved()).rejects.toThrow('in flight');
        await expect(robot.turn('D')).rejects.toThrow('unresolved');
        waiting.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.motionPackets).toHaveLength(1);
        await run(robot.acknowledgeMotionResolved());
        fake.onWrite = () => {
            throw new Error('ATT failed');
        };
        const rejected = expect(robot.turn('R')).rejects.toThrow('ATT failed');
        await run(rejected);
        expect(fake.motionPackets).toHaveLength(2);
        expect(robot.lastExecution?.uncertain).toBe(true);
    });
    it('does not send if a state subscriber disconnects immediately before submission', async () => {
        const { robot, fake } = await ready();
        robot.onStateChange((state) => {
            if (state?.movesRemaining === null && state.motion === 'moving')
                void robot.disconnect();
        });
        const failed = expect(robot.turn('D')).rejects.toMatchObject({
            name: 'AbortError',
        });
        await run(failed);
        expect(fake.motionPackets).toEqual([]);
        expect(robot.lastExecution?.uncertain).toBe(false);
    });
    it('times out a stalled preflight after 15 seconds without sending a packet', async () => {
        const { robot, fake } = await ready();
        fake.remaining = 1;
        const settled = vi.fn();
        const failed = expect(robot.turn('R'))
            .rejects.toThrow('queue progress timed out')
            .then(settled);
        await vi.advanceTimersByTimeAsync(14999);
        expect(settled).not.toHaveBeenCalled();
        await run(failed, 1);
        expect(fake.motionPackets).toHaveLength(0);
        expect(robot.lastExecution?.uncertain).toBe(false);
        fake.remaining = 0;
        expect((await run(robot.turn('R'))).completed).toBe(true);
    });
    it('allows one packet and a complete algorithm to exceed 180 seconds with continuous progress', async () => {
        const { robot, fake } = await ready();
        fake.onWrite = (packet) => {
            const count = decodeMoves(packet).length;
            fake.remaining = count;
            for (let i = 1; i <= count; i++)
                setTimeout(() => {
                    fake.remaining = count - i;
                }, i * 5500);
        };
        const started = performance.now();
        const finished = vi.fn();
        const execution = robot.execute(Array<Move>(37).fill('R')).then((result) => {
            finished(result);
            return result;
        });
        await vi.advanceTimersByTimeAsync(180001);
        expect(finished).not.toHaveBeenCalled();
        expect(fake.motionPackets).toHaveLength(1);
        expect(robot.state?.motion).toBe('moving');
        const result = await run(execution, 30000);
        expect(performance.now() - started).toBeGreaterThan(180000);
        expect(result).toMatchObject({
            packetsTotal: 2,
            packetsSent: 2,
            movesSent: 37,
            completed: true,
            uncertain: false,
        });
        expect(fake.motionPackets.map((packet) => decodeMoves(packet).length)).toEqual([36, 1]);
    });
    it('streams 10000 physical commands across packets without truncating the algorithm', async () => {
        const { robot, fake } = await ready();
        const algorithm = Array<Move>(10000).fill('R');
        const result = await run(robot.execute(algorithm), 100000);
        expect(result).toMatchObject({
            packetsTotal: 278,
            packetsSent: 278,
            movesSent: 10000,
            completed: true,
            uncertain: false,
        });
        expect(fake.motionPackets.flatMap(decodeMoves)).toEqual(algorithm);
    });
    it('renews the inactivity deadline only for a new minimum and preserves uncertainty after a stall', async () => {
        const { robot, fake } = await ready();
        fake.onWrite = () => {
            fake.remaining = 3;
        };
        const settled = vi.fn();
        const failed = expect(robot.execute(Array<Move>(37).fill('R')))
            .rejects.toThrow('queue progress timed out')
            .then(settled);
        await untilWrite(fake);
        await vi.advanceTimersByTimeAsync(10000);
        fake.remaining = 2;
        await vi.advanceTimersByTimeAsync(100);
        expect(robot.state?.movesRemaining).toBe(2);
        await vi.advanceTimersByTimeAsync(7000);
        expect(settled).not.toHaveBeenCalled();
        fake.remaining = 3;
        await vi.advanceTimersByTimeAsync(1000);
        fake.remaining = 2;
        await run(failed, 8000);
        expect(fake.motionPackets).toHaveLength(1);
        expect(robot.state?.motion).toBe('uncertain');
        expect(robot.lastExecution).toMatchObject({
            packetsSent: 1,
            movesSent: 36,
            completed: false,
            uncertain: true,
        });
        await expect(robot.turn('R')).rejects.toThrow('unresolved');
        fake.remaining = 0;
        await run(robot.acknowledgeMotionResolved());
        expect(robot.state?.motion).toBe('idle');
    });
    it('does not renew the deadline on oscillating zero and busy readings', async () => {
        const { robot, fake } = await ready();
        fake.remaining = 1;
        fake.queue = Array.from({ length: 400 }, (_, i) => i % 2);
        await run(expect(robot.waitIdle()).rejects.toThrow('queue progress timed out'), 16000);
        expect(fake.motionPackets).toHaveLength(0);
        expect(robot.state?.motion).toBe('moving');
    });
    it('bounds a single stalled status read independently of the progress deadline', async () => {
        const { robot, fake } = await ready();
        const waiting = deferred<Uint8Array>();
        fake.read.mockImplementationOnce(() => waiting.promise);
        const settled = vi.fn();
        const failed = expect(robot.turn('R')).rejects.toThrow('timed out').then(settled);
        await vi.advanceTimersByTimeAsync(7999);
        expect(settled).not.toHaveBeenCalled();
        await run(failed, 1);
        expect(fake.motionPackets).toHaveLength(0);
        expect(robot.lastExecution?.uncertain).toBe(false);
        waiting.resolve(Uint8Array.of(0));
    });
});

describe('robot lifecycle and recovery', () => {
    it('cancels delayed opening and subscription, ignores stale notifications', async () => {
        const { robot, fake } = setup();
        const opening = deferred<void>();
        fake.connect.mockImplementationOnce(() => opening.promise);
        const failed = expect(robot.connect()).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        await robot.disconnect();
        opening.resolve();
        await failed;
        const pending = deferred<() => void>();
        const late = vi.fn();
        let cb: ((data: Uint8Array) => void) | undefined;
        fake.subscribe.mockImplementationOnce(async (_s, _c, callback) => {
            cb = callback;
            return pending.promise;
        });
        const second = expect(robot.connect()).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        await robot.disconnect();
        pending.resolve(late);
        await second;
        await vi.advanceTimersByTimeAsync(0);
        expect(late).toHaveBeenCalledOnce();
        await robot.connect();
        const before = robot.state;
        cb?.(hex('03ffffff0101'));
        expect(robot.state).toBe(before);
        expect(fake.notifications.size).toBe(1);
    });
    it('cleans disconnected attempts and allows a connect requested during cleanup', async () => {
        const { robot, fake } = await ready();
        const close = deferred<void>();
        fake.disconnect.mockImplementationOnce(() => close.promise);
        const shutting = robot.disconnect();
        const reconnecting = robot.connect();
        expect(fake.connect).toHaveBeenCalledOnce();
        close.resolve();
        await shutting;
        await reconnecting;
        expect(fake.connect).toHaveBeenCalledTimes(2);
        expect(robot.connectionState).toBe('connected');
    });
    it('automatically reconnects read-only and never replays interrupted motion', async () => {
        const { robot, fake } = await ready();
        const connections = vi.fn();
        robot.onConnectionChange(connections);
        fake.onWrite = () => {
            fake.remaining = 1;
        };
        const failed = expect(robot.execute(Array<Move>(37).fill('R'))).rejects.toMatchObject({
            name: 'AbortError',
        });
        await untilWrite(fake);
        await vi.advanceTimersByTimeAsync(30);
        const stale = fake.stale!;
        fake.drop();
        fake.remaining = 0;
        await run(failed, 1000);
        expect(robot.connectionState).toBe('connected');
        expect(robot.state?.motion).toBe('uncertain');
        expect(fake.motionPackets).toHaveLength(1);
        expect(connections.mock.calls.flat()).toEqual(['reconnecting', 'connected']);
        stale(hex('030102030101'));
        expect(robot.state?.lighting).toBeNull();
        await expect(robot.turn('R')).rejects.toThrow('unresolved');
        await run(robot.acknowledgeMotionResolved());
        expect(robot.state?.motion).toBe('idle');
        expect(fake.motionPackets).toHaveLength(1);
    });
    it('cancels a reconnect when a state subscriber disconnects during invalidation', async () => {
        const { robot, fake } = await ready();
        robot.onStateChange((value) => {
            if (value === null) void robot.disconnect();
        });
        fake.drop();
        await vi.advanceTimersByTimeAsync(5000);
        expect(robot.connectionState).toBe('disconnected');
        expect(robot.state).toBeNull();
        expect(fake.connect).toHaveBeenCalledOnce();
        expect(fake.listeners.size).toBe(0);
        expect(fake.notifications.size).toBe(0);
    });
    it('rejects an initial connection lost during model discovery without starting a reconnect', async () => {
        const { robot, fake } = setup();
        const waiting = deferred<Uint8Array>();
        fake.read.mockImplementationOnce(() => waiting.promise);
        const failed = expect(robot.connect()).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        fake.drop();
        await failed;
        waiting.resolve(new TextEncoder().encode(fake.model));
        await vi.advanceTimersByTimeAsync(5000);
        expect(robot.connectionState).toBe('disconnected');
        expect(fake.connect).toHaveBeenCalledOnce();
        expect(fake.subscribe).not.toHaveBeenCalled();
        expect(fake.write).not.toHaveBeenCalled();
    });
    it('retries failed reconnects with bounded backoff and eventually disconnects', async () => {
        const { robot, fake } = await ready();
        fake.connect.mockRejectedValue(new Error('offline'));
        fake.drop();
        await vi.advanceTimersByTimeAsync(4000);
        expect(fake.connect).toHaveBeenCalledTimes(6);
        expect(robot.connectionState).toBe('disconnected');
        expect(fake.write).not.toHaveBeenCalled();
        expect(robot.state).toBeNull();
    });
    it('cancels backoff when the caller disconnects and ignores obsolete disconnect listeners', async () => {
        const { robot, fake } = await ready();
        const stale = [...fake.listeners][0]!;
        fake.connect.mockRejectedValueOnce(new Error('offline'));
        fake.drop();
        await vi.advanceTimersByTimeAsync(10);
        expect(robot.connectionState).toBe('reconnecting');
        await robot.disconnect();
        await vi.advanceTimersByTimeAsync(5000);
        expect(fake.connect).toHaveBeenCalledTimes(2);
        await robot.connect();
        stale();
        expect(robot.connectionState).toBe('connected');
    });
    it('recovers after a failed idle poll and does not change a new session from a late read', async () => {
        const { robot, fake } = await ready();
        fake.read.mockRejectedValueOnce(new Error('read failed'));
        await vi.advanceTimersByTimeAsync(500);
        expect(fake.connect).toHaveBeenCalledTimes(2);
        expect(robot.connectionState).toBe('connected');
        const waiting = deferred<Uint8Array>();
        fake.read.mockImplementationOnce(() => waiting.promise);
        await vi.advanceTimersByTimeAsync(400);
        await robot.disconnect();
        await robot.connect();
        waiting.resolve(Uint8Array.of(5));
        await vi.advanceTimersByTimeAsync(0);
        expect(robot.state?.movesRemaining).toBe(0);
    });
    it('propagates cleanup failures but still releases lifecycle ownership', async () => {
        const fake = new FakeRobot();
        fake.onDisconnect.mockImplementationOnce(() => () => {
            throw new Error('listener failure');
        });
        fake.subscribe.mockImplementationOnce(async () => () => {
            throw new Error('unsubscribe failure');
        });
        const { robot } = await ready(fake);
        fake.disconnect.mockRejectedValueOnce(new Error('disconnect failure'));
        const error = await robot.disconnect().catch((e) => e);
        expect(error).toBeInstanceOf(AggregateError);
        expect(error.errors).toHaveLength(3);
        expect(robot.connectionState).toBe('disconnected');
        await robot.connect();
        expect(robot.connectionState).toBe('connected');
    });
    it('cancels reentrant disconnects during startup before publishing readiness', async () => {
        for (const signal of ['connection', 'state'] as const) {
            const { robot, fake } = setup();
            if (signal === 'connection')
                robot.onConnectionChange((value) => {
                    if (value === 'connecting') void robot.disconnect();
                });
            if (signal === 'state')
                robot.onStateChange((value) => {
                    if (value) void robot.disconnect();
                });
            await expect(robot.connect()).rejects.toMatchObject({ name: 'AbortError' });
            expect(robot.connectionState).toBe('disconnected');

            expect(robot.state).toBeNull();
            expect(fake.write).not.toHaveBeenCalled();
        }
    });
});

describe('recorded robot V2 evidence', () => {
    it('decodes original GATT metadata and FFF4 bytes and reproduces observed movement results', async () => {
        const fixture = JSON.parse(
            readFileSync(new URL('./fixtures/robot-v2.json', import.meta.url), 'utf8'),
        ) as {
            model: { raw_hex: string; text: string };
            gatt: Record<string, string[]>;
            statusInitial: { moves_remaining: number };
            notifications: {
                raw_hex: string;
                rgb: number[];
                ready: boolean;
            }[];
            physicalPlacementFlagsValidated: boolean;
            physicalMotion: {
                passed: boolean;
                before: { facelets: string };
                stages: Array<{
                    name: string;
                    execution?: {
                        physical_algorithm: string;
                        completed: boolean;
                        uncertain: boolean;
                    };
                    observed?: { data: { move: Move }; crc_valid: boolean };
                    state?: { facelets: string };
                    state_restored?: boolean;
                    result?: {
                        verified: boolean;
                        plan: { source: string; target: string };
                        execution: {
                            physical_algorithm: string;
                            completed: boolean;
                            uncertain: boolean;
                        };
                    };
                }>;
            };
        };
        expect(fixture.physicalPlacementFlagsValidated).toBe(false);
        expect(fixture.physicalMotion.passed).toBe(true);
        const fake = new FakeRobot();
        fake.model = new TextDecoder().decode(hex(fixture.model.raw_hex));
        expect(fake.model).toBe(fixture.model.text);
        fake.props = new Map(
            Object.entries(fixture.gatt).map(([id, flags]) => [id, properties(flags)]),
        );
        fake.remaining = fixture.statusInitial.moves_remaining;
        const { robot } = await ready(fake);

        expect(robot.state?.lighting).toBeNull();
        for (const event of fixture.notifications) {
            expect(event.rgb).toEqual([0, 255, 0]);
            fake.emit(...hex(event.raw_hex));
            expect(robot.state).toMatchObject({
                lighting: 'green',

                clawReady: event.ready,
            });
        }
        let state: CubeState<'3x3'> = {
            puzzle: '3x3',
            facelets: fixture.physicalMotion.before.facelets,
        };
        for (const stage of fixture.physicalMotion.stages) {
            const execution = stage.execution ?? stage.result?.execution;
            expect(execution?.completed).toBe(true);
            expect(execution?.uncertain).toBe(false);
            if (!execution) throw new Error('Missing recorded execution');
            if (stage.result) {
                expect(stage.result.verified).toBe(true);
                state = { puzzle: '3x3', facelets: stage.result.plan.source };
            }
            const result = await run(robot.execute(execution.physical_algorithm));
            expect(result.completed).toBe(true);
            state = decodeMoves(fake.motionPackets.at(-1)!).reduce(applyMove, state);
            if (stage.observed) {
                expect(stage.observed.crc_valid).toBe(true);
                expect(result.physicalMoves).toEqual([stage.observed.data.move]);
            }
            if (stage.state) expect(state.facelets).toBe(stage.state.facelets);
            if (stage.state_restored)
                expect(state.facelets).toBe(fixture.physicalMotion.before.facelets);
            if (stage.result) expect(state.facelets).toBe(stage.result.plan.target);
        }
        expect(state).toEqual(solvedState('3x3'));
        expect(fake.motionPackets).toHaveLength(4);
    });
});
