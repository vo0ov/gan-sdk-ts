export class UnsupportedFeatureError extends Error {
    constructor(feature: string) {
        super(`GAN feature is not supported: ${feature}`);
        this.name = 'UnsupportedFeatureError';
    }
}

export function isNotFoundError(error: unknown): boolean {
    return error instanceof Error && error.name === 'NotFoundError';
}

export function abortError(): Error {
    const error = new Error('Operation cancelled');
    error.name = 'AbortError';
    return error;
}

export function notConnectedError(): Error {
    return new Error('BLE transport is not connected');
}

export function notFoundError(uuid: string): Error {
    const error = new Error(`BLE characteristic not found: ${uuid}`);
    error.name = 'NotFoundError';
    return error;
}
