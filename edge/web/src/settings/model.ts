export interface SystemSettings {
  publicUrl: string | null
  timeZone: string
  segmentSeconds: number
  minFreeBytes: number
  perSourceLimit: number
  totalLimit: number
  retentionDays: number
}

export interface SettingsSnapshot {
  values: SystemSettings
  defaults: SystemSettings
}
