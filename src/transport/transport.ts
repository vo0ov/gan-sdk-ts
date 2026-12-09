import type { Unsubscribe } from '../types.js';
export interface BleCharacteristicProperties {
    readonly read: boolean;
    readonly write: boolean;
    readonly writeWithoutResponse: boolean;
    readonly notify: boolean;
    readonly indicate: boolean;
}

export interface BleTransport {
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    hasCharacteristic(service: string, characteristic: string): Promise<boolean>;
    getCharacteristicProperties?(
        service: string,
        characteristic: string,
    ): Promise<BleCharacteristicProperties | null>;
    read(service: string, characteristic: string): Promise<Uint8Array>;
    write(
        service: string,
        characteristic: string,
        data: Uint8Array,
        withResponse: boolean,
    ): Promise<void>;
    subscribe(
        service: string,
        characteristic: string,
        callback: (data: Uint8Array) => void,
    ): Promise<Unsubscribe>;
    onDisconnect(callback: () => void): Unsubscribe;
}
