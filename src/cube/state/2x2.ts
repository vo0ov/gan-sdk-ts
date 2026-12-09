import { validateFacelets } from './layout.js';

export const cornerFacelets2x2 = [
    [3, 4, 9],
    [2, 8, 17],
    [0, 16, 21],
    [1, 20, 5],
    [13, 11, 6],
    [12, 19, 10],
    [14, 23, 18],
    [15, 7, 22],
] as const;

export function validate2x2Facelets(facelets: string): void {
    validateFacelets(facelets, 4);
}
