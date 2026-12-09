import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CubeCore as GanCube } from '../src/cube/core.js';
import type { GanProtocol, ProtocolEvent } from '../src/cube/protocols/protocol.js';
import { applyMove, solvedState } from '../src/cube/state/common.js';
import type { CubeMove, CubeState, Puzzle } from '../src/cube/types.js';
import type { BleTransport } from '../src/transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../src/types.js';

class Transport implements BleTransport {
    readonly listeners = new Set<() => void>();
    connect = vi.fn(async (): Promise<void> => {});
    disconnect = vi.fn(async (): Promise<void> => {
        this.drop();
    });
    hasCharacteristic = vi.fn(async () => false);
    read = vi.fn(async (): Promise<Uint8Array> => new Uint8Array());
    write = vi.fn(async (): Promise<void> => {});
    subscribe = vi.fn(async (): Promise<Unsubscribe> => () => {});
    onDisconnect = vi.fn((callback: () => void): Unsubscribe => {
        this.listeners.add(callback);
        return () => {
            this.listeners.delete(callback);
        };
    });
    drop(): void {
        for (const listener of [...this.listeners]) listener();
    }
}

class Protocol implements GanProtocol<Puzzle> {
    readonly puzzle: Puzzle = '3x3';
    readonly listeners: ((event: ProtocolEvent<Puzzle>) => void)[] = [];
    initialize = vi.fn(
        async (
            _transport: BleTransport,
            emit: (event: ProtocolEvent<Puzzle>) => void,
        ): Promise<void> => {
            this.listeners.push(emit);
        },
    );
    dispose = vi.fn(async (): Promise<void> => {});
    readState = vi.fn(async (): Promise<CubeState<Puzzle>> => solvedState('3x3'));
    readBattery = vi.fn(async (): Promise<number | null> => 75);
    resetState = vi.fn(async (): Promise<void> => {});
    emit(event: ProtocolEvent<Puzzle>): void {
        for (const listener of this.listeners.slice(-1)) listener(event);
    }
}

function fixture(): { cube: GanCube; transport: Transport; protocol: Protocol } {
    const transport = new Transport();
    const protocol = new Protocol();
    return { cube: new GanCube(transport, protocol), transport, protocol };
}

