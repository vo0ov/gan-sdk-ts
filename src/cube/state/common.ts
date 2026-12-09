import type { CubeState, Face, Move, Puzzle } from '../types.js';
import { cornerFacelets2x2, validate2x2Facelets } from './2x2.js';
import { cornerFacelets3x3, edgeFacelets3x3, validate3x3Facelets } from './3x3.js';

type Corner = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
type Edge = Corner | 8 | 9 | 10 | 11;
type Corners<T> = readonly [T, T, T, T, T, T, T, T];
type Edges<T> = readonly [T, T, T, T, T, T, T, T, T, T, T, T];

export interface Cubies {
    readonly cp: readonly number[];
    readonly co: readonly number[];
    readonly ep?: readonly number[];
    readonly eo?: readonly number[];
}

interface ValidatedCubies {
    readonly cp: Corners<Corner>;
    readonly co: Corners<number>;
    readonly ep: Edges<Edge>;
    readonly eo: Edges<number>;
}

const cornerColors = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'] as const;
const edgeColors = [
    'UR',
    'UF',
    'UL',
    'UB',
    'DR',
    'DF',
    'DL',
    'DB',
    'FR',
    'FL',
    'BL',
    'BR',
] as const;
const edgeIdentity: Edges<Edge> = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const edgeZero: Edges<number> = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

const turns: Record<
    Face,
    {
        readonly corners: readonly (readonly [Corner, number])[];
        readonly edges: readonly (readonly [Edge, number])[];
    }
> = {
    U: {
        corners: [
            [3, 0],
            [0, 0],
            [1, 0],
            [2, 0],
            [4, 0],
            [5, 0],
            [6, 0],
            [7, 0],
        ],
        edges: [
            [3, 0],
            [0, 0],
            [1, 0],
            [2, 0],
            [4, 0],
            [5, 0],
            [6, 0],
            [7, 0],
            [8, 0],
            [9, 0],
            [10, 0],
            [11, 0],
        ],
    },
    R: {
        corners: [
            [4, 2],
            [1, 0],
            [2, 0],
            [0, 1],
            [7, 1],
            [5, 0],
            [6, 0],
            [3, 2],
        ],
        edges: [
            [8, 0],
            [1, 0],
            [2, 0],
            [3, 0],
            [11, 0],
            [5, 0],
            [6, 0],
            [7, 0],
            [4, 0],
            [9, 0],
            [10, 0],
            [0, 0],
        ],
    },
    F: {
        corners: [
            [1, 1],
            [5, 2],
            [2, 0],
            [3, 0],
            [0, 2],
            [4, 1],
            [6, 0],
            [7, 0],
        ],
        edges: [
            [0, 0],
            [9, 1],
            [2, 0],
            [3, 0],
            [4, 0],
            [8, 1],
            [6, 0],
            [7, 0],
            [1, 1],
            [5, 1],
            [10, 0],
            [11, 0],
        ],
    },
    D: {
        corners: [
            [0, 0],
            [1, 0],
            [2, 0],
            [3, 0],
            [5, 0],
            [6, 0],
            [7, 0],
            [4, 0],
        ],
        edges: [
            [0, 0],
            [1, 0],
            [2, 0],
            [3, 0],
            [5, 0],
            [6, 0],
            [7, 0],
            [4, 0],
            [8, 0],
            [9, 0],
            [10, 0],
            [11, 0],
        ],
    },
    L: {
        corners: [
            [0, 0],
            [2, 1],
            [6, 2],
            [3, 0],
            [4, 0],
            [1, 2],
            [5, 1],
            [7, 0],
        ],
        edges: [
            [0, 0],
            [1, 0],
            [10, 0],
            [3, 0],
            [4, 0],
            [5, 0],
            [9, 0],
            [7, 0],
            [8, 0],
            [2, 0],
            [6, 0],
            [11, 0],
        ],
    },
    B: {
        corners: [
            [0, 0],
            [1, 0],
            [3, 1],
            [7, 2],
            [4, 0],
            [5, 0],
            [2, 2],
            [6, 1],
        ],
        edges: [
            [0, 0],
            [1, 0],
            [2, 0],
            [11, 1],
            [4, 0],
            [5, 0],
            [6, 0],
            [10, 1],
            [8, 0],
            [9, 0],
            [3, 1],
            [7, 1],
        ],
    },
};

function parity(permutation: readonly number[]): number {
    let value = 0;
    permutation.forEach((current, position) => {
        for (const previous of permutation.slice(0, position)) {
            if (previous > current) value ^= 1;
        }
    });
    return value;
}

function validatePermutation(values: readonly number[], count: number): void {
    if (
        values.length !== count ||
        values.some((value) => !Number.isInteger(value) || value < 0 || value >= count) ||
        new Set(values).size !== count
    ) {
        throw new RangeError('Invalid cubie permutation');
    }
}

function validateOrientation(values: readonly number[], count: number, modulus: number): void {
    if (
        values.length !== count ||
        values.some((value) => !Number.isInteger(value) || value < 0 || value >= modulus) ||
        values.reduce((total, value) => total + value, 0) % modulus !== 0
    ) {
        throw new RangeError('Invalid cubie orientation');
    }
}

