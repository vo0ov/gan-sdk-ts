import type { BleTransport } from '../transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../types.js';
import { TimerCore } from './core.js';
import { TimerProtocolSession } from './protocols/shared.js';
import type {
    SmartTimer,
    SmartTimerV2,
    TimerBattery,
    TimerLighting,
    TimerLightingOptions,
    TimerRecords,
    TimerState,
} from './types.js';

export class GanTimerV1 implements SmartTimer {
    readonly #core: TimerCore;
    constructor(transport: BleTransport) {
        this.#core = new TimerCore(transport, new TimerProtocolSession(false));
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): TimerState | null {
        return this.#core.state;
    }
    get elapsed(): number | null {
        return this.#core.elapsed;
    }
    get lowBatteryWarning(): boolean {
        return this.#core.lowBatteryWarning;
    }
    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    getRecentTimes(): Promise<readonly number[]> {
        return this.#core.getRecentTimes();
    }
    getAo5(): Promise<number | null> {
        return this.#core.getAo5();
    }
    onStateChange(callback: (state: TimerState | null) => void): Unsubscribe {
        return this.#core.onStateChange(callback);
    }
    onStart(callback: () => void): Unsubscribe {
        return this.#core.onStart(callback);
    }
    onStop(callback: (time: number) => void): Unsubscribe {
        return this.#core.onStop(callback);
    }
    onButton(callback: () => void): Unsubscribe {
        return this.#core.onButton(callback);
    }
    onLowBattery(callback: () => void): Unsubscribe {
        return this.#core.onLowBattery(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}

export class GanTimerV2 implements SmartTimerV2 {
    readonly #core: TimerCore;
    constructor(transport: BleTransport) {
        this.#core = new TimerCore(transport, new TimerProtocolSession(true));
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): TimerState | null {
        return this.#core.state;
    }
    get elapsed(): number | null {
        return this.#core.elapsed;
    }
    get battery(): number | null {
        return this.#core.battery;
    }
    get batteryInfo(): TimerBattery | null {
        return this.#core.batteryInfo;
    }
    get lowBatteryWarning(): boolean {
        return this.#core.lowBatteryWarning;
    }
    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    getRecentTimes(): Promise<readonly number[]> {
        return this.#core.getRecentTimes();
    }
    getAo5(): Promise<number | null> {
        return this.#core.getAo5();
    }
    getRecordCount(): Promise<number> {
        return this.#core.getRecordCount();
    }
    getRecords(): Promise<TimerRecords> {
        return this.#core.getRecords();
    }
    clearRecords(options: { readonly confirmDeletion: true }): Promise<void> {
        return this.#core.clearRecords(options);
    }
    getLighting(): Promise<TimerLighting> {
        return this.#core.getLighting();
    }
    setLighting(options: TimerLightingOptions): Promise<void> {
        return this.#core.setLighting(options);
    }
    setClock(date: Date): Promise<void> {
        return this.#core.setClock(date);
    }
    onStateChange(callback: (state: TimerState | null) => void): Unsubscribe {
        return this.#core.onStateChange(callback);
    }
    onStart(callback: () => void): Unsubscribe {
        return this.#core.onStart(callback);
    }
    onStop(callback: (time: number) => void): Unsubscribe {
        return this.#core.onStop(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#core.onBatteryChange(callback);
    }
    onButton(callback: () => void): Unsubscribe {
        return this.#core.onButton(callback);
    }
    onLowBattery(callback: () => void): Unsubscribe {
        return this.#core.onLowBattery(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}
