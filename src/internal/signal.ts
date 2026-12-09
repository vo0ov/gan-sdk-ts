import type { Unsubscribe } from '../types.js';

export class Signal<T> {
    readonly #listeners = new Set<{ callback: (value: T) => void }>();

    subscribe(callback: (value: T) => void): Unsubscribe {
        const entry = { callback };
        this.#listeners.add(entry);
        return () => {
            this.#listeners.delete(entry);
        };
    }

    emit(value: T): void {
        for (const { callback } of [...this.#listeners]) {
            try {
                callback(value);
            } catch {
                continue;
            }
        }
    }
}
