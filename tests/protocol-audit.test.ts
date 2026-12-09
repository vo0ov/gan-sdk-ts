import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GanGen3Protocol } from '../src/cube/protocols/gen3.js';
import { GanGen4Protocol } from '../src/cube/protocols/gen4.js';
import type { GanProtocol, ProtocolEvent } from '../src/cube/protocols/protocol.js';
import { applyMove, solvedState } from '../src/cube/state/common.js';
import { COMMAND_251 } from '../src/cube/protocols/codec.js';
import { FakeBle, MAC, movePacket, statePacket } from './protocol-fixture.js';

const protocols: GanProtocol[] = [];
async function flush(): Promise<void> {
    for (let index = 0; index < 12; index++) await Promise.resolve();
}
beforeEach(async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10000);
});
afterEach(async () => {
    await Promise.all(protocols.splice(0).map((protocol) => protocol.dispose()));
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
});
async function readyAt(generation: 3 | 4, serial: number) {
    const protocol =
        generation === 3 ? new GanGen3Protocol('3x3', MAC) : new GanGen4Protocol('3x3', MAC);
    protocols.push(protocol);
    const transport = new FakeBle(generation);
    const events: ProtocolEvent<'3x3'>[] = [];
    transport.autoReply = false;
    await protocol.initialize(transport, (event) => events.push(event));
    const reading = protocol.readState();
    await flush();
    transport.send(statePacket(generation, serial));
    await reading;
    return { protocol, transport, events };
}

describe('firmware counter widths and expired GATT fallback', () => {
    it.each([3, 4] as const)(
        'handles the documented 255→0 firmware wrap in Gen%d without losing moves',
        async (generation) => {
            const { protocol, transport, events } = await readyAt(generation, 254);
            transport.send(movePacket(generation, 255, 100, 2));
            transport.send(movePacket(generation, 0, 125, 32));
            transport.send(movePacket(generation, 1, 150, 8));
            const moves = events.filter((event) => event.type === 'move');
            expect(events.map((event) => event.type)).toEqual(['move', 'move', 'move']);
            expect(moves.map((event) => event.move)).toEqual([
                { move: 'U', timestamp: 10000 },
                { move: 'R', timestamp: 10025 },
                { move: 'F', timestamp: 10050 },
            ]);
            const final = applyMove(applyMove(applyMove(solvedState('3x3'), 'U'), 'R'), 'F');
            expect(moves.at(-1)?.state).toEqual(final);
            transport.send(movePacket(generation, 0, 125, 32));
            expect(events).toHaveLength(3);
            const fresh = protocol.readState();
            await flush();
            transport.send(statePacket(generation, 254));
            expect(await fresh).toEqual(final);
            expect(events).toHaveLength(3);
        },
    );

    it.each([3, 4] as const)(
        'continues across 255→256 on Gen%d firmware with a wider counter',
        async (generation) => {
            const { transport, events } = await readyAt(generation, 255);
            transport.send(movePacket(generation, 256, 200, 2));
            transport.send(movePacket(generation, 257, 230, 32));
            expect(events.map((event) => event.type)).toEqual(['move', 'move']);
            expect(
                events
                    .filter((event) => event.type === 'move')
                    .map((event) => event.move.timestamp),
            ).toEqual([10000, 10030]);
        },
    );

    it.each(['battery', 'reset'] as const)(
        'never resends an expired %s request to GAN251 fallback after a late NotFound',
        async (kind) => {
            const protocol = new GanGen4Protocol('2x2', MAC);
            protocols.push(protocol);
            const transport = new FakeBle(4, '2x2');
            await protocol.initialize(transport, () => undefined);
            await protocol.readState();
            let rejectNative = (_error: Error): void => undefined;
            const native = new Promise<void>((_resolve, reject) => {
                rejectNative = reject;
            });
            transport.onWrite = () => native;
            transport.autoReply = false;
            const pending = kind === 'battery' ? protocol.readBattery() : protocol.resetState();
            const failed = expect(pending).rejects.toThrow('timed out');
            await flush();
            await vi.advanceTimersByTimeAsync(3001);
            await failed;
            const error = new Error('Characteristic disappeared');
            error.name = 'NotFoundError';
            rejectNative(error);
            await flush();
            expect(transport.writes).toHaveLength(2);
            expect(transport.writes.every((write) => write.characteristic !== COMMAND_251)).toBe(
                true,
            );
        },
    );

    it('does not redirect a replacement request because an older expired write reports NotFound', async () => {
        const protocol = new GanGen4Protocol('2x2', MAC);
        protocols.push(protocol);
        const transport = new FakeBle(4, '2x2');
        await protocol.initialize(transport, () => undefined);
        await protocol.readState();
        let rejectNative = (_error: Error): void => undefined;
        const native = new Promise<void>((_resolve, reject) => {
            rejectNative = reject;
        });
        transport.onWrite = () => native;
        const first = expect(protocol.readBattery()).rejects.toThrow('timed out');
        await flush();
        await vi.advanceTimersByTimeAsync(3001);
        await first;
        transport.onWrite = null;
        const second = protocol.readBattery();
        const error = new Error('Characteristic disappeared');
        error.name = 'NotFoundError';
        rejectNative(error);
        expect(await second).toBe(42);
        expect(transport.writes.every((write) => write.characteristic !== COMMAND_251)).toBe(true);
    });
});
