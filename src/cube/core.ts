import { abortError, delay, withDeadline } from '../internal/connection.js';
import { UnsupportedFeatureError } from '../internal/errors.js';
import { Signal } from '../internal/signal.js';
import type { BleTransport } from '../transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../types.js';
import type { GanProtocol, ProtocolEvent } from './protocols/protocol.js';
import { solvedState, validateState } from './state/common.js';
import type { CubeMove, CubeState, Puzzle, Quaternion, SmartCube } from './types.js';

interface Attempt {
    readonly controller: AbortController;
    unsubscribe: Unsubscribe | null;
    cleanup: Promise<unknown[]> | null;
    revision: number;
    timestamp: number;
}

interface Connection {
    readonly controller: AbortController;
    attempt: Attempt | null;
}

export class CubeCore<P extends Puzzle = Puzzle> implements SmartCube<P> {
    readonly #transport: BleTransport;
    readonly #protocol: GanProtocol<P>;
    readonly #puzzle: P;
    readonly #moves = new Signal<CubeMove>();
    readonly #rotations = new Signal<Quaternion>();
    readonly #connections = new Signal<ConnectionState>();
    readonly #batteries = new Signal<number | null>();
    #connectionState: ConnectionState = 'disconnected';
    #state: CubeState<P> | null = null;
    #battery: number | null = null;
    #current: Connection | null = null;
    #operation: Promise<void> | null = null;
    #disconnecting: Promise<void> | null = null;
    #resetting: Promise<void> | null = null;
    #cleanupTail: Promise<unknown[]> = Promise.resolve([]);
    #batteryTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(transport: BleTransport, protocol: GanProtocol<P>) {
        this.#transport = transport;
        this.#protocol = protocol;
        this.#puzzle = protocol.puzzle;
    }

    get puzzle(): P {
        return this.#puzzle;
    }

    get connectionState(): ConnectionState {
        return this.#connectionState;
    }

    get state(): CubeState<P> | null {
        return this.#state;
    }

    get battery(): number | null {
        return this.#battery;
    }

    onMove(callback: (move: CubeMove) => void): Unsubscribe {
        return this.#moves.subscribe(callback);
    }

    onGyroscope(callback: (rotation: Quaternion) => void): Unsubscribe {
        return this.#rotations.subscribe(callback);
    }

    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#connections.subscribe(callback);
    }

    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#batteries.subscribe(callback);
    }

    connect(): Promise<void> {
        if (this.#disconnecting) return this.#disconnecting.then(() => this.connect());
        if (this.#operation) return this.#operation;
        if (this.#connectionState === 'connected') return Promise.resolve();
        if (this.#resetting) return this.#resetting;
        return this.#begin(false, null);
    }

    disconnect(): Promise<void> {
        if (this.#disconnecting) return this.#disconnecting;
        const connection = this.#current;
        if (!connection) return Promise.resolve();
        this.#current = null;
        this.#operation = null;
        this.#resetting = null;
        const operation = Promise.resolve().then(async () => {
            try {
                const failures = await this.#cleanup(connection.attempt);
                if (failures.length)
                    throw new AggregateError(failures, 'Failed to disconnect cleanly');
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

    resetState(): Promise<void> {
        if (this.#resetting) return this.#resetting;
        const connection = this.#current;
        const attempt = connection?.attempt;
        if (!connection || !attempt || this.#connectionState !== 'connected') {
            return Promise.reject(new Error('Cube is not connected'));
        }
        if (this.#protocol.resetSupported === false)
            return Promise.reject(new UnsupportedFeatureError('resetState'));
        const operation = Promise.resolve().then(async () => {
            try {
                this.#assertCurrent(connection, attempt);
                await withDeadline(() => this.#protocol.resetState(), attempt.controller.signal);
                const revision = attempt.revision;
                const state = await this.#readState(connection, attempt);
                if (attempt.revision !== revision) throw new Error('Cube moved while resetting');
                if (state.facelets !== solvedState(this.#puzzle).facelets) {
                    throw new Error('Cube did not confirm a solved state after reset');
                }
                this.#state = state;
                this.#setConnection('connected');
                this.#scheduleBattery(connection, attempt);
            } catch (error) {
                if (this.#isCurrent(connection, attempt)) this.#recover(connection);
                throw error;
            } finally {
                if (this.#resetting === operation) this.#resetting = null;
            }
        });
        this.#resetting = operation;
        this.#stopBattery();
        this.#state = null;
        this.#setConnection('reconnecting');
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
                    this.#assertCurrent(connection);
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
        this.#assertCurrent(connection);
        const attempt: Attempt = {
            controller: new AbortController(),
            unsubscribe: null,
            cleanup: null,
            revision: 0,
            timestamp: -Infinity,
        };
        connection.attempt = attempt;
        attempt.unsubscribe = this.#transport.onDisconnect(() => {
            if (!this.#isCurrent(connection, attempt)) return;
            const ready = this.#connectionState === 'connected' || this.#resetting !== null;
            attempt.controller.abort();
            if (ready) this.#recover(connection);
        });
        await withDeadline(() => this.#transport.connect(), attempt.controller.signal);
        this.#assertCurrent(connection, attempt);
        await withDeadline(
            () =>
                this.#protocol.initialize(this.#transport, (event) =>
                    this.#receive(connection, attempt, event),
                ),
            attempt.controller.signal,
        );
        this.#assertCurrent(connection, attempt);
        const revision = attempt.revision;
        const state = await this.#readState(connection, attempt);
        if (attempt.revision === revision) this.#state = state;
        await this.#readBattery(connection, attempt);
        this.#assertCurrent(connection, attempt);
        this.#setConnection('connected');
        this.#scheduleBattery(connection, attempt);
    }

    async #readState(connection: Connection, attempt: Attempt): Promise<CubeState<P>> {
        const state = await withDeadline(
            () => this.#protocol.readState(),
            attempt.controller.signal,
        );
        this.#assertCurrent(connection, attempt);
        if (state.puzzle !== this.#puzzle) throw new Error('Protocol returned the wrong puzzle');
        validateState(state);
        return Object.freeze({ puzzle: state.puzzle, facelets: state.facelets });
    }

    #receive(connection: Connection, attempt: Attempt, event: ProtocolEvent<P>): void {
        if (!this.#isCurrent(connection, attempt)) return;
        if (event.type === 'desync') {
            if (this.#connectionState === 'connected' || this.#resetting !== null)
                this.#recover(connection);
            else attempt.controller.abort();
            return;
        }
        if (event.type === 'gyroscope') {
            if (this.#connectionState !== 'connected') return;
            const { x, y, z, w } = event.rotation;
            const length = Math.hypot(x, y, z, w);
            if (!Number.isFinite(length) || length === 0) return;
            this.#rotations.emit(
                Object.freeze({ x: x / length, y: y / length, z: z / length, w: w / length }),
            );
            return;
        }
        if (this.#resetting) {
            attempt.revision++;
            return;
        }
        try {
            if (
                event.state.puzzle !== this.#puzzle ||
                !Number.isFinite(event.move.timestamp) ||
                event.move.timestamp < 0 ||
                event.move.timestamp < attempt.timestamp
            ) {
                throw new Error('Invalid protocol move');
            }
            validateState(event.state);
        } catch {
            if (this.#connectionState === 'connected') this.#recover(connection);
            else attempt.controller.abort();
            return;
        }
        attempt.revision++;
        attempt.timestamp = event.move.timestamp;
        this.#state = Object.freeze({ puzzle: event.state.puzzle, facelets: event.state.facelets });
        if (this.#connectionState === 'connected')
            this.#moves.emit(Object.freeze({ ...event.move }));
    }

    #recover(previous: Connection): void {
        previous.controller.abort();
        previous.attempt?.controller.abort();
        this.#resetting = null;
        void this.#begin(true, previous).catch(() => {
            // Automatic recovery reports exhaustion through connectionState.
        });
    }

    async #readBattery(connection: Connection, attempt: Attempt): Promise<void> {
        try {
            const battery = await withDeadline(
                () => this.#protocol.readBattery(),
                attempt.controller.signal,
                3000,
            );
            if (
                this.#isCurrent(connection, attempt) &&
                (battery === null || (Number.isInteger(battery) && battery >= 0 && battery <= 100))
            ) {
                this.#setBattery(battery);
            }
        } catch {
            // Battery is optional and its failure must not stop move notifications.
        }
    }

    #scheduleBattery(connection: Connection, attempt: Attempt): void {
        this.#stopBattery();
        if (!this.#isCurrent(connection, attempt) || this.#connectionState !== 'connected') return;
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

    #setBattery(battery: number | null): void {
        if (this.#battery === battery) return;
        this.#battery = battery;
        this.#batteries.emit(battery);
    }

    #setConnection(state: ConnectionState): void {
        if (this.#connectionState === state) return;
        this.#connectionState = state;
        this.#connections.emit(state);
    }

    #clearReadings(): void {
        this.#stopBattery();
        this.#state = null;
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

    #assertCurrent(connection: Connection, attempt?: Attempt): void {
        if (
            this.#current !== connection ||
            connection.controller.signal.aborted ||
            (attempt !== undefined && !this.#isCurrent(connection, attempt))
        ) {
            throw abortError();
        }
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
