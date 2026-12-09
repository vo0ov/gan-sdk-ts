import { abortError, UnsupportedFeatureError } from '../internal/errors.js';
import type { BleTransport } from '../transport/transport.js';
import type { CubeState, Puzzle } from './types.js';
import { COMMANDS, COMMAND_251, NOTIFICATIONS, SERVICES } from './protocols/codec.js';
import type { GanProtocol, ProtocolEvent } from './protocols/protocol.js';

const base = '-0000-1000-8000-00805f9b34fb';
const legacy = '0000fff0' + base;

type CubeGeneration = 1 | 2 | 3 | 4;

async function validateLayout(
    transport: BleTransport,
    generation: CubeGeneration,
    puzzle: Puzzle,
    assert: () => void,
): Promise<void> {
    const has = async (service: string, characteristic: string) => {
        assert();
        const present = await transport.hasCharacteristic(service, characteristic);
        assert();
        return present;
    };
    if (generation === 1) {
        for (const characteristic of ['fff2', 'fff5', 'fff6', 'fff7']) {
            if (!(await has(legacy, '0000' + characteristic + base)))
                throw new Error('Unsupported GAN Gen1 GATT layout');
        }
        return;
    }
    if (!(await has(SERVICES[generation], NOTIFICATIONS[generation])))
        throw new Error('Unsupported GAN GATT layout for selected protocol');
    const standard = await has(SERVICES[generation], COMMANDS[generation]);
    if (
        !standard &&
        !(generation === 4 && puzzle === '2x2' && (await has(SERVICES[4], COMMAND_251)))
    )
        throw new Error('GAN command characteristic is missing');
}

export class SelectedCubeProtocol<P extends Puzzle> implements GanProtocol<P> {
    readonly puzzle: P;
    readonly #generation: CubeGeneration;
    readonly #createDriver: () => GanProtocol<P>;
    #driver: GanProtocol<P> | null = null;
    #epoch = 0;

    constructor(generation: CubeGeneration, puzzle: P, createDriver: () => GanProtocol<P>) {
        if (puzzle !== '3x3' && puzzle !== '2x2') throw new RangeError('Invalid puzzle');
        this.puzzle = puzzle;
        this.#generation = generation;
        this.#createDriver = createDriver;
    }

    get resetSupported(): boolean {
        return this.#driver !== null && this.#generation !== 1;
    }

    async initialize(
        transport: BleTransport,
        emit: (event: ProtocolEvent<P>) => void,
    ): Promise<void> {
        const cleaning = this.dispose();
        const epoch = this.#epoch;
        const assert = () => {
            if (epoch !== this.#epoch) throw abortError();
        };
        await cleaning;
        assert();
        await validateLayout(transport, this.#generation, this.puzzle, assert);
        assert();
        const driver = this.#createDriver();
        this.#driver = driver;
        await driver.initialize(transport, (event) => {
            assert();
            emit(event);
        });
        assert();
    }

    async dispose(): Promise<void> {
        ++this.#epoch;
        const driver = this.#driver;
        this.#driver = null;
        await driver?.dispose();
    }

    #active(): GanProtocol<P> {
        if (!this.#driver) throw new Error('GAN protocol is not initialized');
        return this.#driver;
    }
    async readState(): Promise<CubeState<P>> {
        return this.#active().readState();
    }
    async readBattery(): Promise<number | null> {
        return this.#active().readBattery();
    }
    async resetState(): Promise<void> {
        if (!this.resetSupported) throw new UnsupportedFeatureError('resetState');
        return this.#active().resetState();
    }
}
