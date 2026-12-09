import type { Move } from '../cube/types.js';
import type { BleTransport } from '../transport/transport.js';
import type { ConnectionState, Unsubscribe } from '../types.js';
import { RobotCore } from './core.js';
import type {
    RobotExecution,
    RobotExecutionOptions,
    RobotMove,
    RobotLightingColor,
    RobotState,
    SmartRobot,
    RobotStateV2,
    SmartRobotV2,
} from './types.js';

export class GanRobotV1 implements SmartRobot {
    readonly #core: RobotCore<RobotState>;
    constructor(transport: BleTransport) {
        this.#core = new RobotCore(transport, false, ({ motion, movesRemaining }) => ({
            motion,
            movesRemaining,
        }));
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): RobotState | null {
        return this.#core.state;
    }
    get lastExecution(): RobotExecution | null {
        return this.#core.lastExecution;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    execute(
        algorithm: string | readonly Move[],
        options?: RobotExecutionOptions,
    ): Promise<RobotExecution> {
        return this.#core.execute(algorithm, options);
    }
    turn(move: Move, options?: RobotExecutionOptions): Promise<RobotExecution> {
        return this.#core.turn(move, options);
    }
    waitIdle(): Promise<void> {
        return this.#core.waitIdle();
    }
    getLastMoves(): Promise<readonly RobotMove[]> {
        return this.#core.getLastMoves();
    }
    acknowledgeMotionResolved(): Promise<void> {
        return this.#core.acknowledgeMotionResolved();
    }
    onStateChange(callback: (state: RobotState | null) => void): Unsubscribe {
        return this.#core.onStateChange(callback);
    }
    onExecutionChange(callback: (execution: RobotExecution) => void): Unsubscribe {
        return this.#core.onExecutionChange(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}

export class GanRobotV2 implements SmartRobotV2 {
    readonly #core: RobotCore<RobotStateV2>;
    constructor(transport: BleTransport) {
        this.#core = new RobotCore(transport, true, (state) => state);
    }
    get connectionState(): ConnectionState {
        return this.#core.connectionState;
    }
    get state(): RobotStateV2 | null {
        return this.#core.state;
    }
    get lastExecution(): RobotExecution | null {
        return this.#core.lastExecution;
    }

    connect(): Promise<void> {
        return this.#core.connect();
    }
    disconnect(): Promise<void> {
        return this.#core.disconnect();
    }
    execute(
        algorithm: string | readonly Move[],
        options?: RobotExecutionOptions,
    ): Promise<RobotExecution> {
        return this.#core.execute(algorithm, options);
    }
    turn(move: Move, options?: RobotExecutionOptions): Promise<RobotExecution> {
        return this.#core.turn(move, options);
    }
    waitIdle(): Promise<void> {
        return this.#core.waitIdle();
    }
    getLastMoves(): Promise<readonly RobotMove[]> {
        return this.#core.getLastMoves();
    }
    setLighting(color: RobotLightingColor): Promise<void> {
        return this.#core.setLighting(color);
    }
    acknowledgeMotionResolved(): Promise<void> {
        return this.#core.acknowledgeMotionResolved();
    }
    onStateChange(callback: (state: RobotStateV2 | null) => void): Unsubscribe {
        return this.#core.onStateChange(callback);
    }
    onExecutionChange(callback: (execution: RobotExecution) => void): Unsubscribe {
        return this.#core.onExecutionChange(callback);
    }
    onButton(callback: () => void): Unsubscribe {
        return this.#core.onButton(callback);
    }
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe {
        return this.#core.onConnectionChange(callback);
    }
}
