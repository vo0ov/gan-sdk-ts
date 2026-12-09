import type { BleTransport } from '../transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../types.js';
import { CubeCore } from './core.js';
import { SelectedCubeProtocol } from './session.js';
import { GanGen1Protocol } from './protocols/gen1.js';
import { GanGen2Protocol } from './protocols/gen2.js';
import { GanGen3Protocol } from './protocols/gen3.js';
import { GanGen4Protocol } from './protocols/gen4.js';
import type { CubeOptions, CubeMove, CubeState, Quaternion, SmartCube } from './types.js';

function readGyroscope(options: CubeOptions): boolean {
    const gyroscope = options?.gyroscope;
    if (typeof gyroscope !== 'boolean') throw new TypeError('gyroscope must be a boolean');
    return gyroscope;
}

export class GanCube3x3V1 implements SmartCube<'3x3'> {
    readonly #core: CubeCore<'3x3'>;

    constructor(transport: BleTransport, options: CubeOptions) {
        const gyroscope = readGyroscope(options);
        this.#core = new CubeCore(
            transport,
            new SelectedCubeProtocol(1, '3x3', () => new GanGen1Protocol('3x3', gyroscope)),
        );
    }

    get puzzle(): '3x3' {
        return this.#core.puzzle;
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): CubeState<'3x3'> | null {
        return this.#core.state;
    }
    get battery(): number | null {
        return this.#core.battery;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    onMove(callback: (move: CubeMove) => void): Unsubscribe {
        return this.#core.onMove(callback);
    }
    onGyroscope(callback: (rotation: Quaternion) => void): Unsubscribe {
        return this.#core.onGyroscope(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#core.onBatteryChange(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}

export class GanCube3x3V2 implements SmartCube<'3x3'> {
    readonly #core: CubeCore<'3x3'>;

    constructor(transport: BleTransport, mac: string, options: CubeOptions) {
        const gyroscope = readGyroscope(options);
        this.#core = new CubeCore(
            transport,
            new SelectedCubeProtocol(2, '3x3', () => new GanGen2Protocol('3x3', mac, gyroscope)),
        );
    }

    get puzzle(): '3x3' {
        return this.#core.puzzle;
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): CubeState<'3x3'> | null {
        return this.#core.state;
    }
    get battery(): number | null {
        return this.#core.battery;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    resetState(): Promise<void> {
        return this.#core.resetState();
    }
    onMove(callback: (move: CubeMove) => void): Unsubscribe {
        return this.#core.onMove(callback);
    }
    onGyroscope(callback: (rotation: Quaternion) => void): Unsubscribe {
        return this.#core.onGyroscope(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#core.onBatteryChange(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}

export class GanCube3x3V3 implements SmartCube<'3x3'> {
    readonly #core: CubeCore<'3x3'>;

    constructor(transport: BleTransport, mac: string) {
        this.#core = new CubeCore(
            transport,
            new SelectedCubeProtocol(3, '3x3', () => new GanGen3Protocol('3x3', mac)),
        );
    }

    get puzzle(): '3x3' {
        return this.#core.puzzle;
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): CubeState<'3x3'> | null {
        return this.#core.state;
    }
    get battery(): number | null {
        return this.#core.battery;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    resetState(): Promise<void> {
        return this.#core.resetState();
    }
    onMove(callback: (move: CubeMove) => void): Unsubscribe {
        return this.#core.onMove(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#core.onBatteryChange(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}

export class GanCube3x3V4 implements SmartCube<'3x3'> {
    readonly #core: CubeCore<'3x3'>;

    constructor(transport: BleTransport, mac: string, options: CubeOptions) {
        const gyroscope = readGyroscope(options);
        this.#core = new CubeCore(
            transport,
            new SelectedCubeProtocol(4, '3x3', () => new GanGen4Protocol('3x3', mac, gyroscope)),
        );
    }

    get puzzle(): '3x3' {
        return this.#core.puzzle;
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): CubeState<'3x3'> | null {
        return this.#core.state;
    }
    get battery(): number | null {
        return this.#core.battery;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    resetState(): Promise<void> {
        return this.#core.resetState();
    }
    onMove(callback: (move: CubeMove) => void): Unsubscribe {
        return this.#core.onMove(callback);
    }
    onGyroscope(callback: (rotation: Quaternion) => void): Unsubscribe {
        return this.#core.onGyroscope(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#core.onBatteryChange(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}

export class GanCube2x2V4 implements SmartCube<'2x2'> {
    readonly #core: CubeCore<'2x2'>;

    constructor(transport: BleTransport, mac: string, options: CubeOptions) {
        const gyroscope = readGyroscope(options);
        this.#core = new CubeCore(
            transport,
            new SelectedCubeProtocol(4, '2x2', () => new GanGen4Protocol('2x2', mac, gyroscope)),
        );
    }

    get puzzle(): '2x2' {
        return this.#core.puzzle;
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): CubeState<'2x2'> | null {
        return this.#core.state;
    }
    get battery(): number | null {
        return this.#core.battery;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    resetState(): Promise<void> {
        return this.#core.resetState();
    }
    onMove(callback: (move: CubeMove) => void): Unsubscribe {
        return this.#core.onMove(callback);
    }
    onGyroscope(callback: (rotation: Quaternion) => void): Unsubscribe {
        return this.#core.onGyroscope(callback);
    }
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe {
        return this.#core.onBatteryChange(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}
