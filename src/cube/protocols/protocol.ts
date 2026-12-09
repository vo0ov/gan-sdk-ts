import type { BleTransport } from '../../transport/transport.js';
import type { CubeMove, CubeState, Puzzle, Quaternion } from '../types.js';
export type ProtocolEvent<P extends Puzzle> =
    | { readonly type: 'move'; readonly move: CubeMove; readonly state: CubeState<P> }
    | { readonly type: 'gyroscope'; readonly rotation: Quaternion }
    | { readonly type: 'desync' };
export interface GanProtocol<P extends Puzzle = Puzzle> {
    readonly puzzle: P;
    readonly resetSupported?: boolean;
    readHardware?(): Promise<{ readonly model: string; readonly gyroscope?: boolean }>;
    initialize(transport: BleTransport, emit: (event: ProtocolEvent<P>) => void): Promise<void>;
    dispose(): Promise<void>;
    readState(): Promise<CubeState<P>>;
    readBattery(): Promise<number | null>;
    resetState(): Promise<void>;
}
