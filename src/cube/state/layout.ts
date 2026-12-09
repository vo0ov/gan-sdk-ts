export function validateFacelets(facelets: string, countPerFace: number): void {
    if (facelets.length !== countPerFace * 6 || /[^URFDLB]/.test(facelets)) {
        throw new RangeError('Invalid cube facelets');
    }
    for (const face of 'URFDLB') {
        if ([...facelets].filter((sticker) => sticker === face).length !== countPerFace) {
            throw new RangeError('Invalid cube color counts');
        }
    }
}
