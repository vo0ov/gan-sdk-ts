import { cbc, ecb } from '@noble/ciphers/aes.js';
import type { Puzzle } from '../cube/types.js';

const ROOT_KEY = Uint8Array.from([1, 2, 66, 40, 49, 145, 22, 7, 32, 5, 24, 84, 66, 17, 18, 83]);
const ROOT_IV = Uint8Array.from([17, 3, 50, 40, 33, 1, 118, 39, 32, 149, 120, 20, 50, 18, 2, 67]);
const CORNER_KEY = Uint8Array.from([
    88, 152, 97, 252, 31, 236, 215, 96, 159, 133, 211, 98, 190, 55, 23, 44,
]);
const CORNER_IV = Uint8Array.from([
    127, 97, 208, 82, 117, 193, 57, 82, 8, 46, 84, 29, 138, 120, 99, 77,
]);

export class GanCipher {
    readonly #key: Uint8Array;
    readonly #iv: Uint8Array;

    constructor(mac: string, puzzle: Puzzle = '3x3') {
        if (!/^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(mac)) {
            throw new RangeError('MAC must contain six colon-separated hexadecimal octets');
        }
        this.#key = (puzzle === '2x2' ? CORNER_KEY : ROOT_KEY).slice();
        this.#iv = (puzzle === '2x2' ? CORNER_IV : ROOT_IV).slice();
        const salt = mac
            .split(':')
            .map((value) => Number.parseInt(value, 16))
            .reverse();
        for (const [index, value] of salt.entries()) {
            this.#key[index] = (Number(this.#key[index]) + value) % 255;
            this.#iv[index] = (Number(this.#iv[index]) + value) % 255;
        }
    }

    encrypt(data: Uint8Array): Uint8Array {
        const result = this.#copy(data);
        result.set(
            cbc(this.#key, this.#iv, { disablePadding: true }).encrypt(result.subarray(0, 16)),
        );
        if (result.length > 16) {
            result.set(
                cbc(this.#key, this.#iv, { disablePadding: true }).encrypt(result.subarray(-16)),
                result.length - 16,
            );
        }
        return result;
    }

    decrypt(data: Uint8Array): Uint8Array {
        const result = this.#copy(data);
        if (result.length > 16) {
            result.set(
                cbc(this.#key, this.#iv, { disablePadding: true }).decrypt(result.subarray(-16)),
                result.length - 16,
            );
        }
        result.set(
            cbc(this.#key, this.#iv, { disablePadding: true }).decrypt(result.subarray(0, 16)),
        );
        return result;
    }

    #copy(data: Uint8Array): Uint8Array {
        if (data.length < 16 || data.length > 512)
            throw new RangeError('GAN AES packet length must be 16..512 bytes');
        return data.slice();
    }
}

export class Gen1Cipher {
    readonly #key: Uint8Array;
    constructor(key: Uint8Array) {
        if (key.length !== 16) throw new RangeError('GAN Gen1 key must contain 16 bytes');
        this.#key = key.slice();
    }
    decrypt(data: Uint8Array): Uint8Array {
        if (data.length < 16)
            throw new RangeError('GAN Gen1 packet must contain at least 16 bytes');
        const result = data.slice();
        if (result.length > 16) {
            result.set(
                ecb(this.#key, { disablePadding: true }).decrypt(result.subarray(-16)),
                result.length - 16,
            );
        }
        result.set(ecb(this.#key, { disablePadding: true }).decrypt(result.subarray(0, 16)));
        return result;
    }
}
