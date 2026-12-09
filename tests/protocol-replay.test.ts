import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { GanGen2Protocol } from '../src/cube/protocols/gen2.js';
import { GanGen4Protocol } from '../src/cube/protocols/gen4.js';
import { decode } from '../src/cube/protocols/codec.js';
import type { ProtocolEvent } from '../src/cube/protocols/protocol.js';
import { FakeBle } from './protocol-fixture.js';

interface Fixture {
    mac: string;
    frames: Array<{ time: number; ciphertext: string }>;
    expectedMoves: string[];
}
describe('independent encrypted public hardware captures (MIT, upstream provenance)', () => {
    it.each([
        { name: 'gan16', generation: 4, count: 325 },
        { name: 'gan12', generation: 2, count: 276 },
        { name: 'gani4', generation: 4, count: 161 },
    ] as const)(
        'replays $name $count encrypted notifications through real driver',
        async ({ name, generation, count }) => {
            const fixture = JSON.parse(
                readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'),
            ) as Fixture;
            const transport = new FakeBle(generation, '3x3', fixture.mac);
            transport.autoReply = false;
            const protocol =
                generation === 2
                    ? new GanGen2Protocol('3x3', fixture.mac)
                    : new GanGen4Protocol('3x3', fixture.mac);
            const events: ProtocolEvent<'3x3'>[] = [];
            const clock = vi.spyOn(performance, 'now');
            try {
                await protocol.initialize(transport, (event) => events.push(event));
                const state = protocol.readState();
                await Promise.resolve();
                expect(fixture.frames).toHaveLength(count);
                let snapshots = 0;
                for (const frame of fixture.frames) {
                    clock.mockReturnValue(frame.time);
                    const bytes = Uint8Array.from(Buffer.from(frame.ciphertext, 'hex'));
                    const decoded = decode(generation, transport.cipher.decrypt(bytes), '3x3');
                    snapshots += decoded.filter((event) => event.kind === 'state').length;
                    transport.callback?.(bytes);
                }
                expect((await state).facelets).toBe(
                    'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB',
                );
                expect(snapshots).toBeGreaterThan(1);
                expect(events.filter((event) => event.type === 'desync')).toEqual([]);
                expect(
                    events.filter((event) => event.type === 'move').map((event) => event.move.move),
                ).toEqual(fixture.expectedMoves);
                const moves = events.filter((event) => event.type === 'move');
                expect(moves.at(-1)?.state.facelets).toBe(
                    'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB',
                );
                const timestamps = moves.map((event) => event.move.timestamp);
                expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));
            } finally {
                await protocol.dispose();
                clock.mockRestore();
            }
        },
    );
});
