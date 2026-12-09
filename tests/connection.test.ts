import { afterEach, describe, expect, it, vi } from 'vitest';
import { delay, withDeadline } from '../src/internal/connection.js';
import { abortError } from '../src/internal/errors.js';

afterEach(() => vi.useRealTimers());

describe('connection deadlines', () => {
    it('creates recognizable cancellation errors', () => {
        expect(abortError()).toMatchObject({ name: 'AbortError', message: 'Operation cancelled' });
    });

    it('resolves and clears its timeout and cancellation listener', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        await expect(withDeadline(async () => 42, controller.signal)).resolves.toBe(42);
        expect(vi.getTimerCount()).toBe(0);
        expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
        controller.abort();
    });

    it('propagates synchronous exceptions and asynchronous rejection', async () => {
        const signal = new AbortController().signal;
        const problem = new Error('Failure');
        await expect(
            withDeadline(() => {
                throw problem;
            }, signal),
        ).rejects.toBe(problem);
        await expect(withDeadline(() => Promise.reject(problem), signal)).rejects.toBe(problem);
    });

    it('rejects pre-cancelled work without invoking it', async () => {
        const controller = new AbortController();
        controller.abort();
        const action = vi.fn(async () => 1);
        await expect(withDeadline(action, controller.signal)).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect(action).not.toHaveBeenCalled();
    });

    it('times out and ignores a late resolution', async () => {
        vi.useFakeTimers();
        const action = async (): Promise<number> =>
            new Promise((resolve) => setTimeout(() => resolve(1), 200));
        const task = withDeadline(action, new AbortController().signal, 100);
        const assertion = expect(task).rejects.toThrow('timed out');
        await vi.advanceTimersByTimeAsync(200);
        await assertion;
        expect(vi.getTimerCount()).toBe(0);
    });

    it('cancels running work and consumes a late rejection', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const action = async (): Promise<never> =>
            new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late')), 200));
        const task = withDeadline(action, controller.signal);
        const assertion = expect(task).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await vi.advanceTimersByTimeAsync(200);
        await assertion;
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('abortable delay', () => {
    it('resolves after the specified interval and detaches the listener', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const task = delay(25, controller.signal);
        await vi.advanceTimersByTimeAsync(25);
        await task;
        expect(remove).toHaveBeenCalled();
        controller.abort();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects both pre-cancelled and running delays without leaving a timer', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        const task = delay(100, controller.signal);
        const assertion = expect(task).rejects.toMatchObject({ name: 'AbortError' });
        controller.abort();
        await assertion;
        await expect(delay(10, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(vi.getTimerCount()).toBe(0);
    });
});
