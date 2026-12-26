/**
 * OmniJam engine-bridge types: the TypeScript mirror of the Rust FxParams /
 * track parameters (see engine/src/graph/mix_graph.rs).
 */

export interface FxParams {
  eqEnabled: boolean;
  eqLowDb: number;
  eqMidDb: number;
  eqHighDb: number;
  compEnabled: boolean;
  compThresholdDb: number;
  compRatio: number;
  compAttackS: number;
  compReleaseS: number;
  compMakeupDb: number;
  delayEnabled: boolean;
  delayTimeS: number;
  delayFeedback: number;
  delayWet: number;
  delayDry: number;
  reverbEnabled: boolean;
  reverbRt60S: number;
  reverbWet: number;
  reverbDry: number;
}

export const defaultFxParams = (): FxParams => ({
  eqEnabled: false,
  eqLowDb: 0,
  eqMidDb: 0,
  eqHighDb: 0,
  compEnabled: false,
  compThresholdDb: -24,
  compRatio: 3,
  compAttackS: 0.01,
  compReleaseS: 0.15,
  compMakeupDb: 0,
  delayEnabled: false,
  delayTimeS: 0.25,
  delayFeedback: 0.35,
  delayWet: 0.3,
  delayDry: 1,
  reverbEnabled: false,
  reverbRt60S: 1.2,
  reverbWet: 0.25,
  reverbDry: 1,
});

export interface TrackParams {
  gain: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  fx: FxParams;
}

export const defaultTrackParams = (): TrackParams => ({
  gain: 1,
  pan: 0,
  mute: false,
  solo: false,
  fx: defaultFxParams(),
});

/** EQ3 band frequencies, mirrored from the engine. */
export const EQ_LOW_HZ = 200;
export const EQ_HIGH_HZ = 2000;
