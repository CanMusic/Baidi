import { useEffect, useState, type FormEvent } from 'react'
import { Switch } from 'radix-ui'
import { Plus, RefreshCw } from 'lucide-react'
import { messageOf, request } from '../lib/request'
import { Button } from '../ui/button'
import { DataTable, NativeSelect, PageHeader, TableCard, Toolbar, type Col } from '../ui/data-table'
import { StatusMark } from '../ui/status'
import { Modal } from '../ui/dialog'

interface IntegrationApp {
  id: string
  name: string
  client_id: string
  enabled: boolean
  live: boolean
  playback: boolean
}
type Grants = Pick<IntegrationApp, 'live' | 'playback'>
type IssuedApp = IntegrationApp & { client_secret: string }
const integrations = '/integrations/apps'
/** 生成第三方应用的管理地址。 */
const integrationPath = (id: string) => integrations + '/' + encodeURIComponent(id)

const integrationApi = {
  /** 查询第三方应用列表。 */
  list: () => request<{ items: IntegrationApp[] }>(integrations),
  /** 创建第三方应用记录。 */
  create: (name: string, grants: Grants) => request<IssuedApp>(integrations, { method: 'POST', body: { name, ...grants } }),
  /** 更新指定第三方应用的字段。 */
  update: (id: string, body: Partial<Pick<IntegrationApp, 'name' | 'enabled' | 'live' | 'playback'>>) =>
    request<IntegrationApp>(integrationPath(id), { method: 'PATCH', body }),
  /** 轮换凭据并返回本次签发的新密钥。 */
  rotate: (id: string) => request<IssuedApp>(integrationPath(id) + '/rotate', { method: 'POST' }),
  /** 移除指定第三方应用记录。 */
  remove: (id: string) => request<void>(integrationPath(id), { method: 'DELETE' }),
}

type Action = { kind: 'create' } | { kind: 'edit' | 'disable' | 'rotate' | 'delete'; item: IntegrationApp }
const titles = { create: '创建应用', edit: '编辑应用', disable: '停用应用', rotate: '轮换密钥', delete: '删除应用' }

type Command = Action | { kind: 'enable'; item: IntegrationApp }

