import type { Move } from '../cube/types.js';
import type { ConnectionState, Unsubscribe } from '../types.js';

export type RobotMove = `${'R' | 'F' | 'D' | 'L' | 'B'}${'' | "'" | '2'}`;

export type RobotLightingColor = 'green' | 'blue';

export interface RobotState {
    readonly motion: 'idle' | 'moving' | 'uncertain';
    readonly movesRemaining: number | null;
}

export interface RobotStateV2 extends RobotState {
    readonly lighting: RobotLightingColor | null;
    readonly clawReady: boolean | null;
}
export interface RobotExecutionOptions {
    readonly signal?: AbortSignal;
}
export interface RobotExecution {
    readonly physicalMoves: readonly RobotMove[];
    readonly packetsTotal: number;
    readonly packetsSent: number;
    readonly movesSent: number;
    readonly completed: boolean;
    readonly uncertain: boolean;
}
export interface SmartRobot {
    readonly connectionState: ConnectionState;
    readonly state: RobotState | null;
    readonly lastExecution: RobotExecution | null;
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    execute(
        algorithm: string | readonly Move[],
        options?: RobotExecutionOptions,
    ): Promise<RobotExecution>;
    turn(move: Move, options?: RobotExecutionOptions): Promise<RobotExecution>;
    waitIdle(): Promise<void>;
    getLastMoves(): Promise<readonly RobotMove[]>;
    acknowledgeMotionResolved(): Promise<void>;
    onStateChange(callback: (state: RobotState | null) => void): Unsubscribe;
    onExecutionChange(callback: (execution: RobotExecution) => void): Unsubscribe;
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe;
}

export interface SmartRobotV2 extends SmartRobot {
    readonly state: RobotStateV2 | null;
    setLighting(color: RobotLightingColor): Promise<void>;
    onButton(callback: () => void): Unsubscribe;
    onStateChange(callback: (state: RobotStateV2 | null) => void): Unsubscribe;
}
