import type { Unsubscribe } from '../types.js';
export interface BleTransport {
    connect(): Promise<void>;
    disconnect(): Promise<void>;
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
