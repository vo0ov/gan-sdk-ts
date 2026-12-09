import { Buffer } from 'node:buffer';
import {
    isNotFoundError,
    abortError,
    notConnectedError,
    notFoundError,
} from '../internal/errors.js';
import { deadline, SerialQueue } from '../internal/queue.js';
import { Signal } from '../internal/signal.js';
import type { Unsubscribe } from '../types.js';
import type { BleTransport, BleCharacteristicProperties } from './transport.js';

export interface NodeBleCharacteristic {
    readonly properties?: readonly string[] | undefined;
    readonly uuid: string;
    readAsync(): Promise<Uint8Array>;
    writeAsync(data: Buffer, withoutResponse: boolean): Promise<unknown>;
    subscribeAsync(): Promise<unknown>;
    unsubscribeAsync(): Promise<unknown>;
    on(event: 'data', listener: (data: Uint8Array, isNotification: boolean) => void): unknown;
    removeListener(
        event: 'data',
        listener: (data: Uint8Array, isNotification: boolean) => void,
    ): unknown;
}
export interface NodeBlePeripheral {
    readonly state: string;
    connectAsync(): Promise<unknown>;
    disconnectAsync(): Promise<unknown>;
    discoverSomeServicesAndCharacteristicsAsync(
        services: string[],
        characteristics: string[],
    ): Promise<{ characteristics: NodeBleCharacteristic[] }>;
    on(event: 'disconnect', listener: () => void): unknown;
    removeListener(event: 'disconnect', listener: () => void): unknown;
}
interface Notification {
    readonly characteristic: NodeBleCharacteristic;
    readonly signal: Signal<Uint8Array>;
    readonly listener: (data: Uint8Array, isNotification: boolean) => void;
    count: number;
}

function nobleUuid(value: string): string {
    const compact = value.replace(/-/g, '').toLowerCase();
    if (compact.length === 32 && compact.endsWith('00001000800000805f9b34fb')) {
        const short = compact.slice(0, 8);
        return short.startsWith('0000') ? short.slice(4) : short;
    }
    return compact;
}

export class NodeBleTransport implements BleTransport {
    readonly #peripheral: NodeBlePeripheral;
    readonly #queue = new SerialQueue();
    readonly #disconnected = new Signal<void>();
    readonly #characteristics = new Map<string, NodeBleCharacteristic>();
    readonly #notifications = new Map<string, Notification>();
    #epoch = 0;
    #active = false;
    #connecting: Promise<void> | null = null;
    #disconnecting: Promise<void> | null = null;

    constructor(peripheral: NodeBlePeripheral) {
        this.#peripheral = peripheral;
    }

    connect(): Promise<void> {
        if (this.#active && this.#peripheral.state === 'connected') return Promise.resolve();
        if (this.#connecting) return this.#connecting;
        const epoch = this.#epoch;
        const attempt = this.#queue.run(async () => {
            await this.#disconnecting;
            if (epoch !== this.#epoch) throw abortError();
            this.#clear();
            this.#peripheral.on('disconnect', this.#onDisconnect);
            try {
                if (this.#peripheral.state !== 'connected') {
                    await deadline(
                        this.#peripheral.connectAsync().then(() => {
                            if (epoch !== this.#epoch) {
                                if (!this.#active) void this.#stopNative().catch(() => undefined);
                                throw abortError();
                            }
                        }),
                    );
                }
                if (epoch !== this.#epoch) throw abortError();
                this.#active = true;
            } catch (error) {
                if (epoch === this.#epoch) {
                    ++this.#epoch;
                    this.#peripheral.removeListener('disconnect', this.#onDisconnect);
                    void this.#stopNative().catch(() => undefined);
                }
                throw error;
            }
        });
        this.#connecting = attempt;
        const finish = (): void => {
            if (this.#connecting === attempt) this.#connecting = null;
        };
        void attempt.then(finish, finish);
        return attempt;
    }

    disconnect(): Promise<void> {
        ++this.#epoch;
        this.#connecting = null;
        this.#clear();
        this.#peripheral.removeListener('disconnect', this.#onDisconnect);
        return this.#stopNative();
    }

    hasCharacteristic(service: string, characteristic: string): Promise<boolean> {
        return this.#run(async (epoch) => {
            try {
                await this.#characteristic(epoch, service, characteristic);
                return true;
            } catch (error) {
                if (isNotFoundError(error)) return false;
                throw error;
            }
        });
    }

