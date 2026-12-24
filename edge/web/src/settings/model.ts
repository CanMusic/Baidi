export interface SystemSettings {
  publicUrl: string | null
  timeZone: string
  segmentSeconds: number
  minFreeBytes: number
  perSourceLimit: number
  totalLimit: number
}

export interface SettingsSnapshot {
  values: SystemSettings
  defaults: SystemSettings
}
