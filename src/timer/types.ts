import type { ConnectionState, RGB, Unsubscribe } from '../types.js';
export type { RGB } from '../types.js';

export type TimerState =
    'ready' | 'handsOff' | 'running' | 'stopped' | 'idle' | 'handsOn' | 'finished';
export type TimerLightLevel = 1 | 2 | 3;

export interface TimerLightingOptions {
    readonly brightness: TimerLightLevel;
    readonly effect: TimerLightLevel;
    readonly touchColor: RGB;
    readonly timingColor: RGB;
}
export interface TimerLightingPreset {
    readonly mode: number;
    readonly touchColor: RGB;
    readonly timingColor: RGB;
}
export interface TimerLighting {
    readonly current: number;
    readonly presets: readonly TimerLightingPreset[];
}
export interface TimerBattery {
    readonly voltage: number;
    readonly type: number;
    readonly percent: number;
}
export interface TimerRecord {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
    readonly second: number;
    readonly time: number;
}
export interface TimerRecords {
    readonly expectedCount: number;
    readonly records: readonly TimerRecord[];
    readonly verification: 'count-only';
}

export interface SmartTimer {
    readonly connectionState: ConnectionState;
    readonly state: TimerState | null;
    readonly elapsed: number | null;
    readonly lowBatteryWarning: boolean;
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    getRecentTimes(): Promise<readonly number[]>;
    getAo5(): Promise<number | null>;
    onStateChange(callback: (state: TimerState | null) => void): Unsubscribe;
    onStart(callback: () => void): Unsubscribe;
    onStop(callback: (time: number) => void): Unsubscribe;
    onButton(callback: () => void): Unsubscribe;
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe;
    onLowBattery(callback: () => void): Unsubscribe;
}

export interface SmartTimerV2 extends SmartTimer {
    readonly battery: number | null;
    readonly batteryInfo: TimerBattery | null;
    getRecordCount(): Promise<number>;
    getRecords(): Promise<TimerRecords>;
    clearRecords(options: { readonly confirmDeletion: true }): Promise<void>;
    getLighting(): Promise<TimerLighting>;
    setLighting(options: TimerLightingOptions): Promise<void>;
    setClock(date: Date): Promise<void>;
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe;
}
