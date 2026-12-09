import { withDeadline } from '../../internal/connection.js';
import { abortError } from '../../internal/errors.js';
import { SerialQueue } from '../../internal/queue.js';
import type { BleTransport } from '../../transport/transport.js';
import type { Unsubscribe } from '../../types.js';
import type { TimerLightingOptions, TimerRecord, TimerRecords } from '../types.js';
import {
    clockCommand,
    decodeSettings,
    decodeTiming,
    EVENTS,
    lightingCommand,
    RECENT,
    RECENT_TAIL,
    recentAo5,
    recentTimes,
    SERVICE,
    SETTINGS,
    timingCommand,
} from './codec.js';
import type { SettingsFrame, TimingFrame } from './codec.js';
import type { GanTimerProtocol, TimerProtocolEvent } from './protocol.js';

type Frame = SettingsFrame | TimingFrame;
interface Session {
    readonly transport: BleTransport;
    readonly emit: (event: TimerProtocolEvent) => void;
    readonly controller: AbortController;
    readonly subscriptions: Unsubscribe[];
    readonly queue: SerialQueue;
    pending: {
        channel: string;
        receive: (frame: Frame) => void;
        reject: (error: unknown) => void;
    } | null;
}

export class TimerProtocolSession implements GanTimerProtocol {
    #session: Session | null = null;
    #epoch = 0;

    readonly extended: boolean;

    constructor(extended: boolean) {
        this.extended = extended;
    }

    readonly initialize = async (
        transport: BleTransport,
        emit: (event: TimerProtocolEvent) => void,
    ): Promise<void> => {
        const cleaning = this.dispose();
        const epoch = this.#epoch;
        await cleaning;
        if (epoch !== this.#epoch) throw abortError();
        const session: Session = {
            transport,
            emit,
            controller: new AbortController(),
            subscriptions: [],
            queue: new SerialQueue(),
            pending: null,
        };
        this.#session = session;
        try {
            const required = this.extended ? [EVENTS, RECENT, SETTINGS] : [EVENTS, RECENT];
            for (const channel of required) {
                this.#assert(session);
                const present = await transport.hasCharacteristic(SERVICE, channel);
                this.#assert(session);
                if (!present)
                    throw new Error('Missing required GAN timer characteristic: ' + channel);
            }
            await this.#subscribe(session, EVENTS);
            if (this.extended) await this.#subscribe(session, SETTINGS);
            this.#assert(session);
        } catch (error) {
            if (this.#session === session) await this.dispose();
            throw error;
        }
    };

    readonly dispose = async (): Promise<void> => {
        ++this.#epoch;
        const session = this.#session;
        this.#session = null;
        if (!session) return;
        session.controller.abort();
        session.pending = null;
        const failures: unknown[] = [];
        for (const unsubscribe of session.subscriptions.splice(0)) {
            try {
                unsubscribe();
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length)
            throw new AggregateError(failures, 'Failed to dispose GAN timer protocol');
    };

    async #subscribe(session: Session, channel: string): Promise<void> {
        const unsubscribe = await session.transport.subscribe(SERVICE, channel, (data) => {
            if (this.#session !== session) return;
            let frame: Frame;
            try {
                frame = channel === EVENTS ? decodeTiming(data) : decodeSettings(data);
            } catch (error) {
                if (session.pending?.channel === channel) session.pending.reject(error);
                if (channel === EVENTS) session.emit({ type: 'desync' });
                return;
            }
            if (session.pending?.channel === channel) session.pending.receive(frame);
            if (frame.kind === 'state')
                session.emit({ type: 'state', state: frame.state, time: frame.time });
            if (frame.kind === 'lowBattery') session.emit({ type: 'lowBattery' });
        });
        if (session.controller.signal.aborted) {
            unsubscribe();
            throw abortError();
        }
        session.subscriptions.push(unsubscribe);
    }

    #assert(session: Session): void {
        session.controller.signal.throwIfAborted();
    }

    #run<T>(action: (session: Session) => Promise<T>): Promise<T> {
        const session = this.#session;
        if (!session) return Promise.reject(new Error('GAN timer protocol is not initialized'));
        return session.queue.run(() => {
            this.#assert(session);
            return action(session);
        });
    }

    async #exchange<T>(
        session: Session,
        channel: string,
        bytes: Uint8Array,
        match: (frame: Frame) => T | undefined,
        timeout = 3000,
    ): Promise<T> {
        this.#assert(session);
        const reply = new Promise<T>((resolve, reject) => {
            session.pending = {
                channel,
                receive: (frame: Frame): void => {
                    try {
                        const result = match(frame);
                        if (result !== undefined) resolve(result);
                    } catch (error) {
                        reject(error);
                    }
                },
                reject,
            };
        });
        void reply.catch(() => undefined);
        try {
            return await withDeadline(
                async () => {
                    await session.transport.write(SERVICE, channel, bytes, true);
                    return reply;
                },
                session.controller.signal,
                timeout,
            );
        } finally {
            session.pending = null;
        }
    }

