import type { ConnectionState, Unsubscribe } from '../types.js';
export type Puzzle = '2x2' | '3x3';
export type Face = 'U' | 'R' | 'F' | 'D' | 'L' | 'B';
export type Move = `${Face}${'' | "'" | '2'}`;
export interface CubeState<P extends Puzzle = Puzzle> {
    readonly puzzle: P;
    readonly facelets: string;
}
export interface CubeMove {
    readonly move: Move;
    readonly timestamp: number;
}
export interface Quaternion {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
}
export interface SmartCube<P extends Puzzle = Puzzle> {
    readonly puzzle: P;
    readonly connectionState: ConnectionState;
    readonly state: CubeState<P> | null;
    readonly battery: number | null;
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    resetState(): Promise<void>;
    onMove(callback: (move: CubeMove) => void): Unsubscribe;
    onGyroscope(callback: (rotation: Quaternion) => void): Unsubscribe;
    onConnectionChange(callback: (state: ConnectionState) => void): Unsubscribe;
    onBatteryChange(callback: (battery: number | null) => void): Unsubscribe;
}
