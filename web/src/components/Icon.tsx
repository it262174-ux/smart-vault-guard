// アイコン（外部ライブラリを使わず、線だけの SVG を自分で持つ。CSP の設定もそのまま）
const PATHS = {
  shield: ['M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z'],
  shieldCheck: ['M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z', 'M9 12l2 2 4-4'],
  radar: ['M12 12l6.5-6.5', 'M20 12a8 8 0 1 1-8-8', 'M16 12a4 4 0 1 1-4-4', 'M12 12h.01'],
  grid: ['M4 4h6v6H4z', 'M14 4h6v6h-6z', 'M4 14h6v6H4z', 'M14 14h6v6h-6z'],
  siren: ['M7 18v-6a5 5 0 0 1 10 0v6', 'M5 18h14v3H5z', 'M12 3v2M4.5 6.5l1.4 1.4M19.5 6.5l-1.4 1.4'],
  box: ['M3 7.5l9-4.5 9 4.5-9 4.5z', 'M3 7.5v9l9 4.5 9-4.5v-9M12 12v9'],
  door: ['M14 3h5a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-5', 'M10 17l5-5-5-5', 'M15 12H3'],
  scanFace: [
    'M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3',
    'M9 10a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
    'M7.5 17c1.2-1.8 2.7-2.6 4.5-2.6s3.3.8 4.5 2.6',
  ],
  activity: ['M3 12h4l3-8 4 16 3-8h4'],
  chain: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  camera: ['M5 7h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z', 'M16 10.5l5-3v9l-5-3'],
  frame: ['M3 7V4a1 1 0 0 1 1-1h3M17 3h3a1 1 0 0 1 1 1v3M21 17v3a1 1 0 0 1-1 1h-3M7 21H4a1 1 0 0 1-1-1v-3', 'M8 8h8v8H8z'],
  cpu: [
    'M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z',
    'M10 10h4v4h-4z',
    'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4',
  ],
  crosshair: ['M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0', 'M12 2v5M12 17v5M2 12h5M17 12h5'],
  flask: ['M9 3h6M10 3v6l-5.5 9.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3', 'M7.5 15h9'],
  power: ['M12 3v9', 'M6.3 6.3a8 8 0 1 0 11.4 0'],
  logout: ['M9 21H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h4', 'M16 17l5-5-5-5', 'M21 12H9'],
  bell: ['M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z', 'M10 20a2 2 0 0 0 4 0'],
  bellOff: ['M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z', 'M10 20a2 2 0 0 0 4 0', 'M3 3l18 18'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  x: ['M6 6l12 12M18 6L6 18'],
  alert: ['M12 3l10 18H2z', 'M12 10v5M12 18v.5'],
  clock: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0', 'M12 7v5l3 2'],
  lock: ['M6 11h12v10H6z', 'M8 11V7a4 4 0 0 1 8 0v4'],
  unlock: ['M6 11h12v10H6z', 'M8 11V7a4 4 0 0 1 7.5-2'],
  database: [
    'M4.5 5.5c0-1.5 3.4-2.8 7.5-2.8s7.5 1.3 7.5 2.8-3.4 2.8-7.5 2.8-7.5-1.3-7.5-2.8z',
    'M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13',
    'M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8',
  ],
  phone: ['M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z', 'M11 18h2'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z', 'M9 12a3 3 0 1 0 6 0a3 3 0 1 0-6 0'],
  image: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 3-3 4 4', 'M14 9a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0'],
  user: ['M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8', 'M4 21a8 8 0 0 1 16 0'],
  terminal: ['M4 17l6-5-6-5', 'M12 19h8'],
} as const

export type IconName = keyof typeof PATHS

export function Icon({ name, size = 18, className = '' }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={'ic ' + className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name].map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  )
}
