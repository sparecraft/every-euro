// The app's icons: inline SVG drawn here (the CSP allows no icon fonts or CDNs), 24×24, one
// stroke weight, round joins, currentColor. Decorative by default (aria-hidden); a control that
// shows only an icon carries its own aria-label.
import type { ReactNode, SVGProps } from 'react'

export type IconProps = SVGProps<SVGSVGElement> & { size?: number; strokeWidth?: number }

function make(name: string, body: ReactNode) {
  function Icon({ size = 20, strokeWidth = 1.75, className = '', ...rest }: IconProps) {
    return (
      <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={strokeWidth}
           strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"
           className={`shrink-0 ${className}`} data-icon={name} {...rest}>
        {body}
      </svg>
    )
  }
  Icon.displayName = `Icon(${name})`
  return Icon
}

// navigation
export const BudgetIcon = make('budget', <>
  <path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5H12z" />
  <path d="M15 3.8A8.5 8.5 0 0 1 20.2 9H15z" />
</>)
export const AccountsIcon = make('accounts', <>
  <rect x="3" y="5.5" width="18" height="13" rx="2.5" />
  <path d="M3 10h18M7 14.5h3" />
</>)
export const ReviewIcon = make('review', <>
  <path d="M4 13.5 6.2 6a2 2 0 0 1 1.9-1.5h7.8A2 2 0 0 1 17.8 6l2.2 7.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
  <path d="M4 13.5h4.5l1 2h5l1-2H20" />
</>)
export const ImportIcon = make('import', <>
  <path d="M12 3.5v10.5M8 10l4 4 4-4" />
  <path d="M4.5 15v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V15" />
</>)
export const MoreIcon = make('more', <>
  <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
  <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
  <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
</>)

// direction
export const ChevronLeft = make('chevron-left', <path d="m14.5 6-6 6 6 6" />)
export const ChevronRight = make('chevron-right', <path d="m9.5 6 6 6-6 6" />)
export const ChevronDown = make('chevron-down', <path d="m6 9.5 6 6 6-6" />)
export const ChevronUp = make('chevron-up', <path d="m6 14.5 6-6 6 6" />)
export const ArrowUp = make('arrow-up', <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />)
export const ArrowDown = make('arrow-down', <path d="M12 5v14M6.5 13.5 12 19l5.5-5.5" />)

// actions
export const PlusIcon = make('plus', <path d="M12 5v14M5 12h14" />)
export const CloseIcon = make('close', <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />)
export const CheckIcon = make('check', <path d="m5 12.5 4.5 4.5L19 7.5" />)
export const MoveIcon = make('move', <>
  <path d="M4 8h13.5M14 4.5 17.5 8 14 11.5" />
  <path d="M20 16H6.5M10 12.5 6.5 16l3.5 3.5" />
</>)
export const EditIcon = make('edit', <>
  <path d="M14.5 5.5l4 4L9 19H5v-4z" />
  <path d="m12.5 7.5 4 4" />
</>)
export const SlidersIcon = make('sliders', <>
  <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
  <circle cx="15" cy="7" r="2" />
  <circle cx="9" cy="17" r="2" />
</>)
export const TrashIcon = make('trash', <>
  <path d="M4.5 7h15M9.5 7V5h5v2" />
  <path d="m6.5 7 .9 11.2a2 2 0 0 0 2 1.8h5.2a2 2 0 0 0 2-1.8L17.5 7" />
</>)
/** Select rows: a ticked box beside lines. */
export const SelectIcon = make('select', <>
  <rect x="3.5" y="4.5" width="7" height="7" rx="2" />
  <path d="m5.4 8 1.3 1.3 2.4-2.6M14 6.5h6.5M14 9.5h4" />
  <rect x="3.5" y="13.5" width="7" height="7" rx="2" />
  <path d="M14 15.5h6.5M14 18.5h4" />
</>)
export const EyeIcon = make('eye', <>
  <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
  <circle cx="12" cy="12" r="2.8" />
</>)
export const EyeOffIcon = make('eye-off', <>
  <path d="M10 5.8A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.4 16.4 0 0 1-2.6 3.4M6.6 7.6A16 16 0 0 0 2.5 12S6 18.5 12 18.5a9.3 9.3 0 0 0 4.4-1.1" />
  <path d="M4 4l16 16M9.9 9.9a2.8 2.8 0 0 0 4 4" />
</>)
export const RefreshIcon = make('refresh', <>
  <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
  <path d="M19.5 4.5v4h-4" />
</>)
export const SplitIcon = make('split', <>
  <path d="M5 4.5v4a3 3 0 0 0 3 3h8a3 3 0 0 1 3 3v5M19 4.5v4a3 3 0 0 1-3 3" />
  <path d="m16.5 17 2.5 2.5 2.5-2.5" />
</>)
export const TransferIcon = make('transfer', <>
  <path d="M7 4.5 3.5 8 7 11.5M3.5 8h14" />
  <path d="m17 12.5 3.5 3.5-3.5 3.5M20.5 16h-14" />
</>)
export const ScaleIcon = make('reconcile', <>
  <path d="M12 4v16M7 20h10M5 7h14" />
  <path d="m5 7-2.5 6a3 3 0 0 0 5 0zM19 7l-2.5 6a3 3 0 0 0 5 0z" />
</>)
export const LinkIcon = make('link', <>
  <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
  <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
</>)
export const SignOutIcon = make('sign-out', <>
  <path d="M14 4.5H7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h7" />
  <path d="M10.5 12H20M16.5 8.5 20 12l-3.5 3.5" />
</>)

