import { describe, expect, it } from 'vitest';
import type { CubeState, Move, Puzzle } from '../src/cube/types.js';
import {
    applyMove,
    cubiesFromState,
    solvedState,
    stateFromCubies,
    validateState,
} from '../src/cube/state/common.js';

const cp = [0, 1, 2, 3, 4, 5, 6, 7];
const co = [0, 0, 0, 0, 0, 0, 0, 0];
const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const identity = { cp, co, ep, eo };
const moves: Move[] = [...'URFDLB'].flatMap((face) => [face, `${face}2`, `${face}'`] as Move[]);

function swap(state: CubeState, first: number, second: number): CubeState {
    const facelets = [...state.facelets];
    facelets[first] = state.facelets.charAt(second);
    facelets[second] = state.facelets.charAt(first);
    return { ...state, facelets: facelets.join('') };
}

function stickerReference(state: CubeState, move: Move): string {
    const n = state.puzzle === '2x2' ? 2 : 3;
    const m = n - 1;
    type Vec = readonly [number, number, number];
    const stickers: { position: Vec; normal: Vec; color: string }[] = [];
    for (let face = 0; face < 6; face++) {
        for (let row = 0; row < n; row++) {
            for (let col = 0; col < n; col++) {
                const a = 2 * col - m;
                const b = m - 2 * row;
                const geometries: readonly (readonly [Vec, Vec])[] = [
                    [
                        [a, m, -b],
                        [0, 1, 0],
                    ],
                    [
                        [m, b, -a],
                        [1, 0, 0],
                    ],
                    [
                        [a, b, m],
                        [0, 0, 1],
                    ],
                    [
                        [a, -m, b],
                        [0, -1, 0],
                    ],
                    [
                        [-m, b, a],
                        [-1, 0, 0],
                    ],
                    [
                        [-a, b, -m],
                        [0, 0, -1],
                    ],
                ];
                const geometry = geometries[face];
                if (geometry === undefined) throw new Error('Bad reference face');
                stickers.push({
                    position: geometry[0],
                    normal: geometry[1],
                    color: state.facelets.charAt(face * n * n + row * n + col),
                });
            }
        }
    }
    const faceIndex = 'URFDLB'.indexOf(move.charAt(0));
    const axes: Vec[] = [
        [0, 1, 0],
        [1, 0, 0],
        [0, 0, 1],
        [0, -1, 0],
        [-1, 0, 0],
        [0, 0, -1],
    ];
    const axis = axes[faceIndex];
    if (axis === undefined) throw new Error('Bad reference move');
    const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const rotate = (v: Vec): Vec => {
        const along = dot(axis, v);
        return [
            axis[0] * along - (axis[1] * v[2] - axis[2] * v[1]),
            axis[1] * along - (axis[2] * v[0] - axis[0] * v[2]),
            axis[2] * along - (axis[0] * v[1] - axis[1] * v[0]),
        ];
    };
    const result = [...state.facelets];
    for (const sticker of stickers) {
        let position = sticker.position;
        let normal = sticker.normal;
        if (dot(position, axis) === m) {
            const count = move.endsWith('2') ? 2 : move.endsWith("'") ? 3 : 1;
            for (let i = 0; i < count; i++) {
                position = rotate(position);
                normal = rotate(normal);
            }
        }
        const destination = stickers.findIndex(
            (candidate) =>
                candidate.position.every((v, i) => v === position[i]) &&
                candidate.normal.every((v, i) => v === normal[i]),
        );
        if (destination < 0) throw new Error('Reference geometry is not closed');
        result[destination] = sticker.color;
    }
    return result.join('');
}

describe.each(['2x2', '3x3'] as const)('%s cube state', (puzzle) => {
    it('creates frozen solved facelets and converts cubies both directions', () => {
        const state = solvedState(puzzle);
        expect(state.facelets).toBe(
            [...'URFDLB'].map((face) => face.repeat(puzzle === '2x2' ? 4 : 9)).join(''),
        );
        expect(state).toEqual(stateFromCubies(puzzle, identity));
        expect(cubiesFromState(state)).toEqual(identity);
        expect(Object.isFrozen(state)).toBe(true);
        expect(Object.isFrozen(stateFromCubies(puzzle, identity))).toBe(true);
        expect(() => validateState(state)).not.toThrow();
    });
    it.each(moves)('matches independent spatial rotation for %s on a scrambled cube', (move) => {
        let state: CubeState = solvedState(puzzle);
        for (const setup of ["F'", 'D2', 'B', "R'", 'L', 'U2'] as Move[])
            state = applyMove(state, setup);
        const previous = { ...state };
        const next = applyMove(state, move);
        expect(next.facelets).toBe(stickerReference(state, move));
        expect(state).toEqual(previous);
        expect(stateFromCubies(puzzle, cubiesFromState(next))).toEqual(next);
    });
    it('replays 500 deterministic moves and their inverse without drifting', () => {
        let state = solvedState(puzzle);
        const history: Move[] = [];
        let seed = 0x112358;
        for (let i = 0; i < 500; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const move = moves[seed % moves.length];
            if (move === undefined) throw new Error('Bad test move');
            history.push(move);
            state = applyMove(state, move);
        }
        for (const move of history.reverse()) {
            const inverse = (
                move.endsWith('2') ? move : move.endsWith("'") ? move.charAt(0) : `${move}'`
            ) as Move;
            state = applyMove(state, inverse);
        }
        expect(state).toEqual(solvedState(puzzle));
    });
    it.each(['', 'U', 'X'.repeat(24), 'U'.repeat(24)])(
        'rejects invalid facelets %s',
        (facelets) => {
            expect(() => validateState({ puzzle, facelets })).toThrow(RangeError);
        },
    );
    it('rejects illegal characters and incorrect color counts at correct length', () => {
        const state = solvedState(puzzle);
        expect(() => validateState({ ...state, facelets: 'X' + state.facelets.slice(1) })).toThrow(
            'facelets',
        );
        expect(() => validateState({ ...state, facelets: 'R' + state.facelets.slice(1) })).toThrow(
            'color counts',
        );
    });
    it('rejects mirrored corners even when color counts are correct', () => {
        const state = solvedState(puzzle);
        const first = puzzle === '2x2' ? 4 : 9;
        const second = puzzle === '2x2' ? 9 : 20;
        expect(() => validateState(swap(state, first, second))).toThrow('corner colors');
    });
});

