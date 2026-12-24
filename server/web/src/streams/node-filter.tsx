import { useId, useState } from 'react'
import { Checkbox, Popover } from 'radix-ui'
import { Check, ChevronDown } from 'lucide-react'
import { cn } from '../ui/cn'

/** Filter Streams by one or more Edges。 */
export function NodeFilter({ nodes, selectedIds, onChange }: {
  nodes: { id: string; name: string }[]
  selectedIds?: string[]
  onChange: (nodeIds?: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const selected = selectedIds ?? nodes.map(node => node.id)
  const allSelected = selected.length === nodes.length
  const label = allSelected ? 'All Edges'
    : selected.length === 0 ? 'No Edge selected'
      : `Selected ${selected.length} Edges`

  /** Update the selected Edges。 */
  const setNodeSelected = (nodeId: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) next.add(nodeId)
    else next.delete(nodeId)
    const nodeIds = nodes.filter(node => next.has(node.id)).map(node => node.id)
    onChange(nodeIds.length === nodes.length ? undefined : nodeIds)
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger className="field-control inline-flex h-9 cursor-pointer items-center justify-between gap-3 px-3 text-sm outline-ring">
        <span>{label}</span><ChevronDown aria-hidden className="size-3.5 text-muted" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={5}
          className="z-[80] max-h-80 min-w-56 overflow-auto rounded-md border border-line bg-surface p-1 text-sm shadow-md">
          <FilterOption label="All Edges" checked={allSelected} onCheckedChange={checked => onChange(checked ? undefined : [])} />
          {nodes.map(/** 展示单个Edge的选中状态。 */ node => (
            <FilterOption key={node.id} label={node.name} checked={selected.includes(node.id)}
              onCheckedChange={checked => setNodeSelected(node.id, checked)} />
          ))}
          {!nodes.length && <p className="px-2.5 py-2 text-muted">No Edges available</p>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

/** 渲染可勾选的筛选项。 */
function FilterOption({ label, checked, onCheckedChange }: {
  label: string
  checked: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center gap-2 rounded px-2.5 py-2 hover:bg-subtle">
      <Checkbox.Root id={id} checked={checked} onCheckedChange={value => onCheckedChange(value === true)}
        className={cn('grid size-4 shrink-0 place-items-center rounded border border-line text-primary-ink outline-ring',
          checked && 'border-primary bg-primary')}>
        <Checkbox.Indicator><Check aria-hidden className="size-3.5" /></Checkbox.Indicator>
      </Checkbox.Root>
      <span className="truncate">{label}</span>
    </label>
  )
}
