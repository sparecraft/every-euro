// Export's own icons, drawn like components/icons.tsx (24×24, one stroke weight, round joins,
// currentColor, decorative): the export tray, copy, and the share sheet's box and arrow.
import type { ReactNode } from 'react'
import type { IconProps } from '../components/icons'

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

/** Import's tray with the arrow going out. */
export const ExportIcon = make('export', <>
  <path d="M12 14V3.5M8 7.5l4-4 4 4" />
  <path d="M4.5 15v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V15" />
</>)
export const CopyIcon = make('copy', <>
  <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.5" />
  <path d="M15.5 8.5v-2A2.5 2.5 0 0 0 13 4H6.5A2.5 2.5 0 0 0 4 6.5V13a2.5 2.5 0 0 0 2.5 2.5h2" />
</>)
export const ShareIcon = make('share', <>
  <path d="M12 14V3.5M8.5 7 12 3.5 15.5 7" />
  <path d="M8.5 10H7.5a2.5 2.5 0 0 0-2.5 2.5v5A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5v-5a2.5 2.5 0 0 0-2.5-2.5h-1" />
</>)
