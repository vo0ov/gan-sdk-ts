export function crc16Ccitt(data: Uint8Array, initial = 0xffff): number {
    if (!Number.isInteger(initial) || initial < 0 || initial > 0xffff) {
        throw new RangeError('CRC initial value must be an unsigned 16-bit integer');
    }
    let crc = initial;
    for (const byte of data) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) {
            crc = ((crc << 1) ^ ((crc & 0x8000) !== 0 ? 0x1021 : 0)) & 0xffff;
        }
    }
    return crc;
}
