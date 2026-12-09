import { delay, withDeadline } from '../internal/connection.js';
import { abortError } from '../internal/errors.js';
import { Signal } from '../internal/signal.js';
import type { BleTransport } from '../transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../types.js';
import type { GanTimerProtocol, TimerProtocolEvent } from './protocols/protocol.js';
import type {
    SmartTimerV2,
    TimerBattery,
    TimerLighting,
    TimerLightingOptions,
    TimerRecords,
    TimerState,
} from './types.js';

interface Attempt {
    readonly controller: AbortController;
    unsubscribe: Unsubscribe | null;
    cleanup: Promise<unknown[]> | null;
}
interface Connection {
    readonly controller: AbortController;
    attempt: Attempt | null;
}
interface Timing {
    readonly time: number;
    readonly at: number;
}

export class TimerCore implements SmartTimerV2 {
    readonly #transport: BleTransport;
    readonly #protocol: GanTimerProtocol;
    readonly #states = new Signal<TimerState | null>();
    readonly #starts = new Signal<void>();
    readonly #stops = new Signal<number>();
    readonly #buttons = new Signal<void>();
    readonly #connections = new Signal<ConnectionState>();
    readonly #lowBattery = new Signal<void>();
    readonly #batteries = new Signal<number | null>();
    #connectionState: ConnectionState = 'disconnected';
    #state: TimerState | null = null;
    #timing: Timing | null = null;
    #reportedStop = false;
    #batteryInfo: TimerBattery | null = null;
    #lowBatteryWarning = false;
    #current: Connection | null = null;
    #operation: Promise<void> | null = null;
    #disconnecting: Promise<void> | null = null;
    #cleanupTail: Promise<unknown[]> = Promise.resolve([]);
    #batteryTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(transport: BleTransport, protocol: GanTimerProtocol) {
        this.#transport = transport;
        this.#protocol = protocol;
    }

    get connectionState(): ConnectionState {
        return this.#connectionState;
    }
    get state(): TimerState | null {
        return this.#state;
    }
    get elapsed(): number | null {
        const timing = this.#timing;
        if (!timing) return null;
        return this.#state === 'running'
            ? timing.time + Math.max(0, Math.floor(performance.now() - timing.at))
            : timing.time;
    }
    get battery(): number | null {
        return this.#batteryInfo?.percent ?? null;
    }
    get batteryInfo(): TimerBattery | null {
        return this.#batteryInfo;
    }
    get lowBatteryWarning(): boolean {
        return this.#lowBatteryWarning;
    }

    onStateChange(callback: (state: TimerState | null) => void): Unsubscribe {
        return this.#states.subscribe(callback);
    }
    onStart(callback: () => void): Unsubscribe {
        return this.#starts.subscribe(callback);
    }
    onStop(callback: (time: number) => void): Unsubscribe {
        return this.#stops.subscribe(callback);
    }
    onButton(callback: () => void): Unsubscribe {
        return this.#buttons.subscribe(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#connections.subscribe(callback);
    }
    onLowBattery(callback: () => void): Unsubscribe {
        return this.#lowBattery.subscribe(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#batteries.subscribe(callback);
    }

    getRecentTimes(): Promise<readonly number[]> {
        return this.#invoke(() => this.#protocol.readRecentTimes());
    }
    getAo5(): Promise<number | null> {
        return this.#invoke(() => this.#protocol.readAo5());
    }
    getRecordCount(): Promise<number> {
        return this.#invoke(() => this.#protocol.readRecordCount());
    }
    getRecords(): Promise<TimerRecords> {
        return this.#invoke(() => this.#protocol.readRecords());
    }
    clearRecords(options: { readonly confirmDeletion: true }): Promise<void> {
        if (options?.confirmDeletion !== true)
            return Promise.reject(new Error('Confirm deletion of GAN timer records'));
        return this.#invoke(() => this.#protocol.clearRecords());
    }
    getLighting(): Promise<TimerLighting> {
        return this.#invoke(() => this.#protocol.readLighting());
    }
    setLighting(options: TimerLightingOptions): Promise<void> {
        return this.#invoke(() => this.#protocol.writeLighting(options));
    }
    setClock(date: Date): Promise<void> {
        return this.#invoke(() => this.#protocol.setClock(date));
    }

    async #invoke<T>(operation: () => Promise<T>): Promise<T> {
        const connection = this.#current;
        const attempt = connection?.attempt;
        if (!connection || !attempt || this.#connectionState !== 'connected')
            throw new Error('GAN timer is not connected');
        const result = await operation();
        this.#assert(connection, attempt);
        return result;
    }

    connect(): Promise<void> {
        if (this.#disconnecting) return this.#disconnecting.then(() => this.connect());
        if (this.#operation) return this.#operation;
        if (this.#connectionState === 'connected') return Promise.resolve();
        return this.#begin(false, null);
    }

    disconnect(): Promise<void> {
        if (this.#disconnecting) return this.#disconnecting;
        const connection = this.#current;
        if (!connection) return Promise.resolve();
        this.#current = null;
        this.#operation = null;
        const operation = Promise.resolve().then(async () => {
            try {
                const failures = await this.#cleanup(connection.attempt);
                if (failures.length)
                    throw new AggregateError(failures, 'Failed to disconnect GAN timer cleanly');
            } finally {
                this.#disconnecting = null;
            }
        });
        this.#disconnecting = operation;
        connection.controller.abort();
        connection.attempt?.controller.abort();
        this.#clearReadings();
        this.#setConnection('disconnected');
        return operation;
    }

    #begin(retry: boolean, previous: Connection | null): Promise<void> {
        const connection: Connection = { controller: new AbortController(), attempt: null };
        this.#current = connection;
        const operation = Promise.resolve().then(async () => {
            try {
                if (previous) await this.#cleanup(previous.attempt);
                let failure: unknown;
                for (const milliseconds of retry ? [0, 250, 500, 1000, 2000] : [0]) {
                    this.#assert(connection);
                    if (milliseconds) await delay(milliseconds, connection.controller.signal);
                    try {
                        await this.#open(connection);
                        return;
                    } catch (error) {
                        failure = error;
                        if (this.#current !== connection) throw error;
                        this.#clearReadings();
                        await this.#cleanup(connection.attempt);
                    }
                }
                throw failure;
            } catch (error) {
                if (this.#current === connection) {
                    this.#current = null;
                    connection.controller.abort();
                    this.#clearReadings();
                    this.#setConnection('disconnected');
                }
                throw error;
            } finally {
                if (this.#operation === operation) this.#operation = null;
            }
        });
        this.#operation = operation;
        this.#clearReadings();
        if (this.#current === connection)
            this.#setConnection(retry ? 'reconnecting' : 'connecting');
        return operation;
    }

    async #open(connection: Connection): Promise<void> {
        await this.#cleanupTail;
        this.#assert(connection);
        const attempt: Attempt = {
            controller: new AbortController(),
            unsubscribe: null,
            cleanup: null,
        };
        connection.attempt = attempt;
        attempt.unsubscribe = this.#transport.onDisconnect(() => {
            if (!this.#isCurrent(connection, attempt)) return;
            const ready = this.#connectionState === 'connected';
            attempt.controller.abort();
            if (ready) this.#recover(connection);
        });
        await withDeadline(() => this.#transport.connect(), attempt.controller.signal);
        this.#assert(connection, attempt);
        await withDeadline(
            () =>
                this.#protocol.initialize(this.#transport, (event) =>
                    this.#receive(connection, attempt, event),
                ),
            attempt.controller.signal,
        );
        this.#assert(connection, attempt);
        try {
            await withDeadline(() => this.#protocol.readCurrent(), attempt.controller.signal, 4000);
        } catch {
            // The timer may only expose live events; no initial timing is fabricated.
        }
        this.#assert(connection, attempt);
        if (this.#protocol.extended) {
            await this.#readBattery(connection, attempt);
            this.#assert(connection, attempt);
        }
        this.#setConnection('connected');
        if (this.#protocol.extended) this.#scheduleBattery(connection, attempt);
    }

    #receive(connection: Connection, attempt: Attempt, event: TimerProtocolEvent): void {
        if (!this.#isCurrent(connection, attempt)) return;
        if (event.type === 'desync') {
            if (this.#connectionState === 'connected') this.#recover(connection);
            else attempt.controller.abort();
            return;
        }
        if (event.type === 'lowBattery') {
            this.#lowBatteryWarning = true;
            if (this.#connectionState === 'connected') this.#lowBattery.emit(undefined);
            return;
        }
        const before = this.#state;
        if (event.type === 'current') {
            if (before !== null && before !== 'running') return;
            if (event.time !== null) this.#advanceRunningTime(event.time);
            this.#setState('running');
            return;
        }
        let start = false;
        let stop: number | null = null;
        const state = event.state;
        if (state === 'running') {
            if (before !== 'running') {
                this.#timing = {
                    time: event.time ?? 0,
                    at: performance.now(),
                };
            } else if (event.time !== null) {
                this.#advanceRunningTime(event.time);
            }
            start = before !== 'running';
            this.#reportedStop = false;
        } else if (state === 'stopped') {
            if (event.time !== null) {
                this.#timing = { time: event.time, at: performance.now() };
                if (!this.#reportedStop) stop = event.time;
                this.#reportedStop = true;
            } else if (before !== 'stopped') {
                this.#timing = null;
            }
        } else if (state === 'idle') {
            this.#timing = { time: 0, at: performance.now() };
            this.#reportedStop = false;
        } else if (before === 'running') {
            this.#timing = null;
        }
        this.#setState(state, true);
        if (!this.#isCurrent(connection, attempt) || this.#connectionState !== 'connected') return;
        if (start) this.#starts.emit(undefined);
        if (stop !== null) this.#stops.emit(stop);
        if (state === 'idle') this.#buttons.emit(undefined);
    }

    #advanceRunningTime(time: number): void {
        if (time > (this.elapsed ?? -1)) this.#timing = { time, at: performance.now() };
    }

    #recover(previous: Connection): void {
        previous.controller.abort();
        previous.attempt?.controller.abort();
        void this.#begin(true, previous).catch(() => undefined);
    }

    async #readBattery(connection: Connection, attempt: Attempt): Promise<void> {
        try {
            const battery =
                this.#connectionState === 'connected'
                    ? await this.#protocol.readBattery()
                    : await withDeadline(
                          () => this.#protocol.readBattery(),
                          attempt.controller.signal,
                          4000,
                      );
            if (!this.#isCurrent(connection, attempt)) return;
            this.#setBattery(battery);
        } catch {
            // Battery is optional.
        }
    }

    #scheduleBattery(connection: Connection, attempt: Attempt): void {
        if (!this.#isCurrent(connection, attempt) || this.#connectionState !== 'connected') return;
        this.#stopBattery();
        this.#batteryTimer = setTimeout(() => {
            this.#batteryTimer = null;
            void this.#readBattery(connection, attempt).then(() =>
                this.#scheduleBattery(connection, attempt),
            );
        }, 60_000);
    }

    #stopBattery(): void {
        if (this.#batteryTimer !== null) {
            clearTimeout(this.#batteryTimer);
            this.#batteryTimer = null;
        }
    }

    #setBattery(value: TimerBattery | null): void {
        const before = this.battery;
        this.#batteryInfo = value;
        if (before !== this.battery) this.#batteries.emit(this.battery);
    }

    #setState(value: TimerState | null, notify = false): void {
        if (!notify && this.#state === value) return;
        this.#state = value;
        this.#states.emit(value);
    }

    #setConnection(value: ConnectionState): void {
        this.#connectionState = value;
        this.#connections.emit(value);
    }

    #clearReadings(): void {
        this.#stopBattery();
        this.#timing = null;
        this.#reportedStop = false;
        this.#lowBatteryWarning = false;
        this.#setState(null);
        this.#setBattery(null);
    }

    #isCurrent(connection: Connection, attempt: Attempt): boolean {
        return (
            this.#current === connection &&
            !connection.controller.signal.aborted &&
            connection.attempt === attempt &&
            !attempt.controller.signal.aborted
        );
    }

    #assert(connection: Connection, attempt?: Attempt): void {
        if (
            this.#current !== connection ||
            connection.controller.signal.aborted ||
            (attempt !== undefined && !this.#isCurrent(connection, attempt))
        )
            throw abortError();
    }

    #cleanup(attempt: Attempt | null): Promise<unknown[]> {
        if (!attempt) return this.#cleanupTail.then(() => []);
        if (attempt.cleanup) return attempt.cleanup;
        attempt.controller.abort();
        const cleanup = this.#cleanupTail.then(async () => {
            const failures: unknown[] = [];
            try {
                attempt.unsubscribe?.();
            } catch (error) {
                failures.push(error);
            }
            const signal = new AbortController().signal;
            const results = await Promise.allSettled([
                withDeadline(() => this.#protocol.dispose(), signal, 3000),
                withDeadline(() => this.#transport.disconnect(), signal, 3000),
            ]);
            for (const result of results)
                if (result.status === 'rejected') failures.push(result.reason);
            return failures;
        });
        attempt.cleanup = cleanup;
        this.#cleanupTail = cleanup;
        return cleanup;
    }
}
