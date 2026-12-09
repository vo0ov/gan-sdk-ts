export function readBits(data: Uint8Array, start: number, count: number): number {
    if (
        !Number.isInteger(start) ||
        start < 0 ||
        !Number.isInteger(count) ||
        count < 0 ||
        count > 53 ||
        start + count > data.byteLength * 8
    ) {
        throw new RangeError('Bit range exceeds packet bounds');
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let value = 0;
    for (let bit = start; bit < start + count; bit++) {
        value = value * 2 + ((view.getUint8(Math.floor(bit / 8)) >> (7 - (bit % 8))) & 1);
    }
    return value;
}
