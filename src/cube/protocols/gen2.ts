import type { BleTransport } from '../../transport/transport.js';
import type { CubeState } from '../types.js';
import type { GanProtocol, ProtocolEvent } from './protocol.js';
import { NotificationProtocol } from './shared.js';

export class GanGen2Protocol implements GanProtocol<'3x3'> {
    readonly puzzle: '3x3';
    #protocol: NotificationProtocol<'3x3'>;
    constructor(puzzle: '3x3', mac: string, gyroscope = true) {
        this.#protocol = new NotificationProtocol(2, puzzle, mac, gyroscope);
        this.puzzle = puzzle;
    }
    initialize(
        transport: BleTransport,
        emit: (event: ProtocolEvent<'3x3'>) => void,
    ): Promise<void> {
        return this.#protocol.initialize(transport, emit);
    }
    dispose(): Promise<void> {
        return this.#protocol.dispose();
    }
    readState(): Promise<CubeState<'3x3'>> {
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
