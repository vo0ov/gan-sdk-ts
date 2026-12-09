import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GanCube3x3V4 } from '../src/cube/cube.js';
import { applyMove, solvedState } from '../src/cube/state/common.js';
import type { CubeMove, CubeState } from '../src/cube/types.js';
import type { BleTransport } from '../src/transport/transport.js';
import type { ConnectionState } from '../src/types.js';
import {
    FakeBle,
    MAC,
    moveFrame,
    movePacket,
    packet4,
    statePacket,
    tlv,
} from './protocol-fixture.js';

const cubes: GanCube3x3V4[] = [];
function connection() {
    const ble = new FakeBle(4);
    const disconnected = new Set<() => void>();
    let connections = 0;
    const transport: BleTransport = {
        async connect() {
            connections++;
            await ble.connect();
        },
        disconnect: () => ble.disconnect(),
        hasCharacteristic: (...args) => ble.hasCharacteristic(...args),
        read: () => ble.read(),
        write: (...args) => ble.write(...args),
        subscribe: (...args) => ble.subscribe(...args),
        onDisconnect(callback) {
            disconnected.add(callback);
            return () => {
                disconnected.delete(callback);
            };
        },
    };
    const cube = new GanCube3x3V4(transport, MAC, { gyroscope: true });
    cubes.push(cube);
    return {
        cube,
        ble,
        drop() {
            for (const listener of [...disconnected]) listener();
        },
        get listeners() {
            return disconnected.size;
        },
        get connections() {
            return connections;
        },
    };
}

beforeEach(async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10000);
});
afterEach(async () => {
    await Promise.all(cubes.splice(0).map((cube) => cube.disconnect()));
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
});

