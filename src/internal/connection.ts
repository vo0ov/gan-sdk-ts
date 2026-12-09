export function abortError(): Error {
    const error = new Error('Operation cancelled');
    error.name = 'AbortError';
    return error;
}

export function withDeadline<T>(
    action: () => Promise<T>,
    signal: AbortSignal,
    milliseconds = 10_000,
): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
        let finished = false;
        const finish = (callback: () => void): void => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
            callback();
        };
        const cancel = (): void => finish(() => reject(abortError()));
        const timer = setTimeout(
            () => finish(() => reject(new Error('Operation timed out'))),
            milliseconds,
        );
        signal.addEventListener('abort', cancel, { once: true });
        try {
            void action().then(
                (value) => finish(() => resolve(value)),
                (error: unknown) => finish(() => reject(error)),
            );
        } catch (error) {
            finish(() => reject(error));
        }
    });
}

export function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
        const cancel = (): void => {
            clearTimeout(timer);
            reject(abortError());
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', cancel);
            resolve();
        }, milliseconds);
        signal.addEventListener('abort', cancel, { once: true });
    });
}
