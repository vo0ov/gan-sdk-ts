import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeBleTransport } from '../src/transport/node.js';
import type { NodeBleCharacteristic, NodeBlePeripheral } from '../src/transport/node.js';

function deferred<T>() {
    let resolve: (value: T) => void = () => {
        throw new Error('Pending initialization');
    };
    let reject: (reason: unknown) => void = () => {
        throw new Error('Pending initialization');
    };
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}
async function flush() {
    for (let i = 0; i < 16; ++i) await Promise.resolve();
}
class Characteristic extends EventEmitter implements NodeBleCharacteristic {
    properties: NodeBleCharacteristic['properties'];
    uuid = 'fff6';
    readAsync = vi.fn<() => Promise<Uint8Array>>(async () =>
        Buffer.from([9, 1, 2, 8]).subarray(1, 3),
    );
    writeAsync = vi.fn<(_data: Buffer, _withoutResponse: boolean) => Promise<unknown>>(
        async () => undefined,
    );
    subscribeAsync = vi.fn<() => Promise<unknown>>(async () => undefined);
    unsubscribeAsync = vi.fn<() => Promise<unknown>>(async () => undefined);
    notify(values: number[], isNotification = true) {
        this.emit(
            'data',
            Buffer.from([99, ...values, 88]).subarray(1, values.length + 1),
            isNotification,
        );
    }
}
class Peripheral extends EventEmitter implements NodeBlePeripheral {
    state = 'disconnected';
    characteristic = new Characteristic();
    connectAsync = vi.fn<() => Promise<unknown>>(async () => {
        this.state = 'connected';
    });
    disconnectAsync = vi.fn<() => Promise<unknown>>(async () => {
        this.state = 'disconnected';
    });
    discoverSomeServicesAndCharacteristicsAsync = vi.fn<
        (
            _services: string[],
            _characteristics: string[],
        ) => Promise<{ characteristics: NodeBleCharacteristic[] }>
    >(async () => ({ characteristics: [this.characteristic] }));
    drop() {
        this.state = 'disconnected';
        this.emit('disconnect');
    }
}
function setup() {
    const peripheral = new Peripheral();
    return {
        peripheral,
        char: peripheral.characteristic,
        transport: new NodeBleTransport(peripheral),
    };
}
const SERVICE = '0000fff0-0000-1000-8000-00805f9b34fb';
const CHARACTERISTIC = '0000fff6-0000-1000-8000-00805f9b34fb';
afterEach(() => vi.useRealTimers());