// places and things
export const BankIcon = make('bank', <>
  <path d="M3.5 9.5 12 4.5l8.5 5" />
  <path d="M5.5 10v7M10 10v7M14 10v7M18.5 10v7M3.5 19.5h17" />
</>)
export const RulesIcon = make('rules', <>
  <path d="M4 6h10M4 12h7M4 18h10" />
  <path d="m15.5 11 2.5 2.5L22 9" />
</>)
export const TrendIcon = make('trend', <>
  <path d="M3.5 17.5 9 12l3.5 3.5 8-8" />
  <path d="M15.5 7.5h5v5" />
</>)
export const GearIcon = make('settings', <>
  <circle cx="12" cy="12" r="3" />
  <path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7" />
</>)
export const FileIcon = make('file', <>
  <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z" />
  <path d="M14 3.5V8h4.5M9 13h6M9 16.5h4" />
</>)
export const TargetIcon = make('target', <>
  <circle cx="12" cy="12" r="8.5" />
  <circle cx="12" cy="12" r="4.5" />
  <circle cx="12" cy="12" r="1" fill="currentColor" />
</>)
export const WalletIcon = make('wallet', <>
  <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H17v3" />
  <rect x="4" y="7.5" width="16" height="11.5" rx="2.5" />
  <path d="M16 13.2h.01" strokeWidth={2.6} />
</>)
export const SavingsIcon = make('savings', <>
  <path d="M5 11a6 6 0 0 1 6-5h2a6 6 0 0 1 6 6v1.5l1.5.5v3l-1.5.5-1.5 2h-2.5l-.5-1.5h-4l-.5 1.5H7.5L6 17a5 5 0 0 1-1-3z" />
  <path d="M9 6.5V4.5l2.5 1.5" />
</>)
export const CashIcon = make('cash', <>
  <rect x="3" y="6.5" width="18" height="11" rx="2" />
  <circle cx="12" cy="12" r="2.5" />
  <path d="M6.5 9.5v.01M17.5 14.5v.01" strokeWidth={2.4} />
</>)
export const HomeIcon = make('home', <>
  <path d="M4 10.5 12 4l8 6.5" />
  <path d="M6 9v10h12V9" />
</>)
export const ChartIcon = make('chart', <>
  <path d="M4 20V10M10 20V4M16 20v-7M21 20H3" />
</>)
export const AlertIcon = make('alert', <>
  <path d="M12 4 2.8 19.5h18.4z" />
  <path d="M12 10v4.5M12 17.2v.01" />
</>)
export const InfoIcon = make('info', <>
  <circle cx="12" cy="12" r="8.5" />
  <path d="M12 11v5.5M12 7.8v.01" />
</>)
export const ClockIcon = make('clock', <>
  <circle cx="12" cy="12" r="8.5" />
  <path d="M12 7.5V12l3 2" />
</>)
/** A scheduled (repeating) transaction: two arrows going round. */
export const RepeatIcon = make('repeat', <>
  <path d="M17.5 3.5 20 6l-2.5 2.5" />
  <path d="M4 11.5V10a4 4 0 0 1 4-4h12" />
  <path d="M6.5 20.5 4 18l2.5-2.5" />
  <path d="M20 12.5V14a4 4 0 0 1-4 4H4" />
</>)
export const PauseIcon = make('pause', <path d="M9 5.5v13M15 5.5v13" />)
export const PlayIcon = make('play', <path d="M8 5.5v13l10.5-6.5z" />)
/** Skip one occurrence: an arrow past a bar. */
export const SkipIcon = make('skip', <path d="m6 6 6.5 6L6 18M17.5 6v12" />)
/** A target snoozed for the month (budget-rules.md §13). */
export const SnoozeIcon = make('snooze', <>
  <path d="M19 14.2A7.5 7.5 0 1 1 9.8 5a6 6 0 0 0 9.2 9.2z" />
  <path d="M15 4h3.5L15 8h3.5" />
</>)
export const CalendarIcon = make('calendar', <>
  <rect x="3.5" y="5" width="17" height="15" rx="2.5" />
  <path d="M3.5 9.5h17M8 3.5v3M16 3.5v3" />
</>)
export const TagIcon = make('tag', <>
  <path d="M3.5 12.2V5.5a2 2 0 0 1 2-2h6.7a2 2 0 0 1 1.4.6l6.9 6.9a2 2 0 0 1 0 2.8l-6.7 6.7a2 2 0 0 1-2.8 0l-6.9-6.9a2 2 0 0 1-.6-1.4z" />
  <circle cx="8.2" cy="8.2" r="1.3" />
</>)
export const PersonIcon = make('person', <>
  <circle cx="12" cy="8.5" r="3.8" />
  <path d="M4.5 20a7.5 7.5 0 0 1 15 0" />
</>)
export const NoteIcon = make('note', <>
  <rect x="4" y="3.5" width="16" height="17" rx="2.5" />
  <path d="M8 8.5h8M8 12h8M8 15.5h5" />
</>)
export const AmountIcon = make('amount', <>
  <circle cx="12" cy="12" r="8.5" />
  <path d="M14.8 9.2a3.4 3.4 0 1 0 0 5.6M7.8 11h5M7.8 13.2h5" />
</>)
export const SearchIcon = make('search', <>
  <circle cx="11" cy="11" r="6.5" />
  <path d="m16 16 4 4" />
</>)
export const SparkIcon = make('spark', <path d="M12 3.5 13.8 10.2 20.5 12 13.8 13.8 12 20.5 10.2 13.8 3.5 12 10.2 10.2z" />)
export const OfflineIcon = make('offline', <>
  <path d="M2.5 9a14 14 0 0 1 5-3M21.5 9a14 14 0 0 0-8.4-3.4M5.5 12.5a9.5 9.5 0 0 1 3.4-2M18.5 12.5a9.4 9.4 0 0 0-2.3-1.6M9 16a4.5 4.5 0 0 1 6 0" />
  <path d="M12 19.5v.01M3.5 3.5l17 17" />
</>)

/** A cloud crossed out: saved on this phone, not in the database yet (offline/). The stroke breaks
 *  where the slash crosses the outline, so the slash reads as lying over the cloud. */
export const CloudOffIcon = make('cloud-off', <>
  <path d="M19.56 17.93A4 4 0 0 0 19.5 11.04 6.5 6.5 0 0 0 8.53 6.78M7.09 8.79A6.5 6.5 0 0 0 6.5 11.5a3.5 3.5 0 0 0 0 7h10.1" />
  <path d="M3.5 3.5l17 17" />
</>)

/** The app's mark: a euro sign in a rounded square, drawn in the accent. */
export function LogoMark({ size = 32, className = '' }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 512 512" width={size} height={size} aria-hidden="true" focusable="false" className={`shrink-0 ${className}`}>
      <rect width="512" height="512" rx="128" className="fill-accent" />
      <g className="fill-on-accent">
        <path d="M391 167a136 136 0 1 0 0 178l-31-28a94 94 0 1 1 0-122z" />
        <rect x="124" y="214" width="200" height="30" rx="15" />
        <rect x="124" y="270" width="200" height="30" rx="15" />
      </g>
    </svg>
  )
}
