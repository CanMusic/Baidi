import { useRef, useState, type ChangeEvent } from 'react'
import { Download, Upload } from 'lucide-react'
import { api, messageOf } from '../api'
import { Button } from '../ui/button'
import { parseStreamJson, type StreamJsonFile } from './json'

/** 下载配置文件，在浏览器开始下载后释放临时地址。 */
function downloadConfig(config: StreamJsonFile) {
  const content = JSON.stringify(config, null, 2)
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = `webrtsp-streams-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}

/** 文件全部校验通过后按顺序创建视频源，个别创建失败时继续导入。 */
async function importConfig(file: File) {
  const streams = parseStreamJson(JSON.parse(await file.text()))
  let imported = 0
  const failures: string[] = []
  for (const stream of streams) {
    try {
      await api.create(stream)
      imported++
    } catch (cause) {
      failures.push(`${stream.token}: ${messageOf(cause)}`)
    }
  }
  return failures.length
    ? `Import complete. Imported ${imported}, failed ${failures.length}. ${failures.slice(0, 2).join(' · ')}`
    : `Imported ${imported} ${imported === 1 ? 'stream' : 'streams'}.`
}

/** 导入和导出共用忙碌状态，导入完成后刷新当前页。 */
export function StreamTransfer({ refresh, notify }: { refresh: () => void; notify: (message: string) => void }) {
  const [transfer, setTransfer] = useState<'import' | 'export'>()
  const importInput = useRef<HTMLInputElement>(null)

  /** 导出视频源的可迁移配置。 */
  async function exportStreams() {
    setTransfer('export')
    try {
      const config = await api.exportStreams()
      downloadConfig(config)
      notify(`Exported ${config.streams.length} ${config.streams.length === 1 ? 'stream' : 'streams'}.`)
    } catch (cause) {
      notify(messageOf(cause))
    } finally {
      setTransfer(undefined)
    }
  }

  /** 清空文件选择，允许用户修正后再次选择同一个文件。 */
  async function importStreams(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file || transfer) return
    setTransfer('import')
    try {
      const message = await importConfig(file)
      refresh()
      notify(message)
    } catch (cause) {
      notify(cause instanceof SyntaxError ? 'Invalid JSON file.' : messageOf(cause))
    } finally {
      setTransfer(undefined)
    }
  }

  return <>
    <Button variant="outline" disabled={Boolean(transfer)} onClick={exportStreams}>
      <Download />{transfer === 'export' ? 'Exporting…' : 'Export JSON'}
    </Button>
    <Button variant="outline" disabled={Boolean(transfer)} onClick={() => importInput.current?.click()}>
      <Upload />{transfer === 'import' ? 'Importing…' : 'Import JSON'}
    </Button>
    <input ref={importInput} type="file" accept=".json,application/json" hidden onChange={importStreams} />
  </>
}
