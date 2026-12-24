import { LoaderCircle } from 'lucide-react'
import { Input } from '../../ui/forms'
import type { Credentials, Profile } from './model'

export const emptyCredentials: Credentials = { username: '', password: '' }
export const rowClass = 'flex w-full items-center gap-2 p-3 text-left outline-none sm:gap-3'
export const interactiveRowClass = 'cursor-pointer hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-selection'

/** 表示设备操作正在进行。 */
export function BusyIcon() {
  return <LoaderCircle aria-hidden className="size-4 animate-spin" />
}

/** 整理码流编码与尺寸信息。 */
export function profileDetails(profile: Profile) {
  return [profile.encoding, profile.width && profile.height ? `${profile.width} × ${profile.height}` : null].filter(Boolean).join(' · ')
}

/** 编辑设备连接凭据。 */
export function CredentialFields({ prefix, value, onChange, disabled, stacked = false }: {
  prefix: 'ONVIF' | 'RTSP'
  value: Credentials
  onChange: (change: Partial<Credentials>) => void
  disabled?: boolean
  stacked?: boolean
}) {
  return (
    <div className={`grid ${stacked ? 'gap-2' : 'gap-3 sm:grid-cols-2'}`}>
      <label className="grid min-w-0 gap-1.5 text-sm font-medium">
        {prefix} Username
        <Input value={value.username} onChange={event => onChange({ username: event.target.value })} disabled={disabled}
          autoComplete="off" spellCheck={false} autoCapitalize="none" required className={stacked ? 'h-9' : undefined} />
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm font-medium">
        {prefix} Password
        <Input type="password" value={value.password} onChange={event => onChange({ password: event.target.value })}
          autoComplete="new-password" disabled={disabled} className={stacked ? 'h-9' : undefined} />
      </label>
    </div>
  )
}
