import type { ReactNode } from 'react'
import { categoryTabIconName, type IconName, tabInitial } from './category-tab-icons.ts'

/**
 * The drawings behind `category-tab-icons.ts`: stroke icons on a 24 grid, at
 * the 14px the shared `Tabs` row expects. `Record<IconName, …>` makes a name
 * without a drawing a type error.
 */
const PATHS: Record<IconName, ReactNode> = {
  hexagon: <><path d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7L12 2.5Z" /><circle cx="12" cy="12" r="2.5" /></>,
  server: <><rect x="3" y="4" width="18" height="7" rx="1.5" /><rect x="3" y="13" width="18" height="7" rx="1.5" /><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" /></>,
  namespace: <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" strokeDasharray="3.5 3" />,
  gauge: <><path d="M4 18a8 8 0 1 1 16 0" /><path d="m12 18 4-6" /></>,
  rocket: <><path d="M5 15c-1.5 1.5-2 5-2 5s3.5-.5 5-2" /><path d="M9 14c0-5 4-10 11-10 0 7-5 11-10 11l-1-1Z" /><circle cx="15" cy="9" r="1.5" /></>,
  cylinder: <><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6v12c0 1.66 3.58 3 8 3s8-1.34 8-3V6M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" /></>,
  gridDots: <><rect x="3" y="3" width="7.5" height="7.5" rx="1.5" /><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" /><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" /><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" /></>,
  copies: <><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" /></>,
  playSquare: <><rect x="3" y="3" width="18" height="18" rx="2.5" /><path d="m10 8.5 5.5 3.5-5.5 3.5v-7Z" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  cube: <><path d="M21 8 12 3 3 8v8l9 5 9-5V8Z" /><path d="m3 8 9 5 9-5M12 13v8" /></>,
  scale: <path d="M3 21 21 3M15 3h6v6M3 15v6h6" />,
  wheel: <><circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2.1 2.1M16.9 16.9 19 19M19 5l-2.1 2.1M7.1 16.9 5 19" /></>,
  network: <><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" /></>,
  target: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1" /></>,
  ingress: <><path d="M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5" /><path d="M3 12h12M11 8l4 4-4 4" /></>,
  gate: <><path d="M4 21V10a8 8 0 0 1 16 0v11" /><path d="M2 21h20M12 2v19M8 21v-9M16 21v-9" /></>,
  route: <><circle cx="5" cy="19" r="2.5" /><circle cx="19" cy="5" r="2.5" /><path d="M7.5 19H15a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h7.5" /></>,
  shapes: <><circle cx="7" cy="7" r="4" /><rect x="13" y="13" width="8" height="8" rx="1.5" /><path d="m17 3 4 7h-8l4-7ZM3 21l4-7 4 7H3Z" /></>,
  shield: <path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z" />,
  drive: <><path d="M3 14 5.5 5.5A2 2 0 0 1 7.4 4h9.2a2 2 0 0 1 1.9 1.5L21 14" /><rect x="3" y="14" width="18" height="6" rx="1.5" /><path d="M7 17h.01M11 17h.01" /></>,
  layers: <><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 13 9 5 9-5" /></>,
  doc: <><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Z" /><path d="M14 3v6h6M8 13h8M8 17h5" /></>,
  key: <><circle cx="8" cy="15" r="4" /><path d="m11 12 9-9M16 7l3 3M14 9l2 2" /></>,
  badge: <><rect x="4" y="5" width="16" height="16" rx="2" /><path d="M9 5V3h6v2" /><circle cx="12" cy="12" r="2.5" /><path d="M8 18a4 4 0 0 1 8 0" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  link: <><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1" /><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" /></>,
  users: <><circle cx="9" cy="8" r="3.5" /><path d="M2 20a7 7 0 0 1 14 0" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a7 7 0 0 1 4 5.5" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>,
  fileCheck: <><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Z" /><path d="M14 3v6h6M9 15l2 2 4-4" /></>,
  alert: <path d="M12 4 2.5 20h19L12 4ZM12 10v4M12 17h.01" />,
  slash: <><circle cx="12" cy="12" r="9" /><path d="m5.6 5.6 12.8 12.8" /></>,
  pulse: <path d="M3 12h4l3-8 4 16 3-8h4" />,
  lines: <path d="M4 6h16M4 10h12M4 14h16M4 18h9" />,
  chart: <><path d="M3 3v18h18" /><path d="m7 15 4-5 3 3 5-7" /></>,
  graph: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="8" r="2.5" /><circle cx="8" cy="18" r="2.5" /><circle cx="18" cy="18" r="2" /><path d="M8.4 6.6 15.6 7.5M6.6 8.4 7.5 15.6M10.3 17.3l5.7.5M16.4 10l-6.6 6.2" /></>,
  compass: <><circle cx="12" cy="12" r="9" /><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z" /></>,
  braces: <path d="M8 3H7a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h1M16 3h1a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-1" />,
  window: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M6.5 6.5h.01M9.5 6.5h.01" /></>,
  pipeline: <><circle cx="5" cy="6" r="2.5" /><circle cx="19" cy="6" r="2.5" /><circle cx="12" cy="18" r="2.5" /><path d="M7.5 6h9M6 8.3l4.7 7.6M18 8.3l-4.7 7.6" /></>,
  branch: <><circle cx="6" cy="5" r="2.5" /><circle cx="6" cy="19" r="2.5" /><circle cx="18" cy="8" r="2.5" /><path d="M6 7.5v9M18 10.5c0 4-6 3-12 6" /></>,
  stages: <><rect x="2" y="9" width="5" height="6" rx="1" /><rect x="9.5" y="9" width="5" height="6" rx="1" /><rect x="17" y="9" width="5" height="6" rx="1" /><path d="M7 12h2.5M14.5 12H17" /></>,
  repo: <><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5Z" /><path d="M4 19a2 2 0 0 0 2 2h13M9 7h6" /></>,
  bolt: <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />,
  plug: <><path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0V7Z" /><path d="M12 17v5" /></>,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" /></>,
  hourglass: <path d="M6 2h12M6 22h12M7 2v4a5 5 0 0 0 2 4l3 2 3-2a5 5 0 0 0 2-4V2M7 22v-4a5 5 0 0 1 2-4l3-2 3 2a5 5 0 0 1 2 4v4" />,
  chip: <><rect x="6" y="6" width="12" height="12" rx="2" /><rect x="9.5" y="9.5" width="5" height="5" rx="1" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></>,
  bot: <><rect x="4" y="8" width="16" height="12" rx="2.5" /><path d="M12 8V4M9 14h.01M15 14h.01M2 13v3M22 13v3" /><circle cx="12" cy="3" r="1" /></>,
  vector: <><path d="M4 20 19 5M13 5h6v6" /><circle cx="6" cy="8" r="1.2" /><circle cx="16" cy="18" r="1.2" /><circle cx="19" cy="14" r="1.2" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
  table: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 10h18M3 15h18M9 4v16" /></>,
  bucket: <><ellipse cx="12" cy="6" rx="8" ry="2.5" /><path d="m4 6 2 13c.200 1.2 2.8 2 6 2s5.8-.800 6-2l2-13" /></>,
  hash: <path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16" />,
  queue: <><rect x="3" y="5" width="4" height="14" rx="1" /><rect x="9" y="5" width="4" height="14" rx="1" /><path d="M16 12h5M18.5 9.5 21 12l-2.5 2.5" /></>,
  mail: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></>,
  spans: <path d="M3 6h9M7 11h10M11 16h10M3 21h4" />,
  heart: <><path d="M12 20S3 14.5 3 8.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 9 2.5C21 14.5 12 20 12 20Z" /><path d="M7 12h2.5l1.5-3 2 5 1.5-2H17" /></>,
  coin: <><circle cx="12" cy="12" r="9" /><path d="M15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .800-3 2s1.3 1.8 3 2 3 .800 3 2-1.3 2-3 2c-1.4 0-2.5-.5-3-1.5M12 6v2M12 16v2" /></>,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3M12 15v2" /></>,
  rotate: <><path d="M21 12a9 9 0 0 1-15.5 6.2M3 12a9 9 0 0 1 15.5-6.2" /><path d="M18 2v4h-4M6 22v-4h4" /></>,
  archive: <><rect x="2" y="3" width="20" height="5" rx="1" /><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4" /></>,
  flask: <><path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3" /><path d="M7.5 15h9" /></>,
  history: <><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5M12 8v4l3 2" /></>,
  building: <><rect x="5" y="3" width="14" height="18" rx="1.5" /><path d="M9 7h.01M15 7h.01M9 11h.01M15 11h.01M9 15h.01M15 15h.01M10 21v-3h4v3" /></>,
  folder: <path d="M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z" />,
  sliders: <><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>,
}

const SVG = { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.25, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }

/**
 * The icon of a category tab. A kind no registry names (`xrd-<plural>`, found
 * on the cluster) is drawn as its initial in a frame, so it still has a mark
 * of its own and never borrows a curated kind's.
 */
export function categoryTabIcon(id: string, label?: string): ReactNode {
  const name = categoryTabIconName(id)
  if (name) return <svg {...SVG}>{PATHS[name]}</svg>
  return (
    <svg {...SVG}>
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <text x="12" y="16.2" textAnchor="middle" fontSize="11" fontWeight="700" fill="currentColor" stroke="none" fontFamily="inherit">{tabInitial(label)}</text>
    </svg>
  )
}
