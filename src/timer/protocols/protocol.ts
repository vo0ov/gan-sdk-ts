import type { BleTransport } from '../../transport/transport.js';
import type {
    TimerBattery,
    TimerLighting,
    TimerLightingOptions,
    TimerRecords,
    TimerState,
} from '../types.js';

export type TimerProtocolEvent =
    | { readonly type: 'state'; readonly state: TimerState; readonly time: number | null }
    | { readonly type: 'current'; readonly time: number | null }
    | { readonly type: 'lowBattery' }
    | { readonly type: 'desync' };

export interface GanTimerProtocol {
    readonly extended: boolean;
    initialize(transport: BleTransport, emit: (event: TimerProtocolEvent) => void): Promise<void>;
    dispose(): Promise<void>;
    readCurrent(): Promise<void>;
    readBattery(): Promise<TimerBattery | null>;
    readRecentTimes(): Promise<readonly number[]>;
    readAo5(): Promise<number | null>;
    readRecordCount(): Promise<number>;
    readRecords(): Promise<TimerRecords>;
    clearRecords(): Promise<void>;
    readLighting(): Promise<TimerLighting>;
    writeLighting(options: TimerLightingOptions): Promise<void>;
    setClock(date: Date): Promise<void>;
}
