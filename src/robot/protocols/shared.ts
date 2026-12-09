import { abortError } from '../../internal/errors.js';
import { SerialQueue } from '../../internal/queue.js';
import type { BleTransport } from '../../transport/transport.js';
import type { Unsubscribe } from '../../types.js';
import {
    CONTROL,
    INFO,
    MODEL,
    MOVES,
    SERVICE,
    STATUS,
    decodeEvent,
    decodeMoves,
    decodeRemaining,
    lightingCommand,
} from './codec.js';
import type { RobotProtocolEvent } from './codec.js';
import type { RobotProtocol } from './protocol.js';
import type { RobotLightingColor } from '../types.js';

export class RobotProtocolSession implements RobotProtocol {
    readonly #queue = new SerialQueue();
    readonly #transport: BleTransport;
    readonly #signal: AbortSignal;
    readonly #extended: boolean;
    #unsubscribe: Unsubscribe | null = null;
    #disposed = false;

    constructor(transport: BleTransport, signal: AbortSignal, extended: boolean) {
        this.#transport = transport;
        this.#signal = signal;
        this.#extended = extended;
    }

    #assert(signal: AbortSignal): void {
        if (this.#disposed || this.#signal.aborted || signal.aborted) throw abortError();
    }

    async initialize(emit: (event: RobotProtocolEvent) => void): Promise<void> {
        this.#assert(this.#signal);
        await this.#validate();
        this.#assert(this.#signal);
        if (!this.#extended) return;
        const unsubscribe = await this.#transport.subscribe(SERVICE, CONTROL, (data) => {
            if (this.#disposed || this.#signal.aborted) return;
            const event = decodeEvent(data);
            if (event) emit(event);
        });
        if (this.#disposed || this.#signal.aborted) {
            unsubscribe();
            throw abortError();
        }
        this.#unsubscribe = unsubscribe;
    }

    async #validate(): Promise<void> {
        const required = this.#extended ? [STATUS, MOVES, CONTROL] : [STATUS, MOVES];
        for (const channel of required) {
            this.#assert(this.#signal);
            const present = await this.#transport.hasCharacteristic(SERVICE, channel);
            this.#assert(this.#signal);
            if (!present) throw new Error('Missing required GAN robot characteristic: ' + channel);
            const properties = await this.#transport.getCharacteristicProperties?.(
                SERVICE,
                channel,
            );
            this.#assert(this.#signal);
            if (properties != null) {
                const valid =
                    channel === STATUS
                        ? properties.read
                        : channel === MOVES
                          ? properties.read && properties.write
                          : properties.write && (properties.notify || properties.indicate);
                if (!valid)
                    throw new Error('Incompatible GAN robot characteristic properties: ' + channel);
            }
        }
        const model = new TextDecoder()
            .decode(await this.#transport.read(INFO, MODEL))
            .replace(/\0/g, '')
            .trim()
            .toLowerCase();
        this.#assert(this.#signal);
        const expected = this.#extended ? 'gan robotcubev2' : 'gan robotcube';
        if (model !== expected)
            throw new Error('Incompatible GAN robot model: expected ' + expected);
    }

    async dispose(): Promise<void> {
        this.#disposed = true;
        const unsubscribe = this.#unsubscribe;
        this.#unsubscribe = null;
        unsubscribe?.();
    }

    #run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
        return this.#queue.run(async () => {
            this.#assert(signal);
            const value = await operation();
            this.#assert(signal);
            return value;
        });
    }

    readRemaining(signal: AbortSignal): Promise<number> {
        return this.#run(signal, async () =>
            decodeRemaining(await this.#transport.read(SERVICE, STATUS)),
        );
    }

    readLastMoves(signal: AbortSignal) {
        return this.#run(signal, async () =>
            decodeMoves(await this.#transport.read(SERVICE, MOVES)),
        );
    }

    writeMoves(packet: Uint8Array, signal: AbortSignal): Promise<void> {
        return this.#run(signal, () => this.#transport.write(SERVICE, MOVES, packet, true));
    }

    async writeLighting(color: RobotLightingColor, signal: AbortSignal): Promise<void> {
        const packet = lightingCommand(color);
        await this.#run(signal, () => this.#transport.write(SERVICE, CONTROL, packet, true));
    }
}
