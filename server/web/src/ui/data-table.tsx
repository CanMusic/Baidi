// Adapted from Changfeng UX 2bafd35 · src/components/ui.tsx and ui/primitives.tsx.
import { useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { flexRender, getCoreRowModel, getPaginationRowModel, getSortedRowModel, useReactTable, type ColumnDef, type ColumnSizingState } from '@tanstack/react-table'
import { Link } from 'react-router'
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { Button } from './button'
import { Input } from './forms'
import { cn } from './cn'

/** 使用 Changfeng 的卡片边框和留白承载列表。 */
export function TableCard(props: ComponentProps<'section'>) {
  return <section className="min-w-0 rounded-2xl border bg-card text-foreground shadow-sm" {...props} />
}

/** 让宽表格可单独横向滚动。 */
function Table({ className, ...props }: ComponentProps<'table'>) {
  return <div className="w-full overflow-x-auto"><table className={cn('w-full caption-bottom text-sm', className)} {...props} /></div>
}

/** 渲染筛选或分页选择框。 */
export function NativeSelect({ className, ...props }: ComponentProps<'select'>) {
  return <select className={cn('field pr-7', className)} {...props} />
}

/** 显示页面标题与主要Actions。 */
export function PageHeader({ title, sub, actions, back }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; back?: { to: string; label: string } }) {
  return (
    <div className="page-gutter pb-7 pt-8 lg:pb-9 lg:pt-12">
      {back && (
        <Link to={back.to} className="lnk text-xs inline-flex items-center gap-1 mb-4">
          <ChevronLeft size={13} />
          {back.label}
        </Link>
      )}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
          {sub && <div className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">{sub}</div>}
        </div>
        {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
      </div>
    </div>
  )
}

/** 渲染统一的search and filter工具栏。 */
export function Toolbar({ q, onQ, placeholder, children }: { q: string; onQ: (v: string) => void; placeholder?: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 flex-wrap border-b px-4 py-4 sm:px-6 sm:py-5">
      <div className="relative max-w-full">
        <Search size={14} className="absolute left-3 top-3 text-muted-foreground" />
        <Input aria-label={placeholder ?? 'Search'} className="w-72 max-w-full pl-9" value={q} onChange={(e) => onQ(e.target.value)} placeholder={placeholder ?? 'Search'} />
      </div>
      {children}
    </div>
  )
}

export interface Col<T> {
  key: string
  title: string
  render: (r: T) => ReactNode
  sort?: (a: T, b: T) => number
  width?: string
}

const MIN_COLUMN_WIDTH = 56
const MAX_COLUMN_WIDTH = 2400

/** 管理排序、分页、列宽和行状态。 */
export function DataTable<T>({ rows, cols, rowKey, pageSize = 20, empty = 'No matching results', label, pending = false, selectedId, resetKey }: {
  rows: T[]
  cols: Col<T>[]
  rowKey: (row: T) => string
  pageSize?: number
  empty?: string
  label: string
  pending?: boolean
  selectedId?: string
  resetKey: string
}) {
  const tableContainer = useRef<HTMLDivElement>(null)
  const initialWidths = useRef<ColumnSizingState | null>(null)
  const resize = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null)
  const [resizingColumn, setResizingColumn] = useState<string | null>(null)
  const [paging, setPaging] = useState({ resetKey, pageSize, pageIndex: 0 })
  const pagination = { pageSize: paging.pageSize, pageIndex: paging.resetKey === resetKey ? paging.pageIndex : 0 }
  const lastPage = Math.max(0, Math.ceil(rows.length / pagination.pageSize) - 1)
  const currentPagination = { ...pagination, pageIndex: Math.min(lastPage, pagination.pageIndex) }
  const columns: ColumnDef<T>[] = cols.map(/** Convert display columns into TanStack columns。 */ ({ key, title, sort }) => ({
    id: key,
    header: title,
    /** Pass each row to the custom sorter。 */
    accessorFn: (row) => row,
    enableSorting: Boolean(sort),
    sortingFn: sort ? (a, b) => sort(a.original, b.original) : undefined,
    sortDescFirst: false,
  }))
  const table = useReactTable({
    data: rows,
    columns,
    getRowId: rowKey,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    state: { pagination: currentPagination },
    /** 应用分页或Rows per page变化。 */
    onPaginationChange: (update) => setPaging({ resetKey, ...(typeof update === 'function' ? update(currentPagination) : update) }),
    autoResetPageIndex: false,
    enableMultiSort: false,
    defaultColumn: { minSize: MIN_COLUMN_WIDTH, maxSize: MAX_COLUMN_WIDTH },
  })
  const { pageIndex, pageSize: size } = table.getState().pagination
  const visible = table.getRowModel().rows
  const widths = table.getState().columnSizing
  const hasCustomWidths = Object.keys(widths).length > 0

  /** 记录各列自然宽度，用于恢复列宽。 */
  function getInitialWidths(): ColumnSizingState {
    initialWidths.current ??= Object.fromEntries(
      Array.from(tableContainer.current?.querySelectorAll<HTMLElement>('th[data-column]') ?? [], /** Measure the current header width。 */ (header) => [
        header.getAttribute('data-column')!,
        Math.max(MIN_COLUMN_WIDTH, Math.round(header.getBoundingClientRect().width)),
      ]),
    )
    return initialWidths.current
  }

  /** 将列宽限制在可用范围内。 */
  function resizeColumn(id: string, width: number) {
    const defaults = getInitialWidths()
    table.setColumnSizing((current) => ({ ...defaults, ...current, [id]: Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, width)) }))
  }

  return (
    <div ref={tableContainer}>
      <Table aria-label={label} aria-busy={pending} className={hasCustomWidths ? 'table-fixed' : undefined} style={hasCustomWidths ? { width: table.getTotalSize() } : undefined}>
        {hasCustomWidths && <colgroup>{table.getVisibleLeafColumns().map((column) => <col key={column.id} style={{ width: column.getSize() }} />)}</colgroup>}
        <thead className="bg-soft/60">
          {table.getHeaderGroups().map(/** Render the header group。 */ (group) => (
            <tr key={group.id}>
              {group.headers.map(/** Render sorting controls and resize handles。 */ (header) => {
                const column = header.column
                const sort = column.getIsSorted()
                const SortIcon = sort === 'asc' ? ArrowUp : sort === 'desc' ? ArrowDown : ArrowUpDown
                const title = flexRender(column.columnDef.header, header.getContext())
                const label = cols[header.index].title || 'Actions'
                const id = column.id
                return (
                  <th key={header.id} scope="col" data-column={id} className="th group relative" style={hasCustomWidths ? undefined : { width: cols[header.index]?.width }}
                    aria-sort={sort === 'asc' ? 'ascending' : sort === 'desc' ? 'descending' : undefined}>
                    <div className="overflow-hidden text-ellipsis pr-1" title={label}>
                      {column.getCanSort() ? (
                        <Button variant="ghost" className="-ml-2 h-8 max-w-full justify-start px-2 text-xs" onClick={column.getToggleSortingHandler()}>
                          <span className="truncate">{title}</span><SortIcon className="size-[13px] shrink-0" aria-hidden />
                        </Button>
                      ) : title}
                    </div>
                    <div
                      role="separator"
                      tabIndex={0}
                      aria-orientation="vertical"
                      aria-label={`Resize ${label} column`}
                      aria-valuemin={MIN_COLUMN_WIDTH}
                      aria-valuemax={MAX_COLUMN_WIDTH}
                      aria-valuenow={hasCustomWidths ? column.getSize() : undefined}
                      title="Drag to resize, double-click to reset"
                      className={cn(
                        'absolute inset-y-0 right-0 z-10 w-3 cursor-col-resize touch-none select-none outline-none',
                        'after:absolute after:inset-y-2 after:right-0 after:w-px after:bg-border hover:after:w-0.5 hover:after:bg-ring focus-visible:after:w-0.5 focus-visible:after:bg-ring',
                        resizingColumn === id && 'after:w-0.5 after:bg-ring',
                      )}
                      onPointerDown={/** 拖动前记录指针位置和当前列宽。 */ (event) => {
                        if (!event.isPrimary || event.button !== 0) return
                        const defaults = getInitialWidths()
                        const startWidth = widths[id] ?? defaults[id]
                        event.preventDefault()
                        event.currentTarget.focus()
                        event.currentTarget.setPointerCapture(event.pointerId)
                        resize.current = { pointerId: event.pointerId, startX: event.clientX, startWidth }
                        setResizingColumn(id)
                      }}
                      onPointerMove={/** 根据拖动距离更新列宽。 */ (event) => {
                        const drag = resize.current
                        if (drag?.pointerId === event.pointerId && event.clientX !== drag.startX) {
                          resizeColumn(id, Math.round(drag.startWidth + event.clientX - drag.startX))
                        } else if (drag?.pointerId === event.pointerId && widths[id] !== undefined) {
                          resizeColumn(id, drag.startWidth)
                        }
                      }}
                      onLostPointerCapture={/** 结束拖动并清理状态。 */ () => {
                        resize.current = null
                        setResizingColumn(null)
                      }}
                      onDoubleClick={/** 恢复默认列宽。 */ () => {
                        if (hasCustomWidths) resizeColumn(id, getInitialWidths()[id])
                      }}
                      onKeyDown={/** 允许通过键盘调整和恢复列宽。 */ (event) => {
                        const change = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
                        if (!change && event.key !== 'Home') return
                        event.preventDefault()
                        const defaultWidth = getInitialWidths()[id]
                        resizeColumn(id, event.key === 'Home' ? defaultWidth : (widths[id] ?? defaultWidth) + change)
                      }}
                    />
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {visible.map(/** 显示当前页数据和选中状态。 */ (row) => (
            <tr key={row.id} className={cn('transition-colors hover:bg-soft/50', row.id === selectedId && 'bg-accent')}>
              {row.getVisibleCells().map(/** 由列定义渲染单元格。 */ (cell) => (
                <td key={cell.id} className={cn('td', hasCustomWidths && 'overflow-hidden [overflow-wrap:anywhere]')}>{cols[cell.column.getIndex()].render(row.original)}</td>
              ))}
            </tr>
          ))}
          {!visible.length && <tr><td colSpan={cols.length} className="px-5 py-16 text-center text-muted-foreground"><span role="status">{pending ? 'Loading' : empty}</span></td></tr>}
        </tbody>
      </Table>
      <Pagination total={rows.length} pageSize={pageSize} size={size} pageIndex={pageIndex}
        onPage={/** 翻页时恢复到表格顶部。 */ (page) => { table.setPageIndex(page); tableContainer.current?.querySelector('table')?.parentElement?.scrollTo(0, 0) }}
        onSize={(value) => table.setPageSize(value)} />
    </div>
  )
}

/** 显示当前范围并提供pagination controls。 */
export function Pagination({ total, pageSize, size, pageIndex, onPage, onSize }: {
  total: number
  pageSize: number
  size: number
  pageIndex: number
  onPage: (page: number) => void
  onSize: (size: number) => void
}) {
  const pageCount = Math.max(1, Math.ceil(total / size))
  return (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-sm text-muted-foreground sm:px-6">
          <span>{total ? pageIndex * size + 1 : 0}–{Math.min((pageIndex + 1) * size, total)} / {total} total</span>
          <div className="flex items-center gap-2">
            <NativeSelect aria-label="Rows per page" className="h-8" value={size} onChange={(event) => onSize(Number(event.target.value))}>
              {[...new Set([10, 20, 30, 50, pageSize])].sort((a, b) => a - b).map((value) => <option key={value} value={value}>{value} rows</option>)}
            </NativeSelect>
            <Button variant="outline" className="size-8 p-0" aria-label="Previous page" disabled={pageIndex === 0} onClick={() => onPage(pageIndex - 1)}><ChevronLeft size={15} /></Button>
            <span className="tabular-nums">{pageIndex + 1} / {pageCount}</span>
            <Button variant="outline" className="size-8 p-0" aria-label="Next page" disabled={pageIndex + 1 >= pageCount} onClick={() => onPage(pageIndex + 1)}><ChevronRight size={15} /></Button>
          </div>
        </div>
  )
}