/** 列表只保留应用信息，避免在凭据弹窗关闭后仍持有新密钥。 */
function replaceApp(items: IntegrationApp[] = [], { id, name, enabled, client_id, live, playback }: IntegrationApp) {
  const next = items.filter(item => item.id !== id)
  next.push({ id, name, enabled, client_id, live, playback })
  return next.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

/** 加载应用，串行处理变更并在成功后更新列表和一次性凭据。 */
function useIntegrations() {
  const [items, setItems] = useState<IntegrationApp[]>()
  const [credentials, setCredentials] = useState<IssuedApp>()
  const [action, setAction] = useState<Action>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [pending, setPending] = useState(true)

  /** 加载最新应用列表，用于首次显示和手动刷新。 */
  async function refresh() {
    setPending(true)
    setError('')
    try {
      setItems((await integrationApi.list()).items)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setPending(false)
    }
  }

  useEffect(/** 首次打开页面时加载第三方应用。 */ () => { void refresh() }, [])

  /** 启用可直接执行，其他操作由弹窗确认后执行。 */
  async function execute(command: Command, name = '', grants: Grants = { live: true, playback: false }) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      switch (command.kind) {
        case 'create': {
          const item = await integrationApi.create(name, grants)
          setItems(previous => replaceApp(previous, item))
          setCredentials(item)
          break
        }
        case 'edit':
        case 'enable':
        case 'disable': {
          const patch = command.kind === 'edit' ? { name, ...grants } : { enabled: command.kind === 'enable' }
          const item = await integrationApi.update(command.item.id, patch)
          setItems(previous => replaceApp(previous, item))
          break
        }
        case 'rotate':
          setCredentials(await integrationApi.rotate(command.item.id))
          break
        case 'delete':
          await integrationApi.remove(command.item.id)
          setItems(previous => previous?.filter(item => item.id !== command.item.id))
          break
      }
      setAction(undefined)
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 打开操作弹窗时清除旧反馈。 */
  function selectAction(next?: Action) {
    if (next) setError('')
    setAction(next)
  }

  return { items, action, credentials, busy, error, selectAction, execute, setCredentials, pending, refresh }
}

interface ActionDialogProps {
  action: Action
  busy: boolean
  error: string
  onConfirm: (name: string, grants: Grants) => void
  onClose: () => void
}

/** 创建或编辑时维护名称草稿，其他操作仅展示确认信息。 */
function ActionDialog({ action, busy, error, onConfirm, onClose }: ActionDialogProps) {
  const [name, setName] = useState(action.kind === 'create' ? '' : action.item.name)

  const [grants, setGrants] = useState<Grants>(action.kind === 'create' ? { live: true, playback: false } : { live: action.item.live, playback: action.item.playback })

  /** 提交应用名称和权限。 */
  function submit(event: FormEvent) {
    event.preventDefault()
    onConfirm(name, grants)
  }

  return (
    <Modal title={titles[action.kind]} onClose={/** 提交期间保持弹窗打开。 */ () => { if (!busy) onClose() }}>
      <form className="grid gap-4 p-6" onSubmit={submit}>
        {action.kind === 'create' || action.kind === 'edit' ? (
          <label className="grid gap-2 text-sm">应用名称
            <input className="field-control h-9 px-3" value={name} maxLength={100} required onChange={event => setName(event.target.value)} />
          </label>
        ) : (
          <p className="break-words text-sm">确认{titles[action.kind]}「{action.item.name}」？此操作会结束该应用的现有播放。</p>
        )}
        {(action.kind === 'create' || action.kind === 'edit') && <div className="flex flex-wrap gap-4 text-sm">
          {(['live', 'playback'] as const).map(/** 分别配置应用的直播和录像权限。 */ permission => <label key={permission} className="flex items-center gap-2">
            <Switch.Root checked={grants[permission]} onCheckedChange={checked => setGrants(current => ({ ...current, [permission]: checked }))}
              className="relative h-5 w-9 rounded-full bg-slate-400 data-[state=checked]:bg-primary">
              <Switch.Thumb className="block size-4 translate-x-0.5 rounded-full bg-white transition-transform data-[state=checked]:translate-x-[18px]" />
            </Switch.Root>{permission === 'live' ? '直播' : '录像回放'}</label>)}
        </div>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="submit" variant={action.kind === 'delete' ? 'destructive' : 'default'} disabled={busy}>
            {busy ? '正在处理' : '确认'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/** 展示一次性凭据，完成和关闭使用相同的清理逻辑。 */
function CredentialsDialog({ credentials, onClose }: { credentials: IssuedApp; onClose: () => void }) {
  return (
    <Modal title="应用凭据" onClose={onClose}>
      <div className="grid gap-4 p-6">
        <label className="grid gap-2 text-sm">Client ID
          <input className="field-control h-9 px-3 font-mono" value={credentials.client_id} readOnly onFocus={event => event.target.select()} />
        </label>
        <label className="grid gap-2 text-sm">Client Secret
          <input className="field-control h-9 px-3 font-mono" value={credentials.client_secret} readOnly onFocus={event => event.target.select()} />
        </label>
        <p className="text-sm text-muted">请保存密钥。关闭后需轮换才能获取新密钥。</p>
        <Button className="justify-self-end" onClick={onClose}>完成</Button>
      </div>
    </Modal>
  )
}

/** 定义应用状态和现有管理操作的表格列。 */
function appColumns({ busy, selectAction, execute }: ReturnType<typeof useIntegrations>): Col<IntegrationApp>[] {
  return [
    {
      key: 'name', title: '应用',
      /** 按应用名称排序。 */
      sort: (a, b) => a.name.localeCompare(b.name, 'zh-CN'),
      /** 显示应用名称与 Client ID。 */
      render: item => <div className="min-w-40">
        <p className="font-medium">{item.name}</p>
        <p className="mt-1 break-all font-mono text-xs text-muted">{item.client_id}</p>
      </div>,
    },
    {
      key: 'status', title: '状态',
      /** 显示应用是否启用。 */
      render: item => <StatusMark tone={item.enabled ? 'active' : 'neutral'}>{item.enabled ? '已启用' : '已停用'}</StatusMark>,
    },
    {
      key: 'actions', title: '操作',
      /** 保持启用的直接操作和其他操作的确认流程。 */
      render: item => <div className="flex items-center gap-1">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectAction({ kind: 'edit', item })}>编辑</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => item.enabled ? selectAction({ kind: 'disable', item }) : void execute({ kind: 'enable', item })}>
          {item.enabled ? '停用' : '启用'}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectAction({ kind: 'rotate', item })}>轮换密钥</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectAction({ kind: 'delete', item })}>删除</Button>
      </div>,
    },
  ]
}

/** 管理第三方应用和访问凭据。 */
export function IntegrationsPage() {
  const state = useIntegrations()
  const { items, action, credentials, busy, error, selectAction, execute, setCredentials, pending, refresh } = state
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const query = search.trim().toLowerCase()
  const rows = items?.filter(/** 按关键词和状态筛选列表。 */ item => (!status || item.enabled === (status === 'enabled')) &&
    `${item.name} ${item.client_id}`.toLowerCase().includes(query)) ?? []

  return (
    <>
      <PageHeader title="第三方应用" actions={<Button onClick={() => selectAction({ kind: 'create' })} disabled={busy || pending}><Plus aria-hidden />创建应用</Button>} />
      <div className="page-gutter pb-10"><TableCard>
        <Toolbar q={search} onQ={setSearch} placeholder="搜索应用名称或 Client ID">
          <NativeSelect aria-label="应用状态" value={status} onChange={event => setStatus(event.target.value)}>
            <option value="">全部状态</option>
            <option value="enabled">已启用</option><option value="disabled">已停用</option>
          </NativeSelect>
          <Button className="ml-auto" variant="outline" onClick={() => void refresh()} disabled={busy || pending} aria-busy={pending}><RefreshCw aria-hidden />刷新</Button>
        </Toolbar>
        {error && !action && <p role="alert" className="px-4 py-3 text-sm text-danger sm:px-6">{error}</p>}
        <DataTable label="第三方应用" rows={rows} cols={appColumns({ ...state, busy: busy || pending })} rowKey={item => item.id}
          resetKey={JSON.stringify([search, status])} selectedId={action && 'item' in action ? action.item.id : undefined}
          pending={pending} empty={query || status ? '没有匹配的应用' : '暂无第三方应用'} />
      </TableCard></div>
      {action && (
        <ActionDialog action={action} busy={busy} error={error}
          onConfirm={(name, grants) => void execute(action, name, grants)} onClose={() => selectAction()} />
      )}
      {credentials && <CredentialsDialog credentials={credentials} onClose={() => setCredentials(undefined)} />}
    </>
  )
}
