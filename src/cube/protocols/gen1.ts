import { Gen1Cipher } from '../../internal/crypto.js';
import { abortError } from '../../internal/errors.js';
import { deadline, SerialQueue } from '../../internal/queue.js';
import type { BleTransport } from '../../transport/transport.js';
import { applyMove, validateState } from '../state/common.js';
import type { CubeState, Face, Move } from '../types.js';
import type { GanProtocol, ProtocolEvent } from './protocol.js';

const SUFFIX = '-0000-1000-8000-00805f9b34fb';
const SERVICE = `0000fff0${SUFFIX}`;
const INFO = `0000180a${SUFFIX}`;
const FIRMWARE = `00002a28${SUFFIX}`;
const HARDWARE = `00002a23${SUFFIX}`;
const FACELETS = `0000fff2${SUFFIX}`;
const STATE = `0000fff5${SUFFIX}`;
const TIMING = `0000fff6${SUFFIX}`;
const BATTERY = `0000fff7${SUFFIX}`;
const KEY10 = [198, 202, 21, 223, 79, 110, 19, 182, 119, 13, 230, 89, 58, 175, 186, 162];
const KEY11 = [67, 226, 91, 214, 125, 220, 120, 216, 7, 96, 163, 218, 130, 60, 1, 241];
const FACES: readonly Face[] = ['U', 'R', 'F', 'D', 'L', 'B'];
const SUFFIXES = ['', '2', "'"] as const;

export class GanGen1Protocol implements GanProtocol<'3x3'> {
    readonly puzzle = '3x3';
    readonly resetSupported = false;
    readonly #queue = new SerialQueue();
    #context: { transport: BleTransport; cipher: Gen1Cipher } | null = null;
    #emit: ((event: ProtocolEvent<'3x3'>) => void) | null = null;
    #state: CubeState<'3x3'> | null = null;
    #serial = 0;
    #epoch = 0;
    #timer: ReturnType<typeof setTimeout> | null = null;
    #pendingState: Promise<CubeState<'3x3'>> | null = null;
    #lastTime: number | null = null;

    readonly #gyroscope: boolean;

    constructor(puzzle: '3x3' = '3x3', gyroscope = true) {
        if (puzzle !== '3x3') throw new RangeError('GAN Gen1 supports only 3x3 cubes');
        this.#gyroscope = gyroscope;
    }

    async initialize(
        transport: BleTransport,
        emit: (event: ProtocolEvent<'3x3'>) => void,
    ): Promise<void> {
        void this.dispose();
        const epoch = this.#epoch;
        this.#emit = emit;
        try {
            const firmware = await this.#read(epoch, transport, INFO, FIRMWARE);
            if (firmware.length !== 3) throw new Error('Invalid GAN Gen1 firmware information');
            const version =
                Number(firmware[0]) * 65536 + Number(firmware[1]) * 256 + Number(firmware[2]);
            if (version <= 0x010007 || (version & 0xfffe00) !== 0x010000) {
                throw new Error('Unsupported GAN Gen1 firmware');
            }
            const hardware = await this.#read(epoch, transport, INFO, HARDWARE);
            if (hardware.length < 6) throw new Error('Invalid GAN Gen1 system identifier');
            const key = Uint8Array.from((version & 256) === 0 ? KEY10 : KEY11);
            for (let i = 0; i < 6; ++i) key[i] = (Number(key[i]) + Number(hardware[5 - i])) & 255;
            this.#context = { transport, cipher: new Gen1Cipher(key) };
        } catch (error) {
            if (epoch === this.#epoch) await this.dispose();
            throw error;
        }
    }

    async dispose(): Promise<void> {
        ++this.#epoch;
        if (this.#timer !== null) clearTimeout(this.#timer);
        this.#timer = null;
        this.#context = null;
        this.#emit = null;
        this.#state = null;
        this.#pendingState = null;
        this.#lastTime = null;
    }

    readState(): Promise<CubeState<'3x3'>> {
        if (this.#pendingState) return this.#pendingState;
        const epoch = this.#epoch;
        const pending = this.#queue.run(async () => {
            for (let attempt = 0; attempt < 3; ++attempt) {
                const before = await this.#data(epoch, STATE, 19);
                const facelets = await this.#data(epoch, FACELETS, 18);
                const after = await this.#data(epoch, STATE, 19);
                if (before[12] !== after[12]) continue;
                let result = '';
                for (let face = 0; face < 6; ++face) {
                    const offset = face * 3;
                    const bits =
                        Number(facelets[offset ^ 1]) * 65536 +
                        Number(facelets[(offset + 1) ^ 1]) * 256 +
                        Number(facelets[(offset + 2) ^ 1]);
                    for (let sticker = 0; sticker < 8; ++sticker) {
                        if (sticker === 4) result += FACES[face];
                        const color = FACES[(bits >>> (21 - sticker * 3)) & 7];
                        if (!color) throw new Error('Invalid GAN Gen1 facelet color');
                        result += color;
                    }
                }
                const state = Object.freeze({ puzzle: this.puzzle, facelets: result });
                validateState(state);
                this.#state = state;
                this.#serial = Number(after[12]);
                this.#lastTime = null;
                this.#schedule(epoch);
                return state;
            }
            throw new Error('Cube moved while reading GAN Gen1 state');
        });
        this.#pendingState = pending;
        const finish = (): void => {
            if (this.#pendingState === pending) this.#pendingState = null;
        };
        void pending.then(finish, finish);
        return pending;
    }

    readBattery(): Promise<number> {
        const epoch = this.#epoch;
        return this.#queue.run(async () => {
            const data = await this.#data(epoch, BATTERY, 8);
            const battery = Number(data[7]);
            if (battery > 100) throw new Error('Invalid GAN Gen1 battery percentage');
            return battery;
        });
    }

