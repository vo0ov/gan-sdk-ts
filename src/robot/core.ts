import { delay, withDeadline } from '../internal/connection.js';
import { abortError } from '../internal/errors.js';
import { Signal } from '../internal/signal.js';
import type { BleTransport } from '../transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../types.js';
import type { Move } from '../cube/types.js';
import { compileRobotMoves, validateMove } from './compiler.js';
import { RobotProtocolSession } from './protocols/shared.js';
import { encodeMoves, PACKET_MOVES } from './protocols/codec.js';
import type { RobotProtocolEvent } from './protocols/codec.js';
import type { RobotProtocol } from './protocols/protocol.js';
import type {
    RobotExecution,
    RobotExecutionOptions,
    RobotMove,
    RobotLightingColor,
    RobotState,
    RobotStateV2,
} from './types.js';

type Sensors = Pick<RobotStateV2, 'lighting' | 'clawReady'>;
const unknownSensors: Sensors = Object.freeze({
    lighting: null,
    clawReady: null,
});
const pollInterval = 50;
const progressTimeout = 15_000;

interface Attempt {
    readonly controller: AbortController;
    unsubscribe: Unsubscribe | null;
    cleanup: Promise<unknown[]> | null;
    protocol: RobotProtocol | null;
    remaining: number | null;
    sensors: Sensors;
}
interface Connection {
    readonly controller: AbortController;
    attempt: Attempt | null;
}
interface Active {
    readonly attempt: Attempt;
    readonly protocol: RobotProtocol;
    readonly signal: AbortSignal;
}

export class RobotCore<S extends RobotState> {
    readonly #transport: BleTransport;
    readonly #connections = new Signal<ConnectionState>();
    readonly #states = new Signal<S | null>();
    readonly #executions = new Signal<RobotExecution>();
    readonly #buttons = new Signal<void>();
    #connectionState: ConnectionState = 'disconnected';
    #state: S | null = null;
    #lastExecution: RobotExecution | null = null;
    #current: Connection | null = null;
    #operation: Promise<void> | null = null;
    #disconnecting: Promise<void> | null = null;
    #cleanupTail: Promise<unknown[]> = Promise.resolve([]);
    #pollTimer: ReturnType<typeof setTimeout> | null = null;
    #busy = false;
    #pending = false;
    #uncertain = false;
    #writing: Promise<void> | null = null;

    readonly #extended: boolean;
    readonly #project: (state: RobotStateV2) => S;

    constructor(transport: BleTransport, extended: boolean, project: (state: RobotStateV2) => S) {
        this.#transport = transport;
        this.#extended = extended;
        this.#project = project;
    }

