export class SerialQueue {
    #tail: Promise<unknown> = Promise.resolve();

    run<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.#tail.then(operation);
        this.#tail = result.catch(() => undefined);
        return result;
    }
}

export function deadline<T>(operation: Promise<T>, milliseconds = 8000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            const error = new Error('BLE operation timed out');
            error.name = 'TimeoutError';
            reject(error);
        }, milliseconds);
        operation.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}
