import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GanTimerV1 } from '../src/timer/index.js';
import { decodeTiming, EVENTS, RECENT, recentHead, SERVICE } from '../src/timer/protocols/codec.js';
import type { BleTransport } from '../src/transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../src/types.js';
import type { TimerState } from '../src/timer/types.js';

interface Entry {
    n: number;
    at: string;
    kind: string;
    characteristic?: string;
    hex?: string;
    state?: TimerState | null;
    elapsed?: number | null;
    source?: string;
    time?: number;
    error?: string;
    errorName?: string;
    message?: string;
    response?: boolean;
}

interface Capture {
    id: string;
    partial: boolean;
    generation: number;
    events: Entry[];
}

const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/timer-v1.json', import.meta.url), 'utf8'),
) as {
    schemaVersion: number;
    captures: Capture[];
};

function capture(id: string): Capture {
    const value = fixture.captures.find((entry) => entry.id === id);
    if (!value) throw new Error('Missing capture ' + id);
    return value;
}

function entry(trace: Capture, n: number, kind?: string): Entry {
    const value = trace.events.find((event) => event.n === n);
    if (!value || (kind && value.kind !== kind)) throw new Error('Missing recorded event ' + n);
    return value;
}

function range(trace: Capture, from: number, to: number): Entry[] {
    return trace.events.filter((event) => event.n >= from && event.n <= to);
}

function bytes(event: Entry): Uint8Array {
    if (!event.hex) throw new Error('Missing recorded bytes ' + event.n);
    return Uint8Array.from(Buffer.from(event.hex.replaceAll(' ', ''), 'hex'));
}

function interval(from: Entry, to: Entry): number {
    return Date.parse(to.at) - Date.parse(from.at);
}

