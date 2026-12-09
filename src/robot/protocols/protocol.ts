import type { RobotLightingColor, RobotMove } from '../types.js';
import type { RobotProtocolEvent } from './codec.js';

export interface RobotProtocol {
    initialize(emit: (event: RobotProtocolEvent) => void): Promise<void>;
    dispose(): Promise<void>;
    readRemaining(signal: AbortSignal): Promise<number>;
    readLastMoves(signal: AbortSignal): Promise<readonly RobotMove[]>;
    writeMoves(packet: Uint8Array, signal: AbortSignal): Promise<void>;
    writeLighting(color: RobotLightingColor, signal: AbortSignal): Promise<void>;
}
