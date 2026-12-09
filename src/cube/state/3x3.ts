import { validateFacelets } from './layout.js';

export const cornerFacelets3x3 = [
    [8, 9, 20],
    [6, 18, 38],
    [0, 36, 47],
    [2, 45, 11],
    [29, 26, 15],
    [27, 44, 24],
    [33, 53, 42],
    [35, 17, 51],
] as const;

export const edgeFacelets3x3 = [
    [5, 10],
    [7, 19],
    [3, 37],
    [1, 46],
    [32, 16],
    [28, 25],
    [30, 43],
    [34, 52],
    [23, 12],
    [21, 41],
    [50, 39],
    [48, 14],
] as const;

export function validate3x3Facelets(facelets: string): void {
    validateFacelets(facelets, 9);
    if ([...'URFDLB'].some((face, index) => facelets.charAt(index * 9 + 4) !== face)) {
        throw new RangeError('Cube centers must use the URFDLB reference frame');
    }
}