    readonly readCurrent = (): Promise<void> =>
        this.#run(async (session) => {
            let received = false;
            await this.#exchange(session, EVENTS, timingCommand(2), (event) => {
                if (event.kind !== 'current' || received) return undefined;
                received = true;
                if (event.running) session.emit({ type: 'current', time: event.time });
                return event;
            });
        });

    readonly readBattery = () =>
        this.#run(async (session) => {
            const result = await this.#exchange(session, SETTINGS, Uint8Array.of(2), (event) =>
                event.kind === 'battery' ? event.value : undefined,
            );
            return result;
        });

    #readHistoryChannel(session: Session, channel: string): Promise<Uint8Array> {
        this.#assert(session);
        return withDeadline(
            () => session.transport.read(SERVICE, channel),
            session.controller.signal,
            3000,
        );
    }

    readonly readRecentTimes = () =>
        this.#run(async (session) => {
            const head = await this.#readHistoryChannel(session, RECENT);
            const tail = await this.#readHistoryChannel(session, RECENT_TAIL);
            return recentTimes(head, tail);
        });

    readonly readAo5 = () =>
        this.#run(async (session) =>
            recentAo5(await this.#readHistoryChannel(session, RECENT_TAIL)),
        );

    readonly readLighting = () =>
        this.#run(async (session) => {
            const value = await this.#exchange(session, SETTINGS, Uint8Array.of(1, 0), (event) =>
                event.kind === 'lighting' ? event.value : undefined,
            );
            return value;
        });

    readonly writeLighting = (options: TimerLightingOptions): Promise<void> =>
        this.#run(async (session) => {
            const bytes = lightingCommand(options);
            await withDeadline(
                () => session.transport.write(SERVICE, SETTINGS, bytes, true),
                session.controller.signal,
                3000,
            );
        });

    async #count(session: Session): Promise<number> {
        const count = await this.#exchange(session, SETTINGS, Uint8Array.of(3, 2), (event) =>
            event.kind === 'count' ? event.count : undefined,
        );
        return count;
    }

    readonly readRecordCount = () => this.#run((session) => this.#count(session));

    readonly readRecords = (): Promise<TimerRecords> =>
        this.#run(async (session) => {
            const expectedCount = await this.#count(session);
            const records: TimerRecord[] = [];
            let year: number | null = null;
            if (expectedCount > 0) {
                await this.#exchange(
                    session,
                    SETTINGS,
                    Uint8Array.of(3, 1),
                    (event) => {
                        if (event.kind === 'year') year = event.year;
                        if (event.kind !== 'records') return undefined;
                        if (year === null) throw new Error('Timer records received before year');
                        for (const fields of event.records) {
                            const date = new Date(Date.UTC(year, fields.month - 1, fields.day));
                            if (date.getUTCMonth() !== fields.month - 1)
                                throw new Error('Invalid timer record date');
                            records.push(Object.freeze({ year, ...fields }));
                        }
                        if (records.length > expectedCount)
                            throw new Error('Timer record count exceeded');
                        return records.length === expectedCount ? true : undefined;
                    },
                    120_000,
                );
            }
            if (records.length !== expectedCount) throw new Error('Timer record count mismatch');
            return Object.freeze({
                expectedCount,
                records: Object.freeze(records),
                verification: 'count-only' as const,
            });
        });

    readonly clearRecords = (): Promise<void> =>
        this.#run(async (session) => {
            const success = await this.#exchange(
                session,
                SETTINGS,
                Uint8Array.of(6, 255),
                (event) => (event.kind === 'delete' ? event.success : undefined),
            );
            if (!success) throw new Error('GAN timer record deletion rejected');
            if ((await this.#count(session)) !== 0)
                throw new Error('GAN timer records were not cleared');
        });

    readonly setClock = (date: Date): Promise<void> =>
        this.#run(async (session) => {
            const success = await this.#exchange(session, SETTINGS, clockCommand(date), (event) =>
                event.kind === 'clock' ? event.success : undefined,
            );
            if (!success) throw new Error('GAN timer clock update rejected');
        });
}
