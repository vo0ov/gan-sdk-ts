import { GanCipher } from '../../internal/crypto.js';
import { isNotFoundError } from '../../internal/errors.js';
import type { BleTransport } from '../../transport/transport.js';
import type { Unsubscribe } from '../../types.js';
import { applyMove } from '../state/common.js';
import type { CubeState, Move, Puzzle } from '../types.js';
import { COMMANDS, COMMAND_251, NOTIFICATIONS, SERVICES, command, decode } from './codec.js';
import type { Decoded, Generation, RequestKind } from './codec.js';
import type { GanProtocol, ProtocolEvent } from './protocol.js';

type Reply<P extends Puzzle> = Extract<
    Decoded<P>,
    { kind: 'state' | 'battery' | 'reset' | 'hardware' }
>;
interface Pending<P extends Puzzle> {
    resolve: (value: Reply<P>) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
    written: boolean;
    reply: Reply<P> | null;
}

export class NotificationProtocol<P extends Puzzle> implements GanProtocol<P> {
    readonly puzzle: P;
    #generation: Generation;
    #cipher: GanCipher;
    readonly #gyroscope: boolean;
    #transport: BleTransport | null = null;
    #listeners = new Set<(event: ProtocolEvent<P>) => void>();
    #unsubscribe: Unsubscribe | null = null;
    #epoch = 0;
    #command: string;
    #queue: Promise<void> = Promise.resolve();
    #pending = new Map<RequestKind, Pending<P>>();
    #requests = new Map<RequestKind, Promise<Reply<P>>>();
    #state: CubeState<P> | null = null;
    #serial = 0;
    #timestamp: number | null = null;
    #deviceTime: number | null = null;
    #resetting = false;
    #resetProbeRequired = false;
    #history = new Map<number, { state: CubeState<P>; move: Move | null; time: number | null }>();

    constructor(generation: Generation, puzzle: P, mac: string, gyroscope = true) {
        if (puzzle !== '2x2' && puzzle !== '3x3') throw new RangeError('Invalid puzzle');
        if (generation !== 4 && puzzle !== '3x3')
            throw new RangeError('This protocol supports only 3x3');
        this.puzzle = puzzle;
        this.#generation = generation;
        this.#gyroscope = gyroscope;
        this.#command = COMMANDS[generation];
        this.#cipher = new GanCipher(mac, puzzle);
    }

