import { useEffect, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Film } from 'lucide-react'
import { messageOf } from '../api'
import { Button } from '../ui/button'
import { Modal } from '../ui/dialog'
import { Select } from '../ui/forms'
import { IconButton } from '../ui/icon-button'
import { EmptyState } from '../ui/empty-state'

export const cell = 'td'

/** 管理表格页码和每页数量。 */
export function useTablePage() {
  const [page, setPage] = useState(1)
  const [pageSize, setSize] = useState(20)
  /** 更新每页显示数量。 */
  function setPageSize(size: number) {
    setSize(size)
    setPage(1)
  }
  return { page, pageSize, setPage, setPageSize }
}

/** 提取当前页应显示的记录。 */
export function tablePageItems<T>(items: T[] | undefined, page: number, pageSize: number) {
  return items?.slice((page - 1) * pageSize, page * pageSize)
}

/** 展示请求失败信息和重试操作。 */
export function ErrorNotice({ error }: { error: string }) {
  return error ? <p role="alert" className="my-3 shrink-0 rounded-lg border border-danger-line bg-danger-surface px-4 py-2 text-sm text-danger">{error}</p> : null
}

/** 为录像视图提供统一的表格布局。 */
export function RecordingTable({ label, headings, children, empty, emptyDescription, total, pagination }: {
  label: string; headings: string[]; children: ReactNode; empty?: string; emptyDescription?: string; total?: number;
  pagination: ReturnType<typeof useTablePage>;
}) {
  const { page, pageSize, setPage, setPageSize } = pagination
  const pages = Math.max(1, Math.ceil((total ?? 0) / pageSize))
  useEffect(/** 总数变化时将页码限制在有效范围。 */ () => {
    if (total !== undefined && page > pages) setPage(pages)
  }, [page, pages, setPage, total])
  return (
    <div className="rounded-2xl border bg-card shadow-sm">
      <div key={page + ':' + pageSize} role="region" tabIndex={0} aria-label={label}
        className="w-full overflow-auto overscroll-contain rounded-t-2xl outline-ring">
        <table className="w-full min-w-max border-separate border-spacing-0 text-left text-sm">
          <thead className="bg-soft/60"><tr>{headings.map(text =>
            <th key={text} scope="col" className="th">{text}</th>)}</tr></thead>
          <tbody className="[&>tr:hover]:bg-soft/50">{children}</tbody>
        </table>
        {empty && <EmptyState icon={Film} title={empty} description={emptyDescription} />}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-sm text-muted sm:px-6">
        <span>{total ? (Math.min(page, pages) - 1) * pageSize + 1 : 0}–{Math.min(page * pageSize, total ?? 0)} / {total ?? 0} total</span>
        <div className="flex items-center gap-2">
          <Select label="Rows per page" value={String(pageSize)} onValueChange={size => setPageSize(Number(size))}
            options={[10, 20, 50, 100].map(size => ({ value: String(size), label: size + ' rows per page' }))} />
          <IconButton label="Previous page" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></IconButton>
          <span className="min-w-9 text-center font-mono text-xs tabular-nums" aria-label={'Page ' + Math.min(page, pages) + ' of ' + pages}>
            {Math.min(page, pages)} / {pages}
          </span>
          <IconButton label="Next page" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}><ChevronRight /></IconButton>
        </div>
      </div>
    </div>
  )
}

/** 确认操作后执行对应的回调。 */
export function Confirm({ title, name, action, onClose, onConfirm }: {
  title: string; name: string; action: string; onClose: () => void; onConfirm: () => Promise<void>
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  return <Modal title={title} onClose={onClose}>
    <div className="p-6">
      <p className="break-all text-sm">{name}</p>
      <ErrorNotice error={error} />
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button variant="destructive" disabled={pending} onClick={/** 防止重复确认并显示操作失败原因。 */ async () => {
          setPending(true)
          try { await onConfirm(); onClose() } catch (cause) { setError(messageOf(cause)) } finally { setPending(false) }
        }}>{action}</Button>
      </div>
    </div>
  </Modal>
}

const dateTime = new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
/** 格式化录像时间。 */
export const timeLabel = (date: string) => dateTime.format(new Date(date))
