import { GanCipher } from '../src/internal/crypto.js';
import type { BleTransport } from '../src/transport/transport.js';
import type { Unsubscribe } from '../src/types.js';
import type { Puzzle } from '../src/cube/types.js';
import { SERVICES, COMMANDS, NOTIFICATIONS } from '../src/cube/protocols/codec.js';
import type { Generation } from '../src/cube/protocols/codec.js';

export const MAC = '00:11:22:33:44:55';
export function bits(data: Uint8Array, start: number, count: number, value: number): void {
    for (let bit = 0; bit < count; bit++) {
        const offset = start + bit;
        const index = Math.floor(offset / 8);
        const previous = data[index] ?? 0;
        const mask = 1 << (7 - (offset % 8));
        data[index] =
            (previous & ~mask) | (Math.floor(value / 2 ** (count - bit - 1)) & 1 ? mask : 0);
    }
}
export function crc(data: Uint8Array): number {
    let value = 0xffff;
    for (const byte of data) {
        value ^= byte << 8;
        for (let bit = 0; bit < 8; bit++)
            value = (value & 0x8000 ? (value << 1) ^ 0x1021 : value << 1) & 0xffff;
    }
    return value;
}
export function packet4(...frames: Uint8Array[]): Uint8Array {
    const size = Math.max(20, frames.reduce((sum, f) => sum + f.length, 0) + 2);
    const result = new Uint8Array(size);
    let offset = 0;
    for (const frame of frames) {
        result.set(frame, offset);
        offset += frame.length;
    }
    new DataView(result.buffer).setUint16(size - 2, crc(result.subarray(0, -2)), true);
    return result;
}
export function tlv(opcode: number, body: readonly number[]): Uint8Array {
    return new Uint8Array([opcode, body.length, ...body]);
}
export function statePacket(
    generation: Generation,
    serial = 0,
    cp = [0, 1, 2, 3, 4, 5, 6, 7],
    co = [0, 0, 0, 0, 0, 0, 0, 0],
): Uint8Array {
    const result = new Uint8Array(generation === 4 ? 16 : 20);
    const offset = generation === 2 ? 12 : generation === 3 ? 40 : 32;
    if (generation === 2) {
        result[0] = 0x40;
        bits(result, 4, 8, serial);
    } else {
        result.set(generation === 3 ? [0x55, 2, 14] : [0xed, 14]);
        new DataView(result.buffer).setUint16(generation === 3 ? 3 : 2, serial, true);
    }
    for (let i = 0; i < 7; i++) bits(result, offset + i * 3, 3, cp[i] ?? 0);
    for (let i = 0; i < (generation === 2 ? 7 : 8); i++)
        bits(result, offset + 21 + i * 2, 2, co[i] ?? 0);
    const edge = offset + (generation === 2 ? 35 : 37);
    for (let i = 0; i < 11; i++) bits(result, edge + i * 4, 4, i);
    return generation === 4 ? packet4(result) : result;
}
export function moveFrame(
    generation: 3 | 4,
    serial: number,
    time: number,
    face = 2,
    direction = 0,
): Uint8Array {
    const result = new Uint8Array(generation === 3 ? 20 : 9);
    result.set(generation === 3 ? [0x55, 1, 7] : [1, 7]);
    const start = generation === 3 ? 3 : 2;
    const view = new DataView(result.buffer);
    view.setUint32(start, time, true);
    view.setUint16(start + 4, serial, true);
    result[start + 6] = (direction << 6) | face;
    return result;
}
export function movePacket(
    generation: 3 | 4,
    serial: number,
    time: number,
    face = 2,
    direction = 0,
): Uint8Array {
    const frame = moveFrame(generation, serial, time, face, direction);
    return generation === 4 ? packet4(frame) : frame;
}
export function batch(
    serial: number,
    faces = [0, 1, 2, 3, 4, 5, 0],
    intervals = [10, 20, 30, 40, 50, 60, 70],
): Uint8Array {
    const result = new Uint8Array(20);
    result[0] = 0x20;
    bits(result, 4, 8, serial);
    for (let i = 0; i < 7; i++) {
        bits(result, 12 + i * 5, 4, faces[i] ?? 0);
        bits(result, 16 + i * 5, 1, i % 2);
        bits(result, 47 + i * 16, 16, intervals[i] ?? 10);
    }
    return result;
}
export function batteryPacket(generation: Generation, level = 42, index = 0): Uint8Array {
    if (generation === 4) return packet4(tlv(0xef, [index, level]));
    const data = new Uint8Array(20);
    data.set(generation === 2 ? [0x90, level] : [0x55, 0x10, 1, level]);
    return data;
}
export function gyroPacket(generation: 2 | 4, components = [32767, 0, 0, 0]): Uint8Array {
    const result = new Uint8Array(generation === 4 ? 12 : 20);
    result.set(generation === 4 ? [0xec, 10] : [0x10]);
    for (let i = 0; i < 4; i++)
        bits(result, (generation === 4 ? 16 : 4) + 16 * i, 16, components[i] ?? 0);
    return generation === 4 ? packet4(result) : result;
}
export class FakeBle implements BleTransport {
    readonly cipher: GanCipher;
    callbacks: Array<(data: Uint8Array) => void> = [];
    callback: ((data: Uint8Array) => void) | null = null;
    writes: Array<{ characteristic: string; data: Uint8Array; response: boolean }> = [];
    unsubscribed = 0;
    generation: Generation;
    onWrite: ((plain: Uint8Array, characteristic: string) => void | Promise<void>) | null = null;
    onSubscribe: (() => Promise<void>) | null = null;
    autoReply = true;
    constructor(generation: Generation, puzzle: Puzzle = '3x3', mac = MAC) {
        this.generation = generation;
        this.cipher = new GanCipher(mac, puzzle);
    }
    async hasCharacteristic(service: string, characteristic: string): Promise<boolean> {
        return (
            service === SERVICES[this.generation] &&
            (characteristic === COMMANDS[this.generation] ||
                characteristic === NOTIFICATIONS[this.generation])
        );
    }
    async connect(): Promise<void> {}
    async disconnect(): Promise<void> {}
    async read(): Promise<Uint8Array> {
        throw new Error('Unexpected read');
    }
    async write(
        _service: string,
        characteristic: string,
        data: Uint8Array,
        response: boolean,
    ): Promise<void> {
        const plain = this.cipher.decrypt(data);
        this.writes.push({ characteristic, data: plain, response });
        if (this.onWrite) await this.onWrite(plain, characteristic);
        if (!this.autoReply) return;
        const isState =
            this.generation === 2
                ? plain[0] === 4
                : this.generation === 3
                  ? plain[1] === 1
                  : plain[3] === 0xed;
        const isBattery =
            this.generation === 2
                ? plain[0] === 9
                : this.generation === 3
                  ? plain[1] === 7
                  : plain[3] === 0xef;
        if (this.generation === 2 && plain[0] === 5) {
            const hardware = new Uint8Array(20);
            hardware[0] = 0x50;
            hardware[13] = 0x80;
            this.send(hardware);
        } else if (this.generation === 3 && plain[0] === 0x68 && plain[1] === 4) {
            const hardware = new Uint8Array(20);
            hardware.set([0x55, 7, 8, 0, ...new TextEncoder().encode('icV2S'), 0, 0]);
            this.send(hardware);
        } else if (this.generation === 4 && plain[0] === 0xdf) {
            this.send(packet4(tlv(0xfc, [0, ...new TextEncoder().encode('GAN16ui')])));
        } else if (isState) this.send(statePacket(this.generation));
        else if (isBattery) this.send(batteryPacket(this.generation));
        else if (this.generation === 4 && plain[0] === 0xd2) this.send(packet4(tlv(0xd2, [1])));
    }
    async subscribe(
        _service: string,
        _characteristic: string,
        callback: (data: Uint8Array) => void,
    ): Promise<Unsubscribe> {
        this.callbacks.push(callback);
        this.callback = callback;
        if (this.onSubscribe) await this.onSubscribe();
        return () => {
            this.unsubscribed++;
            if (this.callback === callback) this.callback = null;
        };
    }
    onDisconnect(): Unsubscribe {
        return () => {};
    }
    send(plain: Uint8Array): void {
        this.callback?.(this.cipher.encrypt(plain));
    }
}