    async initialize(
        transport: BleTransport,
        emit: (event: ProtocolEvent<P>) => void,
    ): Promise<void> {
        const cleanup = this.dispose();
        const epoch = this.#epoch;
        await cleanup;
        if (epoch !== this.#epoch) throw new Error('GAN protocol initialization cancelled');
        this.#transport = transport;
        this.#listeners.add(emit);
        try {
            const unsubscribe = await transport.subscribe(
                SERVICES[this.#generation],
                NOTIFICATIONS[this.#generation],
                (data) => {
                    if (epoch === this.#epoch) this.#receive(data);
                },
            );
            if (epoch !== this.#epoch) {
                unsubscribe();
                throw new Error('GAN protocol initialization cancelled');
            }
            this.#unsubscribe = unsubscribe;
        } catch (error) {
            if (epoch === this.#epoch) await this.dispose();
            throw error;
        }
    }

    async dispose(): Promise<void> {
        this.#epoch++;
        this.#unsubscribe?.();
        this.#unsubscribe = null;
        this.#transport = null;
        this.#listeners.clear();
        this.#state = null;
        this.#serial = 0;
        this.#timestamp = null;
        this.#deviceTime = null;
        this.#history.clear();
        this.#resetting = false;
        this.#resetProbeRequired = false;
        this.#command = COMMANDS[this.#generation];
        this.#queue = Promise.resolve();
        this.#rejectAll(new Error('GAN protocol disposed'));
    }

    async readState(): Promise<CubeState<P>> {
        if (this.#resetting) throw new Error('GAN reset is in progress');
        const reply = await this.#request('state');
        return reply.state;
    }

    async readHardware(): Promise<Extract<Reply<P>, { kind: 'hardware' }>> {
        return this.#request('hardware');
    }

    async readBattery(): Promise<number | null> {
        const reply = await this.#request('battery');
        return reply.level;
    }

    async resetState(): Promise<void> {
        if (!this.#transport) throw new Error('GAN protocol is not initialized');
        if (!this.#resetting) {
            this.#resetting = true;
            this.#resetProbeRequired = true;
            this.#state = null;
            this.#serial = 0;
            this.#timestamp = null;
            this.#deviceTime = null;
            this.#history.clear();
            this.#reject('state', new Error('GAN state request interrupted by reset'));
        }
        const epoch = this.#epoch;
        try {
            const reply = await this.#request('reset');
            if (reply.result !== null && reply.result !== 1)
                throw new Error('GAN hardware reset rejected');
        } finally {
            if (epoch === this.#epoch) this.#resetting = false;
        }
    }

    #request(kind: 'state'): Promise<Extract<Reply<P>, { kind: 'state' }>>;
    #request(kind: 'battery'): Promise<Extract<Reply<P>, { kind: 'battery' }>>;
    #request(kind: 'hardware'): Promise<Extract<Reply<P>, { kind: 'hardware' }>>;
    #request(kind: 'reset'): Promise<Extract<Reply<P>, { kind: 'reset' }>>;
    #request(kind: RequestKind): Promise<Reply<P>> {
        const transport = this.#transport;
        if (!transport) return Promise.reject(new Error('GAN protocol is not initialized'));
        const previous = this.#requests.get(kind);
        if (previous) return previous;
        const promise = new Promise<Reply<P>>((resolve, reject) => {
            const timer = setTimeout(
                () => this.#reject(kind, new Error(`GAN ${kind} request timed out`)),
                3000,
            );
            const pending: Pending<P> = { resolve, reject, timer, written: false, reply: null };
            this.#pending.set(kind, pending);
            const epoch = this.#epoch;
            const write = this.#queue.then(async () => {
                if (epoch !== this.#epoch || this.#pending.get(kind) !== pending)
                    throw new Error('GAN request cancelled');
                if (kind === 'state') this.#resetProbeRequired = false;
                const bytes = this.#cipher.encrypt(command(this.#generation, kind));
                try {
                    await transport.write(SERVICES[this.#generation], this.#command, bytes, false);
                } catch (error) {
                    if (epoch !== this.#epoch || this.#pending.get(kind) !== pending) throw error;
                    if (
                        this.puzzle !== '2x2' ||
                        this.#command === COMMAND_251 ||
                        !isNotFoundError(error)
                    )
                        throw error;
                    this.#command = COMMAND_251;
                    await transport.write(SERVICES[this.#generation], this.#command, bytes, false);
                }
                if (
                    epoch !== this.#epoch ||
                    this.#pending.get(kind) !== pending ||
                    kind !== 'reset'
                )
                    return;
                if (this.#generation === 4 && this.puzzle === '3x3') {
                    const precision = new Uint8Array(20);
                    precision.set([0x11, 1, 3]);
                    await transport.write(
                        SERVICES[4],
                        this.#command,
                        this.#cipher.encrypt(precision),
                        false,
                    );
                }
                if (epoch !== this.#epoch || this.#pending.get(kind) !== pending) return;
                pending.written = true;
                if (pending.reply) {
                    this.#resolve(pending.reply);
                } else if (this.#generation === 4) {
                    clearTimeout(pending.timer);
                    pending.timer = setTimeout(
                        () => this.#resolve({ kind: 'reset', result: null }),
                        1000,
                    );
                } else {
                    this.#resolve({ kind: 'reset', result: null });
                }
            });
            this.#queue = write.catch((error) => {
                if (this.#pending.get(kind) === pending) this.#reject(kind, error);
            });
        });
        this.#requests.set(kind, promise);
        return promise;
    }

    #resolve(reply: Reply<P>): void {
        const pending = this.#pending.get(reply.kind);
        if (pending) {
            if (reply.kind === 'reset' && !pending.written) {
                pending.reply = reply;
                return;
            }
            this.#pending.delete(reply.kind);
            this.#requests.delete(reply.kind);
            clearTimeout(pending.timer);
            pending.resolve(reply);
        }
    }

    #reject(kind: RequestKind, error: unknown): void {
        const pending = this.#pending.get(kind);
        if (pending) {
            this.#pending.delete(kind);
            this.#requests.delete(kind);
            clearTimeout(pending.timer);
            pending.reject(error);
        }
    }

    #rejectAll(error: unknown): void {
        for (const kind of this.#pending.keys()) this.#reject(kind, error);
    }

    #notify(event: ProtocolEvent<P>): void {
        for (const listener of this.#listeners) {
            try {
                listener(event);
            } catch {
                /* Consumer callbacks cannot invalidate BLE state. */
            }
        }
    }

    #invalidate(): void {
        const wasReady = this.#state !== null;
        this.#state = null;
        this.#serial = 0;
        this.#timestamp = null;
        this.#deviceTime = null;
        this.#history.clear();
        if (wasReady) this.#notify({ type: 'desync' });
    }

    #receive(data: Uint8Array): void {
        let events: Decoded<P>[];
        try {
            events = decode(
                this.#generation,
                this.#cipher.decrypt(data),
                this.puzzle,
                this.#gyroscope,
            );
        } catch (error) {
            this.#rejectAll(error);
            this.#invalidate();
            return;
        }
        const epoch = this.#epoch;
        const received = performance.now();
        for (const event of events) {
            if (epoch !== this.#epoch) break;
            switch (event.kind) {
                case 'state':
                    this.#snapshot(event);
                    break;
                case 'move':
                    this.#live(event, received);
                    break;
                case 'batch':
                    this.#batch(event, received);
                    break;
                case 'gyro':
                    this.#notify({ type: 'gyroscope', rotation: event.rotation });
                    break;
                case 'hardware':
                case 'battery':
                case 'reset':
                    this.#resolve(event);
                    break;
                case 'disconnect':
                    this.#rejectAll(new Error('GAN device requested disconnection'));
                    this.#invalidate();
                    break;
            }
        }
    }

    #difference(serial: number): number {
        const modulus =
            this.#generation === 2 || (this.#serial <= 255 && serial <= 255) ? 256 : 65536;
        return (serial - this.#serial + modulus) % modulus;
    }

    #snapshot(event: Extract<Decoded<P>, { kind: 'state' }>): void {
        if (this.#resetting || this.#resetProbeRequired) return;
        if (!this.#state) {
            this.#state = event.state;
            this.#serial = event.serial;
            this.#remember(event.serial, event.state, null, null);
            this.#resolve(event);
            return;
        }
        const known = this.#history.get(event.serial);
        if (known && known.state.facelets === event.state.facelets) {
            this.#resolve({ kind: 'state', serial: this.#serial, state: this.#state });
        } else {
            this.#reject('state', new Error('GAN snapshot differs from verified move history'));
            this.#invalidate();
        }
    }

    #remember(serial: number, state: CubeState<P>, move: Move | null, time: number | null): void {
        this.#history.set(serial, { state, move, time });
        if (this.#history.size > 32) {
            for (const oldest of this.#history.keys()) {
                this.#history.delete(oldest);
                break;
            }
        }
    }

    #emitMove(move: Move, serial: number, timestamp: number, deviceTime: number | null): void {
        if (!this.#state) return;
        this.#state = applyMove(this.#state, move);
        this.#serial = serial;
        this.#timestamp = timestamp;
        this.#remember(serial, this.#state, move, deviceTime);
        this.#notify({
            type: 'move',
            move: Object.freeze({ move, timestamp }),
            state: this.#state,
        });
    }

    #live(event: Extract<Decoded<P>, { kind: 'move' }>, received: number): void {
        if (!this.#state) return;
        const difference = this.#difference(event.serial);
        if (difference === 0) return;
        const known = this.#history.get(event.serial);
        if (known && known.time === event.time && known.move === event.move) return;
        if (difference !== 1) {
            this.#invalidate();
            return;
        }
        const elapsed =
            this.#deviceTime === null
                ? 0
                : (event.time - this.#deviceTime + 0x100000000) % 0x100000000;
        if (elapsed >= 0x80000000) {
            this.#invalidate();
            return;
        }
        this.#deviceTime = event.time;
        this.#emitMove(
            event.move,
            event.serial,
            this.#timestamp === null ? received : this.#timestamp + elapsed,
            event.time,
        );
    }

    #batch(event: Extract<Decoded<P>, { kind: 'batch' }>, received: number): void {
        if (!this.#state) return;
        const difference = this.#difference(event.serial);
        if (difference === 0) return;
        if (difference > event.moves.length) {
            this.#invalidate();
            return;
        }
        const selected = event.moves.slice(0, difference).reverse();
        if (
            selected.some(
                (item, index) => item.elapsed === 0 && (index > 0 || this.#timestamp !== null),
            )
        ) {
            this.#invalidate();
            return;
        }
        let timestamp = this.#timestamp;
        if (timestamp === null)
            timestamp = received - selected.slice(1).reduce((sum, item) => sum + item.elapsed, 0);
        const epoch = this.#epoch;
        for (const [index, item] of selected.entries()) {
            if (epoch !== this.#epoch) break;
            if (index > 0 || this.#timestamp !== null) timestamp += item.elapsed;
            this.#emitMove(
                item.move,
                (event.serial - difference + index + 1 + 256) % 256,
                timestamp,
                null,
            );
        }
    }
}
