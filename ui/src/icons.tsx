import type { ReactElement } from 'react';

export type IconName = 'tickets' | 'repo' | 'verify' | 'agent' | 'models' | 'pullrequests' | 'scans' | 'check' | 'setup' | 'doctor' | 'monitor' | 'dashboard' | 'pipeline' | 'docs' | 'help' | 'search' | 'cost';

/** One drawing per name on a shared 24-unit grid with one stroke width, so the set reads as a family. */
const DRAWINGS: Record<IconName, ReactElement> = {
  tickets: (
    <>
      <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h15A1.5 1.5 0 0 1 21 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 16.5z" />
      <path d="M3.5 7.5 12 13l8.5-5.5" />
    </>
  ),
  repo: (
    <>
      <circle cx="6" cy="5.5" r="2" />
      <circle cx="6" cy="18.5" r="2" />
      <circle cx="18" cy="9" r="2" />
      <path d="M6 7.5v9M18 11c0 3.5-4 3-10.5 6" />
    </>
  ),
  verify: (
    <>
      <path d="M12 3 4.5 6v5.5c0 4.4 3 7.7 7.5 9.5 4.5-1.8 7.5-5.1 7.5-9.5V6z" />
      <path d="m8.8 12.2 2.3 2.3 4.2-4.6" />
    </>
  ),
  agent: (
    <>
      <rect x="5" y="7" width="14" height="11" rx="2.5" />
      <path d="M12 7V4M9.5 12v1.5M14.5 12v1.5M9 16h6M3 11.5v3M21 11.5v3" />
    </>
  ),
  models: (
    <>
      <circle cx="12" cy="12" r="2.2" />
      <circle cx="5" cy="6" r="1.6" />
      <circle cx="19" cy="6" r="1.6" />
      <circle cx="5" cy="18" r="1.6" />
      <circle cx="19" cy="18" r="1.6" />
      <path d="m6.3 7 4 3.6M17.7 7l-4 3.6M6.3 17l4-3.6M17.7 17l-4-3.6" />
    </>
  ),
  pullrequests: (
    <>
      <circle cx="6" cy="5.5" r="2" />
      <circle cx="6" cy="18.5" r="2" />
      <circle cx="18" cy="18.5" r="2" />
      <path d="M6 7.5v9M18 16.5V10a3 3 0 0 0-3-3h-3m0 0 2.2-2.2M12 7l2.2 2.2" />
    </>
  ),
  scans: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4" />
      <path d="M12 12l5.6-5.6" />
      <circle cx="16.2" cy="15.6" r="1.1" />
    </>
  ),
  check: (
    <>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4V3h6v1M8.8 13l2.2 2.2 4.2-4.4" />
    </>
  ),
  setup: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9M4 12h5M13 12h7" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
      <circle cx="11" cy="12" r="2" />
    </>
  ),
  doctor: (
    <>
      <path d="M12 20.5s-8-4.6-8-10.3A4.7 4.7 0 0 1 12 7.4a4.7 4.7 0 0 1 8 2.8c0 5.7-8 10.3-8 10.3z" />
      <path d="M7 12.5h2.5l1.5-3 2 5 1.5-2H17" />
    </>
  ),
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M7 11.5h2.5l1.5-3 2.5 6 1.5-3H17M9 21h6M12 17v4" />
    </>
  ),
  dashboard: (
    <>
      <rect x="3" y="3" width="7" height="8" rx="1.5" />
      <rect x="14" y="3" width="7" height="5" rx="1.5" />
      <rect x="14" y="12" width="7" height="9" rx="1.5" />
      <rect x="3" y="15" width="7" height="6" rx="1.5" />
    </>
  ),
  pipeline: (
    <>
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
      <path d="M7 12h3M14 12h3" />
    </>
  ),
  docs: (
    <>
      <path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H18v15H6.5A1.5 1.5 0 0 0 5 19.5z" />
      <path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H18v-3M9 7.5h5.5M9 11h5.5" />
    </>
  ),
  cost: (
    <>
      <path d="M4 19V11M9.5 19V7M15 19V13.5M20 19V5" />
      <path d="M3.5 19.5h17" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.3a2.6 2.6 0 0 1 5 .9c0 1.7-2.5 2.2-2.5 3.8M12 17v.2" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m15.5 15.5 5 5" />
    </>
  ),
};

export function Icon({ name, size = 18 }: { name: IconName; size?: number }): ReactElement {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {DRAWINGS[name]}
    </svg>
  );
}

export const ICON_NAMES = Object.keys(DRAWINGS) as IconName[];
