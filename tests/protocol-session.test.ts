import { afterEach, describe, expect, it, vi } from 'vitest';
import { GanGen2Protocol } from '../src/cube/protocols/gen2.js';
import { GanGen3Protocol } from '../src/cube/protocols/gen3.js';
import { GanGen4Protocol } from '../src/cube/protocols/gen4.js';
import { NotificationProtocol } from '../src/cube/protocols/shared.js';
import { COMMAND_251 } from '../src/cube/protocols/codec.js';
import type { Generation } from '../src/cube/protocols/codec.js';
import type { ProtocolEvent } from '../src/cube/protocols/protocol.js';
import type { Puzzle } from '../src/cube/types.js';
import {
    FakeBle,
    MAC,
    batch,
    batteryPacket,
    gyroPacket,
    moveFrame,
    movePacket,
    packet4,
    statePacket,
    tlv,
} from './protocol-fixture.js';

const active: Array<
    NotificationProtocol<Puzzle> | GanGen2Protocol | GanGen3Protocol | GanGen4Protocol<Puzzle>
> = [];
function make(generation: Generation, puzzle: Puzzle = '3x3') {
    const protocol =
        generation === 2
            ? new GanGen2Protocol('3x3', MAC)
            : generation === 3
              ? new GanGen3Protocol('3x3', MAC)
              : new GanGen4Protocol(puzzle, MAC);
    active.push(protocol);
    return protocol;
}
async function setup(generation: Generation, puzzle: Puzzle = '3x3') {
    const protocol = make(generation, puzzle),
        transport = new FakeBle(generation, puzzle);
    const events: ProtocolEvent<Puzzle>[] = [];
    await protocol.initialize(transport, (event) => events.push(event));
    await protocol.readState();
    return { protocol, transport, events };
}
async function flush(): Promise<void> {
    for (let i = 0; i < 8; i++) await Promise.resolve();
}
function deferred() {
    let release = () => {};
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, release };
}
afterEach(async () => {
    for (const protocol of active.splice(0)) await protocol.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('GAN notification lifecycle and request boundaries', () => {
    it.each([2, 3, 4] as const)(
        'implements Gen%d facade, requests, reset, and reusable dispose',
        async (generation) => {
            const { protocol, transport } = await setup(generation);
            expect(protocol.puzzle).toBe('3x3');
            expect(await protocol.readBattery()).toBe(42);
            await protocol.resetState();
            expect((await protocol.readState()).facelets).toBe(
                'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB',
            );
            expect(transport.writes.every((write) => write.response === false)).toBe(true);
            await protocol.dispose();
            await protocol.dispose();
            expect(transport.unsubscribed).toBe(1);
            await expect(protocol.readState()).rejects.toThrow('not initialized');
            await expect(protocol.readBattery()).rejects.toThrow('not initialized');
            await expect(protocol.resetState()).rejects.toThrow('not initialized');
            await protocol.initialize(transport, () => {});
            expect((await protocol.readState()).puzzle).toBe('3x3');
        },
    );
    it('rejects unsupported puzzle combinations and invalid MAC before BLE', () => {
        expect(() => new NotificationProtocol(2, '2x2', MAC)).toThrow('only 3x3');
        expect(() => new NotificationProtocol(3, '2x2', MAC)).toThrow('only 3x3');
        expect(() => Reflect.construct(GanGen4Protocol, ['4x4', MAC])).toThrow('puzzle');
        expect(() => new GanGen4Protocol('3x3', 'invalid')).toThrow();
    });
    it('deduplicates concurrent reads and rejects every pending request on disposal', async () => {
        const { protocol, transport } = await setup(4);
        transport.autoReply = false;
        const first = protocol.readBattery(),
            second = protocol.readBattery();
        await flush();
        expect(transport.writes).toHaveLength(2);
        transport.send(batteryPacket(4, 67));
        expect(await first).toBe(67);
        expect(await second).toBe(67);
        const state = expect(protocol.readState()).rejects.toThrow('disposed');
        const battery = expect(protocol.readBattery()).rejects.toThrow('disposed');
        await protocol.dispose();
        await Promise.all([state, battery]);
        await flush();
        expect(transport.writes).toHaveLength(2);
    });
    it('sets the response waiter before write and rejects timeouts with cleaned timers', async () => {
        vi.useFakeTimers();
        const { protocol, transport } = await setup(4);
        transport.autoReply = false;
        const result = expect(protocol.readBattery()).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(3001);
        await result;
        expect(vi.getTimerCount()).toBe(0);
        transport.autoReply = true;
        expect(await protocol.readBattery()).toBe(42);
        transport.autoReply = false;
        const failed = expect(protocol.readState()).rejects.toThrow('write failed');
        transport.onWrite = () => {
            throw new Error('write failed');
        };
        await failed;
        expect(vi.getTimerCount()).toBe(0);
    });
    it('ignores late write failures belonging to a disposed request and ignores old notifications', async () => {
        const { protocol, transport, events } = await setup(4);
        transport.autoReply = false;
        const held = deferred();
        transport.onWrite = async () => {
            await held.promise;
            throw new Error('late write');
        };
        const rejected = expect(protocol.readBattery()).rejects.toThrow('disposed');
        await flush();
        const oldCallback = transport.callbacks[0];
        await protocol.dispose();
        await rejected;
        oldCallback?.(transport.cipher.encrypt(movePacket(4, 1, 1)));
        held.release();
        await flush();
        expect(events).toHaveLength(0);
        transport.onWrite = null;
        transport.autoReply = true;
        await protocol.initialize(transport, (event) => events.push(event));
        await protocol.readState();
        oldCallback?.(transport.cipher.encrypt(movePacket(4, 1, 1)));
        expect(events).toHaveLength(0);
    });
    it('cleans failed and cancelled subscription setup without reviving an old session', async () => {
        const protocol = make(4),
            transport = new FakeBle(4);
        transport.onSubscribe = async () => {
            throw new Error('subscribe failed');
        };
        await expect(protocol.initialize(transport, () => {})).rejects.toThrow('subscribe failed');
        await expect(protocol.readState()).rejects.toThrow('not initialized');
        const held = deferred();
        transport.onSubscribe = () => held.promise;
        const init = expect(protocol.initialize(transport, () => {})).rejects.toThrow('cancelled');
        await flush();
        await protocol.dispose();
        held.release();
        await init;
        expect(transport.unsubscribed).toBe(1);
        transport.onSubscribe = null;
        const old = expect(protocol.initialize(transport, () => {})).rejects.toThrow('cancelled');
        const latest = protocol.initialize(transport, () => {});
        await Promise.all([old, latest]);
        expect((await protocol.readState()).puzzle).toBe('3x3');
    });
    it('switches GAN251 command characteristic only on verified absence', async () => {
        const protocol = make(4, '2x2'),
            transport = new FakeBle(4, '2x2');
        transport.onWrite = (_data, characteristic) => {
            if (characteristic !== COMMAND_251) {
                const error = new Error('absent');
                error.name = 'NotFoundError';
                throw error;
            }
        };
        await protocol.initialize(transport, () => {});
        expect((await protocol.readState()).facelets).toBe('UUUURRRRFFFFDDDDLLLLBBBB');
        expect(transport.writes.map((write) => write.characteristic)).toEqual([
            '0000fff5-0000-1000-8000-00805f9b34fb',
            COMMAND_251,
        ]);
        expect(await protocol.readBattery()).toBe(42);
        transport.onWrite = () => {
            const error = new Error('alternate absent');
            error.name = 'NotFoundError';
            throw error;
        };
        await expect(protocol.readState()).rejects.toThrow('alternate absent');
        await protocol.dispose();
        await protocol.initialize(transport, () => {});
        transport.onWrite = () => {
            throw new Error('network error');
        };
        const before = transport.writes.length;
        await expect(protocol.resetState()).rejects.toThrow('network error');
        expect(transport.writes.length - before).toBe(1);
    });
    it('never retries a late GAN251 NotFound on another session', async () => {
        const { protocol, transport } = await setup(4, '2x2');
        const held = deferred();
        transport.autoReply = false;
        transport.onWrite = async () => {
            await held.promise;
            const error = new Error('late absent');
            error.name = 'NotFoundError';
            throw error;
        };
        const result = expect(protocol.readState()).rejects.toThrow('disposed');
        await flush();
        await protocol.dispose();
        await result;
        held.release();
        await flush();
        expect(transport.writes).toHaveLength(2);
    });
    it('rejects malformed or wrong-key responses atomically and invalidates readiness once', async () => {
        const { protocol, transport, events } = await setup(4);
        transport.autoReply = false;
        const battery = expect(protocol.readBattery()).rejects.toThrow();
        await flush();
        transport.callback?.(new Uint8Array(20));
        await battery;
        expect(events).toEqual([{ type: 'desync' }]);
        transport.callback?.(new Uint8Array(1));
        expect(events).toHaveLength(1);
        transport.send(movePacket(4, 1, 10));
        expect(events).toHaveLength(1);
        transport.autoReply = true;
        await protocol.readState();
        transport.send(packet4(moveFrame(4, 1, 10), moveFrame(4, 2, 20, 3)));
        expect(events).toEqual([{ type: 'desync' }, { type: 'desync' }]);
    });
    it('rejects remote disconnect while a request is pending', async () => {
        const { protocol, transport, events } = await setup(4);
        transport.autoReply = false;
        const request = expect(protocol.readBattery()).rejects.toThrow('disconnection');
        await flush();
        transport.send(packet4(tlv(0xea, [0])));
        await request;
        expect(events).toEqual([{ type: 'desync' }]);
    });
    it('rejects reset failure, ignores old snapshots until ACK and deduplicates reset', async () => {
        const { protocol, transport, events } = await setup(4);
        transport.autoReply = false;
        const stale = expect(protocol.readState()).rejects.toThrow('interrupted by reset');
        await flush();
        const reset1 = protocol.resetState(),
            reset2 = protocol.resetState();
        const blocked = expect(protocol.readState()).rejects.toThrow('in progress');
        await Promise.all([stale, blocked]);
        await flush();
        transport.send(statePacket(4, 99));
        transport.send(movePacket(4, 100, 10));
        expect(events).toHaveLength(0);
        transport.send(packet4(tlv(0xd2, [1])));
        await Promise.all([reset1, reset2]);
        expect(transport.writes.filter((write) => write.data[0] === 0xd2)).toHaveLength(1);
        transport.autoReply = true;
        expect((await protocol.readState()).puzzle).toBe('3x3');
        transport.autoReply = false;
        const rejected = expect(protocol.resetState()).rejects.toThrow('rejected');
        await flush();
        transport.send(packet4(tlv(0xd2, [0, 0, 0, 0])));
        await rejected;
        transport.autoReply = true;
        await protocol.readState();
        const abandoned = expect(protocol.resetState()).rejects.toThrow('disposed');
        await protocol.dispose();
        await abandoned;
    });
    it('waits for the precision write even when D2 arrives before the write returns', async () => {
        const { protocol, transport } = await setup(4);
        const held = deferred();
        transport.onWrite = async (plain) => {
            if (plain[0] === 0x11) await held.promise;
        };
        let completed = false;
        const reset = protocol.resetState().then(() => {
            completed = true;
        });
        await flush();
        expect(completed).toBe(false);
        held.release();
        await reset;
        expect(completed).toBe(true);
        transport.send(statePacket(4, 99, [1, 2, 0, 3, 4, 5, 6, 7]));
        expect((await protocol.readState()).facelets).toBe(
            'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB',
        );
    });
    it('ignores late precision write completion after disposal', async () => {
        const { protocol, transport } = await setup(4);
        const held = deferred();
        transport.onWrite = async (plain) => {
            if (plain[0] === 0x11) await held.promise;
        };
        const failed = expect(protocol.resetState()).rejects.toThrow('disposed');
        await flush();
        expect(transport.writes.at(-1)?.data[0]).toBe(0x11);
        await protocol.dispose();
        await failed;
        held.release();
        await flush();
        transport.onWrite = null;
        await protocol.initialize(transport, () => {});
        await protocol.readState();
        await protocol.resetState();
    });
    it('does not treat a failed precision write as a completed reset', async () => {
        const { protocol, transport } = await setup(4);
        transport.onWrite = (plain) => {
            if (plain[0] === 0x11) throw new Error('precision write failed');
        };
        await expect(protocol.resetState()).rejects.toThrow('precision write failed');
    });
    it('resets GAN251 without a 3x3 precision command', async () => {
        const { protocol, transport } = await setup(4, '2x2');
        const start = transport.writes.length;
        await protocol.resetState();
        expect((await protocol.readState()).facelets).toBe('UUUURRRRFFFFDDDDLLLLBBBB');
        expect(transport.writes.slice(start).map((w) => w.data[0])).toEqual([0xd2, 0xdd]);
    });
    it('does not resolve a new reset with an old write completion', async () => {
        const { protocol, transport } = await setup(3);
        const held = deferred();
        transport.onWrite = () => held.promise;
        const old = expect(protocol.resetState()).rejects.toThrow('disposed');
        await flush();
        await protocol.dispose();
        await old;
        held.release();
        await flush();
        transport.onWrite = null;
        await protocol.initialize(transport, () => {});
        await protocol.readState();
        await protocol.resetState();
    });
    it('never sends a queued reset whose deadline expired behind a blocked write', async () => {
        vi.useFakeTimers();
        const { protocol, transport } = await setup(4);
        transport.autoReply = false;
        const held = deferred();
        transport.onWrite = () => held.promise;
        const battery = expect(protocol.readBattery()).rejects.toThrow('timed out');
        await flush();
        const reset = expect(protocol.resetState()).rejects.toThrow('timed out');
        await flush();
        await vi.advanceTimersByTimeAsync(3001);
        await Promise.all([battery, reset]);
        held.release();
        await flush();
        expect(transport.writes).toHaveLength(2);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('does not acknowledge a replacement Gen3 reset when an earlier timed-out write finishes', async () => {
        vi.useFakeTimers();
        const { protocol, transport } = await setup(3);
        const first = deferred(),
            second = deferred();
        transport.onWrite = () => first.promise;
        const failed = expect(protocol.resetState()).rejects.toThrow('timed out');
        await flush();
        await vi.advanceTimersByTimeAsync(3001);
        await failed;
        transport.onWrite = () => second.promise;
        let completed = false;
        const replacement = protocol.resetState().then(() => {
            completed = true;
        });
        first.release();
        await flush();
        expect(completed).toBe(false);
        second.release();
        await replacement;
        expect(completed).toBe(true);
    });
    it('ignores accessory battery index, unsolicited responses and metadata', async () => {
        const { protocol, transport, events } = await setup(4);
        transport.autoReply = false;
        transport.send(batteryPacket(4, 99));
        transport.send(packet4(tlv(0xfe, [0, 0x10])));
        const reading = protocol.readBattery();
        await flush();
        transport.send(batteryPacket(4, 98, 1));
        transport.send(batteryPacket(4, 21));
        expect(await reading).toBe(21);
        expect(events).toHaveLength(0);
    });
});

describe('state chronology and real device timing', () => {
    it.each([3, 4] as const)(
        'handles full Gen%d serial/time rollover, duplicates and gaps',
        async (generation) => {
            const { protocol, transport, events } = await setup(generation);
            transport.autoReply = false;
            await protocol.dispose();
            await protocol.initialize(transport, (event) => events.push(event));
            const initial = protocol.readState();
            await flush();
            transport.send(statePacket(generation, 65535));
            await initial;
            vi.spyOn(performance, 'now').mockReturnValue(1000);
            transport.send(movePacket(generation, 0, 0xfffffff0));
            transport.send(movePacket(generation, 1, 32, 8, 1));
            const moves = events.filter((event) => event.type === 'move');
            expect(moves.map((event) => event.move)).toEqual([
                { move: 'U', timestamp: 1000 },
                { move: "F'", timestamp: 1048 },
            ]);
            expect(moves[0]?.state.facelets).not.toBe(
                'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB',
            );
            transport.send(movePacket(generation, 1, 32, 8, 1));
            transport.send(movePacket(generation, 0, 0xfffffff0));
            expect(events).toHaveLength(2);
            transport.send(movePacket(generation, 4, 50));
            expect(events.at(-1)).toEqual({ type: 'desync' });
            transport.send(movePacket(generation, 5, 60));
            expect(events).toHaveLength(3);
        },
    );
    it('invalidates backwards device clocks rather than inventing elapsed times', async () => {
        const { transport, events } = await setup(4);
        transport.send(movePacket(4, 1, 100));
        transport.send(movePacket(4, 2, 90));
        expect(events.map((event) => event.type)).toEqual(['move', 'desync']);
    });
    it('resolves known stale snapshots with the verified newer state without rewinding', async () => {
        const { protocol, transport, events } = await setup(4);
        transport.send(movePacket(4, 1, 1));
        transport.autoReply = false;
        const request = protocol.readState();
        await flush();
        transport.send(statePacket(4, 0));
        expect((await request).facelets).not.toBe(
            'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB',
        );
        transport.send(statePacket(4, 0));
        expect(events).toHaveLength(1);
        const contradicted = expect(protocol.readState()).rejects.toThrow('differs');
        await flush();
        transport.send(statePacket(4, 1));
        await contradicted;
        expect(events.at(-1)).toEqual({ type: 'desync' });
        transport.send(statePacket(4, 2));
        transport.send(movePacket(4, 3, 2));
        transport.send(statePacket(4, 4));
        expect(events.at(-1)).toEqual({ type: 'desync' });
    });
    it('does not mistake large modular jumps for known stale movement', async () => {
        const gen2 = await setup(2);
        gen2.transport.send(batch(200));
        expect(gen2.events).toEqual([{ type: 'desync' }]);
        const gen4 = await setup(4);
        gen4.transport.send(movePacket(4, 40000, 10));
        expect(gen4.events).toEqual([{ type: 'desync' }]);
        await gen4.protocol.readState();
        gen4.transport.send(movePacket(4, 1, 10));
        gen4.transport.send(movePacket(4, 2, 20));
        gen4.transport.send(movePacket(4, 1, 10));
        expect(gen4.events.filter((e) => e.type === 'move')).toHaveLength(2);
        gen4.transport.send(movePacket(4, 1, 11));
        expect(gen4.events.at(-1)).toEqual({ type: 'desync' });
        await gen4.protocol.readState();
        gen4.transport.send(movePacket(4, 1, 10));
        gen4.transport.send(movePacket(4, 2, 20));
        gen4.transport.send(movePacket(4, 1, 10, 8));
        expect(gen4.events.at(-1)).toEqual({ type: 'desync' });
    });
    it('bounds trusted history and invalidates packets too old to verify', async () => {
        const { protocol, transport, events } = await setup(4);
        for (let serial = 1; serial <= 35; serial++)
            transport.send(movePacket(4, serial, serial * 10));
        expect(events).toHaveLength(35);
        transport.send(movePacket(4, 4, 40));
        expect(events).toHaveLength(35);
        transport.send(movePacket(4, 1, 10));
        expect(events.at(-1)).toEqual({ type: 'desync' });
        await protocol.readState();
        transport.send(movePacket(4, 1, 10));
        transport.send(movePacket(4, 0, 0));
        expect(events.at(-1)).toEqual({ type: 'desync' });
    });
    it('does not let subscriber exceptions affect move state or normalized gyro', async () => {
        const protocol = make(4),
            transport = new FakeBle(4);
        let received = 0;
        await protocol.initialize(transport, () => {
            received++;
            throw new Error('consumer');
        });
        await protocol.readState();
        transport.send(packet4(moveFrame(4, 1, 10), moveFrame(4, 2, 20)));
        transport.send(gyroPacket(4));
        expect(received).toBe(3);
        await protocol.dispose();
    });
    it('cancels the remaining Gen4 TLV transaction when consumer disposes', async () => {
        const protocol = make(4),
            transport = new FakeBle(4),
            events: ProtocolEvent<Puzzle>[] = [];
        await protocol.initialize(transport, (event) => {
            events.push(event);
            void protocol.dispose();
        });
        await protocol.readState();
        transport.send(packet4(moveFrame(4, 1, 10), moveFrame(4, 2, 20)));
        expect(events).toHaveLength(1);
    });
    it('replays exact Gen2 intervals across counter wrap in chronological order', async () => {
        const { protocol, transport, events } = await setup(2);
        transport.autoReply = false;
        await protocol.dispose();
        await protocol.initialize(transport, (event) => events.push(event));
        const initial = protocol.readState();
        await flush();
        transport.send(statePacket(2, 255));
        await initial;
        vi.spyOn(performance, 'now').mockReturnValue(1000);
        transport.send(batch(0));
        transport.send(batch(2));
        transport.send(batch(2));
        expect(events.filter((event) => event.type === 'move').map((event) => event.move)).toEqual([
            { move: 'U', timestamp: 1000 },
            { move: "R'", timestamp: 1020 },
            { move: 'U', timestamp: 1030 },
        ]);
        transport.send(batch(10));
        expect(events.at(-1)).toEqual({ type: 'desync' });
        transport.send(batch(11));
        expect(events).toHaveLength(4);
    });
    it('anchors initial Gen2 buffered moves using known intervals and detects missing timing', async () => {
        const { protocol, transport, events } = await setup(2);
        vi.spyOn(performance, 'now').mockReturnValue(1000);
        transport.send(batch(3));
        expect(
            events.filter((event) => event.type === 'move').map((event) => event.move.timestamp),
        ).toEqual([970, 990, 1000]);
        transport.send(batch(4, undefined, [0]));
        expect(events.at(-1)).toEqual({ type: 'desync' });
        await protocol.readState();
        transport.send(batch(2, undefined, [0, 10]));
        expect(events.at(-1)).toEqual({ type: 'desync' });
        await protocol.readState();
        transport.send(batch(1, undefined, [0]));
        expect(events.at(-1)?.type).toBe('move');
    });
    it('cancels Gen2 batch on dispose and never continues from invalidated state', async () => {
        const protocol = make(2),
            transport = new FakeBle(2),
            events: ProtocolEvent<Puzzle>[] = [];
        await protocol.initialize(transport, (event) => {
            events.push(event);
            void protocol.dispose();
        });
        await protocol.readState();
        transport.send(batch(2));
        expect(events).toHaveLength(1);
        await protocol.initialize(transport, (event) => {
            events.push(event);
            if (event.type === 'move') transport.callback?.(new Uint8Array(1));
        });
        await protocol.readState();
        events.length = 0;
        transport.send(batch(2));
        expect(events.map((event) => event.type)).toEqual(['move', 'desync']);
    });
    it('keeps new reset suppression when an older cancelled reset settles', async () => {
        const { protocol, transport } = await setup(4);
        transport.autoReply = false;
        const old = expect(protocol.resetState()).rejects.toThrow('disposed');
        await flush();
        await protocol.dispose();
        await protocol.initialize(transport, () => {});
        const current = protocol.resetState();
        await old;
        await flush();
        await expect(protocol.readState()).rejects.toThrow('in progress');
        transport.send(packet4(tlv(0xd2, [1, 0, 0, 0])));
        await current;
    });
});
