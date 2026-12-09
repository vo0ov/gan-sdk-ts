import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { WebBleTransport } from '../src/transport/web.js';
import type {
    WebBleCharacteristic,
    WebBleDevice,
    WebBleServer,
    WebBleService,
} from '../src/transport/web.js';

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
    for (let i = 0; i < 12; ++i) await Promise.resolve();
}
class Characteristic extends EventTarget implements WebBleCharacteristic {
    properties: WebBleCharacteristic['properties'];
    value: DataView | undefined;
    readValue = vi.fn<() => Promise<DataView>>(
        async () => new DataView(Uint8Array.from([9, 1, 2, 8]).buffer, 1, 2),
    );
    writeValueWithResponse = vi.fn<(_value: BufferSource) => Promise<void>>(async () => undefined);
    writeValueWithoutResponse = vi.fn<(_value: BufferSource) => Promise<void>>(
        async () => undefined,
    );
    startNotifications = vi.fn<() => Promise<unknown>>(async () => undefined);
    stopNotifications = vi.fn<() => Promise<unknown>>(async () => undefined);
    notify(values: number[]) {
        this.value = new DataView(Uint8Array.from([99, ...values, 88]).buffer, 1, values.length);
        this.dispatchEvent(new Event('characteristicvaluechanged'));
    }
}
class Server implements WebBleServer {
    connected = false;
    characteristic = new Characteristic();
    getCharacteristic = vi.fn<(_uuid: string) => Promise<WebBleCharacteristic>>(
        async () => this.characteristic,
    );
    getPrimaryService = vi.fn<(_uuid: string) => Promise<WebBleService>>(async () => ({
        getCharacteristic: this.getCharacteristic,
    }));
    connect: Mock<() => Promise<WebBleServer>> = vi.fn<() => Promise<WebBleServer>>(async () => {
        this.connected = true;
        return this;
    });
    disconnect = vi.fn(() => {
        this.connected = false;
    });
}
class Device extends EventTarget implements WebBleDevice {
    readonly gatt = new Server();
    drop() {
        this.gatt.connected = false;
        this.dispatchEvent(new Event('gattserverdisconnected'));
    }
}
function setup() {
    const device = new Device();
    return {
        device,
        server: device.gatt,
        char: device.gatt.characteristic,
        transport: new WebBleTransport(device),
    };
}
afterEach(() => vi.useRealTimers());