    getCharacteristicProperties(
        service: string,
        characteristic: string,
    ): Promise<BleCharacteristicProperties | null> {
        return this.#run(async (epoch) => {
            const properties = (await this.#characteristic(epoch, service, characteristic))
                .properties;
            if (!properties) return null;
            return Object.freeze({
                read: properties.includes('read'),
                write: properties.includes('write'),
                writeWithoutResponse: properties.includes('writeWithoutResponse'),
                notify: properties.includes('notify'),
                indicate: properties.includes('indicate'),
            });
        });
    }

    read(service: string, characteristic: string): Promise<Uint8Array> {
        return this.#run(async (epoch) => {
            const target = await this.#characteristic(epoch, service, characteristic);
            return Uint8Array.from(await target.readAsync());
        });
    }

    write(
        service: string,
        characteristic: string,
        data: Uint8Array,
        withResponse: boolean,
    ): Promise<void> {
        const bytes = Buffer.from(data);
        return this.#run(async (epoch) => {
            const target = await this.#characteristic(epoch, service, characteristic);
            const properties = target.properties;
            let useResponse = withResponse;
            if (properties) {
                const canRespond = properties.includes('write');
                const canWriteWithoutResponse = properties.includes('writeWithoutResponse');
                if ((withResponse && !canRespond) || (!canRespond && !canWriteWithoutResponse)) {
                    throw new Error('BLE characteristic does not support the requested write mode');
                }
                if (!canWriteWithoutResponse) useResponse = true;
            }
            await target.writeAsync(bytes, !useResponse);
        });
    }

    subscribe(
        service: string,
        characteristic: string,
        callback: (data: Uint8Array) => void,
    ): Promise<Unsubscribe> {
        const key = `${nobleUuid(service)}/${nobleUuid(characteristic)}`;
        return this.#run(async (epoch) => {
            let record = this.#notifications.get(key);
            let stop: Unsubscribe;
            if (!record) {
                const target = await this.#characteristic(epoch, service, characteristic);
                const signal = new Signal<Uint8Array>();
                const listener = (data: Uint8Array, isNotification: boolean): void => {
                    if (isNotification) signal.emit(Uint8Array.from(data));
                };
                record = { characteristic: target, signal, listener, count: 1 };
                stop = signal.subscribe((data) => callback(data.slice()));
                this.#notifications.set(key, record);
                target.on('data', listener);
                try {
                    await target.subscribeAsync();
                    if (epoch !== this.#epoch) throw abortError();
                } catch (error) {
                    stop();
                    target.removeListener('data', listener);
                    if (this.#notifications.get(key) === record) this.#notifications.delete(key);
                    throw error;
                }
            } else {
                ++record.count;
                stop = record.signal.subscribe((data) => callback(data.slice()));
            }
            const subscribed = record;
            let active = true;
            return () => {
                if (!active) return;
                active = false;
                stop();
                if (--subscribed.count !== 0 || this.#notifications.get(key) !== subscribed) return;
                this.#notifications.delete(key);
                subscribed.characteristic.removeListener('data', subscribed.listener);
                void this.#run(async () => {
                    await subscribed.characteristic.unsubscribeAsync();
                }).catch(() => undefined);
            };
        });
    }

    onDisconnect(callback: () => void): Unsubscribe {
        return this.#disconnected.subscribe(callback);
    }

    readonly #onDisconnect = (): void => {
        ++this.#epoch;
        this.#connecting = null;
        this.#clear();
        this.#peripheral.removeListener('disconnect', this.#onDisconnect);
        this.#disconnected.emit();
    };

    #clear(): void {
        for (const record of this.#notifications.values())
            record.characteristic.removeListener('data', record.listener);
        this.#notifications.clear();
        this.#characteristics.clear();
        this.#active = false;
    }

    #stopNative(): Promise<void> {
        if (this.#disconnecting) return this.#disconnecting;
        const operation = this.#close();
        this.#disconnecting = operation;
        const finish = (): void => {
            this.#disconnecting = null;
        };
        void operation.then(finish, finish);
        return operation;
    }

    async #close(): Promise<void> {
        if (this.#peripheral.state !== 'disconnected')
            await deadline(this.#peripheral.disconnectAsync());
    }

    #run<T>(operation: (epoch: number) => Promise<T>): Promise<T> {
        const epoch = this.#epoch;
        return this.#queue.run(async () => {
            this.#assertConnected(epoch);
            try {
                const result = await deadline(operation(epoch));
                this.#assertConnected(epoch);
                return result;
            } catch (error) {
                if (
                    error instanceof Error &&
                    error.name === 'TimeoutError' &&
                    epoch === this.#epoch
                ) {
                    this.#onDisconnect();
                    void this.#stopNative().catch(() => undefined);
                }
                throw error;
            }
        });
    }

    #assertConnected(epoch: number): void {
        if (epoch !== this.#epoch) throw abortError();
        if (!this.#active || this.#peripheral.state !== 'connected') throw notConnectedError();
    }

    async #characteristic(
        epoch: number,
        service: string,
        characteristic: string,
    ): Promise<NodeBleCharacteristic> {
        const serviceId = nobleUuid(service);
        const characteristicId = nobleUuid(characteristic);
        const key = `${serviceId}/${characteristicId}`;
        const cached = this.#characteristics.get(key);
        if (cached) return cached;
        const result = await this.#peripheral.discoverSomeServicesAndCharacteristicsAsync(
            [serviceId],
            [characteristicId],
        );
        if (epoch !== this.#epoch) throw abortError();
        const target = result.characteristics.find(
            (value) => nobleUuid(value.uuid) === characteristicId,
        );
        if (!target) throw notFoundError(characteristic);
        this.#characteristics.set(key, target);
        return target;
    }
}
