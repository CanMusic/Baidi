import { useState, type FormEvent } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import { Link } from 'react-router'
import { basePath } from '../lib/base-path.ts'
import { messageOf } from '../lib/request.ts'
import { api, type PushNode, type IssuedPushNode } from '../api'
import { Button } from '../ui/button'
import { DataTable, NativeSelect, PageHeader, TableCard, Toolbar, type Col } from '../ui/data-table'
import { Modal } from '../ui/dialog'
import { Input } from '../ui/forms'
import { StatusMark } from '../ui/status'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
type NodeAction = { kind: 'create' } | { kind: 'edit' | 'rotate' | 'toggle' | 'delete'; node: PushNode }
const titles = { create: 'Register Edge', edit: 'Edit Edge', rotate: 'Rotate key', toggle: 'Update Edge status', delete: 'Delete Edge' }

/** 返回用于筛选和显示的Edge status。 */
function nodeStatus(node: PushNode) {
  return !node.enabled ? 'Disabled' : node.connected ? 'Online' : node.reconnecting ? 'Reconnecting' : 'Offline'
}

/** 保留Edge ManagementActions，并为列表定义统一的显示列。 */
function nodeColumns(onAction: (action: NodeAction) => void): Col<PushNode>[] {
  return [
    {
      key: 'name', title: 'Edge',
      /** Sort Edges by name。 */
      sort: (a, b) => a.name.localeCompare(b.name, 'zh-CN'),
      /** Show the Edge name and identifier。 */
      render: node => <div className="min-w-40">
        <p className="font-medium">{node.name}</p>
        <p className="mt-1 break-all font-mono text-xs text-muted">{node.id}</p>
      </div>,
    },
    {
      key: 'status', title: 'Status',
      /** Use green for online Edges and amber for reconnecting Edges. */
      render: node => <StatusMark tone={!node.enabled ? 'neutral' : node.connected ? 'active' : node.reconnecting ? 'warning' : 'bad'}>
        {nodeStatus(node)}
      </StatusMark>,
    },
    {
      key: 'actions', title: 'Actions',
      /** Keep Edge actions and the Stream entry together. */
      render: node => <div className="flex items-center gap-1">
        <Button asChild size="sm" variant="outline"><Link to={`/?nodeId=${encodeURIComponent(node.id)}`}>View Streams</Link></Button>
        <Button size="sm" variant="ghost" onClick={() => onAction({ kind: 'edit', node })}>Edit</Button>
        <Button size="sm" variant="ghost" onClick={() => onAction({ kind: 'rotate', node })}>Rotate key</Button>
        <Button size="sm" variant="ghost" onClick={() => onAction({ kind: 'toggle', node })}>{node.enabled ? 'Disable' : 'Enable'}</Button>
        <Button size="sm" variant="ghost" onClick={() => onAction({ kind: 'delete', node })}>Delete</Button>
      </div>,
    },
  ]
}

/** 管理Edge、连接Status和授权凭据。 */
export function NodesPage() {
  const { data, error, pending, refresh } = usePolledQuery(api.nodes.list)
  const [action, setAction] = useState<NodeAction>()
  const [issued, setIssued] = useState<IssuedPushNode>()
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const query = search.trim().toLowerCase()
  const rows = data?.items.filter(/** 按关键词和Status筛选列表。 */ node => (!status || nodeStatus(node) === status) &&
    `${node.name} ${node.id}`.toLowerCase().includes(query)) ?? []
  return (
    <>
      <PageHeader title="Edge Management" actions={<Button onClick={() => setAction({ kind: 'create' })}><Plus aria-hidden />Register Edge</Button>} />
      <div className="page-gutter pb-10"><TableCard>
        <Toolbar q={search} onQ={setSearch} placeholder="Search Edge name or ID">
          <NativeSelect aria-label="Edge status" value={status} onChange={event => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            <option>Online</option><option>Reconnecting</option><option>Offline</option><option>Disabled</option>
          </NativeSelect>
          <Button className="ml-auto" variant="outline" onClick={refresh} aria-busy={pending}><RefreshCw aria-hidden />Refresh</Button>
        </Toolbar>
        {error && <p role="alert" className="px-4 py-3 text-sm text-danger sm:px-6">{error}</p>}
        <DataTable label="Edge" rows={rows} cols={nodeColumns(setAction)} rowKey={node => node.id}
          resetKey={JSON.stringify([search, status])} selectedId={action && 'node' in action ? action.node.id : undefined}
          pending={pending} empty={query || status ? 'No matching Edges' : 'No Edges registered yet'} />
      </TableCard></div>
      {action && <NodeDialog action={action} close={() => setAction(undefined)} refresh={refresh} onIssued={setIssued} />}
      {issued && <Modal title="Edge credentials" onClose={() => setIssued(undefined)}>
        <div className="grid gap-4 p-6">
          {[['Server URL', location.origin + basePath], ['Edge ID', issued.node.id], ['Edge token', issued.token]].map(/** 展示新签发的Edge credentials。 */ ([label, value]) =>
            <label key={label} className="grid gap-2 text-sm">{label}
              <Input readOnly value={value} onFocus={event => event.target.select()} className="font-mono" />
            </label>)}
          <p className="text-sm text-muted">The token is shown once. Save it in Edge push settings.</p>
          <Button className="justify-self-end" onClick={() => setIssued(undefined)}>Done</Button>
        </div>
      </Modal>}
    </>
  )
}

/** Edit an Edge and show newly issued credentials. */
function NodeDialog({ action, close, refresh, onIssued }: { action: NodeAction; close: () => void; refresh: () => void; onIssued: (issued: IssuedPushNode) => void }) {
  const node = action.kind === 'create' ? undefined : action.node
  const [name, setName] = useState(node?.name ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  /** 校验表单后提交，并处理成功或失败Status。 */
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
    <Modal title={titles[action.kind]} onClose={/** Close the Edge dialog when idle. */ () => { if (!busy) close() }}>
      <form className="grid gap-4 p-6" onSubmit={submit}>
        {(action.kind === 'create' || action.kind === 'edit') && (
          <>
            <label className="grid gap-2 text-sm">Edge name
              <Input required value={name} maxLength={100} onChange={event => setName(event.target.value)} />
            </label>
          </>
        )}
        {action.kind === 'rotate' && <p className="text-sm">Rotating the token immediately disconnects this Edge. Update its push settings.</p>}
        {action.kind === 'delete' && <p className="text-sm">Confirm Delete“{action.node.name}””? Its Streams will be removed and active playback will end.</p>}
        {action.kind === 'toggle' && <p className="text-sm">Confirm {action.node.enabled ? 'Disable' : 'Enable'}“{action.node.name}”？</p>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
          <Button type="submit" disabled={busy} variant={action.kind === 'delete' ? 'destructive' : 'default'}>{busy ? 'Working…' : 'Confirm '}</Button>
        </div>
      </form>
    </Modal>
  )
}
