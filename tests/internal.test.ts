import { afterEach, describe, expect, it, vi } from 'vitest';
import { GanCipher, Gen1Cipher } from '../src/internal/crypto.js';
import {
    abortError,
    isNotFoundError,
    notConnectedError,
    notFoundError,
} from '../src/internal/errors.js';
import { deadline, SerialQueue } from '../src/internal/queue.js';
import { Signal } from '../src/internal/signal.js';

const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));
afterEach(() => vi.useRealTimers());

describe('overlapping GAN AES with independently computed Node/OpenSSL vectors', () => {
    it.each([
        ['3x3', 16, '16b21bb86bbd79b3e47792038200124e'],
        ['3x3', 20, '16b21bb8ccaf8931a41fe91ab6e9417859bcd786'],
        ['3x3', 32, '16b21bb86bbd79b3e47792038200124e0a84f3963982033dbc6b4c70f4733d07'],
        ['2x2', 16, '26d1c89203f29656ffc86d65db1ddfb7'],
        ['2x2', 20, '26d1c8922da857d92860aad8c15ce89e02977c0f'],
        ['2x2', 32, '26d1c89203f29656ffc86d65db1ddfb77a5286dbfea367f954866d97d2b7be45'],
    ] as const)('%s / %i bytes', (puzzle, length, expected) => {
        const cipher = new GanCipher('01:23:45:67:89:AB', puzzle);
        const plain = Uint8Array.from({ length }, (_, index) => index);
        const copy = plain.slice();
        const encrypted = cipher.encrypt(plain);
        expect(encrypted).toEqual(hex(expected));
        expect(plain).toEqual(copy);
        expect(cipher.decrypt(encrypted)).toEqual(copy);
        expect(encrypted).toEqual(hex(expected));
    });
    it('accepts lower-case MAC and defaults to 3x3', () => {
        expect(new GanCipher('01:23:45:67:89:ab').encrypt(new Uint8Array(20))).toEqual(
            new GanCipher('01:23:45:67:89:AB', '3x3').encrypt(new Uint8Array(20)),
        );
    });
    it.each([
        '',
        'abc',
        '01:23:45:67:89',
        '01:23:45:67:89:az',
        ' 01:23:45:67:89:ab',
        '01-23-45-67-89-ab',
    ])('rejects invalid MAC %s', (mac) => {
        expect(() => new GanCipher(mac)).toThrow(RangeError);
    });
    it('rejects truncated or oversized payloads for both operations', () => {
        const cipher = new GanCipher('00:00:00:00:00:00');
        for (const size of [0, 15, 513]) {
            expect(() => cipher.encrypt(new Uint8Array(size))).toThrow(RangeError);
            expect(() => cipher.decrypt(new Uint8Array(size))).toThrow(RangeError);
        }
    });
    it('supports buffer slices and the maximum BLE packet bound', () => {
        const cipher = new GanCipher('FF:FF:FF:FF:FF:FF');
        const bytes = Uint8Array.from({ length: 520 }, (_, index) => index);
        expect(cipher.decrypt(cipher.encrypt(bytes.subarray(4, 516)))).toEqual(
            bytes.subarray(4, 516),
        );
    });
    it('validates Gen1 key and packet size', () => {
        expect(() => new Gen1Cipher(new Uint8Array(15))).toThrow(RangeError);
        expect(() => new Gen1Cipher(new Uint8Array(16)).decrypt(new Uint8Array(15))).toThrow(
            RangeError,
        );
    });
    it('decrypts the NIST AES-128 ECB known-answer vector without mutating its key', () => {
        const key = hex('000102030405060708090a0b0c0d0e0f');
        const cipher = new Gen1Cipher(key);
        key.fill(0);
        expect(cipher.decrypt(hex('69c4e0d86a7b0430d8cdb78070b4c55a'))).toEqual(
            hex('00112233445566778899aabbccddeeff'),
        );
    });
    it('decrypts two independent ECB blocks in the reverse overlap order', () => {
        const cipher = new Gen1Cipher(hex('000102030405060708090a0b0c0d0e0f'));
        const ciphertext = hex('69c4e0d86a7b0430d8cdb78070b4c55a69c4e0d86a7b0430d8cdb78070b4c55a');
        expect(cipher.decrypt(ciphertext)).toEqual(
            hex('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'),
        );
        expect(ciphertext[0]).toBe(0x69);
    });
});

describe('signals and serial GATT scheduling', () => {
    it('isolates failures, snapshots listeners, and keeps duplicate subscriptions independent', () => {
        const signal = new Signal<number>();
        const received: number[] = [];
        const listener = (value: number): void => {
            received.push(value);
        };
        const stop1 = signal.subscribe(listener);
        const stop2 = signal.subscribe(listener);
        signal.subscribe(() => {
            throw new Error('application handler');
        });
        const last = vi.fn();
        signal.subscribe(last);
        signal.emit(7);
        expect(received).toEqual([7, 7]);
        expect(last).toHaveBeenCalledWith(7);
        stop1();
        stop1();
        signal.emit(8);
        stop2();
        signal.emit(9);
        expect(received).toEqual([7, 7, 8]);
        expect(last).toHaveBeenCalledTimes(3);
    });
    it('serializes operations and recovers after rejection', async () => {
        const queue = new SerialQueue();
        const order: string[] = [];
        let release = (): void => undefined;
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        const first = queue.run(async () => {
            order.push('first');
            await blocked;
            throw new Error('first failed');
        });
        const checked = expect(first).rejects.toThrow('first failed');
        const second = queue.run(async () => {
            order.push('second');
            return 42;
        });
        await Promise.resolve();
        expect(order).toEqual(['first']);
        release();
        await checked;
        expect(await second).toBe(42);
        expect(order).toEqual(['first', 'second']);
    });
    it('clears deadlines after successful or failed native operations', async () => {
        vi.useFakeTimers();
        expect(await deadline(Promise.resolve(42))).toBe(42);
        await expect(deadline(Promise.reject(new Error('GATT failed')), 25)).rejects.toThrow(
            'GATT failed',
        );
        expect(vi.getTimerCount()).toBe(0);
    });
    it('rejects stalled native work without leaving an unhandled late rejection', async () => {
        vi.useFakeTimers();
        let rejectNative = (_error: Error): void => undefined;
        const native = new Promise<void>((_resolve, reject) => {
            rejectNative = reject;
        });
        const promise = deadline(native, 25);
        const checked = expect(promise).rejects.toMatchObject({ name: 'TimeoutError' });
        await vi.advanceTimersByTimeAsync(25);
        await checked;
        rejectNative(new Error('late native failure'));
        await Promise.resolve();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('transport errors', () => {
    it('distinguishes a missing characteristic from other failures', () => {
        expect(isNotFoundError(notFoundError('fff7'))).toBe(true);
        expect(isNotFoundError(new Error('write timed out'))).toBe(false);
        expect(isNotFoundError(null)).toBe(false);
        expect(isNotFoundError({ name: 'NotFoundError' })).toBe(false);
        expect(abortError().name).toBe('AbortError');
        expect(notConnectedError().message).toContain('not connected');
    });
});
