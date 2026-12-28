import type { RecordingMedia } from './media.js';

export interface RecordingSettings {
  directory: string;
  rtspUrl?: string;
  timeZone?: string;
  segmentSeconds?: number;
  minFreeBytes?: number;
  perSourceLimit?: number;
  totalLimit?: number;
  retentionDays?: number;
  intervalMs?: number;
  retryMs?: number;
  now?: () => Date;
  freeBytes?: () => number | Promise<number>;
  media?: RecordingMedia;
}
