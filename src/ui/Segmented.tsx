/**
 * Segmented control: one row of mutually exclusive chips on the shared
 * .oj-seg classes (same visual language as the export dialog groups —
 * active chip gets the teal accent). Keyboard: Tab focuses the group,
 * each chip is a real <button>, so Enter/Space activates it; the title
 * tooltips carry the relevant keyboard hints.
 */
import { type ReactElement } from 'react';

export interface SegOption<T> {
  value: T;
  label: string;
  /** Tooltip (keyboard hints belong here, not in the label). */
  hint?: string;
  disabled?: boolean;
}

export function Segmented<T extends string>(props: {
  value: T;
  onChange: (v: T) => void;
  options: SegOption<T>[];
  /** Accessible group name (visible label lives with the caller). */
  ariaLabel: string;
  /** Extra class on the .oj-seg row for local sizing (e.g. .oj-snap-seg). */
  className?: string;
}): ReactElement {
  return (
    <div
      className={props.className ? `oj-seg ${props.className}` : 'oj-seg'}
      role="radiogroup"
      aria-label={props.ariaLabel}
    >
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={props.value === o.value}
          className={`oj-seg-btn${props.value === o.value ? ' is-on' : ''}`}
          disabled={o.disabled}
          title={o.hint}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