function move(timestamp = 10): ProtocolEvent<Puzzle> {
    return {
        type: 'move',
        move: { move: 'R', timestamp },
        state: applyMove(solvedState('3x3'), 'R'),
    };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('GanCube connection and events', () => {
    it('has a passive constructor, readonly readings and idempotent connect/disconnect', async () => {
        const { cube, transport, protocol } = fixture();
        expect(cube.puzzle).toBe('3x3');
        expect(cube.connectionState).toBe('disconnected');
        expect(cube.state).toBeNull();
        expect(cube.battery).toBeNull();
        expect(transport.connect).not.toHaveBeenCalled();
        await cube.disconnect();
        const states: ConnectionState[] = [];
        cube.onConnectionChange((state) => states.push(state));
        const first = cube.connect();
        expect(cube.connect()).toBe(first);
        await first;
        await cube.connect();
        expect(transport.connect).toHaveBeenCalledTimes(1);
        expect(protocol.initialize).toHaveBeenCalledTimes(1);
        expect(cube.state).toEqual(solvedState('3x3'));
        expect(Object.isFrozen(cube.state)).toBe(true);
        expect(cube.battery).toBe(75);
        expect(states).toEqual(['connecting', 'connected']);
        const closed = cube.disconnect();
        expect(cube.disconnect()).toBe(closed);
        await closed;
        expect(states).toEqual(['connecting', 'connected', 'disconnected']);
        expect(cube.state).toBeNull();
        expect(cube.battery).toBeNull();
        expect(protocol.dispose).toHaveBeenCalledTimes(1);
        expect(transport.disconnect).toHaveBeenCalledTimes(1);
        expect(transport.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('updates state before callbacks and keeps immutable copies of protocol data', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        const observed: CubeMove[] = [];
        cube.onMove(() => {
            throw new Error('consumer');
        });
        const unsubscribe = cube.onMove((event) => {
            expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
            observed.push(event);
        });
        const event = move();
        protocol.emit(event);
        expect(observed).toEqual([{ move: 'R', timestamp: 10 }]);
        expect(Object.isFrozen(observed[0])).toBe(true);
        unsubscribe();
        unsubscribe();
        protocol.emit(move(20));
        expect(observed).toHaveLength(1);
        const gyro = vi.fn();
        const stop = cube.onGyroscope(gyro);
        protocol.emit({ type: 'gyroscope', rotation: { x: 0, y: 0, z: 0, w: 2 } });
        expect(gyro).toHaveBeenCalledWith({ x: 0, y: 0, z: 0, w: 1 });
        protocol.emit({ type: 'gyroscope', rotation: { x: NaN, y: 0, z: 0, w: 1 } });
        protocol.emit({ type: 'gyroscope', rotation: { x: 0, y: 0, z: 0, w: 0 } });
        expect(gyro).toHaveBeenCalledTimes(1);
        stop();
        await cube.disconnect();
        protocol.emit(move(30));
        expect(cube.state).toBeNull();
    });

    it('preserves a newer move when readState resolves an earlier snapshot', async () => {
        const { cube, protocol } = fixture();
        const moves = vi.fn();
        cube.onMove(moves);
        protocol.readState.mockImplementation(async () => {
            protocol.emit(move());
            protocol.emit({ type: 'gyroscope', rotation: { x: 0, y: 0, z: 0, w: 1 } });
            return solvedState('3x3');
        });
        await cube.connect();
        expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
        expect(moves).not.toHaveBeenCalled();
        await cube.disconnect();
    });

    it.each(['connect', 'initialize', 'state'] as const)(
        'cleans up an initial %s failure',
        async (stage) => {
            const { cube, transport, protocol } = fixture();
            const error = new Error('failed');
            if (stage === 'connect') transport.connect.mockRejectedValue(error);
            if (stage === 'initialize') protocol.initialize.mockRejectedValue(error);
            if (stage === 'state') protocol.readState.mockRejectedValue(error);
            await expect(cube.connect()).rejects.toBe(error);
            expect(cube.connectionState).toBe('disconnected');
            expect(cube.state).toBeNull();
            expect(transport.listeners.size).toBe(0);
            expect(protocol.dispose).toHaveBeenCalledTimes(1);
            expect(transport.disconnect).toHaveBeenCalledTimes(1);
        },
    );

    it('rejects invalid snapshots and incompatible puzzle formats', async () => {
        const { cube, protocol } = fixture();
        protocol.readState.mockResolvedValueOnce(solvedState('2x2'));
        await expect(cube.connect()).rejects.toThrow('wrong puzzle');
        protocol.readState.mockResolvedValueOnce({ puzzle: '3x3', facelets: 'bad' });
        await expect(cube.connect()).rejects.toThrow();
        await cube.connect();
        await cube.disconnect();
    });

    it('times out hung connections and bounds cleanup even if both adapters hang', async () => {
        const { cube, transport, protocol } = fixture();
        transport.connect.mockImplementation(async () => new Promise(() => {}));
        protocol.dispose.mockImplementation(async () => new Promise(() => {}));
        transport.disconnect.mockImplementation(async () => new Promise(() => {}));
        const task = cube.connect();
        const assertion = expect(task).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(13_000);
        await assertion;
        expect(cube.connectionState).toBe('disconnected');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('reports explicit disconnect errors after trying every cleanup operation', async () => {
        const { cube, transport, protocol } = fixture();
        transport.onDisconnect.mockReturnValueOnce(() => {
            throw new Error('unsubscribe');
        });
        await cube.connect();
        protocol.dispose.mockRejectedValue(new Error('dispose'));
        transport.disconnect.mockRejectedValue(new Error('disconnect'));
        const assertion = expect(cube.disconnect()).rejects.toMatchObject({
            name: 'AggregateError',
            errors: [expect.any(Error), expect.any(Error), expect.any(Error)],
        });
        await assertion;
        expect(cube.connectionState).toBe('disconnected');
        expect(cube.state).toBeNull();
    });
});

describe('GanCube recovery and cancellation', () => {
    it('restores subscriptions and battery after an unsolicited disconnect', async () => {
        const { cube, transport, protocol } = fixture();
        const connections: ConnectionState[] = [];
        const moves = vi.fn();
        cube.onConnectionChange((state) => connections.push(state));
        cube.onMove(moves);
        await cube.connect();
        const old = protocol.listeners[0];
        const oldDisconnect = [...transport.listeners][0];
        protocol.readBattery.mockResolvedValue(60);
        transport.drop();
        expect(cube.state).toBeNull();
        expect(cube.battery).toBeNull();
        expect(cube.connectionState).toBe('reconnecting');
        const recovered = cube.connect();
        await recovered;
        old?.(move(100));
        oldDisconnect?.();
        expect(cube.connectionState).toBe('connected');
        expect(moves).not.toHaveBeenCalled();
        protocol.emit(move(20));
        expect(moves).toHaveBeenCalledTimes(1);
        expect(cube.battery).toBe(60);
        expect(connections).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
        expect(transport.listeners.size).toBe(1);
        await cube.disconnect();
    });

    it('retries at most five times and reports exhaustion without an unhandled rejection', async () => {
        const { cube, transport } = fixture();
        await cube.connect();
        transport.connect.mockRejectedValue(new Error('offline'));
        transport.drop();
        const assertion = expect(cube.connect()).rejects.toThrow('offline');
        await vi.advanceTimersByTimeAsync(4000);
        await assertion;
        expect(transport.connect).toHaveBeenCalledTimes(6);
        expect(cube.connectionState).toBe('disconnected');
        expect(cube.state).toBeNull();
        expect(transport.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('can recover on a later retry and disconnect during its backoff', async () => {
        const { cube, transport } = fixture();
        await cube.connect();
        transport.connect.mockRejectedValueOnce(new Error('offline'));
        transport.drop();
        await vi.advanceTimersByTimeAsync(250);
        expect(cube.connectionState).toBe('connected');
        transport.connect.mockRejectedValue(new Error('offline'));
        transport.drop();
        await vi.advanceTimersByTimeAsync(0);
        const reconnect = cube.connect();
        const assertion = expect(reconnect).rejects.toMatchObject({ name: 'AbortError' });
        await cube.disconnect();
        await assertion;
        const attempts = transport.connect.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(transport.connect).toHaveBeenCalledTimes(attempts);
        expect(cube.connectionState).toBe('disconnected');
    });

    it('cancels before initialization starts and supports reentrant UI callbacks', async () => {
        const { cube, transport } = fixture();
        const unsubscribe = cube.onConnectionChange((state) => {
            if (state === 'connecting') void cube.disconnect();
        });
        await expect(cube.connect()).rejects.toMatchObject({ name: 'AbortError' });
        expect(transport.connect).not.toHaveBeenCalled();
        unsubscribe();
        await cube.connect();
        await cube.disconnect();
    });

    it('cancels an in-flight connection and ignores its eventual result', async () => {
        const { cube, transport, protocol } = fixture();
        transport.connect.mockImplementationOnce(
            async () => new Promise((resolve) => setTimeout(resolve, 50)),
        );
        const first = cube.connect();
        const assertion = expect(first).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        const closed = cube.disconnect();
        const next = cube.connect();
        await closed;
        await next;
        await vi.advanceTimersByTimeAsync(50);
        await assertion;
        expect(cube.connectionState).toBe('connected');
        expect(protocol.initialize).toHaveBeenCalledTimes(1);
        await cube.disconnect();
    });

    it('fails promptly when transport drops during initialization', async () => {
        const { cube, transport, protocol } = fixture();
        protocol.initialize.mockImplementationOnce(async () => {
            transport.drop();
        });
        await expect(cube.connect()).rejects.toMatchObject({ name: 'AbortError' });
        expect(cube.connectionState).toBe('disconnected');
    });

    it('honors reentrant cancellation from a battery callback during recovery', async () => {
        const { cube, transport } = fixture();
        await cube.connect();
        cube.onBatteryChange((level) => {
            if (level === null) void cube.disconnect();
        });
        transport.drop();
        await vi.advanceTimersByTimeAsync(0);
        expect(cube.connectionState).toBe('disconnected');
        expect(cube.state).toBeNull();
        expect(transport.listeners.size).toBe(0);
    });

    it('does not reuse cleanup failures for a cancelled connection that never opened', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        protocol.dispose.mockRejectedValueOnce(new Error('old cleanup'));
        await expect(cube.disconnect()).rejects.toThrow('Failed to disconnect');
        const opening = cube.connect();
        const assertion = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
        await cube.disconnect();
        await assertion;
        expect(cube.connectionState).toBe('disconnected');
    });

    it.each(['desync', 'NaN', 'negative', 'decreasing', 'wrong-puzzle', 'bad-state'])(
        'synchronizes after %s and never invents moves',
        async (kind) => {
            const { cube, protocol } = fixture();
            const listener = vi.fn();
            cube.onMove(listener);
            await cube.connect();
            if (kind === 'decreasing') protocol.emit(move(20));
            if (kind === 'desync') protocol.emit({ type: 'desync' });
            if (kind === 'NaN') protocol.emit(move(NaN));
            if (kind === 'negative') protocol.emit(move(-1));
            if (kind === 'decreasing') protocol.emit(move(10));
            if (kind === 'wrong-puzzle')
                protocol.emit({
                    type: 'move',
                    move: { move: 'R', timestamp: 10 },
                    state: solvedState('2x2'),
                });
            if (kind === 'bad-state')
                protocol.emit({
                    type: 'move',
                    move: { move: 'R', timestamp: 10 },
                    state: { puzzle: '3x3', facelets: 'bad' },
                });
            expect(cube.connectionState).toBe('reconnecting');
            expect(cube.state).toBeNull();
            await cube.connect();
            expect(cube.state).toEqual(solvedState('3x3'));
            expect(listener).toHaveBeenCalledTimes(kind === 'decreasing' ? 1 : 0);
            await cube.disconnect();
        },
    );

    it.each(['desync', 'invalid-move'] as const)(
        'rejects %s during initialization',
        async (kind) => {
            const { cube, protocol } = fixture();
            protocol.initialize.mockImplementationOnce(async (_transport, emit) => {
                emit(kind === 'desync' ? { type: 'desync' } : move(NaN));
            });
            await expect(cube.connect()).rejects.toMatchObject({ name: 'AbortError' });
        },
    );
});

describe('GanCube state reset', () => {
    it('requires a ready connection and verifies the hardware snapshot', async () => {
        const { cube, protocol } = fixture();
        await expect(cube.resetState()).rejects.toThrow('not connected');
        await cube.connect();
        const moves = vi.fn();
        cube.onMove(moves);
        const reset = cube.resetState();
        expect(cube.resetState()).toBe(reset);
        expect(cube.connect()).toBe(reset);
        expect(cube.state).toBeNull();
        protocol.emit(move());
        await reset;
        expect(protocol.resetState).toHaveBeenCalledTimes(1);
        expect(cube.state).toEqual(solvedState('3x3'));
        expect(cube.connectionState).toBe('connected');
        expect(moves).not.toHaveBeenCalled();
        await cube.disconnect();
    });

    it('rejects an unsolved confirmation and resynchronizes honestly', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        protocol.readState.mockResolvedValueOnce(applyMove(solvedState('3x3'), 'R'));
        await expect(cube.resetState()).rejects.toThrow('did not confirm');
        await cube.connect();
        expect(cube.connectionState).toBe('connected');
        expect(protocol.resetState).toHaveBeenCalledTimes(1);
        await cube.disconnect();
    });

    it('propagates unsupported reset and does not fake solved state', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        protocol.resetState.mockRejectedValue(new Error('Unsupported operation'));
        await expect(cube.resetState()).rejects.toThrow('Unsupported');
        await cube.connect();
        await cube.disconnect();
    });

    it('rejects a reset if a newer turn overtakes its confirmation snapshot', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        protocol.readState.mockImplementationOnce(async () => {
            protocol.emit(move());
            return solvedState('3x3');
        });
        await expect(cube.resetState()).rejects.toThrow('moved while resetting');
        await cube.connect();
        await cube.disconnect();
    });

    it('cancels reset on disconnect and drops late snapshots', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        protocol.readState.mockImplementationOnce(
            async () =>
                new Promise((resolve) => setTimeout(() => resolve(solvedState('3x3')), 100)),
        );
        const reset = cube.resetState();
        const assertion = expect(reset).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(0);
        await cube.disconnect();
        await vi.advanceTimersByTimeAsync(100);
        await assertion;
        expect(cube.state).toBeNull();
        expect(cube.connectionState).toBe('disconnected');
    });
});

describe('GanCube battery', () => {
    it('polls every60 seconds without overlapping and only reports changes', async () => {
        const { cube, protocol } = fixture();
        const levels: (number | null)[] = [];
        const stop = cube.onBatteryChange((level) => levels.push(level));
        await cube.connect();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(protocol.readBattery).toHaveBeenCalledTimes(2);
        expect(levels).toEqual([75]);
        protocol.readBattery.mockImplementationOnce(
            async () => new Promise((resolve) => setTimeout(() => resolve(74), 2500)),
        );
        await vi.advanceTimersByTimeAsync(60_000);
        expect(protocol.readBattery).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(2499);
        expect(cube.battery).toBe(75);
        await vi.advanceTimersByTimeAsync(1);
        expect(cube.battery).toBe(74);
        expect(levels).toEqual([75, 74]);
        await cube.disconnect();
        expect(levels).toEqual([75, 74, null]);
        stop();
    });

    it.each([null, -1, 101, 2.5, NaN])(
        'tolerates optional or invalid battery %s',
        async (battery) => {
            const { cube, protocol } = fixture();
            protocol.readBattery.mockResolvedValue(battery);
            await cube.connect();
            expect(cube.battery).toBeNull();
            expect(cube.connectionState).toBe('connected');
            await cube.disconnect();
        },
    );

    it('does not make battery failure or timeout a connection failure', async () => {
        const { cube, protocol } = fixture();
        protocol.readBattery.mockRejectedValueOnce(new Error('battery'));
        await cube.connect();
        expect(cube.battery).toBeNull();
        protocol.readBattery.mockImplementationOnce(async () => new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(63_000);
        expect(cube.connectionState).toBe('connected');
        expect(cube.battery).toBeNull();
        await cube.disconnect();
    });

    it('does not let an old battery response modify a new connection', async () => {
        const { cube, protocol } = fixture();
        await cube.connect();
        protocol.readBattery.mockImplementationOnce(
            async () => new Promise((resolve) => setTimeout(() => resolve(1), 1000)),
        );
        await vi.advanceTimersByTimeAsync(60_000);
        await cube.disconnect();
        await cube.connect();
        await vi.advanceTimersByTimeAsync(1000);
        expect(cube.battery).toBe(75);
        await cube.disconnect();
    });
});

it('does not send an unsupported reset through the internal core', async () => {
    const { cube, protocol } = fixture();
    Object.assign(protocol, { resetSupported: false });
    await cube.connect();
    await expect(cube.resetState()).rejects.toThrow('resetState');
    expect(protocol.resetState).not.toHaveBeenCalled();
    expect(cube.connectionState).toBe('connected');
    await cube.disconnect();
});
