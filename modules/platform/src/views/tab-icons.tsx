import type { ReactNode } from 'react'

/**
 * Icons for this module's tab rows. Every tab carries one, and no two tabs of
 * a row share one — the row is scanned by shape before it is read.
 *
 * Stroke icons on a 24 grid, drawn at the size the shared `Tabs` expects.
 */
const I = ({ children }: { children: ReactNode }) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
)

export const TabIcon = {
  overview: <I><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></I>,
  yaml: <I><path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16" /></I>,
  events: <I><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></I>,
  metrics: <I><path d="M3 3v18h18" /><path d="m7 15 4-5 3 3 5-7" /></I>,
  logs: <I><path d="M4 6h16M4 10h12M4 14h16M4 18h9" /></I>,
  shell: <I><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M13 15h4" /></I>,
  operations: <I><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.1 2.1-2.4-.6-.6-2.4z" /></I>,
  scale: <I><path d="M12 3v18M7 8l5-5 5 5M7 16l5 5 5-5" /></I>,
  conditions: <I><path d="M3 12h4l3-8 4 16 3-8h4" /></I>,
  addresses: <I><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></I>,
  taints: <I><circle cx="12" cy="12" r="9" /><path d="m5.6 5.6 12.8 12.8" /></I>,
  labels: <I><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z" /><circle cx="7.5" cy="7.5" r="1.2" /></I>,
  system: <I><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></I>,
  quota: <I><path d="M4 18a8 8 0 1 1 16 0" /><path d="m12 18 4-6" /></I>,
  limits: <I><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></I>,
  coverage: <I><path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3z" /><path d="m9 12 2 2 4-4" /></I>,
  runs: <I><circle cx="12" cy="12" r="9" /><path d="m10 8.5 5 3.5-5 3.5v-7z" /></I>,
  pipelines: <I><circle cx="5" cy="6" r="2.5" /><circle cx="19" cy="6" r="2.5" /><circle cx="12" cy="18" r="2.5" /><path d="M7.5 6h9M6 8.3l4.7 7.6M18 8.3l-4.7 7.6" /></I>,
  tasks: <I><rect x="3" y="3" width="18" height="18" rx="2" /><path d="m8 12 3 3 5-6" /></I>,
  triggers: <I><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z" /></I>,
  experiments: <I><path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3" /><path d="M7.5 15h9" /></I>,
  suites: <I><path d="m12 3 9 5-9 5-9-5 9-5z" /><path d="m3 13 9 5 9-5M3 17.5l9 5 9-5" /></I>,
  gamedays: <I><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></I>,
  reports: <I><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z" /><path d="M14 3v6h6M8 17v-3M12 17v-5M16 17v-2" /></I>,
  library: <I><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5z" /><path d="M4 19a2 2 0 0 0 2 2h13M9 7h6" /></I>,
  // Custom resource kinds
  gitops: <I><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="12" r="2.5" /><path d="M6 8.5v7M8.3 6.8l7.4 4M8.3 17.2l7.4-4" /></I>,
  rollouts: <I><path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 4v5h-5" /></I>,
  stages: <I><rect x="2" y="9" width="5" height="6" rx="1" /><rect x="9.5" y="9" width="5" height="6" rx="1" /><rect x="17" y="9" width="5" height="6" rx="1" /><path d="M7 12h2.5M14.5 12H17" /></I>,
  compositions: <I><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="13" width="8" height="8" rx="1.5" /><path d="M11 7h4a2 2 0 0 1 2 2v4M13 17H9a2 2 0 0 1-2-2v-4" /></I>,
  policy: <I><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6z" /><path d="M14 3v6h6M9 14l2 2 4-4" /></I>,
  network: <I><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" /></I>,
  database: <I><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" /></I>,
  certificate: <I><circle cx="12" cy="9" r="6" /><path d="m9 14-1.5 7 4.5-2.5 4.5 2.5L15 14" /></I>,
  secret: <I><circle cx="8" cy="15" r="4" /><path d="m11 12 9-9M16 7l3 3M14 9l2 2" /></I>,
  scaler: <I><path d="M3 21 21 3M15 3h6v6M3 15v6h6" /></I>,
  backup: <I><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8" /><rect x="2" y="3" width="20" height="5" rx="1" /><path d="M10 12h4" /></I>,
  all: <I><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" /></I>,
} as const
