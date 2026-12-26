import Studio from './pages/Studio';

/**
 * OmniJam has exactly one top-level view: the Studio (the DAW). No social
 * pages, no feed, no router (BUILD_SPEC amendment, 2026-12-26).
 */
export default function App() {
  return <Studio />;
}
