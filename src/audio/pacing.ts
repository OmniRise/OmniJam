/**
 * Wall-clock transport pacing (chunk audio mode).
 *
 * Without a SharedArrayBuffer ring there is no natural backpressure between
 * the main-thread renderer and the audio callback, so the renderer must pace
 * itself against the wall clock. Without this the transport clock (the
 * playhead) outruns the audible audio and every position-dependent feature
 * (pause, seek, split) breaks.
 */

/**
 * Samples the transport should have rendered by `nowMs`, given the anchor
 * taken when playback (or a seek) started. Never goes backwards and never
 * runs ahead of real time.
 */
export const pacedTargetSamples = (
  anchorWallMs: number,
  anchorClock: number,
  nowMs: number,
  sampleRate: number,
): number => {
  const elapsedMs = Math.max(0, nowMs - anchorWallMs);
  return anchorClock + Math.floor((elapsedMs / 1000) * sampleRate);
};
