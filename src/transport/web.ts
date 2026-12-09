import { isNotFoundError, abortError, notConnectedError } from '../internal/errors.js';
import { deadline, SerialQueue } from '../internal/queue.js';
import { Signal } from '../internal/signal.js';
import type { Unsubscribe } from '../types.js';
import type { BleTransport, BleCharacteristicProperties } from './transport.js';

export interface WebBleCharacteristic extends EventTarget {
    readonly properties?:
        | {
              readonly read?: boolean;
              readonly notify?: boolean;
              readonly indicate?: boolean;
              readonly write: boolean;
              readonly writeWithoutResponse: boolean;
          }
        | undefined;
    readonly value?: DataView | undefined;
    readValue(): Promise<DataView>;
    writeValueWithResponse(value: BufferSource): Promise<void>;
    writeValueWithoutResponse(value: BufferSource): Promise<void>;
    startNotifications(): Promise<unknown>;
    stopNotifications(): Promise<unknown>;
}
export interface WebBleService {
    getCharacteristic(uuid: string): Promise<WebBleCharacteristic>;
}
export interface WebBleServer {
    readonly connected: boolean;
    connect(): Promise<WebBleServer>;
    disconnect(): void;
    getPrimaryService(uuid: string): Promise<WebBleService>;
}
export interface WebBleDevice extends EventTarget {
    readonly gatt?: WebBleServer | undefined;
}
interface Notification {
    readonly characteristic: WebBleCharacteristic;
    readonly signal: Signal<Uint8Array>;
    readonly listener: EventListener;
    count: number;
}

export class WebBleTransport implements BleTransport {
    readonly #device: WebBleDevice;
    readonly #queue = new SerialQueue();
    readonly #disconnected = new Signal<void>();
    readonly #characteristics = new Map<string, WebBleCharacteristic>();
    readonly #notifications = new Map<string, Notification>();
    #epoch = 0;
    #server: WebBleServer | null = null;
    #connecting: Promise<void> | null = null;

    constructor(device: WebBleDevice) {
        this.#device = device;
    }

