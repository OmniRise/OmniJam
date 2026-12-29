/**
 * Clip inspector — the per-clip editor strip, docked between the timeline
 * and the transport row (in the DOM flow, so it can never overlap the export
 * dialog, the track heads or the timeline; it wraps at narrow widths).
 *
 * Visible only while a clip is selected; closes on deselect (unmount) or
 * Escape (handled by the Studio key handler). Clip gain is LINEAR 0–2 and
 * the label says so honestly: 100% = unity (no change), 0% = silence,
 * 200% = 2× amplitude. Double-clicking the slider resets to 100%.
 */
import type { JSX } from 'react';
import { CLIP_GAIN_MAX, type Clip } from '../state/project.js';
import { Slider } from '../ui/Slider.js';

const percentLabel = (gain: number): string => {
  const pct = Math.round(gain * 100);
  if (pct === 100) return '100%';
  return pct > 100 ? `+${pct - 100}%` : `${pct - 100}%`;
};

export function ClipInspector({
  clip,
  onGain,
  onClose,
}: {
  clip: Clip;
  onGain: (gain: number) => void;
  onClose: () => void;
}): JSX.Element {
  return (
    <div className="oj-clip-inspector" data-testid="clip-inspector">
      <span className="oj-clip-tag">CLIP</span>
      <span className="oj-clip-name" title={clip.name}>
        {clip.name}
      </span>
      <div className="oj-clip-gain">
        <span>gain</span>
        <Slider
          value={clip.gain}
          min={0}
          max={CLIP_GAIN_MAX}
          step={0.01}
          resetValue={1}
          onValueChange={onGain}
          ariaLabel="Clip gain"
          title="Clip gain — linear 0–200%; 100% = no change. Double-click resets."
        />
        <span className="oj-clip-gain-val">{percentLabel(clip.gain)}</span>
      </div>
      <button className="oj-btn oj-clip-reset" onClick={() => onGain(1)} title="Reset clip gain to 100%">
        Reset
      </button>
      <span className="oj-clip-hint">double-click slider = reset 100%</span>
      <button className="oj-x" onClick={onClose} title="Close (Esc)">
        ×
      </button>
    </div>
  );
}
