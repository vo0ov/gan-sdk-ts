import type { BleTransport } from '../../transport/transport.js';
import type { CubeState } from '../types.js';
import type { Puzzle } from '../types.js';
import type { GanProtocol, ProtocolEvent } from './protocol.js';
import { NotificationProtocol } from './shared.js';

export class GanGen4Protocol<P extends Puzzle> implements GanProtocol<P> {
    readonly puzzle: P;
    #protocol: NotificationProtocol<P>;
    constructor(puzzle: P, mac: string, gyroscope = true) {
        this.#protocol = new NotificationProtocol(4, puzzle, mac, gyroscope);
        this.puzzle = puzzle;
    }
    initialize(transport: BleTransport, emit: (event: ProtocolEvent<P>) => void): Promise<void> {
        return this.#protocol.initialize(transport, emit);
    }
    dispose(): Promise<void> {
        return this.#protocol.dispose();
    }
    readState(): Promise<CubeState<P>> {
        return this.#protocol.readState();
    }
    readHardware() {
        return this.#protocol.readHardware();
    }
    readBattery(): Promise<number | null> {
        return this.#protocol.readBattery();
    }
    resetState(): Promise<void> {
        return this.#protocol.resetState();
    }
}