    connect(): Promise<void> {
        if (this.#server?.connected) return Promise.resolve();
        if (this.#connecting) return this.#connecting;
        const epoch = this.#epoch;
        const attempt = this.#queue.run(async () => {
            if (epoch !== this.#epoch) throw abortError();
            const gatt = this.#device.gatt;
            if (!gatt) throw new Error('Web Bluetooth GATT is unavailable');
            this.#clear();
            this.#device.addEventListener('gattserverdisconnected', this.#onDisconnect);
            try {
                const server = await deadline(
                    gatt.connect().then((value) => {
                        if (epoch !== this.#epoch) {
                            if (!this.#server) value.disconnect();
                            throw abortError();
                        }
                        return value;
                    }),
                );
                if (epoch !== this.#epoch) throw abortError();
                this.#server = server;
            } catch (error) {
                if (epoch === this.#epoch) {
                    ++this.#epoch;
                    this.#device.removeEventListener('gattserverdisconnected', this.#onDisconnect);
                    gatt.disconnect();
                }
                throw error;
            }
        });
        this.#connecting = attempt;
        void attempt.then(
            () => this.#finishConnect(attempt),
            () => this.#finishConnect(attempt),
        );
        return attempt;
    }

    async disconnect(): Promise<void> {
        ++this.#epoch;
        this.#connecting = null;
        this.#clear();
        this.#device.removeEventListener('gattserverdisconnected', this.#onDisconnect);
        this.#device.gatt?.disconnect();
    }

    hasCharacteristic(service: string, characteristic: string): Promise<boolean> {
        return this.#run(async (server, epoch) => {
            try {
                await this.#characteristic(server, epoch, service, characteristic);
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
        return this.#run(async (server, epoch) => {
            const properties = (await this.#characteristic(server, epoch, service, characteristic))
                .properties;
            if (
                !properties ||
                properties.read === undefined ||
                properties.notify === undefined ||
                properties.indicate === undefined
            )
                return null;
            return Object.freeze({
                read: properties.read,
                write: properties.write,
                writeWithoutResponse: properties.writeWithoutResponse,
                notify: properties.notify,
                indicate: properties.indicate,
            });
        });
    }

    read(service: string, characteristic: string): Promise<Uint8Array> {
        return this.#run(async (server, epoch) => {
            const value = await (
                await this.#characteristic(server, epoch, service, characteristic)
            ).readValue();
            return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
        });
    }

    write(
        service: string,
        characteristic: string,
        data: Uint8Array,
        withResponse: boolean,
    ): Promise<void> {
        const bytes = Uint8Array.from(data);
        return this.#run(async (server, epoch) => {
            const target = await this.#characteristic(server, epoch, service, characteristic);
            const properties = target.properties;
            let useResponse = withResponse;
            if (properties) {
                if (
                    (withResponse && !properties.write) ||
                    (!properties.write && !properties.writeWithoutResponse)
                ) {
                    throw new Error('BLE characteristic does not support the requested write mode');
                }
                if (!properties.writeWithoutResponse) useResponse = true;
            }
            if (useResponse) await target.writeValueWithResponse(bytes);
            else await target.writeValueWithoutResponse(bytes);
        });
    }

    subscribe(
        service: string,
        characteristic: string,
        callback: (data: Uint8Array) => void,
    ): Promise<Unsubscribe> {
        const key = `${service}/${characteristic}`;
        return this.#run(async (server, epoch) => {
            let record = this.#notifications.get(key);
            let stop: Unsubscribe;
            if (!record) {
                const target = await this.#characteristic(server, epoch, service, characteristic);
                const signal = new Signal<Uint8Array>();
                const listener: EventListener = () => {
                    const value = target.value;
                    if (value)
                        signal.emit(
                            new Uint8Array(
                                value.buffer,
                                value.byteOffset,
                                value.byteLength,
                            ).slice(),
                        );
                };
                record = { characteristic: target, signal, listener, count: 1 };
                stop = signal.subscribe((data) => callback(data.slice()));
                this.#notifications.set(key, record);
                target.addEventListener('characteristicvaluechanged', listener);
                try {
                    await target.startNotifications();
                    if (epoch !== this.#epoch) throw abortError();
                } catch (error) {
                    stop();
                    target.removeEventListener('characteristicvaluechanged', listener);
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
                subscribed.characteristic.removeEventListener(
                    'characteristicvaluechanged',
                    subscribed.listener,
                );
                void this.#run(async () => {
                    await subscribed.characteristic.stopNotifications();
                }).catch(() => undefined);
            };
        });
    }

    onDisconnect(callback: () => void): Unsubscribe {
        return this.#disconnected.subscribe(callback);
    }

    #finishConnect(attempt: Promise<void>): void {
        if (this.#connecting === attempt) this.#connecting = null;
    }

    readonly #onDisconnect = (): void => {
        ++this.#epoch;
        this.#connecting = null;
        this.#clear();
        this.#device.removeEventListener('gattserverdisconnected', this.#onDisconnect);
        this.#disconnected.emit();
    };

    #clear(): void {
        for (const record of this.#notifications.values()) {
            record.characteristic.removeEventListener(
                'characteristicvaluechanged',
                record.listener,
            );
        }
        this.#notifications.clear();
        this.#characteristics.clear();
        this.#server = null;
    }

    #run<T>(operation: (server: WebBleServer, epoch: number) => Promise<T>): Promise<T> {
        const epoch = this.#epoch;
        return this.#queue.run(async () => {
            const server = this.#assertConnected(epoch);
            try {
                const result = await deadline(operation(server, epoch));
                this.#assertConnected(epoch);
                return result;
            } catch (error) {
                if (
                    error instanceof Error &&
                    error.name === 'TimeoutError' &&
                    epoch === this.#epoch
                ) {
                    this.#onDisconnect();
                    server.disconnect();
                }
                throw error;
            }
        });
    }

    #assertConnected(epoch: number): WebBleServer {
        if (epoch !== this.#epoch) throw abortError();
        if (!this.#server?.connected) throw notConnectedError();
        return this.#server;
    }

    async #characteristic(
        server: WebBleServer,
        epoch: number,
        service: string,
        characteristic: string,
    ): Promise<WebBleCharacteristic> {
        const key = `${service}/${characteristic}`;
        const cached = this.#characteristics.get(key);
        if (cached) return cached;
        const target = await (
            await server.getPrimaryService(service)
        ).getCharacteristic(characteristic);
        if (epoch !== this.#epoch) throw abortError();
        this.#characteristics.set(key, target);
        return target;
    }
}
