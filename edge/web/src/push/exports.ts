import type { PushExports } from '../api'

export interface ExportDraft {
  snapshot: PushExports
  selection: string[]
  removedEdits: string[]
}

/** 合并最新视频源清单并保留尚未提交的选择。 */
export function refreshExportDraft(snapshot: PushExports, previous?: ExportDraft): ExportDraft {
  const selectedBefore = new Set(previous?.selection)
  const edits = new Map(previous?.snapshot.items
    .filter(source => source.exported !== selectedBefore.has(source.token))
    .map(source => [source.token, selectedBefore.has(source.token)]))
  const available = new Set(snapshot.items.map(source => source.token))
  return {
    snapshot,
    selection: snapshot.items.filter(source => !source.unsupported && (edits.get(source.token) ?? source.exported)).map(source => source.token),
    removedEdits: [...edits.keys()].filter(token => !available.has(token)),
  }
}