describe('NodeBleTransport', () => {
    it('is passive, requires readiness and coalesces connection attempts', async () => {
        const { peripheral, transport } = setup();
        expect(peripheral.connectAsync).not.toHaveBeenCalled();
        await expect(transport.read(SERVICE, CHARACTERISTIC)).rejects.toThrow('not connected');
        const connecting = transport.connect();
        expect(transport.connect()).toBe(connecting);
        await connecting;
        await transport.connect();
        expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);
        await transport.disconnect();
        await transport.disconnect();
        expect(peripheral.disconnectAsync).toHaveBeenCalledTimes(1);
    });
    it('adopts an already connected peripheral', async () => {
        const { peripheral, transport } = setup();
        peripheral.state = 'connected';
        await transport.connect();
        expect(peripheral.connectAsync).not.toHaveBeenCalled();
        expect(await transport.read(SERVICE, CHARACTERISTIC)).toEqual(Uint8Array.of(1, 2));
        await transport.disconnect();
    });
    it('normalizes Bluetooth UUIDs, preserves Buffer slices, caches discovery and write snapshots', async () => {
        const { peripheral, char, transport } = setup();
        await transport.connect();
        const bytes = await transport.read(SERVICE, CHARACTERISTIC.toUpperCase());
        expect(bytes).toEqual(Uint8Array.of(1, 2));
        expect(Buffer.isBuffer(bytes)).toBe(false);
        expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenLastCalledWith(
            ['fff0'],
            ['fff6'],
        );
        const input = Uint8Array.from([9, 3, 4, 9]).subarray(1, 3);
        const writing = transport.write('fff0', 'fff6', input, true);
        input.fill(0);
        await writing;
        await transport.write('fff0', 'fff6', Uint8Array.of(5), false);
        expect(char.writeAsync).toHaveBeenNthCalledWith(1, Buffer.from([3, 4]), false);
        expect(char.writeAsync).toHaveBeenNthCalledWith(2, Buffer.from([5]), true);
        expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(1);
        char.uuid = '12345678-0000-1000-8000-00805f9b34fb';
        await transport.read('6e400001-b5a3-f393-e0a9-e50e24dc4179', char.uuid);
        expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenLastCalledWith(
            ['6e400001b5a3f393e0a9e50e24dc4179'],
            ['12345678'],
        );
        await transport.disconnect();
        char.uuid = 'fff6';
        await transport.connect();
        await transport.read(SERVICE, CHARACTERISTIC);
        expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(3);
        await transport.disconnect();
    });
    it('reports absent characteristics with NotFoundError and can retry discovery', async () => {
        const { peripheral, char, transport } = setup();
        await transport.connect();
        peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({
            characteristics: [
                {
                    ...char,
                    uuid: '1234',
                    on: char.on.bind(char),
                    removeListener: char.removeListener.bind(char),
                },
            ],
        });
        await expect(transport.read(SERVICE, CHARACTERISTIC)).rejects.toMatchObject({
            name: 'NotFoundError',
        });
        await transport.read(SERVICE, CHARACTERISTIC);
        await transport.disconnect();
    });
    it('serializes native operations and resumes after failure', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<Uint8Array>();
        char.readAsync.mockImplementationOnce(() => pending.promise);
        const reading = transport.read(SERVICE, CHARACTERISTIC);
        const writing = transport.write(SERVICE, CHARACTERISTIC, Uint8Array.of(1), true);
        await flush();
        expect(char.writeAsync).not.toHaveBeenCalled();
        const rejected = expect(reading).rejects.toThrow('read failed');
        pending.reject(new Error('read failed'));
        await rejected;
        await writing;
        expect(char.writeAsync).toHaveBeenCalledTimes(1);
        await transport.disconnect();
    });
    it('subscribes before startup, ignores read echoes and isolates listener buffers', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const first = vi.fn((bytes: Uint8Array) => bytes.fill(77));
        char.subscribeAsync.mockImplementationOnce(async () => {
            char.notify([1]);
        });
        const stop1 = await transport.subscribe(SERVICE, CHARACTERISTIC, first);
        expect(first).toHaveBeenCalledTimes(1);
        const second = vi.fn();
        const stop2 = await transport.subscribe('fff0', 'fff6', second);
        char.notify([2, 3]);
        expect(second).toHaveBeenLastCalledWith(Uint8Array.of(2, 3));
        char.notify([4], false);
        expect(second).toHaveBeenCalledTimes(1);
        stop1();
        stop1();
        await flush();
        expect(char.unsubscribeAsync).not.toHaveBeenCalled();
        char.notify([5]);
        expect(first).toHaveBeenCalledTimes(2);
        expect(second).toHaveBeenCalledTimes(2);
        stop2();
        stop2();
        await flush();
        expect(char.subscribeAsync).toHaveBeenCalledTimes(1);
        expect(char.unsubscribeAsync).toHaveBeenCalledTimes(1);
        expect(char.listenerCount('data')).toBe(0);
        await transport.disconnect();
    });
    it('isolates throwing subscribers and removes failed startup listeners', async () => {
        const { char, transport } = setup();
        await transport.connect();
        char.subscribeAsync.mockRejectedValueOnce(new Error('unsupported'));
        const failed = vi.fn();
        await expect(transport.subscribe(SERVICE, CHARACTERISTIC, failed)).rejects.toThrow(
            'unsupported',
        );
        char.notify([0]);
        expect(failed).not.toHaveBeenCalled();
        expect(char.listenerCount('data')).toBe(0);
        const stop1 = await transport.subscribe(SERVICE, CHARACTERISTIC, () => {
            throw new Error('application');
        });
        const good = vi.fn();
        const stop2 = await transport.subscribe(SERVICE, CHARACTERISTIC, good);
        char.notify([1]);
        expect(good).toHaveBeenCalledTimes(1);
        stop1();
        stop2();
        await flush();
        await transport.disconnect();
    });
    it('cleans pending and established notifications on disconnect', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<unknown>();
        char.subscribeAsync.mockImplementationOnce(() => pending.promise);
        const callback = vi.fn();
        const subscribing = transport.subscribe(SERVICE, CHARACTERISTIC, callback);
        await flush();
        await transport.disconnect();
        char.notify([1]);
        expect(callback).not.toHaveBeenCalled();
        expect(char.listenerCount('data')).toBe(0);
        pending.resolve(undefined);
        await expect(subscribing).rejects.toMatchObject({ name: 'AbortError' });
        await transport.connect();
        const stop = await transport.subscribe(SERVICE, CHARACTERISTIC, callback);
        await transport.disconnect();
        stop();
        char.notify([2]);
        expect(callback).not.toHaveBeenCalled();
        expect(char.unsubscribeAsync).not.toHaveBeenCalled();
    });
    it('emits unexpected disconnection once, persists observers and respects unsubscribe', async () => {
        const { peripheral, transport } = setup();
        const disconnected = vi.fn();
        const stop = transport.onDisconnect(disconnected);
        await transport.connect();
        peripheral.drop();
        peripheral.drop();
        expect(disconnected).toHaveBeenCalledTimes(1);
        await transport.connect();
        peripheral.drop();
        expect(disconnected).toHaveBeenCalledTimes(2);
        stop();
        stop();
        await transport.connect();
        peripheral.drop();
        expect(disconnected).toHaveBeenCalledTimes(2);
        await transport.disconnect();
        expect(peripheral.listenerCount('disconnect')).toBe(0);
    });
    it('coalesces disconnection, waits for native completion and serializes a later connect', async () => {
        const { peripheral, transport } = setup();
        await transport.connect();
        const pending = deferred<unknown>();
        peripheral.disconnectAsync.mockImplementationOnce(() => pending.promise);
        const disconnecting = transport.disconnect();
        expect(transport.disconnect()).toBe(disconnecting);
        const connecting = transport.connect();
        await flush();
        expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);
        peripheral.state = 'disconnected';
        pending.resolve(undefined);
        await disconnecting;
        await connecting;
        expect(peripheral.connectAsync).toHaveBeenCalledTimes(2);
        await transport.disconnect();
    });
    it('surfaces disconnect failure and remains usable on a later connect', async () => {
        const { peripheral, transport } = setup();
        await transport.connect();
        peripheral.disconnectAsync.mockRejectedValueOnce(new Error('disconnect failed'));
        await expect(transport.disconnect()).rejects.toThrow('disconnect failed');
        await transport.connect();
        await transport.disconnect();
    });
    it('cancels a queued connection before calling native connect', async () => {
        const { peripheral, transport } = setup();
        const connecting = transport.connect();
        await transport.disconnect();
        await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
        expect(peripheral.connectAsync).not.toHaveBeenCalled();
    });
    it('cleans failed connection attempts without hiding the original error', async () => {
        const { peripheral, transport } = setup();
        peripheral.state = 'connecting';
        peripheral.connectAsync.mockRejectedValueOnce(new Error('connect failed'));
        peripheral.disconnectAsync.mockRejectedValueOnce(new Error('cleanup failed'));
        await expect(transport.connect()).rejects.toThrow('connect failed');
        await flush();
        expect(peripheral.listenerCount('disconnect')).toBe(0);
        await transport.connect();
        await transport.disconnect();
    });
    it('closes a cancelled late connection even when its native cleanup rejects', async () => {
        const { peripheral, transport } = setup();
        const pending = deferred<unknown>();
        peripheral.connectAsync.mockImplementationOnce(() => pending.promise);
        const connecting = transport.connect();
        await flush();
        await transport.disconnect();
        peripheral.state = 'connected';
        peripheral.disconnectAsync.mockRejectedValueOnce(new Error('late cleanup failed'));
        pending.resolve(undefined);
        await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
        await flush();
        await transport.disconnect();
    });
    it('detects native disconnect between native connection resolution and readiness', async () => {
        const { peripheral, transport } = setup();
        const pending = deferred<unknown>();
        peripheral.connectAsync.mockImplementationOnce(() => pending.promise);
        const connecting = transport.connect();
        await flush();
        pending.resolve(undefined);
        queueMicrotask(() => peripheral.drop());
        await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    });
    it('ignores a timed-out connection result after a new session is ready', async () => {
        vi.useFakeTimers();
        const { peripheral, transport } = setup();
        const pending = deferred<unknown>();
        peripheral.connectAsync.mockImplementationOnce(() => pending.promise);
        const connecting = transport.connect();
        const rejected = expect(connecting).rejects.toMatchObject({ name: 'TimeoutError' });
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        await transport.connect();
        const disconnects = peripheral.disconnectAsync.mock.calls.length;
        pending.resolve(undefined);
        await flush();
        expect(peripheral.disconnectAsync).toHaveBeenCalledTimes(disconnects);
        expect(await transport.read(SERVICE, CHARACTERISTIC)).toEqual(Uint8Array.of(1, 2));
        await transport.disconnect();
    });
    it('rejects stale reads and queued writes after disconnect', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<Uint8Array>();
        char.readAsync.mockImplementationOnce(() => pending.promise);
        const reading = transport.read(SERVICE, CHARACTERISTIC);
        const writing = transport.write(SERVICE, CHARACTERISTIC, Uint8Array.of(1), true);
        const rejectedRead = expect(reading).rejects.toMatchObject({ name: 'AbortError' });
        const rejectedWrite = expect(writing).rejects.toMatchObject({ name: 'AbortError' });
        await flush();
        await transport.disconnect();
        pending.resolve(Uint8Array.of(1));
        await Promise.all([rejectedRead, rejectedWrite]);
        expect(char.writeAsync).not.toHaveBeenCalled();
    });
    it('rejects stale discovery before caching its result', async () => {
        const { peripheral, char, transport } = setup();
        await transport.connect();
        const pending = deferred<{ characteristics: NodeBleCharacteristic[] }>();
        peripheral.discoverSomeServicesAndCharacteristicsAsync.mockImplementationOnce(
            () => pending.promise,
        );
        const reading = transport.read(SERVICE, CHARACTERISTIC);
        await flush();
        await transport.disconnect();
        pending.resolve({ characteristics: [char] });
        await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
        await transport.connect();
        await transport.read(SERVICE, CHARACTERISTIC);
        expect(peripheral.discoverSomeServicesAndCharacteristicsAsync).toHaveBeenCalledTimes(2);
        await transport.disconnect();
    });
    it('invalidates native timeout and preserves timeout error if cleanup fails', async () => {
        vi.useFakeTimers();
        const { peripheral, char, transport } = setup();
        await transport.connect();
        const pending = deferred<Uint8Array>();
        char.readAsync.mockImplementationOnce(() => pending.promise);
        peripheral.disconnectAsync.mockRejectedValueOnce(new Error('cleanup failed'));
        const disconnected = vi.fn();
        transport.onDisconnect(disconnected);
        const reading = transport.read(SERVICE, CHARACTERISTIC);
        const rejected = expect(reading).rejects.toMatchObject({ name: 'TimeoutError' });
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        await flush();
        expect(disconnected).toHaveBeenCalledTimes(1);
        pending.resolve(Uint8Array.of(1));
        await transport.disconnect();
    });
    it('does not send another disconnect when an abandoned operation times out', async () => {
        vi.useFakeTimers();
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<Uint8Array>();
        char.readAsync.mockImplementationOnce(() => pending.promise);
        const disconnected = vi.fn();
        transport.onDisconnect(disconnected);
        const reading = transport.read(SERVICE, CHARACTERISTIC);
        const rejected = expect(reading).rejects.toMatchObject({ name: 'TimeoutError' });
        await flush();
        await transport.disconnect();
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        expect(disconnected).not.toHaveBeenCalled();
        pending.resolve(Uint8Array.of(1));
    });
    it('handles non-Error failures, a missing native connection flag and unsubscribe failure', async () => {
        const { peripheral, char, transport } = setup();
        await transport.connect();
        char.readAsync.mockRejectedValueOnce('native failure');
        await expect(transport.read(SERVICE, CHARACTERISTIC)).rejects.toBe('native failure');
        char.unsubscribeAsync.mockRejectedValueOnce(new Error('already stopped'));
        const stop = await transport.subscribe(SERVICE, CHARACTERISTIC, vi.fn());
        stop();
        await flush();
        peripheral.state = 'disconnected';
        await expect(transport.read(SERVICE, CHARACTERISTIC)).rejects.toThrow('not connected');
        await transport.disconnect();
    });
    it('cancels a connect queued during a pending disconnect when disconnect is requested again', async () => {
        const { peripheral, transport } = setup();
        await transport.connect();
        const pending = deferred<unknown>();
        peripheral.disconnectAsync.mockImplementationOnce(() => pending.promise);
        const disconnecting = transport.disconnect();
        const connecting = transport.connect();
        await flush();
        expect(transport.disconnect()).toBe(disconnecting);
        const rejected = expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
        peripheral.state = 'disconnected';
        pending.resolve(undefined);
        await disconnecting;
        await rejected;
        expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);
    });
    it('awaits failed-connect cleanup before opening another native connection', async () => {
        const { peripheral, transport } = setup();
        peripheral.state = 'connecting';
        const pending = deferred<unknown>();
        peripheral.disconnectAsync.mockImplementationOnce(() => pending.promise);
        peripheral.connectAsync.mockRejectedValueOnce(new Error('connect failed'));
        await expect(transport.connect()).rejects.toThrow('connect failed');
        const connecting = transport.connect();
        await flush();
        expect(peripheral.connectAsync).toHaveBeenCalledTimes(1);
        peripheral.state = 'disconnected';
        pending.resolve(undefined);
        await connecting;
        expect(peripheral.connectAsync).toHaveBeenCalledTimes(2);
        await transport.disconnect();
    });

    it.each([
        [false, false, false, null],
        [false, false, true, null],
        [false, true, false, 'without-response'],
        [false, true, true, null],
        [true, false, false, 'response'],
        [true, false, true, 'response'],
        [true, true, false, 'without-response'],
        [true, true, true, 'response'],
    ] as const)(
        'selects one supported Noble write mode: write=%s without=%s requested=%s expected=%s',
        async (write, without, requested, expected) => {
            const { char, transport } = setup();
            char.properties = [
                ...(write ? ['write'] : []),
                ...(without ? ['writeWithoutResponse'] : []),
            ];
            await transport.connect();
            const operation = transport.write(
                SERVICE,
                CHARACTERISTIC,
                Uint8Array.of(7, 8),
                requested,
            );
            if (expected === null) {
                await expect(operation).rejects.toThrow('requested write mode');
                expect(char.writeAsync).not.toHaveBeenCalled();
            } else {
                await operation;
                expect(char.writeAsync).toHaveBeenCalledOnce();
                expect(char.writeAsync).toHaveBeenCalledWith(
                    Buffer.from([7, 8]),
                    expected === 'without-response',
                );
            }
            await transport.disconnect();
        },
    );
    it('never retries a possibly delivered native write under another response mode', async () => {
        const { char, transport } = setup();
        char.properties = ['write', 'writeWithoutResponse'];
        await transport.connect();
        char.writeAsync.mockRejectedValueOnce(new Error('delivery uncertain'));
        await expect(
            transport.write(SERVICE, CHARACTERISTIC, Uint8Array.of(1), false),
        ).rejects.toThrow('delivery uncertain');
        expect(char.writeAsync).toHaveBeenCalledTimes(1);
        expect(char.writeAsync).toHaveBeenLastCalledWith(Buffer.from([1]), true);
        char.properties = ['write'];
        char.writeAsync.mockRejectedValueOnce(new Error('acknowledgement lost'));
        await expect(
            transport.write(SERVICE, CHARACTERISTIC, Uint8Array.of(2), false),
        ).rejects.toThrow('acknowledgement lost');
        expect(char.writeAsync).toHaveBeenCalledTimes(2);
        expect(char.writeAsync).toHaveBeenLastCalledWith(Buffer.from([2]), false);
        await transport.disconnect();
    });
});