describe('WebBleTransport', () => {
    it('is passive, requires a connection and reports missing GATT', async () => {
        const { server, transport } = setup();
        expect(server.connect).not.toHaveBeenCalled();
        await expect(transport.read('s', 'c')).rejects.toThrow('not connected');
        const unsupported = new WebBleTransport(new EventTarget());
        await expect(unsupported.connect()).rejects.toThrow('unavailable');
        await unsupported.disconnect();
    });
    it('coalesces connect and leaves an established connection alone', async () => {
        const { server, transport } = setup();
        const first = transport.connect();
        expect(transport.connect()).toBe(first);
        await first;
        await transport.connect();
        expect(server.connect).toHaveBeenCalledTimes(1);
        await transport.disconnect();
    });
    it('copies DataView ranges, caches discovery and writes independent snapshots with correct flags', async () => {
        const { server, char, transport } = setup();
        await transport.connect();
        const value = await transport.read('s', 'c');
        expect([...value]).toEqual([1, 2]);
        const input = Uint8Array.from([8, 3, 4, 9]).subarray(1, 3);
        const write = transport.write('s', 'c', input, true);
        input.fill(0);
        await write;
        await transport.write('s', 'c', Uint8Array.of(5), false);
        expect(char.writeValueWithResponse).toHaveBeenCalledWith(Uint8Array.of(3, 4));
        expect(char.writeValueWithoutResponse).toHaveBeenCalledWith(Uint8Array.of(5));
        expect(server.getPrimaryService).toHaveBeenCalledTimes(1);
        await transport.disconnect();
        await transport.connect();
        await transport.read('s', 'c');
        expect(server.getPrimaryService).toHaveBeenCalledTimes(2);
        await transport.disconnect();
    });
    it('serializes native operations and keeps working after a rejection', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<DataView>();
        char.readValue.mockImplementationOnce(() => pending.promise);
        const first = transport.read('s', 'c');
        const second = transport.write('s', 'c', Uint8Array.of(1), true);
        await flush();
        expect(char.writeValueWithResponse).not.toHaveBeenCalled();
        const rejected = expect(first).rejects.toThrow('read failed');
        pending.reject(new Error('read failed'));
        await rejected;
        await second;
        expect(char.writeValueWithResponse).toHaveBeenCalledTimes(1);
        await transport.disconnect();
    });
    it('subscribes before notification startup, isolates consumers and stops only the last subscription', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const first = vi.fn((bytes: Uint8Array) => {
            bytes.fill(77);
        });
        char.startNotifications.mockImplementationOnce(async () => {
            char.notify([1]);
        });
        const stop1 = await transport.subscribe('s', 'c', first);
        expect(first).toHaveBeenCalledTimes(1);
        const second = vi.fn();
        const stop2 = await transport.subscribe('s', 'c', second);
        char.notify([2, 3]);
        expect(second).toHaveBeenLastCalledWith(Uint8Array.of(2, 3));
        char.value = undefined;
        char.dispatchEvent(new Event('characteristicvaluechanged'));
        expect(second).toHaveBeenCalledTimes(1);
        stop1();
        stop1();
        await flush();
        expect(char.stopNotifications).not.toHaveBeenCalled();
        char.notify([4]);
        expect(first).toHaveBeenCalledTimes(2);
        expect(second).toHaveBeenCalledTimes(2);
        stop2();
        stop2();
        await flush();
        expect(char.startNotifications).toHaveBeenCalledTimes(1);
        expect(char.stopNotifications).toHaveBeenCalledTimes(1);
        char.notify([5]);
        expect(second).toHaveBeenCalledTimes(2);
        await transport.disconnect();
    });
    it('isolates throwing listeners and cleans listeners when startup fails', async () => {
        const { char, transport } = setup();
        await transport.connect();
        char.startNotifications.mockRejectedValueOnce(new Error('unsupported'));
        const failed = vi.fn();
        await expect(transport.subscribe('s', 'c', failed)).rejects.toThrow('unsupported');
        char.notify([0]);
        expect(failed).not.toHaveBeenCalled();
        const stop = await transport.subscribe('s', 'c', () => {
            throw new Error('application');
        });
        const good = vi.fn();
        const stop2 = await transport.subscribe('s', 'c', good);
        char.notify([1]);
        expect(good).toHaveBeenCalledTimes(1);
        stop();
        stop2();
        await flush();
        await transport.disconnect();
    });
    it('cleans pending subscriptions on disconnect and rejects a late startup', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<unknown>();
        char.startNotifications.mockImplementationOnce(() => pending.promise);
        const callback = vi.fn();
        const subscribing = transport.subscribe('s', 'c', callback);
        await flush();
        await transport.disconnect();
        char.notify([1]);
        expect(callback).not.toHaveBeenCalled();
        pending.resolve(undefined);
        await expect(subscribing).rejects.toMatchObject({ name: 'AbortError' });
    });
    it('removes active subscriptions and does not emit a manual disconnect', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const callback = vi.fn();
        const disconnected = vi.fn();
        transport.onDisconnect(disconnected);
        const stop = await transport.subscribe('s', 'c', callback);
        await transport.disconnect();
        stop();
        char.notify([1]);
        expect(callback).not.toHaveBeenCalled();
        expect(disconnected).not.toHaveBeenCalled();
        expect(char.stopNotifications).not.toHaveBeenCalled();
    });
    it('emits unexpected disconnect once and retains application subscriptions across reconnection', async () => {
        const { device, transport } = setup();
        const disconnected = vi.fn();
        const unsubscribe = transport.onDisconnect(disconnected);
        await transport.connect();
        device.drop();
        device.drop();
        expect(disconnected).toHaveBeenCalledTimes(1);
        await transport.connect();
        device.drop();
        expect(disconnected).toHaveBeenCalledTimes(2);
        unsubscribe();
        unsubscribe();
        await transport.connect();
        device.drop();
        expect(disconnected).toHaveBeenCalledTimes(2);
    });
    it('cancels a connection before its queued native call starts', async () => {
        const { server, transport } = setup();
        const connecting = transport.connect();
        await transport.disconnect();
        await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
        expect(server.connect).not.toHaveBeenCalled();
    });
    it('cleans native failures and allows retry', async () => {
        const { server, transport } = setup();
        server.connect.mockRejectedValueOnce(new Error('denied'));
        await expect(transport.connect()).rejects.toThrow('denied');
        expect(server.disconnect).toHaveBeenCalledTimes(1);
        await transport.connect();
        await transport.disconnect();
    });
    it('rejects a late connect after cancellation and closes that stale connection', async () => {
        const { server, transport } = setup();
        const pending = deferred<WebBleServer>();
        server.connect.mockImplementationOnce(() => pending.promise);
        const connecting = transport.connect();
        await flush();
        await transport.disconnect();
        pending.resolve(server);
        await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
        expect(server.disconnect).toHaveBeenCalledTimes(2);
    });
    it('detects native disconnect between native resolution and the connected transition', async () => {
        const { device, server, transport } = setup();
        const pending = deferred<WebBleServer>();
        server.connect.mockImplementationOnce(() => pending.promise);
        const connecting = transport.connect();
        await flush();
        pending.resolve(server);
        queueMicrotask(() => device.drop());
        await expect(connecting).rejects.toMatchObject({ name: 'AbortError' });
    });
    it('times out a connection without letting its late completion close a new session', async () => {
        vi.useFakeTimers();
        const { server, transport } = setup();
        const pending = deferred<WebBleServer>();
        server.connect.mockImplementationOnce(() => pending.promise);
        const connecting = transport.connect();
        const rejected = expect(connecting).rejects.toMatchObject({ name: 'TimeoutError' });
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        await transport.connect();
        const disconnects = server.disconnect.mock.calls.length;
        pending.resolve(server);
        await flush();
        expect(server.disconnect).toHaveBeenCalledTimes(disconnects);
        expect(await transport.read('s', 'c')).toEqual(Uint8Array.of(1, 2));
        await transport.disconnect();
    });
    it('rejects stale reads and queued operations after disconnect', async () => {
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<DataView>();
        char.readValue.mockImplementationOnce(() => pending.promise);
        const reading = transport.read('s', 'c');
        const writing = transport.write('s', 'c', Uint8Array.of(1), true);
        const readRejected = expect(reading).rejects.toMatchObject({ name: 'AbortError' });
        const writeRejected = expect(writing).rejects.toMatchObject({ name: 'AbortError' });
        await flush();
        await transport.disconnect();
        pending.resolve(new DataView(new ArrayBuffer(1)));
        await Promise.all([readRejected, writeRejected]);
        expect(char.writeValueWithResponse).not.toHaveBeenCalled();
    });
    it('rejects stale discovery before it can populate the new session cache', async () => {
        const { char, server, transport } = setup();
        await transport.connect();
        const pending = deferred<WebBleCharacteristic>();
        server.getCharacteristic.mockImplementationOnce(() => pending.promise);
        const reading = transport.read('s', 'c');
        await flush();
        await transport.disconnect();
        pending.resolve(char);
        await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
        await transport.connect();
        await transport.read('s', 'c');
        expect(server.getCharacteristic).toHaveBeenCalledTimes(2);
        await transport.disconnect();
    });
    it('invalidates a timed-out native operation and signals loss of the connection', async () => {
        vi.useFakeTimers();
        const { char, server, transport } = setup();
        await transport.connect();
        const pending = deferred<DataView>();
        char.readValue.mockImplementationOnce(() => pending.promise);
        const disconnected = vi.fn();
        transport.onDisconnect(disconnected);
        const reading = transport.read('s', 'c');
        const rejected = expect(reading).rejects.toMatchObject({ name: 'TimeoutError' });
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        expect(disconnected).toHaveBeenCalledTimes(1);
        expect(server.disconnect).toHaveBeenCalledTimes(1);
        pending.resolve(new DataView(new ArrayBuffer(0)));
        await transport.connect();
        await transport.disconnect();
    });
    it('does not signal a second disconnect when an abandoned operation eventually times out', async () => {
        vi.useFakeTimers();
        const { char, transport } = setup();
        await transport.connect();
        const pending = deferred<DataView>();
        char.readValue.mockImplementationOnce(() => pending.promise);
        const disconnected = vi.fn();
        transport.onDisconnect(disconnected);
        const reading = transport.read('s', 'c');
        const rejected = expect(reading).rejects.toMatchObject({ name: 'TimeoutError' });
        await flush();
        await transport.disconnect();
        await vi.advanceTimersByTimeAsync(8000);
        await rejected;
        expect(disconnected).not.toHaveBeenCalled();
        pending.resolve(new DataView(new ArrayBuffer(0)));
    });
    it('handles non-Error failures, absent connection flags, and failed asynchronous unsubscription', async () => {
        const { server, char, transport } = setup();
        await transport.connect();
        char.readValue.mockRejectedValueOnce('native failure');
        await expect(transport.read('s', 'c')).rejects.toBe('native failure');
        char.stopNotifications.mockRejectedValueOnce(new Error('already stopped'));
        const stop = await transport.subscribe('s', 'c', vi.fn());
        stop();
        await flush();
        server.connected = false;
        await expect(transport.read('s', 'c')).rejects.toThrow('not connected');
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
        'selects one supported native write mode: write=%s without=%s requested=%s expected=%s',
        async (write, without, requested, expected) => {
            const { char, transport } = setup();
            char.properties = { write, writeWithoutResponse: without };
            await transport.connect();
            const operation = transport.write('s', 'c', Uint8Array.of(7, 8), requested);
            if (expected === null) await expect(operation).rejects.toThrow('requested write mode');
            else await operation;
            expect(char.writeValueWithResponse).toHaveBeenCalledTimes(
                expected === 'response' ? 1 : 0,
            );
            expect(char.writeValueWithoutResponse).toHaveBeenCalledTimes(
                expected === 'without-response' ? 1 : 0,
            );
            await transport.disconnect();
        },
    );
    it('does not retry a write on another mode after the selected native call rejects', async () => {
        const { char, transport } = setup();
        char.properties = { write: true, writeWithoutResponse: true };
        await transport.connect();
        char.writeValueWithoutResponse.mockRejectedValueOnce(new Error('delivery uncertain'));
        await expect(transport.write('s', 'c', Uint8Array.of(1), false)).rejects.toThrow(
            'delivery uncertain',
        );
        expect(char.writeValueWithResponse).not.toHaveBeenCalled();
        expect(char.writeValueWithoutResponse).toHaveBeenCalledTimes(1);
        char.properties = { write: true, writeWithoutResponse: false };
        char.writeValueWithResponse.mockRejectedValueOnce(new Error('acknowledgement lost'));
        await expect(transport.write('s', 'c', Uint8Array.of(2), false)).rejects.toThrow(
            'acknowledgement lost',
        );
        expect(char.writeValueWithResponse).toHaveBeenCalledTimes(1);
        expect(char.writeValueWithoutResponse).toHaveBeenCalledTimes(1);
        await transport.disconnect();
    });
});