async function sleep(ms: number): Promise<void> {
    if (ms > 0) await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

interface Session {
    connect: Entry;
    subscribed: Entry;
    subscribe: Entry;
    write: Entry;
    notify: Entry;
    done: Entry;
    writeError?: Entry;
}

interface Failure {
    connect: Entry;
    disconnect: Entry;
    failure: Entry;
}

function session(trace: Capture, from: number): Session {
    const events = range(trace, from, from + 10);
    const get = (kind: string, characteristic?: string): Entry => {
        const value = events.find(
            (e) =>
                e.kind === kind &&
                (characteristic === undefined || e.characteristic === characteristic),
        );
        if (!value) throw new Error('Missing session event ' + kind + ' at ' + from);
        return value;
    };
    const writeError = events.find((e) => e.kind === 'gatt.write.error');
    return {
        connect: get('gatt.connect'),
        subscribe: get('gatt.subscribe', EVENTS),
        subscribed: get('gatt.subscribed', EVENTS),
        write: get('gatt.write', EVENTS),
        notify: get('gatt.notify', EVENTS),
        done: events.find(
            (e) => e.kind === 'connection' && (e as { state?: string }).state === 'connected',
        )!,
        ...(writeError ? { writeError } : {}),
    };
}

function failure(trace: Capture, connect: number, disconnect: number, result: number): Failure {
    return {
        connect: entry(trace, connect, 'gatt.connect'),
        disconnect: entry(trace, disconnect, 'gatt.disconnect'),
        failure: entry(trace, result),
    };
}

class RecordedTransport implements BleTransport {
    readonly plans: (Session | Failure)[] = [];
    readonly reads: [Entry, Entry][] = [];
    readonly commands: number[] = [];
    readonly subscriptions: string[] = [];
    readonly received: number[] = [];
    readonly rejectedWrites: string[] = [];
    readonly disconnectHandlers = new Set<() => void>();
    readonly listeners = new Map<string, (data: Uint8Array) => void>();
    active: Session | null = null;

    async hasCharacteristic(service: string, characteristic: string): Promise<boolean> {
        return service === SERVICE && (characteristic === EVENTS || characteristic === RECENT);
    }

    async connect(): Promise<void> {
        const plan = this.plans.shift();
        if (!plan) throw new Error('Unscripted BLE connect');
        if ('failure' in plan) {
            await sleep(interval(plan.connect, plan.disconnect));
            throw new Error(plan.failure.message ?? plan.failure.error);
        }
        this.active = plan;
        await sleep(interval(plan.connect, plan.subscribe));
    }

    async disconnect(): Promise<void> {
        this.active = null;
        this.listeners.clear();
    }

    onDisconnect(callback: () => void): Unsubscribe {
        this.disconnectHandlers.add(callback);
        return () => {
            this.disconnectHandlers.delete(callback);
        };
    }

    drop(): void {
        for (const callback of [...this.disconnectHandlers]) callback();
    }

    async subscribe(
        service: string,
        characteristic: string,
        callback: (data: Uint8Array) => void,
    ): Promise<Unsubscribe> {
        expect(service).toBe(SERVICE);
        const plan = this.active!;
        this.subscriptions.push(characteristic);
        expect(characteristic).toBe(plan.subscribe.characteristic);
        this.listeners.set(characteristic, callback);
        await sleep(interval(plan.subscribe, plan.subscribed));
        return () => {
            this.listeners.delete(characteristic);
        };
    }

    async write(
        service: string,
        characteristic: string,
        data: Uint8Array,
        withResponse: boolean,
    ): Promise<void> {
        const plan = this.active!;
        expect(service).toBe(SERVICE);
        expect(characteristic).toBe(plan.write.characteristic);
        expect(data).toEqual(bytes(plan.write));
        expect(withResponse).toBe(plan.write.response);
        this.commands.push(plan.write.n);
        await sleep(interval(plan.subscribed, plan.notify));
        this.emit(plan.notify);
        if (plan.writeError) {
            await sleep(interval(plan.notify, plan.writeError));
            this.rejectedWrites.push(plan.writeError.errorName!);
            throw Object.assign(new Error(plan.writeError.error), {
                name: plan.writeError.errorName,
            });
        }
        await sleep(interval(plan.notify, plan.done));
    }

    async read(service: string, characteristic: string): Promise<Uint8Array> {
        expect(service).toBe(SERVICE);
        expect(characteristic).toBe(RECENT);
        const pair = this.reads.shift();
        if (!pair) throw new Error('Unscripted BLE read');
        const [request, reply] = pair;
        expect(characteristic).toBe(request.characteristic);
        expect(characteristic).toBe(reply.characteristic);
        this.commands.push(request.n);
        await sleep(interval(request, reply));
        return bytes(reply);
    }

    emit(event: Entry): void {
        const callback = this.listeners.get(event.characteristic!);
        if (!callback) throw new Error('No subscription for recorded event ' + event.n);
        this.received.push(event.n);
        callback(bytes(event));
    }
}

function device() {
    const transport = new RecordedTransport();
    const timer = new GanTimerV1(transport);
    const states: (TimerState | null)[] = [];
    const connections: ConnectionState[] = [];
    const stops: number[] = [];
    const starts = vi.fn();
    const low = vi.fn();
    timer.onStateChange((state) => states.push(state));
    timer.onConnectionChange((state) => connections.push(state));
    timer.onStop((time) => stops.push(time));
    timer.onStart(starts);
    timer.onLowBattery(low);
    return { transport, timer, states, connections, stops, starts, low };
}

type Device = ReturnType<typeof device>;

async function open(d: Device, plan: Session): Promise<void> {
    d.transport.plans.push(plan);
    const opening = d.timer.connect();
    await vi.advanceTimersByTimeAsync(interval(plan.connect, plan.done) + 10);
    await opening;
    expect(d.timer.connectionState).toBe('connected');
    expect(d.transport.subscriptions.every((channel) => channel === EVENTS)).toBe(true);
    expect(d.timer.lowBatteryWarning).toBe(false);
}

async function advanceTo(event: Entry): Promise<void> {
    const elapsed = Date.parse(event.at) - Date.now();
    expect(elapsed, 'recorded timestamp ' + event.n).toBeGreaterThanOrEqual(0);
    await vi.advanceTimersByTimeAsync(elapsed);
}

async function replay(d: Device, trace: Capture, from: number, to: number): Promise<void> {
    const events = range(trace, from, to);
    const startCount = d.starts.mock.calls.length;
    const stopCount = d.stops.length;
    const stateCount = d.states.length;
    const expectedStates: TimerState[] = [];
    const expectedStops: number[] = [];
    let expectedStarts = 0;
    for (const event of events) {
        await advanceTo(event);
        if (event.kind === 'gatt.notify') {
            const frame = decodeTiming(bytes(event));
            if (frame.kind === 'state') expectedStates.push(frame.state);
            d.transport.emit(event);
        } else if (event.kind === 'state') {
            expect(d.timer.state, 'recorded state ' + event.n).toBe(event.state);
            if (event.state === 'stopped' || event.state === 'finished' || event.state === 'idle') {
                expect(d.timer.elapsed).toBe(event.elapsed);
            }
            if (event.state === 'running') expect(d.timer.elapsed).not.toBeNull();
        } else if (event.kind === 'start') expectedStarts++;
        else if (event.kind === 'stop') expectedStops.push(event.time!);
        expect(d.timer.connectionState).toBe('connected');
    }
    expect(d.starts.mock.calls.length - startCount).toBe(expectedStarts);
    expect(d.stops.slice(stopCount)).toEqual(expectedStops);
    expect(d.states.slice(stateCount)).toEqual(expectedStates);
    expect(d.low).not.toHaveBeenCalled();
}

async function rejectConnect(d: Device, plan: Failure): Promise<void> {
    d.transport.plans.push(plan);
    const opening = d.timer.connect();
    const rejection = expect(opening).rejects.toThrow('Bluetooth Device is no longer in range');
    await vi.advanceTimersByTimeAsync(interval(plan.connect, plan.disconnect) + 10);
    await rejection;
    expect(d.timer.connectionState).toBe('disconnected');
    expect(d.timer.state).toBeNull();
    expect(d.timer.elapsed).toBeNull();
    expect(d.transport.listeners.size).toBe(0);
}

const initial = capture('initial');
const followup = capture('followup');
const confirmed = capture('confirmed');
const bootstrap = session(followup, 304);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('physical GAN Smart Timer V1 partial captures', () => {
    it('preserves ordered original records and validates all 353 captured notifications', () => {
        expect(fixture.schemaVersion).toBe(1);
        expect(fixture.captures.map((trace) => trace.id)).toEqual([
            'initial',
            'followup',
            'confirmed',
        ]);
        const notifications: Entry[] = [];
        for (const trace of fixture.captures) {
            expect(trace.partial).toBe(true);
            expect(trace.generation).toBe(1);
            expect(trace.events).toHaveLength(160);
            for (const [i, event] of trace.events.entries()) {
                expect(event.n).toBe(trace.events[0]!.n + i);
                expect(Number.isFinite(Date.parse(event.at))).toBe(true);
                if (i > 0) expect(interval(trace.events[i - 1]!, event)).toBeGreaterThanOrEqual(0);
                if (event.kind === 'gatt.notify') notifications.push(event);
            }
        }
        expect(notifications).toHaveLength(353);
        for (const event of notifications) {
            expect(event.characteristic).toBe(EVENTS);
            expect(decodeTiming(bytes(event)).kind).not.toBe('lowBattery');
        }
    });

    it('replays the initial live fragment including repeated READY/IDLE and a failed reconnect', async () => {
        const d = device();
        await open(d, bootstrap);
        vi.setSystemTime(new Date(entry(initial, 943).at));
        await replay(d, initial, 943, 1094);
        expect(d.stops).toEqual([1546, 1147, 710]);
        expect(d.starts).toHaveBeenCalledTimes(3);
        expect(
            d.states.filter((state, index, states) => index === 0 || state !== states[index - 1]),
        ).toEqual([
            'ready',
            'running',
            'stopped',
            'finished',
            'idle',
            'ready',
            'running',
            'stopped',
            'finished',
            'idle',
            'handsOff',
            'idle',
            'ready',
            'running',
            'stopped',
            'finished',
            'idle',
        ]);
        expect(d.states.length).toBeGreaterThan(17);
        expect(d.timer.elapsed).toBe(0);
        await advanceTo(entry(initial, 1095));
        await d.timer.disconnect();
        await advanceTo(entry(initial, 1099));
        await rejectConnect(d, failure(initial, 1099, 1100, 1102));
        expect(d.transport.received.slice(1)).toEqual(
            initial.events.filter((e) => e.kind === 'gatt.notify').map((e) => e.n),
        );
        expect(d.connections).toEqual([
            'connecting',
            'connected',
            'disconnected',
            'connecting',
            'disconnected',
        ]);
    });

    it('replays recent reads, a running snapshot, and automatic recovery from the second capture', async () => {
        const d = device();
        await open(d, bootstrap);
        vi.setSystemTime(new Date(entry(followup, 250).at));
        await replay(d, followup, 250, 273);
        expect(d.stops).toEqual([1181, 1186]);
        expect(d.starts).toHaveBeenCalledOnce();
        d.transport.reads.push(
            [entry(followup, 274, 'gatt.read'), entry(followup, 275, 'gatt.read.reply')],
            [entry(followup, 277, 'gatt.read'), entry(followup, 278, 'gatt.read.reply')],
            [entry(followup, 279, 'gatt.read'), entry(followup, 280, 'gatt.read.reply')],
        );
        await advanceTo(entry(followup, 274));
        const recent = d.transport.read(SERVICE, RECENT).then(recentHead);
        await advanceTo(entry(followup, 275));
        expect(await recent).toEqual([1186, 1181, 1307, 1084]);
        await advanceTo(entry(followup, 277));
        const parallel = (async () => [
            recentHead(await d.transport.read(SERVICE, RECENT)),
            recentHead(await d.transport.read(SERVICE, RECENT)),
        ])();
        await advanceTo(entry(followup, 280));
        expect(await parallel).toEqual([
            [1186, 1181, 1307, 1084],
            [1186, 1181, 1307, 1084],
        ]);
        expect(d.transport.reads).toEqual([]);
        await advanceTo(entry(followup, 282));
        await d.timer.disconnect();
        await advanceTo(entry(followup, 286));
        const running = session(followup, 286);
        await open(d, running);
        expect(d.timer.state).toBe('running');
        expect(d.timer.elapsed).toBeGreaterThanOrEqual(2695);
        expect(d.timer.elapsed).toBeLessThan(2720);
        expect(d.starts).toHaveBeenCalledOnce();
        await replay(d, followup, 294, 299);
        expect(d.timer.elapsed).toBe(5785);
        const stale = d.transport.listeners.get(EVENTS)!;
        const recovery = session(followup, 304);
        d.transport.plans.push(recovery);
        const lost = entry(followup, 300, 'gatt.lost');
        await advanceTo(lost);
        d.transport.drop();
        expect(d.timer.connectionState).toBe('reconnecting');
        expect(d.timer.state).toBeNull();
        await vi.advanceTimersByTimeAsync(interval(recovery.connect, recovery.done) + 10);
        expect(d.timer.connectionState).toBe('connected');
        stale(bytes(entry(followup, 294)));
        expect(d.timer.state).toBeNull();
        await replay(d, followup, 312, 401);
        expect(d.stops).toEqual([1181, 1186, 5785, 1312]);
        expect(d.starts).toHaveBeenCalledTimes(2);
        expect(d.connections).toContain('reconnecting');
        expect(d.transport.received.slice(1)).toEqual(
            followup.events.filter((e) => e.kind === 'gatt.notify').map((e) => e.n),
        );
        expect(d.transport.commands).toEqual([309, 274, 277, 279, 291, 309]);
        await advanceTo(entry(followup, 402));
        await d.timer.disconnect();
        await advanceTo(entry(followup, 406));
        await rejectConnect(d, failure(followup, 406, 407, 409));
    });

    it('replays the final fragment and the actual write rejection after a valid reply', async () => {
        const d = device();
        await open(d, bootstrap);
        vi.setSystemTime(new Date(entry(confirmed, 453).at));
        await replay(d, confirmed, 453, 592);
        expect(d.stops).toEqual([3077]);
        expect(d.starts).toHaveBeenCalledOnce();
        await advanceTo(entry(confirmed, 593));
        await d.timer.disconnect();
        await advanceTo(entry(confirmed, 597));
        await rejectConnect(d, failure(confirmed, 597, 598, 600));
        await advanceTo(entry(confirmed, 602));
        const reselected = device();
        await open(reselected, session(confirmed, 602));
        expect(reselected.transport.rejectedWrites).toEqual(['NotSupportedError']);
        expect(reselected.transport.commands).toEqual([607]);
        expect(reselected.transport.received).toEqual([608]);
        expect(reselected.timer.state).toBeNull();
        expect(reselected.starts).not.toHaveBeenCalled();
        expect(reselected.stops).toEqual([]);
        expect(d.transport.received.slice(1).concat(reselected.transport.received)).toEqual(
            confirmed.events.filter((e) => e.kind === 'gatt.notify').map((e) => e.n),
        );
        await advanceTo(entry(confirmed, 612));
        expect(reselected.timer.lowBatteryWarning).toBe(false);
        await reselected.timer.disconnect();
    });
});
