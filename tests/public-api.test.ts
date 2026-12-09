import { describe, expect, expectTypeOf, it } from 'vitest';
import * as sdk from '../src/index.js';
import * as cubes from '../src/cube/index.js';
import * as transports from '../src/transport/index.js';
import type { CubeState, GanCube, GanProtocol } from '../src/index.js';
import type { ConnectionState, Unsubscribe } from '../src/types.js';

describe('public entry points', () => {
    it('exports the agreed concrete cube and four interchangeable protocol constructors', () => {
        expect(Object.keys(sdk).sort()).toEqual([
            'GanCube',
            'GanGen1Protocol',
            'GanGen2Protocol',
            'GanGen3Protocol',
            'GanGen4Protocol',
        ]);
        expect(sdk).toEqual(cubes);
        expect(Object.keys(transports)).toEqual([]);
        const names = Object.getOwnPropertyNames(sdk.GanCube.prototype).sort();
        expect(names).toEqual([
            'battery',
            'connect',
            'connectionState',
            'constructor',
            'disconnect',
            'onBatteryChange',
            'onConnectionChange',
            'onGyroscope',
            'onMove',
            'puzzle',
            'resetState',
            'state',
        ]);
    });

    it('preserves puzzle-specific state and protocol types through the public package', () => {
        const protocol = new sdk.GanGen4Protocol('2x2', '00:00:00:00:00:00');
        expectTypeOf(protocol.puzzle).toEqualTypeOf<'2x2'>();
        expectTypeOf(protocol).toExtend<GanProtocol<'2x2'>>();
        expectTypeOf<GanCube<'2x2'>['state']>().toEqualTypeOf<CubeState<'2x2'> | null>();
        expectTypeOf<GanCube<'3x3'>['connectionState']>().toEqualTypeOf<ConnectionState>();
        expectTypeOf<GanCube<'3x3'>['onMove']>().returns.toEqualTypeOf<Unsubscribe>();
        expectTypeOf<GanCube['connect']>().returns.toEqualTypeOf<Promise<void>>();
        expect(protocol.puzzle).toBe('2x2');
    });
});