function checkedCubies(puzzle: Puzzle, cubies: Cubies): ValidatedCubies {
    validatePermutation(cubies.cp, 8);
    validateOrientation(cubies.co, 8, 3);
    let ep: readonly number[] = edgeIdentity;
    let eo: readonly number[] = edgeZero;
    if (puzzle === '3x3') {
        if (cubies.ep === undefined || cubies.eo === undefined) {
            throw new RangeError('A 3x3 cube requires edges');
        }
        ep = cubies.ep;
        eo = cubies.eo;
        validatePermutation(ep, 12);
        validateOrientation(eo, 12, 2);
        if (parity(cubies.cp) !== parity(ep)) {
            throw new RangeError('Corner and edge permutation parity differ');
        }
    }
    return {
        cp: cubies.cp as Corners<Corner>,
        co: cubies.co as Corners<number>,
        ep: ep as Edges<Edge>,
        eo: eo as Edges<number>,
    };
}

function requirePuzzle(puzzle: Puzzle): void {
    if (puzzle !== '2x2' && puzzle !== '3x3') throw new RangeError('Unsupported puzzle');
}

export function solvedState<P extends Puzzle>(puzzle: P): CubeState<P> {
    requirePuzzle(puzzle);
    const count = puzzle === '2x2' ? 4 : 9;
    return Object.freeze({
        puzzle,
        facelets: [...'URFDLB'].map((face) => face.repeat(count)).join(''),
    });
}

export function stateFromCubies<P extends Puzzle>(puzzle: P, cubies: Cubies): CubeState<P> {
    const facelets = [...solvedState(puzzle).facelets];
    const checked = checkedCubies(puzzle, cubies);
    const corners = puzzle === '2x2' ? cornerFacelets2x2 : cornerFacelets3x3;
    checked.cp.forEach((piece, position) => {
        const orientation = checked.co[position as Corner];
        corners[position as Corner].forEach((destination, sticker) => {
            facelets[destination] = cornerColors[piece].charAt((sticker + 3 - orientation) % 3);
        });
    });
    if (puzzle === '3x3') {
        checked.ep.forEach((piece, position) => {
            const orientation = checked.eo[position as Edge];
            edgeFacelets3x3[position as Edge].forEach((destination, sticker) => {
                facelets[destination] = edgeColors[piece].charAt(sticker ^ orientation);
            });
        });
    }
    return Object.freeze({ puzzle, facelets: facelets.join('') });
}

export function cubiesFromState(state: CubeState): ValidatedCubies {
    requirePuzzle(state.puzzle);
    const { puzzle, facelets } = state;
    const corners = puzzle === '2x2' ? cornerFacelets2x2 : cornerFacelets3x3;
    if (puzzle === '2x2') validate2x2Facelets(facelets);
    else validate3x3Facelets(facelets);
    const cp: number[] = [];
    const co: number[] = [];
    for (const stickers of corners) {
        const colors = stickers.map((index) => facelets.charAt(index)).join('');
        const orientation = [...colors].findIndex((face) => face === 'U' || face === 'D');
        const piece = cornerColors.findIndex((expected) =>
            [...expected].every((face, index) => face === colors.charAt((index + orientation) % 3)),
        );
        if (orientation < 0 || piece < 0) throw new RangeError('Invalid corner colors');
        cp.push(piece);
        co.push(orientation);
    }
    const ep: number[] = [];
    const eo: number[] = [];
    if (puzzle === '3x3') {
        for (const stickers of edgeFacelets3x3) {
            const colors = stickers.map((index) => facelets.charAt(index)).join('');
            let piece = edgeColors.findIndex((expected) => expected === colors);
            let orientation = 0;
            if (piece < 0) {
                piece = edgeColors.findIndex(
                    (expected) => expected === [...colors].reverse().join(''),
                );
                orientation = 1;
            }
            if (piece < 0) throw new RangeError('Invalid edge colors');
            ep.push(piece);
            eo.push(orientation);
        }
    }
    return checkedCubies(puzzle, { cp, co, ep, eo });
}

export function validateState(state: CubeState): void {
    cubiesFromState(state);
}

export function applyMove<P extends Puzzle>(state: CubeState<P>, move: Move): CubeState<P> {
    if (!/^[URFDLB](?:2|')?$/.test(move)) throw new RangeError('Invalid cube move');
    let current = cubiesFromState(state);
    const rotation = turns[move.charAt(0) as Face];
    const count = move.endsWith('2') ? 2 : move.endsWith("'") ? 3 : 1;
    for (let turn = 0; turn < count; turn++) {
        const cp = rotation.corners.map(([piece]) => current.cp[piece]);
        const co = rotation.corners.map(
            ([piece, orientation]) => (current.co[piece] + orientation) % 3,
        );
        const ep = rotation.edges.map(([piece]) => current.ep[piece]);
        const eo = rotation.edges.map(([piece, orientation]) => current.eo[piece] ^ orientation);
        current = checkedCubies(state.puzzle, { cp, co, ep, eo });
    }
    return stateFromCubies(state.puzzle, current);
}
