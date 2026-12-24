import { useEffect, useState, type FormEvent } from 'react'
import { Plug, Plus } from 'lucide-react'
import { messageOf, request } from '../lib/request'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { EmptyState } from '../ui/empty-state'

interface IntegrationApp {
  id: string
  name: string
  client_id: string
  enabled: boolean
}
type IssuedApp = IntegrationApp & { client_secret: string }
const integrations = '/integrations/apps'
/** 生成第三方应用的管理地址。 */
const integrationPath = (id: string) => integrations + '/' + encodeURIComponent(id)

const integrationApi = {
  /** 查询第三方应用列表。 */
  list: () => request<{ items: IntegrationApp[] }>(integrations),
  /** 创建第三方应用记录。 */
  create: (name: string) => request<IssuedApp>(integrations, { method: 'POST', body: { name } }),
  /** 更新指定第三方应用的字段。 */
  update: (id: string, body: Partial<Pick<IntegrationApp, 'name' | 'enabled'>>) =>
    request<IntegrationApp>(integrationPath(id), { method: 'PATCH', body }),
  /** 轮换凭据并返回本次签发的新密钥。 */
  rotate: (id: string) => request<IssuedApp>(integrationPath(id) + '/rotate', { method: 'POST' }),
  /** 移除指定第三方应用记录。 */
  remove: (id: string) => request<void>(integrationPath(id), { method: 'DELETE' }),
}

type Action = { kind: 'create' } | { kind: 'edit' | 'disable' | 'rotate' | 'delete'; item: IntegrationApp }
const titles = { create: 'Create application', edit: 'Edit application', disable: 'Disable application', rotate: 'Rotate secret', delete: 'Delete application' }

type Command = Action | { kind: 'enable'; item: IntegrationApp }

/** 列表只保留应用信息，避免在凭据弹窗关闭后仍持有新密钥。 */
function replaceApp(items: IntegrationApp[] = [], { id, name, enabled, client_id }: IntegrationApp) {
  const next = items.filter(item => item.id !== id)
  next.push({ id, name, enabled, client_id })
  return next.sort((a, b) => a.name.localeCompare(b.name, 'en-US'))
}

/** 加载应用，串行处理变更并在成功后更新列表和一次性凭据。 */
function useIntegrations() {
  const [items, setItems] = useState<IntegrationApp[]>()
  const [credentials, setCredentials] = useState<IssuedApp>()
  const [action, setAction] = useState<Action>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(/** 首次打开页面时加载第三方应用。 */ () => {
    void integrationApi.list().then(result => setItems(result.items)).catch(cause => setError(messageOf(cause)))
  }, [])

  /** 启用可直接执行，其他操作由弹窗确认后执行。 */
  async function execute(command: Command, name = '') {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      switch (command.kind) {
        case 'create': {
          const item = await integrationApi.create(name)
          setItems(previous => replaceApp(previous, item))
          setCredentials(item)
          break
        }
        case 'edit':
        case 'enable':
        case 'disable': {
          const patch = command.kind === 'edit' ? { name } : { enabled: command.kind === 'enable' }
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

  return { items, action, credentials, busy, error, selectAction, execute, setCredentials }
}

interface ActionDialogProps {
  action: Action
  busy: boolean
  error: string
  onConfirm: (name: string) => void
  onClose: () => void
}

/** 创建或编辑时维护名称草稿，其他操作仅展示确认信息。 */
function ActionDialog({ action, busy, error, onConfirm, onClose }: ActionDialogProps) {
  const [name, setName] = useState(action.kind === 'create' ? '' : action.item.name)

  /** 提交表单内的应用名称。 */
  function submit(event: FormEvent) {
    event.preventDefault()
    onConfirm(name)
  }

  return (
    <Modal title={titles[action.kind]} onClose={/** 提交期间保持弹窗打开。 */ () => { if (!busy) onClose() }}>
      <form className="grid gap-4 p-6" onSubmit={submit}>
        {action.kind === 'create' || action.kind === 'edit' ? (
          <label className="grid gap-2 text-sm">Application name
            <input className="field-control h-9 px-3" value={name} maxLength={100} required onChange={event => setName(event.target.value)} />
          </label>
        ) : (
          <p className="break-words text-sm">{titles[action.kind]} “{action.item.name}”? This will end all active playback sessions for this application.</p>
        )}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant={action.kind === 'delete' ? 'destructive' : 'default'} disabled={busy}>
            {busy ? 'Working…' : 'Confirm'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

/** 展示一次性凭据，完成和关闭使用相同的清理逻辑。 */
function CredentialsDialog({ credentials, onClose }: { credentials: IssuedApp; onClose: () => void }) {
  return (
    <Modal title="Application credentials" onClose={onClose}>
      <div className="grid gap-4 p-6">
        <label className="grid gap-2 text-sm">Client ID
          <input className="field-control h-9 px-3 font-mono" value={credentials.client_id} readOnly onFocus={event => event.target.select()} />
        </label>
        <label className="grid gap-2 text-sm">Client Secret
          <input className="field-control h-9 px-3 font-mono" value={credentials.client_secret} readOnly onFocus={event => event.target.select()} />
        </label>
        <p className="text-sm text-muted">Save this secret now. To get a new one after closing this dialog, rotate the secret.</p>
        <Button className="justify-self-end" onClick={onClose}>Done</Button>
      </div>
    </Modal>
  )
}

/** 管理第三方应用和访问凭据。 */
export function IntegrationsPage() {
  const { items, action, credentials, busy, error, selectAction, execute, setCredentials } = useIntegrations()

  return (
    <section className="mx-auto grid w-full max-w-5xl gap-5">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Integrations</h1>
        <Button onClick={() => selectAction({ kind: 'create' })} disabled={busy}><Plus aria-hidden />Create application</Button>
      </header>
      {error && !action && <p role="alert" className="text-sm text-danger">{error}</p>}
      <ul aria-label="Third-party applications" className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">
        {items?.map(/** 展示应用状态和凭据管理操作。 */ item => (
          <li key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-medium">{item.name}</p>
              <p className="mt-1 break-all font-mono text-xs text-muted">{item.client_id}</p>
            </div>
            <span className="text-xs text-muted">{item.enabled ? 'Enabled' : 'Disabled'}</span>
            <div className="flex flex-wrap gap-1">
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectAction({ kind: 'edit', item })}>Edit</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => item.enabled ? selectAction({ kind: 'disable', item }) : void execute({ kind: 'enable', item })}>
                {item.enabled ? 'Disable' : 'Enable'}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectAction({ kind: 'rotate', item })}>Rotate secret</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectAction({ kind: 'delete', item })}>Delete</Button>
            </div>
          </li>
        ))}
        {items?.length === 0 && <li><EmptyState icon={Plug} title="No applications yet" description="Create an application to issue credentials for live stream access." /></li>}
        {!items && !error && <li role="status" className="px-4 py-8 text-center text-sm text-muted">Loading…</li>}
      </ul>
      {action && (
        <ActionDialog action={action} busy={busy} error={error}
          onConfirm={name => void execute(action, name)} onClose={() => selectAction()} />
      )}
      {credentials && <CredentialsDialog credentials={credentials} onClose={() => setCredentials(undefined)} />}
    </section>
  )
}
