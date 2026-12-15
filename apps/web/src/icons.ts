/** Jednotná sada ikon (cesty SVG 24×24, tah). Ikony jsou vždy dekorativní; popisek nese tlačítko nebo text. */
export const ICONS = {
  home: 'M3 11l9-8 9 8M5 10v10h14V10',
  finance: 'M4 20V10M10 20V4M16 20v-7M2 20h20',
  invest: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  subs: 'M17 2l4 4-4 4M3 11V9a3 3 0 013-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 01-3 3H3',
  budget: 'M12 3v9h9M21 12a9 9 0 11-9-9',
  envelope: 'M4 8h16v11H4zM4 8l2-4h12l2 4M9 13h6',
  contract: 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17l2 2 4-4',
  scale: 'M12 3v18M7 21h10M5 7h14M5 7l-3 7a3 3 0 006 0zM19 7l-3 7a3 3 0 006 0z',
  tx: 'M7 7h13l-3-3M17 17H4l3 3',
  cash: 'M3 7h18v10H3zM12 15a3 3 0 100-6 3 3 0 000 6zM6 10v4M18 10v4',
  cat: 'M3 12V3h9l9 9-9 9-9-9zM8 8h.01',
  rules: 'M4 5h16l-6 8v6l-4 2v-8L4 5',
  docs: 'M14 3H6v18h12V7l-4-4zM14 3v4h4M9 13h6M9 17h6',
  statements: 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h4',
  emails: 'M3 6h18v12H3zM3 6l9 7 9-7',
  accounts: 'M3 10l9-6 9 6M5 10v8M10 10v8M14 10v8M19 10v8M3 20h18',
  review: 'M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2',
  inbox: 'M22 12h-6l-2 3h-4l-2-3H2M5.5 5h13L22 12v7H2v-7z',
  members:
    'M9 11a4 4 0 100-8 4 4 0 000 8zM2 21v-1a6 6 0 0112 0v1M16 3.5a4 4 0 010 7.5M22 21v-1a6 6 0 00-4-5.6',
  apps: 'M9 2v6M15 2v6M6 8h12v4a6 6 0 01-12 0zM12 18v4',
  backup: 'M7 18a5 5 0 01-.6-10A7 7 0 0119 9a4.5 4.5 0 01-1 9H7zM12 10v7M9 14l3 3 3-3',
  menu: 'M4 6h16M4 12h16M4 18h16',
  chevron: 'M6 9l6 6 6-6',
  check: 'M5 12l5 5 9-10',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  close: 'M18 6L6 18M6 6l12 12',
  edit: 'M4 20h4L19 9l-4-4L4 16v4z',
  move: 'M5 4v9a3 3 0 003 3h11M15 12l4 4-4 4',
  refresh: 'M20 11a8 8 0 10-2.3 5.7M20 4v7h-7',
  undo: 'M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-3',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z',
  save: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7',
  upload: 'M12 16V4M7 9l5-5 5 5M4 20h16',
  download: 'M12 4v12M7 11l5 5 5-5M4 20h16',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4',
  filter: 'M4 5h16l-6 8v6l-4 2v-8L4 5',
  sliders: 'M4 6h8M16 6h4M14 4v4M4 12h2M10 12h10M8 10v4M4 18h10M18 18h2M16 16v4',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  unlink:
    'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7M3 3l18 18',
  key: 'M14 10a5 5 0 11-1.5-3.5L21 3M17 6l3 3M8 14h.01',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  info: 'M12 11v5M12 8h.01M12 21a9 9 0 100-18 9 9 0 000 18z',
  warning:
    'M12 9v4M12 17h.01M10.3 3.9L2 18a2 2 0 001.7 3h16.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z',
  error: 'M12 8v5M12 16h.01M12 21a9 9 0 100-18 9 9 0 000 18z',
  send: 'M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z',
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName, size = 18): string {
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${ICONS[name]}"></path></svg>`;
}