    get connectionState(): ConnectionState {
        return this.#connectionState;
    }
    get state(): S | null {
        return this.#state;
    }
    get lastExecution(): RobotExecution | null {
        return this.#lastExecution;
    }

    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#connections.subscribe(callback);
    }
    onStateChange(callback: (state: S | null) => void): Unsubscribe {
        return this.#states.subscribe(callback);
    }
    onExecutionChange(callback: (execution: RobotExecution) => void): Unsubscribe {
        return this.#executions.subscribe(callback);
    }
    onButton(callback: () => void): Unsubscribe {
        return this.#buttons.subscribe(callback);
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
                    throw new AggregateError(failures, 'Failed to disconnect GAN robot cleanly');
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
            protocol: null,
            remaining: null,
            sensors: unknownSensors,
        };
        connection.attempt = attempt;
        const signal = attempt.controller.signal;
        attempt.unsubscribe = this.#transport.onDisconnect(() => {
            if (!this.#isCurrent(attempt)) return;
            const ready = this.#connectionState === 'connected';
            attempt.controller.abort();
            if (ready) this.#recover(connection);
        });
        await withDeadline(() => this.#transport.connect(), signal);
        this.#assert(connection, attempt);
        const protocol = new RobotProtocolSession(this.#transport, signal, this.#extended);
        attempt.protocol = protocol;
        await withDeadline(
            () => protocol.initialize((event) => this.#receive(attempt, event)),
            signal,
        );
        this.#assert(connection, attempt);
        attempt.remaining = await withDeadline(() => protocol.readRemaining(signal), signal, 8000);
        this.#assert(connection, attempt);
        this.#publishState(attempt);
        this.#assert(connection, attempt);
        this.#setConnection('connected');
        this.#schedulePoll(connection, attempt, protocol);
    }

    #receive(attempt: Attempt, event: RobotProtocolEvent): void {
        if (event.type === 'button') {
            if (this.#connectionState === 'connected') this.#buttons.emit(undefined);
            return;
        }
        attempt.sensors =
            event.type === 'status'
                ? {
                      lighting: event.lighting,
                      clawReady: event.clawReady,
                  }
                : unknownSensors;
        if (this.#connectionState === 'connected') this.#publishState(attempt);
    }

    #recover(connection: Connection): void {
        connection.controller.abort();
        connection.attempt?.controller.abort();
        void this.#begin(true, connection).catch(() => undefined);
    }

    #schedulePoll(connection: Connection, attempt: Attempt, protocol: RobotProtocol): void {
        if (!this.#isCurrent(attempt) || this.#connectionState !== 'connected') return;
        this.#pollTimer = setTimeout(() => {
            this.#pollTimer = null;
            void this.#poll(connection, attempt, protocol);
        }, 400);
    }

    async #poll(connection: Connection, attempt: Attempt, protocol: RobotProtocol): Promise<void> {
        try {
            if (!this.#busy && !this.#writing) {
                await this.#readQueue(
                    { attempt, protocol, signal: attempt.controller.signal },
                    performance.now() + 8000,
                );
            }
        } catch {
            if (this.#isCurrent(attempt)) this.#recover(connection);
        }
        this.#schedulePoll(connection, attempt, protocol);
    }

    #stopPoll(): void {
        if (this.#pollTimer !== null) {
            clearTimeout(this.#pollTimer);
            this.#pollTimer = null;
        }
    }

    #setConnection(value: ConnectionState): void {
        this.#connectionState = value;
        this.#connections.emit(value);
    }

    #setState(value: S | null): void {
        if (JSON.stringify(this.#state) === JSON.stringify(value)) return;
        this.#state = value;
        this.#states.emit(value);
    }

    #publishState(attempt: Attempt): void {
        this.#setState(
            Object.freeze(
                this.#project({
                    motion: this.#uncertain
                        ? 'uncertain'
                        : this.#pending || attempt.remaining !== 0
                          ? 'moving'
                          : 'idle',
                    movesRemaining: attempt.remaining,
                    ...attempt.sensors,
                }),
            ),
        );
    }

    #setExecution(value: RobotExecution): RobotExecution {
        const snapshot = Object.freeze(value);
        this.#lastExecution = snapshot;
        this.#executions.emit(snapshot);
        return snapshot;
    }

    #markUncertain(): void {
        const previous = this.#lastExecution;
        if (!previous || !this.#pending || this.#uncertain) return;
        this.#uncertain = true;
        this.#setExecution({ ...previous, completed: false, uncertain: true });
    }

    #clearReadings(): void {
        this.#stopPoll();
        this.#markUncertain();
        this.#setState(null);
    }

    #isCurrent(attempt: Attempt): boolean {
        return this.#current?.attempt === attempt && !attempt.controller.signal.aborted;
    }

    #assert(connection: Connection, attempt?: Attempt): void {
        if (
            this.#current !== connection ||
            connection.controller.signal.aborted ||
            (attempt !== undefined && !this.#isCurrent(attempt))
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
                withDeadline(
                    async () => {
                        await attempt.protocol?.dispose();
                    },
                    signal,
                    3000,
                ),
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

    #active(external?: AbortSignal): Active {
        const attempt = this.#current?.attempt;
        if (this.#connectionState !== 'connected' || !attempt || !attempt.protocol)
            throw new Error('GAN robot is not connected');
        const signal =
            external === undefined
                ? attempt.controller.signal
                : AbortSignal.any([attempt.controller.signal, external]);
        return { attempt, protocol: attempt.protocol, signal };
    }

    #ensure(active: Active): void {
        if (!this.#isCurrent(active.attempt) || active.signal.aborted) throw abortError();
    }

    async #exclusive<T>(
        operation: (active: Active) => Promise<T>,
        external?: AbortSignal,
    ): Promise<T> {
        const active = this.#active(external);
        this.#ensure(active);
        if (this.#busy) throw new Error('Another GAN robot operation is running');
        this.#busy = true;
        try {
            const result = await operation(active);
            this.#ensure(active);
            return result;
        } finally {
            this.#busy = false;
        }
    }

    #budget(deadline: number): number {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('Robot queue progress timed out');
        return Math.min(8000, remaining);
    }

    async #readQueue(active: Active, deadline: number): Promise<number> {
        this.#ensure(active);
        const remaining = await withDeadline(
            () => active.protocol.readRemaining(active.signal),
            active.signal,
            this.#budget(deadline),
        );
        this.#ensure(active);
        active.attempt.remaining = remaining;
        this.#publishState(active.attempt);
        this.#ensure(active);
        return remaining;
    }

    async #drain(active: Active, afterWrite: boolean): Promise<void> {
        const started = performance.now();
        let deadline = started + progressTimeout;
        let lowestPositive = PACKET_MOVES + 1;
        let seenZero = false;
        let zeroes = 0;
        let seenBusy = false;
        for (;;) {
            const remaining = await this.#readQueue(active, deadline);
            if (remaining === 0) {
                if (!seenZero) {
                    seenZero = true;
                    deadline = performance.now() + progressTimeout;
                }
                ++zeroes;
                const count = afterWrite && !seenBusy ? 5 : 2;
                if (zeroes >= count && (!afterWrite || performance.now() - started >= 200)) return;
            } else {
                if (remaining < lowestPositive) {
                    lowestPositive = remaining;
                    deadline = performance.now() + progressTimeout;
                }
                seenBusy = true;
                zeroes = 0;
            }
            await delay(Math.min(pollInterval, this.#budget(deadline)), active.signal);
        }
    }

    async #submit(active: Active, packet: Uint8Array): Promise<void> {
        this.#ensure(active);
        active.attempt.remaining = null;
        this.#publishState(active.attempt);
        this.#ensure(active);
        const cancellation = new AbortController();
        const signal = AbortSignal.any([active.signal, cancellation.signal]);
        this.#pending = true;
        const writing = active.protocol.writeMoves(packet, signal);
        this.#writing = writing;
        const finish = () => {
            this.#writing = null;
        };
        void writing.then(finish, finish);
        try {
            await withDeadline(() => writing, signal, 8000);
        } catch (error) {
            cancellation.abort();
            throw error;
        }
        this.#ensure(active);
    }

    async execute(
        algorithm: string | readonly Move[],
        options?: RobotExecutionOptions,
    ): Promise<RobotExecution> {
        const physicalMoves = compileRobotMoves(algorithm);
        return this.#exclusive(async (active) => {
            if (this.#uncertain || this.#pending || this.#writing)
                throw new Error('Previous robot motion is unresolved');
            let result = this.#setExecution({
                physicalMoves,
                packetsTotal: Math.ceil(physicalMoves.length / PACKET_MOVES),
                packetsSent: 0,
                movesSent: 0,
                completed: physicalMoves.length === 0,
                uncertain: false,
            });
            this.#ensure(active);
            if (physicalMoves.length === 0) return result;
            try {
                await this.#drain(active, false);
                for (let offset = 0; offset < physicalMoves.length; offset += PACKET_MOVES) {
                    this.#ensure(active);
                    const moves = physicalMoves.slice(offset, offset + PACKET_MOVES);
                    await this.#submit(active, encodeMoves(moves));
                    result = this.#setExecution({
                        ...result,
                        packetsSent: result.packetsSent + 1,
                        movesSent: offset + moves.length,
                    });
                    await this.#drain(active, true);
                    this.#pending = false;
                    this.#publishState(active.attempt);
                    this.#ensure(active);
                }
                return this.#setExecution({ ...result, completed: true });
            } catch (error) {
                this.#markUncertain();
                if (this.#isCurrent(active.attempt)) this.#publishState(active.attempt);
                throw error;
            }
        }, options?.signal);
    }

    async turn(move: Move, options?: RobotExecutionOptions): Promise<RobotExecution> {
        validateMove(move);
        return this.execute([move], options);
    }

    waitIdle(): Promise<void> {
        return this.#exclusive((active) => this.#drain(active, this.#pending));
    }

    getLastMoves(): Promise<readonly RobotMove[]> {
        return this.#exclusive((active) =>
            withDeadline(() => active.protocol.readLastMoves(active.signal), active.signal, 8000),
        );
    }

    async setLighting(color: RobotLightingColor): Promise<void> {
        await this.#exclusive(async (active) => {
            const cancellation = new AbortController();
            const signal = AbortSignal.any([active.signal, cancellation.signal]);
            try {
                await withDeadline(
                    () => active.protocol.writeLighting(color, signal),
                    signal,
                    8000,
                );
            } catch (error) {
                cancellation.abort();
                throw error;
            }
        });
    }

    acknowledgeMotionResolved(): Promise<void> {
        return this.#exclusive(async (active) => {
            if (this.#writing) throw new Error('Previous robot write is still in flight');
            await this.#drain(active, this.#pending);
            this.#ensure(active);
            this.#pending = false;
            this.#uncertain = false;
            this.#publishState(active.attempt);
        });
    }
}
