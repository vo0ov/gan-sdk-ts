import type { Move } from '../cube/types.js';
import type { RobotMove } from './types.js';

const upper: readonly RobotMove[] = ['F', 'B', 'R2', 'L2', "B'", "F'"];
const upperInverse: readonly RobotMove[] = ['F', 'B', 'L2', 'R2', "B'", "F'"];
const upperDouble: readonly RobotMove[] = ['B2', 'L2', 'R2', 'F2', 'D2', 'B2', 'L2', 'R2', 'F2'];

export function validateMove(move: unknown): asserts move is Move {
    if (typeof move !== 'string') throw new TypeError('Invalid robot move: expected string');
    if (!/^[URFDLB](2|')?$/.test(move)) throw new Error('Invalid robot move: ' + move);
}

export function compileRobotMoves(algorithm: string | readonly Move[]): readonly RobotMove[] {
    const moves =
        typeof algorithm === 'string' ? algorithm.trim().split(/\s+/).filter(Boolean) : algorithm;
    const result: RobotMove[] = [];
    for (const move of moves) {
        validateMove(move);
        switch (move) {
            case 'U':
                result.push(...upper, 'D', ...upperInverse);
                break;
            case "U'":
                result.push(...upper, "D'", ...upperInverse);
                break;
            case 'U2':
                result.push(...upperDouble);
                break;
            default:
                result.push(move);
        }
    }
    return Object.freeze(result);
}