describe('GanCube3x3V4 with the real encrypted Gen4 protocol', () => {
    it('keeps a move newer than the initial snapshot and emits no fictitious initial movement', async () => {
        const { cube, ble } = connection();
        let stateRequests = 0;
        ble.onWrite = (plain) => {
            if (plain[3] === 0xed && ++stateRequests === 1) {
                ble.send(statePacket(4, 0));
                ble.send(movePacket(4, 1, 150, 32));
            }
        };
        const moves = vi.fn();
        cube.onMove(moves);
        await cube.connect();
        expect(cube.connectionState).toBe('connected');
        expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
        expect(moves).not.toHaveBeenCalled();
        expect(cube.battery).toBe(42);
    });

    it('publishes the matching immutable state before each move in one multi-event notification', async () => {
        const { cube, ble } = connection();
        await cube.connect();
        const samples: Array<{ move: CubeMove; state: CubeState<'3x3'> | null }> = [];
        cube.onMove((move) => samples.push({ move, state: cube.state }));
        ble.send(packet4(moveFrame(4, 1, 100, 2), moveFrame(4, 2, 135, 32)));
        expect(samples.map((sample) => sample.move.move)).toEqual(['U', 'R']);
        const first = samples[0],
            second = samples[1];
        expect(first?.state).toEqual(applyMove(solvedState('3x3'), 'U'));
        expect(second?.state).toEqual(applyMove(applyMove(solvedState('3x3'), 'U'), 'R'));
        expect(Number(second?.move.timestamp) - Number(first?.move.timestamp)).toBe(35);
        expect(Object.isFrozen(first?.state)).toBe(true);
        expect(Object.isFrozen(first?.move)).toBe(true);
    });

    it('reconnects after loss, preserves application subscribers, and rejects old-session packets', async () => {
        const context = connection();
        const { cube, ble } = context;
        const states: ConnectionState[] = [];
        const moves = vi.fn();
        cube.onConnectionChange((state) => states.push(state));
        cube.onMove(moves);
        await cube.connect();
        const oldNotification = ble.callbacks[0];
        context.drop();
        expect(cube.state).toBeNull();
        expect(cube.connectionState).toBe('reconnecting');
        await vi.advanceTimersByTimeAsync(0);
        expect(cube.connectionState).toBe('connected');
        expect(context.connections).toBe(2);
        expect(context.listeners).toBe(1);
        oldNotification?.(ble.cipher.encrypt(movePacket(4, 1, 40, 2)));
        expect(moves).not.toHaveBeenCalled();
        ble.send(movePacket(4, 1, 100, 32));
        expect(moves).toHaveBeenCalledTimes(1);
        expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
        expect(states).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
    });

    it('recovers readiness from an unrecoverable move gap without inventing missing moves', async () => {
        const { cube, ble } = connection();
        const moves = vi.fn();
        cube.onMove(moves);
        await cube.connect();
        ble.send(movePacket(4, 3, 100, 32));
        expect(cube.state).toBeNull();
        await vi.advanceTimersByTimeAsync(0);
        expect(cube.connectionState).toBe('connected');
        expect(cube.state).toEqual(solvedState('3x3'));
        expect(moves).not.toHaveBeenCalled();
    });

    it('keeps processing moves when the real protocol battery request fails', async () => {
        const { cube, ble } = connection();
        ble.onWrite = (plain) => {
            if (plain[3] === 0xef) throw new Error('battery transport failure');
        };
        await cube.connect();
        expect(cube.battery).toBeNull();
        expect(cube.connectionState).toBe('connected');
        ble.send(movePacket(4, 1, 100, 32));
        expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
    });

    it('verifies a real reset ACK and new solved snapshot', async () => {
        const { cube, ble } = connection();
        await cube.connect();
        ble.send(movePacket(4, 1, 100, 32));
        expect(cube.state?.facelets).not.toBe(solvedState('3x3').facelets);
        await cube.resetState();
        expect(cube.connectionState).toBe('connected');
        expect(cube.state).toEqual(solvedState('3x3'));
        expect(ble.writes.some((write) => write.data[0] === 0xd2)).toBe(true);
    });

    it.each([1, 4])('accepts a %i-byte successful D2 ACK without reconnecting', async (length) => {
        const context = connection();
        const { cube, ble } = context;
        await cube.connect();
        ble.send(movePacket(4, 1, 100, 32));
        ble.autoReply = false;
        const writes: number[] = [];
        ble.onWrite = (plain) => {
            writes.push(plain[0]!);
            if (plain[0] === 0xd2) {
                ble.send(
                    packet4(
                        tlv(0xd2, length === 1 ? [1] : [1, 0, 0, 0]),
                        tlv(0x11, [3, 0, 0, 0, 0, 0, 0]),
                    ),
                );
                ble.send(statePacket(4, 99, [1, 2, 0, 3, 4, 5, 6, 7]));
            }
            if (plain[0] === 0x11) expect([...plain.slice(0, 3)]).toEqual([0x11, 1, 3]);
            if (plain[3] === 0xed) ble.send(statePacket(4, 0));
        };
        await cube.resetState();
        expect(writes).toEqual([0xd2, 0x11, 0xdd]);
        expect(context.connections).toBe(1);
        expect(cube.state).toEqual(solvedState('3x3'));
        ble.send(movePacket(4, 1, 150, 32));
        expect(cube.state).toEqual(applyMove(solvedState('3x3'), 'R'));
    });

    it('probes a reset once after a completed write without D2 acknowledgement', async () => {
        const context = connection();
        const { cube, ble } = context;
        await cube.connect();
        ble.send(movePacket(4, 1, 100, 32));
        ble.autoReply = false;
        const writes: number[] = [];
        ble.onWrite = (plain) => {
            writes.push(plain[0]!);
            if (plain[0] === 0xd2) ble.send(statePacket(4, 99));
            if (plain[3] === 0xed) ble.send(statePacket(4, 0));
        };
        const reset = cube.resetState();
        await vi.advanceTimersByTimeAsync(999);
        expect(writes).toEqual([0xd2, 0x11]);
        expect(cube.state).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        await reset;
        expect(writes).toEqual([0xd2, 0x11, 0xdd]);
        expect(context.connections).toBe(1);
        expect(cube.state).toEqual(solvedState('3x3'));
    });

    it('does not accept a refused reset or an unconfirmed write as successful', async () => {
        const context = connection();
        const { cube, ble } = context;
        await cube.connect();
        ble.autoReply = false;
        ble.onWrite = (plain) => {
            if (plain[0] === 0xd2) ble.send(packet4(tlv(0xd2, [255])));
            if (plain[3] === 0xed) ble.send(statePacket(4, 0));
        };
        const failed = expect(cube.resetState()).rejects.toThrow('rejected');
        await failed;
        ble.autoReply = true;
        ble.onWrite = null;
        await vi.advanceTimersByTimeAsync(0);
        expect(cube.connectionState).toBe('connected');
    });

    it('recovers after desynchronization between reset snapshot and its promise continuation', async () => {
        const context = connection();
        const { cube, ble } = context;
        await cube.connect();
        let resetSeen = false;
        let injected = false;
        ble.onWrite = (plain) => {
            if (plain[0] === 0xd2) resetSeen = true;
            if (resetSeen && !injected && plain[3] === 0xed) {
                injected = true;
                ble.send(statePacket(4, 0));
                ble.send(new Uint8Array(20));
            }
        };
        await expect(cube.resetState()).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(0);
        expect(injected).toBe(true);
        expect(cube.connectionState).toBe('connected');
        expect(cube.state).toEqual(solvedState('3x3'));
        expect(context.connections).toBe(2);
    });
});
