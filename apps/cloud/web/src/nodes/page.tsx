import { useState, type FormEvent } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { Link } from 'react-router'
import { basePath } from '../lib/base-path.ts'
import { messageOf } from '../lib/request.ts'
import { api, type PushNode, type IssuedPushNode } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
type NodeAction = { kind: 'create' } | { kind: 'edit' | 'rotate' | 'toggle' | 'delete'; node: PushNode }
const titles = { create: '登记节点', edit: '编辑节点', rotate: '轮换密钥', toggle: '更新节点状态', delete: '删除节点' }

/** 管理节点、连接状态和授权凭据。 */
export function NodesPage() {
  const { data, error, refresh } = usePolledQuery(api.nodes.list)
  const [action, setAction] = useState<NodeAction>()
  const [issued, setIssued] = useState<IssuedPushNode>()
  return (
    <section className="mx-auto grid w-full max-w-5xl gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold tracking-tight">节点管理</h1>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={refresh}><RefreshCw aria-hidden />刷新</Button>
          <Button onClick={() => setAction({ kind: 'create' })}><Plus aria-hidden />登记节点</Button>
        </div>
      </header>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <ul aria-label="节点" className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
        {data?.items.map(/** 展示节点连接状态及授权操作。 */ node => (
        <li key={node.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{node.name}</p>
            <p className="mt-1 break-all font-mono text-xs text-muted">{node.id}</p>
          </div>
          <StatusMark tone={node.connected ? 'active' : 'neutral'}>{!node.enabled ? '已停用' : node.connected ? '已连接' : node.reconnecting ? '重连中' : '离线'}</StatusMark>
          <div className="flex flex-wrap gap-1">
            <Button asChild size="sm" variant="outline"><Link to={`/?nodeId=${encodeURIComponent(node.id)}`}>查看视频源</Link></Button>
            <Button size="sm" variant="ghost" onClick={() => setAction({ kind: 'edit', node })}>编辑</Button>
            <Button size="sm" variant="ghost" onClick={() => setAction({ kind: 'rotate', node })}>轮换密钥</Button>
            <Button size="sm" variant="ghost" onClick={() => setAction({ kind: 'toggle', node })}>{node.enabled ? '停用' : '启用'}</Button>
            <Button size="sm" variant="ghost" onClick={() => setAction({ kind: 'delete', node })}>删除</Button>
          </div>
        </li>
      ))}
        {data?.items.length === 0 && <li className="py-8 text-center text-sm text-muted">暂无登记节点</li>}
        {!data && !error && <li role="status" className="py-8 text-center text-sm text-muted">正在加载</li>}
      </ul>
      {action && <NodeDialog action={action} close={() => setAction(undefined)} refresh={refresh} onIssued={setIssued} />}
      {issued && <Modal title="节点凭据" onClose={() => setIssued(undefined)}>
        <div className="grid gap-4 p-6">
          {[['服务地址', location.origin + basePath], ['节点 ID', issued.node.id], ['节点密钥', issued.token]].map(/** 展示新签发的节点凭据。 */ ([label, value]) =>
            <label key={label} className="grid gap-2 text-sm">{label}
              <Input readOnly value={value} onFocus={event => event.target.select()} className="font-mono" />
            </label>)}
          <p className="text-sm text-muted">密钥只显示一次。请在 Edge 的推流管理中保存。</p>
          <Button className="justify-self-end" onClick={() => setIssued(undefined)}>完成</Button>
        </div>
      </Modal>}
    </section>
  )
}

/** 编辑节点并显示新签发的凭据。 */
function NodeDialog({ action, close, refresh, onIssued }: { action: NodeAction; close: () => void; refresh: () => void; onIssued: (issued: IssuedPushNode) => void }) {
  const node = action.kind === 'create' ? undefined : action.node
  const [name, setName] = useState(node?.name ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  /** 校验表单后提交，并处理成功或失败状态。 */
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    try {
      switch (action.kind) {
        case 'create': onIssued(await api.nodes.create({ name })); break
        case 'edit': await api.nodes.update(action.node.id, { name }); break
        case 'rotate': onIssued(await api.nodes.rotate(action.node.id)); break
        case 'toggle': await api.nodes.update(action.node.id, { enabled: !action.node.enabled }); break
        case 'delete': await api.nodes.remove(action.node.id); break
      }
      close()
      refresh()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={titles[action.kind]} onClose={/** 空闲时关闭节点编辑弹窗。 */ () => { if (!busy) close() }}>
      <form className="grid gap-4 p-6" onSubmit={submit}>
        {(action.kind === 'create' || action.kind === 'edit') && (
          <>
            <label className="grid gap-2 text-sm">节点名称
              <Input required value={name} maxLength={100} onChange={event => setName(event.target.value)} />
            </label>
          </>
        )}
        {action.kind === 'rotate' && <p className="text-sm">轮换后，旧密钥立即失效。内网连接会中断，请在 Edge 的推流管理中更新密钥。</p>}
        {action.kind === 'delete' && <p className="text-sm">确认删除「{action.node.name}」？该节点的视频源将移除，当前播放将结束。</p>}
        {action.kind === 'toggle' && <p className="text-sm">确认{action.node.enabled ? '停用' : '启用'}「{action.node.name}」？</p>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
          <Button type="submit" disabled={busy} variant={action.kind === 'delete' ? 'destructive' : 'default'}>{busy ? '正在处理' : '确认'}</Button>
        </div>
      </form>
    </Modal>
  )
}