it('discovers GATT characteristics without reading, subscribing or writing, and distinguishes missing from failures', async () => {
    const { peripheral, char, transport } = setup();
    await expect(transport.hasCharacteristic(SERVICE, CHARACTERISTIC)).rejects.toThrow(
        'not connected',
    );
    await transport.connect();
    expect(await transport.hasCharacteristic(SERVICE, CHARACTERISTIC)).toBe(true);
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({
        characteristics: [],
    });
    expect(await transport.hasCharacteristic(SERVICE, 'missing')).toBe(false);
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockRejectedValueOnce(
        new Error('permission denied'),
    );
    await expect(transport.hasCharacteristic(SERVICE, 'failure')).rejects.toThrow(
        'permission denied',
    );
    expect(char.readAsync).not.toHaveBeenCalled();
    await transport.disconnect();
});

it('exposes an immutable complete Noble GATT property snapshot without IO', async () => {
    const { transport, char, peripheral } = setup();
    await expect(transport.getCharacteristicProperties(SERVICE, CHARACTERISTIC)).rejects.toThrow(
        'not connected',
    );
    await transport.connect();
    expect(await transport.getCharacteristicProperties(SERVICE, CHARACTERISTIC)).toBeNull();
    char.properties = ['read', 'write', 'notify'];
    const properties = await transport.getCharacteristicProperties(SERVICE, CHARACTERISTIC);
    expect(properties).toEqual({
        read: true,
        write: true,
        writeWithoutResponse: false,
        notify: true,
        indicate: false,
    });
    expect(Object.isFrozen(properties)).toBe(true);
    char.properties = ['writeWithoutResponse', 'indicate'];
    expect(await transport.getCharacteristicProperties(SERVICE, CHARACTERISTIC)).toEqual({
        read: false,
        write: false,
        writeWithoutResponse: true,
        notify: false,
        indicate: true,
    });
    expect(char.readAsync).not.toHaveBeenCalled();
    expect(char.subscribeAsync).not.toHaveBeenCalled();
    peripheral.discoverSomeServicesAndCharacteristicsAsync.mockResolvedValueOnce({
        characteristics: [],
    });
    await expect(transport.getCharacteristicProperties(SERVICE, 'fff7')).rejects.toMatchObject({
        name: 'NotFoundError',
    });
    await transport.disconnect();
});
