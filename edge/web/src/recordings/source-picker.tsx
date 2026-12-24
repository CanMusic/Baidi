import { useCallback, useId, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { api } from '../api'
import { Button } from '../ui/button'
import { cn } from '../ui/cn'
import { Input } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { usePolledQuery } from '../hooks/use-polled-query.ts'
import { ErrorNotice } from './shared'

export interface SourceChoice {
  token: string
  name: string
}

const pageSize = 20

interface SourceSelection {
  selected: SourceChoice[]
  onChange: (selected: SourceChoice[]) => void
  multiple: boolean
}

/** 分页检索视频源，切换条件时隐藏上一轮查询结果。 */
function useSourceSearch() {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const load = useCallback(/** 分页检索可用于录像的视频源。 */ async (signal: AbortSignal) => ({
    ...await api.list(query.trim(), page, pageSize, signal), query,
  }), [page, query])
  const { data, error } = usePolledQuery(load)
  const result = data?.query === query && data.page === page ? data : undefined
  const pages = Math.max(1, Math.ceil((result?.total ?? 0) / pageSize))

  /** 搜索条件变化后从第一页开始。 */
  function search(value: string) {
    setQuery(value)
    setPage(1)
  }
  return { query, search, page, setPage, pages, result, error }
}

/** 按编辑模式提供单选或多选，跨页保留已选视频源。 */
function SourceOptions({ sources, selected, onChange, multiple }: SourceSelection & { sources: SourceChoice[] }) {
  const group = useId()
  const selectedTokens = new Set(selected.map(source => source.token))

  /** 更新选中项并通知调用方。 */
  function select({ token, name }: SourceChoice) {
    if (!multiple) onChange([{ token, name }])
    else if (selectedTokens.has(token)) onChange(selected.filter(source => source.token !== token))
    else onChange([...selected, { token, name }])
  }

  return sources.map(/** 渲染候选项和选中状态。 */ source => {
    const active = selectedTokens.has(source.token)
    return <label key={source.token}
      className={cn('flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 outline-ring hover:bg-subtle focus-within:outline',
        active && 'bg-selection')}>
      <input type={multiple ? 'checkbox' : 'radio'} name={multiple ? undefined : group}
        checked={active} className="sr-only" onChange={() => select(source)} />
      <span aria-hidden className={cn('grid size-4 shrink-0 place-items-center border border-ring', multiple ? 'rounded' : 'rounded-full',
        active && 'border-accent bg-accent text-surface')}>
        {active && <Check className="size-3" />}
      </span>
      <span className="grid min-w-0 gap-0.5">
        <span className="truncate text-sm font-medium" title={source.name}>{source.name}</span>
        {source.name !== source.token && <span className="truncate font-mono text-[11px] text-muted" title={source.token}>{source.token}</span>}
      </span>
    </label>
  })
}

/** 搜索并选择录像使用的视频源。 */
export function SourcePicker({ disabled, ...selection }: SourceSelection & { disabled: boolean }) {
  const { selected, multiple } = selection
  const [onlySelected, setOnlySelected] = useState(false)
  const { query, search, page, setPage, pages, result, error } = useSourceSearch()
  const candidates = result?.items ?? []
  // 优先显示当前页返回的名称，跨页选择保留原名称。
  const sources = onlySelected
    ? selected.map(source => candidates.find(candidate => candidate.token === source.token) ?? source)
    : candidates

  return <fieldset disabled={disabled} className="min-w-0">
    <legend className="mb-1.5 text-sm font-medium">Streams</legend>
    <div className="overflow-hidden rounded-lg border border-line">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas p-2">
        <div className="relative min-w-32 flex-1">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted" />
          <Input aria-label="Search streams" placeholder="Search by name or token" value={query} disabled={onlySelected} maxLength={200}
            className="h-8 pl-8" onChange={event => search(event.target.value)} />
        </div>
        {multiple && <Button size="sm" variant="outline" aria-pressed={onlySelected} className={onlySelected ? 'bg-selection' : ''}
          onClick={() => setOnlySelected(value => !value)}>Selected only</Button>}
      </div>
      <div className={cn('overflow-auto overscroll-contain p-1.5', onlySelected ? 'max-h-40 md:h-60 md:max-h-none' : 'h-40 sm:h-60')}
        key={String(onlySelected) + ':' + page}>
        <SourceOptions sources={sources} {...selection} />
        {sources.length === 0 && <div className="p-4 text-center text-sm text-muted">
          {onlySelected ? 'No streams selected' : error ? 'Could not load streams' : result ? 'No matching streams' : 'Loading…'}
        </div>}
      </div>
      <div className="flex min-h-11 items-center justify-between gap-2 border-t border-line bg-canvas px-2.5 text-xs text-muted">
        <span aria-live="polite" className="truncate">{multiple || !selected.length
          ? 'Selected: ' + selected.length
          : 'Selected: ' + (candidates.find(source => source.token === selected[0].token)?.name ?? selected[0].name)}</span>
        {!onlySelected && <div className="flex items-center gap-1">
          <IconButton label="Previous stream page" className="size-7" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></IconButton>
          <span className="font-mono tabular-nums">{page} / {result ? pages : '…'}</span>
          <IconButton label="Next stream page" className="size-7" disabled={!result || page >= pages} onClick={() => setPage(page + 1)}><ChevronRight /></IconButton>
        </div>}
      </div>
    </div>
    <ErrorNotice error={error} />
  </fieldset>
}
