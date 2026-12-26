/**
 * OmniJam original app chrome: the top bar (desktop) and the mobile header /
 * tab bar. Original brand — an open ring (omni) with a waveform stroke
 * through it, teal — per BUILD_SPEC v0.1. No third-party marks.
 */
import type { JSX } from 'react';

function OmniMark({ size = 22 }: { size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {/* open ring */}
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="#14B8A6"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeDasharray="47 9.5"
        transform="rotate(80 12 12)"
      />
      {/* waveform stroke through it */}
      <path
        d="M4 12h3l2-5 3 10 2-7 1.5 4H20"
        stroke="#14B8A6"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function TopBar({ page }: { page: string }): JSX.Element {
  return (
    <header className="oj-topbar">
      <span className="oj-brand">
        <OmniMark />
        <span className="oj-brand-name">OmniJam</span>
      </span>
      <nav className="oj-topnav" aria-label="Primary">
        <span className="oj-topnav-item oj-active" aria-current="page">
          {page === 'studio' ? 'Studio' : page}
        </span>
      </nav>
    </header>
  );
}

export function MobileHeader({ title }: { title: string }): JSX.Element {
  return (
    <header className="oj-mobile-header">
      <OmniMark size={20} />
      <span className="oj-mobile-title">{title}</span>
    </header>
  );
}

export function MobileTabBar(): JSX.Element {
  return (
    <nav className="oj-mobile-tabbar" aria-label="Primary">
      <span className="oj-tab oj-active" aria-current="page">
        Studio
      </span>
    </nav>
  );
}