describe('cubie invariants', () => {
    it('uses the expected conventional R face turn', () => {
        expect(applyMove(solvedState('3x3'), 'R').facelets).toBe(
            'UUFUUFUUFRRRRRRRRRFFDFFDFFDDDBDDBDDBLLLLLLLLLUBBUBBUBB',
        );
        expect(applyMove(solvedState('2x2'), 'R').facelets).toBe('UFUFRRRRFDFDDBDBLLLLUBUB');
    });
    it('accepts odd corner permutations only on 2x2', () => {
        const changed = { ...identity, cp: [1, 0, 2, 3, 4, 5, 6, 7] };
        expect(() => stateFromCubies('3x3', changed)).toThrow('parity');
        const state = stateFromCubies('2x2', changed);
        expect(cubiesFromState(state).cp).toEqual(changed.cp);
        expect(() => validateState(state)).not.toThrow();
    });
    it('does not require edge data on 2x2', () => {
        expect(stateFromCubies('2x2', { cp, co })).toEqual(solvedState('2x2'));
    });
    it.each([
        { cp, co },
        { cp, co, ep },
        { cp, co, eo },
    ])('requires both edge arrays on 3x3', (cubies) => {
        expect(() => stateFromCubies('3x3', cubies)).toThrow('requires edges');
    });
    it.each(
        [
            [],
            [0, 0, 2, 3, 4, 5, 6, 7],
            [0.5, 1, 2, 3, 4, 5, 6, 7],
            [-1, 1, 2, 3, 4, 5, 6, 7],
            [8, 1, 2, 3, 4, 5, 6, 7],
        ].map((cp) => ({ cp })),
    )('rejects invalid corner permutation %j', ({ cp }) => {
        expect(() => stateFromCubies('2x2', { cp, co })).toThrow('permutation');
    });
    it.each(
        [
            [],
            [0.5, 0, 0, 0, 0, 0, 0, 0],
            [-1, 0, 0, 0, 0, 0, 0, 0],
            [3, 0, 0, 0, 0, 0, 0, 0],
            [1, 0, 0, 0, 0, 0, 0, 0],
        ].map((co) => ({ co })),
    )('rejects invalid corner orientation %j', ({ co }) => {
        expect(() => stateFromCubies('2x2', { cp, co })).toThrow('orientation');
    });
    it('rejects invalid edges, single flips, twists and parity in facelets', () => {
        const state = solvedState('3x3');
        expect(() => validateState(swap(state, 5, 10))).toThrow('orientation');
        expect(() => validateState(swap(state, 5, 19))).toThrow('edge colors');
        expect(() => validateState(swap(state, 8, 19))).toThrow('corner colors');
        expect(() =>
            stateFromCubies('3x3', { ...identity, ep: [0, 0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }),
        ).toThrow('permutation');
        expect(() =>
            stateFromCubies('3x3', { ...identity, eo: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }),
        ).toThrow('orientation');
        const stickers = [...state.facelets];
        stickers[8] = 'R';
        stickers[9] = 'F';
        stickers[20] = 'U';
        expect(() => validateState({ ...state, facelets: stickers.join('') })).toThrow(
            'orientation',
        );
    });
    it('rejects center permutations, unsupported puzzles and invalid moves', () => {
        expect(() => validateState(swap(solvedState('3x3'), 4, 13))).toThrow('centers');
        expect(() => solvedState('4x4' as Puzzle)).toThrow('Unsupported');
        expect(() => validateState({ puzzle: '4x4' as Puzzle, facelets: '' })).toThrow(
            'Unsupported',
        );
        for (const move of ['X', 'r', 'R3', "U''", 'U R', ''])
            expect(() => applyMove(solvedState('3x3'), move as Move)).toThrow('move');
    });
});