    async resetState(): Promise<void> {
        throw new Error('Hardware state reset is not supported by the GAN Gen1 protocol');
    }

    async #read(
        epoch: number,
        transport: BleTransport,
        service: string,
        characteristic: string,
    ): Promise<Uint8Array> {
        if (epoch !== this.#epoch) throw abortError();
        const result = await deadline(transport.read(service, characteristic), 3000);
        if (epoch !== this.#epoch) throw abortError();
        return result;
    }

    async #data(epoch: number, characteristic: string, minimum: number): Promise<Uint8Array> {
        const context = this.#context;
        if (!context) throw new Error('GAN Gen1 protocol is not initialized');
        const data = context.cipher.decrypt(
            await this.#read(epoch, context.transport, SERVICE, characteristic),
        );
        if (data.length < minimum) throw new Error('Truncated GAN Gen1 packet');
        return data;
    }

    #schedule(epoch: number): void {
        if (this.#timer !== null) clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
            this.#timer = null;
            void this.#queue
                .run(() => this.#poll(epoch))
                .then(
                    () => {
                        if (epoch === this.#epoch && this.#state) this.#schedule(epoch);
                    },
                    () => {
                        if (epoch === this.#epoch) this.#desync();
                    },
                );
        }, 30);
    }

    #desync(): void {
        this.#state = null;
        this.#lastTime = null;
        this.#emit?.({ type: 'desync' });
    }

    async #poll(epoch: number): Promise<void> {
        let state = this.#state;
        if (!state) return;
        const packet = await this.#data(epoch, STATE, 19);
        if (this.#gyroscope) {
            const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
            const x = view.getInt16(0, true) / 16384;
            const y = view.getInt16(2, true) / 16384;
            const z = view.getInt16(4, true) / 16384;
            const length = x * x + y * y + z * z;
            if (length <= 1)
                this.#emit?.({
                    type: 'gyroscope',
                    rotation: { x, y: z, z: -y, w: Math.sqrt(1 - length) },
                });
        }
        const serial = Number(packet[12]);
        const count = (serial - this.#serial) & 255;
        if (count === 0) return;
        if (count > 6) {
            this.#desync();
            return;
        }
        const timing = await this.#data(epoch, TIMING, 19);
        const after = await this.#data(epoch, STATE, 19);
        if (after[12] !== packet[12]) return;
        const elapsed = new DataView(timing.buffer, timing.byteOffset, timing.byteLength);
        const moves: { move: Move; interval: number }[] = [];
        for (let offset = count - 1; offset >= 0; --offset) {
            const code = Number(packet[18 - offset]);
            const face = FACES[Math.floor(code / 3)];
            const suffix = SUFFIXES[code % 3];
            if (!face || suffix === undefined) {
                this.#desync();
                return;
            }
            moves.push({
                move: `${face}${suffix}`,
                interval: elapsed.getUint16(17 - 2 * offset, true),
            });
        }
        const firstInterval = elapsed.getUint16(19 - 2 * count, true);
        let time = this.#lastTime;
        if (time !== null && count > 1 && firstInterval === 0) {
            this.#desync();
            return;
        }
        if (time === null || (count === 1 && firstInterval === 0)) {
            time = performance.now() - moves.slice(1).reduce((sum, item) => sum + item.interval, 0);
        } else {
            time += firstInterval;
        }
        if (moves.slice(1).some((item) => item.interval === 0)) {
            this.#desync();
            return;
        }
        for (const [index, item] of moves.entries()) {
            if (index > 0) time += item.interval;
            state = applyMove(state, item.move);
            this.#state = state;
            this.#lastTime = time;
            this.#emit?.({ type: 'move', move: { move: item.move, timestamp: time }, state });
            if (epoch !== this.#epoch) return;
        }
        this.#serial = serial;
    }
}