it('discovers GATT characteristics without reading, subscribing or writing, and distinguishes missing from failures', async () => {
    const { server, char, transport } = setup();
    await expect(transport.hasCharacteristic('s', 'c')).rejects.toThrow('not connected');
    await transport.connect();
    expect(await transport.hasCharacteristic('s', 'c')).toBe(true);
    server.getCharacteristic.mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'NotFoundError' }),
    );
    expect(await transport.hasCharacteristic('s', 'missing')).toBe(false);
    server.getCharacteristic.mockRejectedValueOnce(new Error('permission denied'));
    await expect(transport.hasCharacteristic('s', 'failure')).rejects.toThrow('permission denied');
    expect(char.readValue).not.toHaveBeenCalled();
    await transport.disconnect();
});

it('exposes an immutable complete GATT property snapshot without IO', async () => {
    const { transport, char, server } = setup();
    await expect(transport.getCharacteristicProperties('s', 'c')).rejects.toThrow('not connected');
    await transport.connect();
    expect(await transport.getCharacteristicProperties('s', 'c')).toBeNull();
    char.properties = { write: true, writeWithoutResponse: false };
    expect(await transport.getCharacteristicProperties('s', 'c')).toBeNull();
    char.properties = { read: true, write: true, writeWithoutResponse: false, notify: false };
    expect(await transport.getCharacteristicProperties('s', 'c')).toBeNull();
    char.properties = {
        read: true,
        write: false,
        writeWithoutResponse: true,
        notify: true,
        indicate: false,
    };
    const properties = await transport.getCharacteristicProperties('s', 'c');
    expect(properties).toEqual({
        read: true,
        write: false,
        writeWithoutResponse: true,
        notify: true,
        indicate: false,
    });
    expect(Object.isFrozen(properties)).toBe(true);
    char.properties = { read: true, write: true, writeWithoutResponse: true, indicate: true };
    expect(await transport.getCharacteristicProperties('s', 'c')).toBeNull();
    char.properties = { write: true, writeWithoutResponse: true, notify: true, indicate: true };
    expect(await transport.getCharacteristicProperties('s', 'c')).toBeNull();
    expect(char.readValue).not.toHaveBeenCalled();
    expect(char.startNotifications).not.toHaveBeenCalled();
    server.getCharacteristic.mockRejectedValueOnce(
        Object.assign(new Error('missing'), { name: 'NotFoundError' }),
    );
    await expect(transport.getCharacteristicProperties('s', 'missing')).rejects.toMatchObject({
        name: 'NotFoundError',
    });
    await transport.disconnect();
});
