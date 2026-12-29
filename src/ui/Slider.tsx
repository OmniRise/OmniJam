/**
 * Slider — copied-in from @omnirise/omnilibrary primitives/slider.tsx (the
 * library's stated distribution model for plain-CSS projects) and restyled
 * with OmniJam's own tokens: this app has no Tailwind or Base UI runtime, so
 * the primitive's CONTRACT (label / value / min / max / step / onValueChange,
 * data-slot structure) rides on a native <input type="range">.
 *
 * OmniJam extension harvested BACK to the library: `resetValue` — a
 * double-click on the thumb snaps the slider back to its neutral value
 * (gain sliders: 100%). Register entry: omnilibrary registry.json → slider
 * (status active; used_in OmniJam clip inspector).
 */
import { type JSX } from 'react';

export interface SliderProps {
  label?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onValueChange: (v: number) => void;
  /** Double-click resets to this value (e.g. 1 = 0 dB / 100% for gain). */
  resetValue?: number;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

export function Slider({
  label,
  value,
  min,
  max,
  step = 0.01,
  onValueChange,
  resetValue,
  disabled,
  title,
  ariaLabel,
}: SliderProps): JSX.Element {
  return (
    <label data-slot="slider" className="oj-slider" title={title}>
      {label != null && (
        <span data-slot="slider-label">{label}</span>
      )}
      <input
        data-slot="slider-control"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel ?? label}
        onDoubleClick={resetValue !== undefined ? () => onValueChange(resetValue) : undefined}
        onChange={(e) => onValueChange(Number(e.target.value))}
      />
    </label>
  );
}
