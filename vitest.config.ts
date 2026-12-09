import { defineConfig } from 'vitest/config';
export default defineConfig({
    test: {
        include: ['tests/**/*.test.ts'],
        testTimeout: 10000,
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts'],
            reporter: ['text', 'json', 'json-summary', 'html', 'lcov'],
            thresholds: { lines: 100, statements: 100, functions: 100, branches: 100 },
        },
    },
});
