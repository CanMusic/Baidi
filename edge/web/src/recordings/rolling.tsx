import { useState } from 'react'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { ErrorNotice } from './shared'
import { SourcePicker, type SourceChoice } from './source-picker'

/** 启动或关闭一组视频源的滚动录像。 */
export function Rolling({ token }: { token?: string }) {
  const [selected, setSelected] = useState<SourceChoice[]>(token ? [{ token, name: token }] : [])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  /** 提交全部选中项并显示结果。 */
  async function save(enabled: boolean) {
    setBusy(true)
    setNotice('')
    setError('')
    try {
      await api.rolling(selected.map(source => source.token), enabled)
      setNotice(enabled ? 'Rolling recording enabled.' : 'Rolling recording disabled.')
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }
  return <div className="grid max-w-2xl gap-4">
    <SourcePicker multiple selected={selected} onChange={setSelected} disabled={busy} />
    <ErrorNotice error={error} />
    {notice && <p role="status" className="text-sm text-success">{notice}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button variant="outline" disabled={busy || !selected.length} onClick={() => void save(false)}>Disable rolling</Button>
      <Button disabled={busy || !selected.length} onClick={() => void save(true)}>Enable rolling</Button>
    </div>
  </div>
}
