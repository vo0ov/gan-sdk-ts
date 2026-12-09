import { describe, expect, expectTypeOf, it } from 'vitest';
import * as sdk from '../src/index.js';
import * as cubes from '../src/cube/index.js';
import * as timers from '../src/timer/index.js';
import * as robots from '../src/robot/index.js';
import * as transports from '../src/transport/index.js';
import type {
    CubeState,
    GanCube3x3V1,
    GanCube3x3V2,
    GanCube3x3V3,
    GanCube3x3V4,
    GanCube2x2V4,
    CubeOptions,
    SmartCube,
    GanTimerV1,
    GanTimerV2,
    GanRobotV1,
    GanRobotV2,
    RobotState,
    RobotStateV2,
    RobotMove,
    RobotLightingColor,
    RobotExecutionOptions,
} from '../src/index.js';
import type { ConnectionState, Unsubscribe } from '../src/types.js';

describe('public entry points', () => {
    it('exports the agreed cube, timer and robot constructors with internal protocols', () => {
        expect(Object.keys(sdk).sort()).toEqual([
            'GanCube2x2V4',
            'GanCube3x3V1',
            'GanCube3x3V2',
            'GanCube3x3V3',
            'GanCube3x3V4',
            'GanRobotV1',
            'GanRobotV2',
            'GanTimerV1',
            'GanTimerV2',
            'UnsupportedFeatureError',
        ]);
        expect({ ...sdk }).toEqual({
            ...cubes,
            ...timers,
            ...robots,
            UnsupportedFeatureError: sdk.UnsupportedFeatureError,
        });
        expect(Object.keys(transports)).toEqual([]);
        const robotCommon = [
            'acknowledgeMotionResolved',
            'connect',
            'connectionState',
            'constructor',
            'disconnect',
            'execute',
            'getLastMoves',
            'lastExecution',
            'onConnectionChange',
            'onExecutionChange',
            'onStateChange',
            'state',
            'turn',
            'waitIdle',
        ];
        expect(Object.getOwnPropertyNames(sdk.GanRobotV1.prototype).sort()).toEqual(robotCommon);
        expect(Object.getOwnPropertyNames(sdk.GanRobotV2.prototype).sort()).toEqual(
            [...robotCommon, 'onButton', 'setLighting'].sort(),
        );
        const timerCommon = [
            'connect',
            'connectionState',
            'constructor',
            'disconnect',
            'elapsed',
            'getAo5',
            'getRecentTimes',
            'lowBatteryWarning',
            'onButton',
            'onConnectionChange',
            'onLowBattery',
            'onStart',
            'onStateChange',
            'onStop',
            'state',
        ];
        expect(Object.getOwnPropertyNames(sdk.GanTimerV1.prototype).sort()).toEqual(timerCommon);
        expect(Object.getOwnPropertyNames(sdk.GanTimerV2.prototype).sort()).toEqual(
            [
                ...timerCommon,
                'battery',
                'batteryInfo',
                'clearRecords',
                'getLighting',
                'getRecordCount',
                'getRecords',
                'onBatteryChange',
                'setClock',
                'setLighting',
            ].sort(),
        );
        const cubeNames = [
            'battery',
            'connect',
            'connectionState',
            'constructor',
            'disconnect',
            'onBatteryChange',
            'onConnectionChange',
            'onMove',
            'puzzle',
            'state',
        ];
        expect(Object.getOwnPropertyNames(sdk.GanCube3x3V1.prototype).sort()).toEqual(
            [...cubeNames, 'onGyroscope'].sort(),
        );
        expect(Object.getOwnPropertyNames(sdk.GanCube3x3V3.prototype).sort()).toEqual(
            [...cubeNames, 'resetState'].sort(),
        );
        for (const Cube of [sdk.GanCube3x3V2, sdk.GanCube3x3V4, sdk.GanCube2x2V4])
            expect(Object.getOwnPropertyNames(Cube.prototype).sort()).toEqual(
                [...cubeNames, 'onGyroscope', 'resetState'].sort(),
            );
    });

    it('preserves puzzle-specific state and protocol types through the public package', () => {
        expectTypeOf<GanCube2x2V4['puzzle']>().toEqualTypeOf<'2x2'>();
        expectTypeOf<GanCube3x3V1['puzzle']>().toEqualTypeOf<'3x3'>();
        expectTypeOf<GanCube3x3V2['puzzle']>().toEqualTypeOf<'3x3'>();
        expectTypeOf<GanCube3x3V3['puzzle']>().toEqualTypeOf<'3x3'>();
        expectTypeOf<GanCube3x3V4['puzzle']>().toEqualTypeOf<'3x3'>();
        expectTypeOf<ConstructorParameters<typeof sdk.GanCube3x3V1>['length']>().toEqualTypeOf<2>();
        expectTypeOf<ConstructorParameters<typeof sdk.GanCube3x3V2>['length']>().toEqualTypeOf<3>();
        expectTypeOf<ConstructorParameters<typeof sdk.GanCube3x3V3>['length']>().toEqualTypeOf<2>();
        expectTypeOf<ConstructorParameters<typeof sdk.GanCube3x3V4>['length']>().toEqualTypeOf<3>();
        expectTypeOf<ConstructorParameters<typeof sdk.GanCube2x2V4>['length']>().toEqualTypeOf<3>();
        expectTypeOf<
            ConstructorParameters<typeof sdk.GanCube3x3V1>[1]
        >().toEqualTypeOf<CubeOptions>();
        expectTypeOf<
            ConstructorParameters<typeof sdk.GanCube3x3V2>[2]
        >().toEqualTypeOf<CubeOptions>();
        expectTypeOf<
            ConstructorParameters<typeof sdk.GanCube3x3V4>[2]
        >().toEqualTypeOf<CubeOptions>();
        expectTypeOf<
            ConstructorParameters<typeof sdk.GanCube2x2V4>[2]
        >().toEqualTypeOf<CubeOptions>();
        expectTypeOf<CubeOptions>().toEqualTypeOf<{ readonly gyroscope: boolean }>();
        expectTypeOf<'resetState'>().not.toMatchTypeOf<keyof GanCube3x3V1>();
        expectTypeOf<'onGyroscope'>().not.toMatchTypeOf<keyof GanCube3x3V3>();
        expectTypeOf<'capabilities' | 'onCapabilitiesChange'>().not.toMatchTypeOf<
            keyof (GanCube3x3V1 | GanCube3x3V2 | GanCube3x3V3 | GanCube3x3V4 | GanCube2x2V4)
        >();
        expectTypeOf<GanCube3x3V1>().toMatchTypeOf<SmartCube<'3x3'>>();
        expectTypeOf<GanCube2x2V4>().toMatchTypeOf<SmartCube<'2x2'>>();
        expectTypeOf<'timingSource'>().not.toMatchTypeOf<keyof GanTimerV1>();
        expectTypeOf<'timingSource'>().not.toMatchTypeOf<keyof GanTimerV2>();
        expectTypeOf<'battery'>().not.toMatchTypeOf<keyof GanTimerV1>();
        expectTypeOf<'setClock'>().not.toMatchTypeOf<keyof GanTimerV1>();
        expectTypeOf<GanTimerV2>().toMatchTypeOf<Omit<GanTimerV1, never>>();
        expectTypeOf<'setLighting'>().not.toMatchTypeOf<keyof GanRobotV1>();
        expectTypeOf<GanRobotV1['state']>().toEqualTypeOf<RobotState | null>();
        expectTypeOf<GanRobotV2['state']>().toEqualTypeOf<RobotStateV2 | null>();
        expectTypeOf<RobotMove>().not.toMatchTypeOf<'U'>();
        expectTypeOf<RobotLightingColor>().toEqualTypeOf<'green' | 'blue'>();
        expectTypeOf<
            Parameters<GanRobotV2['setLighting']>[0]
        >().toEqualTypeOf<RobotLightingColor>();
        expectTypeOf<RobotStateV2['lighting']>().toEqualTypeOf<RobotLightingColor | null>();
        expectTypeOf<keyof RobotStateV2>().toEqualTypeOf<
            'motion' | 'movesRemaining' | 'lighting' | 'clawReady'
        >();
        expectTypeOf<RobotStateV2['clawReady']>().toEqualTypeOf<boolean | null>();
        expectTypeOf<keyof RobotExecutionOptions>().toEqualTypeOf<'signal'>();
        expectTypeOf<Parameters<GanRobotV1['execute']>[1]>().toEqualTypeOf<
            RobotExecutionOptions | undefined
        >();
        expectTypeOf<Parameters<GanRobotV2['execute']>[1]>().toEqualTypeOf<
            RobotExecutionOptions | undefined
        >();
        expectTypeOf<Parameters<GanRobotV1['turn']>[1]>().toEqualTypeOf<
            RobotExecutionOptions | undefined
        >();
        expectTypeOf<Parameters<GanRobotV2['turn']>[1]>().toEqualTypeOf<
            RobotExecutionOptions | undefined
        >();
        expectTypeOf<'red'>().not.toMatchTypeOf<RobotLightingColor>();
        expectTypeOf<GanCube2x2V4['state']>().toEqualTypeOf<CubeState<'2x2'> | null>();
        expectTypeOf<GanCube3x3V4['connectionState']>().toEqualTypeOf<ConnectionState>();
        expectTypeOf<GanCube3x3V4['onMove']>().returns.toEqualTypeOf<Unsubscribe>();
        expectTypeOf<GanCube3x3V4['connect']>().returns.toEqualTypeOf<Promise<void>>();
    });
});
