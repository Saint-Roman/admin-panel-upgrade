import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  Search,
  Package,
  MoreHorizontal,
  History,
  PencilLine,
  SlidersHorizontal,
  X,
  Download,
  Inbox,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'

type StockStatus = 'in_stock' | 'low_stock' | 'out_of_stock'
type StockFilter = StockStatus | 'reorder_now' | ''

interface Product {
  id: string
  name: string
  image_url: string | null
  category: { id: string; name: string } | null
}

interface Variant {
  id: string
  sku: string | null
  barcode: string | null
  size: string | null
  cup_size: string | null
  color: string | null
  price: number
  stock_quantity: number
  reserved_quantity: number
  inbound_quantity: number
  damaged_quantity: number
  quarantined_quantity: number
  safety_stock: number
  lead_time_days: number
  low_stock_threshold: number | null
  available: number
  status: StockStatus
  avg_daily_demand: number
  units_sold_30d?: number
  reorder_point: number
  calculated_reorder_qty?: number
  suggested_reorder_qty: number
  reorder_override_qty?: number | null
  reorder_override_reason?: string | null
  reorder_override_at?: string | null
  reorder_override_by?: string | null
  days_of_cover: number | null
  product: Product | null
}

const DEFAULT_LOW_STOCK_THRESHOLD = 10

interface InventoryResponse {
  variants: Variant[]
  counts: Record<string, number>
}

interface Category {
  id: string
  name: string
}

interface Adjustment {
  id: string
  change_quantity: number
  type?: 'in' | 'out' | 'adjustment'
  reason: string
  bucket?: string
  balance_after?: number | null
  running_balance?: number
  note: string | null
  actor_email: string | null
  created_at: string
}

interface HistorySummary {
  on_hand: number
  ledger_sum: number
  matches: boolean
  discrepancy: number
}

const STATUS_TABS: { value: StockFilter; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'in_stock', label: 'In Stock' },
  { value: 'low_stock', label: 'Low Stock' },
  { value: 'out_of_stock', label: 'Out of Stock' },
  { value: 'reorder_now', label: 'Reorder Now' },
]

const STATUS_META: Record<StockStatus, { label: string; className: string }> = {
  in_stock: { label: 'In Stock', className: 'border-transparent bg-green-500/10 text-green-600 dark:text-green-400' },
  low_stock: { label: 'Low Stock', className: 'border-transparent bg-amber-500/10 text-amber-600 dark:text-amber-400' },
  out_of_stock: { label: 'Out of Stock', className: 'border-transparent bg-red-500/10 text-red-600 dark:text-red-400' },
}

const REASONS = [
  { value: 'purchase_order', label: 'Purchase order (incoming stock)' },
  { value: 'manual_adjustment', label: 'Manual adjustment' },
  { value: 'cycle_count', label: 'Cycle count correction' },
  { value: 'return', label: 'Customer return' },
  { value: 'damage', label: 'Damage / write-off' },
]

function reasonLabel(value: string) {
  return REASONS.find((r) => r.value === value)?.label ?? value.replace(/_/g, ' ')
}

function formatVariantLabel(v: Pick<Variant, 'size' | 'cup_size' | 'color'> | null | undefined) {
  if (!v) return '—'
  const sizePart = v.cup_size ? `${v.size ?? ''}${v.cup_size}` : v.size
  return [sizePart, v.color].filter(Boolean).join(' / ') || '—'
}

function formatRelativeTime(iso: string) {
  const diffMs = Date.now() - new Date(iso).getTime()
  const minutes = Math.round(diffMs / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-IN', { month: 'short', day: 'numeric', year: 'numeric' })
}

function buildQuery(params: Record<string, string | undefined>) {
  const usp = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value) usp.set(key, value)
  }
  const qs = usp.toString()
  return qs ? `?${qs}` : ''
}

function csvEscape(value: string) {
  if (/[",\n]/.test(value)) return '"' + value.replace(/"/g, '""') + '"'
  return value
}

function downloadCsv(csv: string, filename: string) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

function variantsToCsv(variants: Variant[]) {
  const header = [
    'Product',
    'Size',
    'Cup Size',
    'Color',
    'SKU',
    'On hand',
    'Reserved',
    'Available (ATS)',
    'Inbound',
    'Damaged',
    'Quarantined',
    'Safety Stock',
    'Reorder Point',
    'Suggested Reorder Qty',
    'Status',
  ]
  const rows = variants.map((v) => [
    v.product?.name ?? '',
    v.size ?? '',
    v.cup_size ?? '',
    v.color ?? '',
    v.sku ?? '',
    String(v.stock_quantity),
    String(v.reserved_quantity),
    String(v.available),
    String(v.inbound_quantity ?? 0),
    String(v.damaged_quantity ?? 0),
    String(v.quarantined_quantity ?? 0),
    String(v.safety_stock ?? 0),
    String(v.reorder_point ?? 0),
    String(v.suggested_reorder_qty ?? 0),
    STATUS_META[v.status].label,
  ])
  return [header, ...rows].map((r) => r.map((cell) => csvEscape(String(cell))).join(',')).join('\n')
}

function reorderToCsv(variants: Variant[]) {
  const header = [
    'Product',
    'Variant',
    'SKU',
    'Available (ATS)',
    'Inbound',
    'Units Sold (30d)',
    'Avg Daily Demand',
    'Lead Time (days)',
    'Safety Stock',
    'Reorder Point',
    'Calculated Reorder Qty',
    'Override Qty',
    'Override Reason',
    'Effective Reorder Qty',
  ]
  const rows = variants.map((v) => [
    v.product?.name ?? '',
    formatVariantLabel(v),
    v.sku ?? '',
    String(v.available),
    String(v.inbound_quantity ?? 0),
    String(v.units_sold_30d ?? 0),
    String(v.avg_daily_demand ?? 0),
    String(v.lead_time_days ?? 7),
    String(v.safety_stock ?? 0),
    String(v.reorder_point ?? 0),
    String(v.calculated_reorder_qty ?? v.suggested_reorder_qty ?? 0),
    v.reorder_override_qty != null ? String(v.reorder_override_qty) : '',
    v.reorder_override_reason ?? '',
    String(v.suggested_reorder_qty ?? 0),
  ])
  return [header, ...rows].map((r) => r.map((cell) => csvEscape(String(cell))).join(',')).join('\n')
}

function StatCard({ label, value, accent }: { label: string; value: number; accent?: string }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent className={cn('text-xl font-semibold', accent)}>{value}</CardContent>
    </Card>
  )
}

function HealthFilterCard({
  label,
  value,
  description,
  active,
  accent,
  onClick,
}: {
  label: string
  value: number
  description: string
  active: boolean
  accent?: string
  onClick: () => void
}) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active} className="text-left focus:outline-none">
      <Card
        className={cn(
          'h-full cursor-pointer transition-all hover:ring-foreground/25',
          active && 'ring-2 ring-primary'
        )}
      >
        <CardHeader>
          <CardTitle className="flex items-center justify-between text-sm font-medium text-muted-foreground">
            <span>{label}</span>
            {active && <Badge variant="secondary">Filtered</Badge>}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-1">
          <span className={cn('text-2xl font-semibold', accent)}>{value}</span>
          <span className="text-xs text-muted-foreground">{description}</span>
        </CardContent>
      </Card>
    </button>
  )
}

function ProductThumb({ product }: { product: Product | null }) {
  if (product?.image_url) {
    return <img src={product.image_url} alt="" className="size-9 shrink-0 rounded-md border object-cover" />
  }
  return (
    <div className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-muted">
      <Package className="size-4 text-muted-foreground" />
    </div>
  )
}

function SkeletonRows({ columns }: { columns: number }) {
  return (
    <>
      {Array.from({ length: 6 }).map((_, i) => (
        <TableRow key={i}>
          {Array.from({ length: columns }).map((_, j) => (
            <TableCell key={j}>
              <div className="h-4 w-full max-w-24 animate-pulse rounded bg-muted" />
            </TableCell>
          ))}
        </TableRow>
      ))}
    </>
  )
}

function EmptyState({ label, columns }: { label: string; columns: number }) {
  return (
    <TableRow>
      <TableCell colSpan={columns} className="py-12 text-center">
        <div className="flex flex-col items-center gap-2 text-muted-foreground">
          <Inbox className="size-8" />
          <p className="text-sm">{label}</p>
        </div>
      </TableCell>
    </TableRow>
  )
}

export function InventoryPage() {
  const [activeStatus, setActiveStatus] = useState<StockFilter>('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput), 300)
    return () => clearTimeout(t)
  }, [searchInput])

  const queryPath = useMemo(
    () =>
      '/inventory' +
      buildQuery({
        stock_status: activeStatus || undefined,
        category: categoryFilter !== 'all' ? categoryFilter : undefined,
        search: debouncedSearch || undefined,
      }),
    [activeStatus, categoryFilter, debouncedSearch]
  )

  const { data, loading, error, refetch } = useApiResource<InventoryResponse>(queryPath)
  const { data: categoriesData } = useApiResource<{ categories: Category[] }>('/categories')

  // Quick stock edit state (inline per row)
  const [quickEditId, setQuickEditId] = useState<string | null>(null)
  const [quickNewStock, setQuickNewStock] = useState('')
  const [quickReason, setQuickReason] = useState('manual_adjustment')
  const [quickNote, setQuickNote] = useState('')
  const [quickSaving, setQuickSaving] = useState(false)

  // Adjust dialog
  const [target, setTarget] = useState<Variant | null>(null)
  const [changeQuantity, setChangeQuantity] = useState('')
  const [reason, setReason] = useState('manual_adjustment')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)

  // Planning / Threshold dialog
  const [planningTarget, setPlanningTarget] = useState<Variant | null>(null)
  const [thresholdValue, setThresholdValue] = useState('')
  const [safetyStockValue, setSafetyStockValue] = useState('0')
  const [leadTimeValue, setLeadTimeValue] = useState('7')
  const [savingPlanning, setSavingPlanning] = useState(false)

  // History drawer
  const [historyVariant, setHistoryVariant] = useState<Variant | null>(null)
  const [history, setHistory] = useState<Adjustment[] | null>(null)
  const [historySummary, setHistorySummary] = useState<HistorySummary | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)

  // Reorder suggestions panel & overrides
  const [activePanel, setActivePanel] = useState<'inventory' | 'reorder' | 'back_in_stock' | 'dead_stock'>('inventory')
  const [reorderOnly, setReorderOnly] = useState(true)
  const [overrideDrafts, setOverrideDrafts] = useState<Record<string, { qty: string; reason: string }>>({})
  const [savingOverrideId, setSavingOverrideId] = useState<string | null>(null)

  // Back-in-stock alerts & dead stock / size-run reports
  const [bisData, setBisData] = useState<{
    demand_by_variant: {
      variant_id: string
      product_name: string
      sku: string
      size: string
      color: string
      on_hand: number
      pending_count: number
    }[]
    demand_by_size: { size: string; count: number }[]
  } | null>(null)
  const [bisLoading, setBisLoading] = useState(false)

  const [reportData, setReportData] = useState<{
    dead_stock: {
      variant_id: string
      product_name: string
      sku: string
      size: string
      color: string
      on_hand: number
      available: number
    }[]
    size_runs: {
      product_id: string
      product_name: string
      fastest_selling_out: { size: string; sku: string; available: number; sold_60d: number } | null
      sizes: { variant_id: string; size: string; available: number; sold_60d: number; sell_through_days: number | null }[]
    }[]
  } | null>(null)
  const [reportLoading, setReportLoading] = useState(false)

  useEffect(() => {
    if (activePanel === 'back_in_stock' && !bisData && !bisLoading) {
      setBisLoading(true)
      apiFetch('/inventory/back-in-stock')
        .then(setBisData)
        .catch((err) => toast.error(err instanceof Error ? err.message : 'Failed to load back-in-stock alerts'))
        .finally(() => setBisLoading(false))
    }
    if (activePanel === 'dead_stock' && !reportData && !reportLoading) {
      setReportLoading(true)
      apiFetch('/inventory/dead-stock-size-run')
        .then(setReportData)
        .catch((err) => toast.error(err instanceof Error ? err.message : 'Failed to load dead stock report'))
        .finally(() => setReportLoading(false))
    }
  }, [activePanel])

  useEffect(() => {
    if (!historyVariant) {
      setHistory(null)
      setHistorySummary(null)
      return
    }
    setHistoryLoading(true)
    apiFetch(`/inventory/${historyVariant.id}/history`)
      .then((res: { adjustments: Adjustment[]; summary?: HistorySummary }) => {
        setHistory(res.adjustments)
        setHistorySummary(res.summary ?? null)
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : 'Failed to load history'))
      .finally(() => setHistoryLoading(false))
  }, [historyVariant])

  function resetFilters() {
    setActiveStatus('')
    setCategoryFilter('all')
    setSearchInput('')
  }

  function openAdjust(variant: Variant) {
    setTarget(variant)
    setChangeQuantity('')
    setReason('manual_adjustment')
    setNote('')
  }

  function openQuickEdit(variant: Variant) {
    setQuickEditId(variant.id)
    setQuickNewStock(String(variant.stock_quantity))
    setQuickReason('manual_adjustment')
    setQuickNote('')
  }

  function closeQuickEdit() {
    setQuickEditId(null)
    setQuickNewStock('')
    setQuickReason('manual_adjustment')
    setQuickNote('')
  }

  async function handleQuickSave(variant: Variant) {
    const trimmed = quickNewStock.trim()
    const nextVal = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(nextVal) || !Number.isInteger(nextVal) || nextVal < 0) {
      toast.error('Enter a valid non-negative whole number for stock')
      return
    }
    const delta = nextVal - variant.stock_quantity
    if (delta === 0) {
      toast.error('Enter a stock value different from the current stock')
      return
    }
    if (!quickReason) {
      toast.error('Please select a reason category for this stock change')
      return
    }
    if (!quickNote.trim()) {
      toast.error('Please enter a reason for this stock change')
      return
    }

    setQuickSaving(true)
    try {
      await apiFetch('/inventory/adjust', {
        method: 'POST',
        body: JSON.stringify({
          variant_id: variant.id,
          change_quantity: delta,
          reason: quickReason,
          note: quickNote.trim(),
        }),
      })
      toast.success(`Stock updated (${variant.stock_quantity} → ${nextVal})`)
      closeQuickEdit()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update stock')
    } finally {
      setQuickSaving(false)
    }
  }

  async function handleAdjust(e: FormEvent) {
    e.preventDefault()
    if (!target) return
    const delta = Number(changeQuantity)
    if (!delta) {
      toast.error('Enter a non-zero quantity (positive to add stock, negative to remove)')
      return
    }

    setSaving(true)
    try {
      await apiFetch('/inventory/adjust', {
        method: 'POST',
        body: JSON.stringify({ variant_id: target.id, change_quantity: delta, reason, note: note || null }),
      })
      toast.success('Stock updated atomically in ledger')
      setTarget(null)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update stock')
    } finally {
      setSaving(false)
    }
  }

  function openPlanning(variant: Variant) {
    setPlanningTarget(variant)
    setThresholdValue(variant.low_stock_threshold != null ? String(variant.low_stock_threshold) : '')
    setSafetyStockValue(String(variant.safety_stock ?? 0))
    setLeadTimeValue(String(variant.lead_time_days ?? 7))
  }

  async function handleSavePlanning(e: FormEvent) {
    e.preventDefault()
    if (!planningTarget) return
    setSavingPlanning(true)
    try {
      await apiFetch(`/inventory/${planningTarget.id}/planning`, {
        method: 'PUT',
        body: JSON.stringify({
          low_stock_threshold: thresholdValue === '' ? null : Number(thresholdValue),
          safety_stock: Number(safetyStockValue) || 0,
          lead_time_days: Math.max(1, Number(leadTimeValue) || 7),
        }),
      })
      toast.success('Replenishment & alert settings saved')
      setPlanningTarget(null)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save settings')
    } finally {
      setSavingPlanning(false)
    }
  }

  function handleExportCsv() {
    if (!data) return
    downloadCsv(variantsToCsv(data.variants), `inventory-${Date.now()}.csv`)
    toast.success(`Exported ${data.variants.length} row${data.variants.length === 1 ? '' : 's'}`)
  }

  const reorderRows = useMemo(() => {
    const all = data?.variants ?? []
    if (!reorderOnly) return all
    return all.filter(
      (v) => v.suggested_reorder_qty > 0 || (v.calculated_reorder_qty ?? 0) > 0 || v.reorder_override_qty != null
    )
  }, [data?.variants, reorderOnly])

  function handleExportReorderCsv() {
    if (!data) return
    downloadCsv(reorderToCsv(reorderRows), `reorder-suggestions-${Date.now()}.csv`)
    toast.success(`Exported ${reorderRows.length} reorder row${reorderRows.length === 1 ? '' : 's'}`)
  }

  async function handleSaveReorderOverride(variant: Variant, clear = false) {
    const draft = overrideDrafts[variant.id] ?? {
      qty: variant.reorder_override_qty != null ? String(variant.reorder_override_qty) : '',
      reason: variant.reorder_override_reason ?? '',
    }
    const reasonText = draft.reason.trim()
    if (!reasonText) {
      toast.error('A reason is required to override or clear reorder quantity')
      return
    }
    if (!clear) {
      const n = Number(draft.qty)
      if (draft.qty.trim() === '' || !Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
        toast.error('Enter a valid non-negative integer for reorder override')
        return
      }
    }

    setSavingOverrideId(variant.id)
    try {
      await apiFetch(`/inventory/${variant.id}/reorder-override`, {
        method: 'PUT',
        body: JSON.stringify({
          override_qty: clear ? null : Number(draft.qty),
          reason: reasonText,
        }),
      })
      toast.success(clear ? 'Reorder override cleared' : 'Reorder override saved')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save reorder override')
    } finally {
      setSavingOverrideId(null)
    }
  }

  const columnCount = 11
  const counts = data?.counts
  const unitsOnHand = data?.variants.reduce((sum, v) => sum + v.stock_quantity, 0) ?? 0
  const unitsAvailable = data?.variants.reduce((sum, v) => sum + v.available, 0) ?? 0
  const unitsInbound = data?.variants.reduce((sum, v) => sum + (v.inbound_quantity || 0), 0) ?? 0

  return (
    <div className="flex flex-col gap-4 pb-24">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Inventory</h1>
          <p className="text-sm text-muted-foreground">
            Multi-bucket variant stock ledger (On Hand, Reserved, ATS, Inbound, Damaged, Quarantined) &amp; replenishment.
          </p>
        </div>
        <Button variant="outline" onClick={handleExportCsv} disabled={!data}>
          <Download />
          Export CSV
        </Button>
      </div>

      {/* Stock health filter cards (ATS = on hand - reserved - damaged - quarantined) */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <HealthFilterCard
          label="Out of stock"
          value={counts?.out_of_stock ?? 0}
          description="Available stock ≤ 0 · click to filter"
          active={activeStatus === 'out_of_stock'}
          accent="text-red-600 dark:text-red-400"
          onClick={() => setActiveStatus((prev) => (prev === 'out_of_stock' ? '' : 'out_of_stock'))}
        />
        <HealthFilterCard
          label="Low stock"
          value={counts?.low_stock ?? 0}
          description="Available stock at or below alert threshold"
          active={activeStatus === 'low_stock'}
          accent="text-amber-600 dark:text-amber-400"
          onClick={() => setActiveStatus((prev) => (prev === 'low_stock' ? '' : 'low_stock'))}
        />
        <HealthFilterCard
          label="Reorder now"
          value={counts?.reorder_now ?? 0}
          description="Available + inbound below reorder point"
          active={activeStatus === 'reorder_now'}
          onClick={() => setActiveStatus((prev) => (prev === 'reorder_now' ? '' : 'reorder_now'))}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
        <StatCard label="Total SKUs" value={counts?.all ?? 0} />
        <StatCard label="On Hand" value={unitsOnHand} />
        <StatCard label="Available (ATS)" value={unitsAvailable} accent="text-emerald-600 dark:text-emerald-400" />
        <StatCard label="Inbound (PO)" value={unitsInbound} />
        <StatCard label="Low Stock" value={counts?.low_stock ?? 0} accent="text-amber-600 dark:text-amber-400" />
        <StatCard label="Out of Stock" value={counts?.out_of_stock ?? 0} accent="text-red-600 dark:text-red-400" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant={activePanel === 'inventory' ? 'default' : 'outline'}
            size="sm"
            onClick={() => setActivePanel('inventory')}
          >
            Inventory Table
          </Button>
          <Button
            type="button"
            variant={activePanel === 'reorder' ? 'default' : 'outline'}
            size="sm"
            onClick={() => setActivePanel('reorder')}
          >
            Reorder Suggestions ({counts?.reorder_now ?? 0})
          </Button>
          <Button
            type="button"
            variant={activePanel === 'back_in_stock' ? 'default' : 'outline'}
            size="sm"
            onClick={() => setActivePanel('back_in_stock')}
          >
            Back-in-Stock Alerts
          </Button>
          <Button
            type="button"
            variant={activePanel === 'dead_stock' ? 'default' : 'outline'}
            size="sm"
            onClick={() => setActivePanel('dead_stock')}
          >
            Dead Stock &amp; Size-Run
          </Button>
        </div>
        {activePanel === 'reorder' && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReorderOnly((v) => !v)}
            >
              {reorderOnly ? 'Show all variants' : 'Show reorder needed only'}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={handleExportReorderCsv} disabled={!data}>
              <Download className="mr-1 size-3.5" />
              Export Reorder CSV
            </Button>
          </div>
        )}
      </div>

      {activePanel === 'back_in_stock' ? (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Demand by Size</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              {bisLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
              {!bisLoading && (!bisData || bisData.demand_by_size.length === 0) && (
                <p className="text-xs text-muted-foreground">No pending back-in-stock requests yet.</p>
              )}
              {bisData?.demand_by_size.map((s) => (
                <Badge key={s.size} variant="secondary">
                  Size {s.size}: {s.count} waiting
                </Badge>
              ))}
            </CardContent>
          </Card>

          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow className="[&>th]:h-8 [&>th]:py-1">
                  <TableHead>Product</TableHead>
                  <TableHead>SKU</TableHead>
                  <TableHead>Size / Color</TableHead>
                  <TableHead>On Hand</TableHead>
                  <TableHead>Pending Subscribers</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {bisLoading && <SkeletonRows columns={5} />}
                {!bisLoading && (!bisData || bisData.demand_by_variant.length === 0) && (
                  <EmptyState columns={5} label="No back-in-stock subscriptions yet." />
                )}
                {bisData?.demand_by_variant.map((row) => (
                  <TableRow key={row.variant_id}>
                    <TableCell className="font-medium">{row.product_name}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{row.sku}</TableCell>
                    <TableCell className="text-xs">
                      {row.size} / {row.color}
                    </TableCell>
                    <TableCell>{row.on_hand}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{row.pending_count} waiting</Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : activePanel === 'dead_stock' ? (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Dead Stock (0 sales in last 60 days, On Hand &gt; 0)</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow className="[&>th]:h-8 [&>th]:py-1">
                    <TableHead>Product</TableHead>
                    <TableHead>SKU</TableHead>
                    <TableHead>Size / Color</TableHead>
                    <TableHead>On Hand</TableHead>
                    <TableHead>Available (ATS)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {reportLoading && <SkeletonRows columns={5} />}
                  {!reportLoading && (!reportData || reportData.dead_stock.length === 0) && (
                    <EmptyState columns={5} label="No dead stock variants found." />
                  )}
                  {reportData?.dead_stock.map((d) => (
                    <TableRow key={d.variant_id}>
                      <TableCell className="font-medium">{d.product_name}</TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">{d.sku}</TableCell>
                      <TableCell className="text-xs">
                        {d.size} / {d.color}
                      </TableCell>
                      <TableCell>{d.on_hand}</TableCell>
                      <TableCell>{d.available}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Size-Run Sell-Through (Fastest Selling-Out Sizes)</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              {reportLoading && <p className="text-xs text-muted-foreground">Loading…</p>}
              {!reportLoading && (!reportData || reportData.size_runs.length === 0) && (
                <p className="text-xs text-muted-foreground">Not enough order data for size-run trends yet.</p>
              )}
              {reportData?.size_runs.map((sr) => (
                <div key={sr.product_id} className="flex flex-col gap-2 rounded-lg border p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">{sr.product_name}</span>
                    {sr.fastest_selling_out && (
                      <Badge variant="outline" className="border-amber-500/40 text-amber-600 dark:text-amber-400">
                        Fastest out: Size {sr.fastest_selling_out.size} ({sr.fastest_selling_out.available} left ·{' '}
                        {sr.fastest_selling_out.sold_60d} sold/60d)
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {sr.sizes.map((s) => (
                      <Badge key={s.variant_id} variant="secondary" className="text-xs font-normal">
                        {s.size}: {s.available} ATS · {s.sold_60d} sold
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>
      ) : activePanel === 'reorder' ? (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow className="[&>th]:h-8 [&>th]:py-1">
                <TableHead>Product / Variant</TableHead>
                <TableHead>SKU</TableHead>
                <TableHead>ATS / Inbound</TableHead>
                <TableHead>Avg Daily Demand (30d)</TableHead>
                <TableHead>Lead Time</TableHead>
                <TableHead>Safety Stock</TableHead>
                <TableHead>Suggested Qty</TableHead>
                <TableHead>Override &amp; Reason (Required)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && <SkeletonRows columns={8} />}
              {!loading && reorderRows.length === 0 && (
                <EmptyState columns={8} label="No variants require reordering right now." />
              )}
              {!loading &&
                reorderRows.map((variant) => {
                  const draft = overrideDrafts[variant.id] ?? {
                    qty: variant.reorder_override_qty != null ? String(variant.reorder_override_qty) : '',
                    reason: variant.reorder_override_reason ?? '',
                  }
                  const isOverridden = variant.reorder_override_qty != null
                  return (
                    <TableRow key={variant.id} className="[&>td]:py-2">
                      <TableCell>
                        <div className="flex flex-col">
                          <span className="font-medium">{variant.product?.name ?? '—'}</span>
                          <span className="text-xs text-muted-foreground">{formatVariantLabel(variant)}</span>
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {variant.sku ?? '—'}
                      </TableCell>
                      <TableCell className="text-xs">
                        {variant.available} ATS · {variant.inbound_quantity ?? 0} inb
                      </TableCell>
                      <TableCell className="text-xs">
                        <span className="font-medium">{variant.avg_daily_demand}/day</span>
                        <span className="block text-[11px] text-muted-foreground">
                          {variant.units_sold_30d ?? 0} sold / 30d
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">{variant.lead_time_days ?? 7}d</TableCell>
                      <TableCell className="text-xs">{variant.safety_stock ?? 0}</TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-0.5">
                          <Badge
                            variant="outline"
                            className={
                              variant.suggested_reorder_qty > 0
                                ? 'w-fit border-amber-500/40 text-amber-600 dark:text-amber-400'
                                : 'w-fit'
                            }
                          >
                            {variant.suggested_reorder_qty} units
                          </Badge>
                          <span className="text-[11px] text-muted-foreground">
                            Calc: {variant.calculated_reorder_qty ?? variant.suggested_reorder_qty}
                            {isOverridden ? ' · Overridden' : ''}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Input
                            type="number"
                            min={0}
                            placeholder="Qty"
                            value={draft.qty}
                            onChange={(e) =>
                              setOverrideDrafts((prev) => ({
                                ...prev,
                                [variant.id]: { ...draft, qty: e.target.value },
                              }))
                            }
                            className="h-7 w-20 text-xs"
                          />
                          <Input
                            placeholder="Reason (required) *"
                            value={draft.reason}
                            onChange={(e) =>
                              setOverrideDrafts((prev) => ({
                                ...prev,
                                [variant.id]: { ...draft, reason: e.target.value },
                              }))
                            }
                            className="h-7 w-40 text-xs"
                          />
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            disabled={savingOverrideId === variant.id}
                            onClick={() => handleSaveReorderOverride(variant, false)}
                          >
                            {savingOverrideId === variant.id ? 'Saving…' : 'Save'}
                          </Button>
                          {isOverridden && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-xs"
                              disabled={savingOverrideId === variant.id}
                              onClick={() => handleSaveReorderOverride(variant, true)}
                            >
                              Clear
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
            </TableBody>
          </Table>
        </div>
      ) : (
        <>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search product name, SKU, or barcode…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-8"
          />
        </div>

        <Select value={categoryFilter} onValueChange={(v) => setCategoryFilter(v ?? 'all')}>
          <SelectTrigger className="w-44">
            <SelectValue placeholder="Category" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All categories</SelectItem>
            {categoriesData?.categories.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {(activeStatus || categoryFilter !== 'all' || debouncedSearch) && (
          <Button variant="ghost" size="sm" onClick={resetFilters}>
            <X className="size-3.5" />
            Clear filters
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {STATUS_TABS.map((tab) => {
          const count = tab.value === '' ? counts?.all : counts?.[tab.value]
          const active = activeStatus === tab.value
          return (
            <button
              key={tab.label}
              type="button"
              onClick={() => setActiveStatus(tab.value)}
              className={cn(
                'flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
              )}
            >
              {tab.label}
              <span className={cn('rounded-full px-1.5 text-[10px]', active ? 'bg-primary-foreground/20' : 'bg-muted')}>
                {count ?? '–'}
              </span>
            </button>
          )
        })}
      </div>

      {error && (
        <p className="text-sm text-destructive">
          Couldn't load inventory — connect Supabase and run the latest inventory migrations to enable this.
        </p>
      )}

      <div className="rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow className="[&>th]:h-8 [&>th]:py-1">
              <TableHead>Product</TableHead>
              <TableHead>Variant (Size / Cup / Color)</TableHead>
              <TableHead>SKU</TableHead>
              <TableHead>On hand</TableHead>
              <TableHead>Reserved</TableHead>
              <TableHead>Available (ATS)</TableHead>
              <TableHead>Inbound</TableHead>
              <TableHead>Damaged / Quar.</TableHead>
              <TableHead>Safety</TableHead>
              <TableHead>Reorder Suggestion</TableHead>
              <TableHead className="w-8" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && <SkeletonRows columns={columnCount} />}

            {!loading && data && data.variants.length === 0 && (
              <EmptyState columns={columnCount} label="No variants match these filters." />
            )}

            {!loading &&
              data?.variants.map((variant) => (
                <TableRow
                  key={variant.id}
                  className={cn(
                    '[&>td]:py-2',
                    variant.status === 'out_of_stock' && 'bg-destructive/5 hover:bg-destructive/10'
                  )}
                >
                  <TableCell
                    className="cursor-pointer hover:underline"
                    title="Click to view stock movement ledger"
                    onClick={() => setHistoryVariant(variant)}
                  >
                    <div className="flex items-center gap-2">
                      <ProductThumb product={variant.product} />
                      <div className="flex flex-col">
                        <span className="font-medium">{variant.product?.name ?? '—'}</span>
                        <span className="text-xs text-muted-foreground">
                          {variant.product?.category?.name ?? '—'} · {formatCurrency(variant.price)}
                        </span>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell
                    className="cursor-pointer text-muted-foreground hover:text-foreground"
                    title="Click to view stock movement ledger"
                    onClick={() => setHistoryVariant(variant)}
                  >
                    {formatVariantLabel(variant)}
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{variant.sku ?? '—'}</TableCell>
                  <TableCell>
                    {quickEditId === variant.id ? (
                      <div className="flex min-w-52 flex-col gap-1.5 rounded-md border bg-muted/30 p-2">
                        <div className="flex items-center gap-1.5">
                          <Input
                            type="number"
                            min={0}
                            autoFocus
                            value={quickNewStock}
                            onChange={(e) => setQuickNewStock(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                handleQuickSave(variant)
                              } else if (e.key === 'Escape') {
                                closeQuickEdit()
                              }
                            }}
                            className="h-7 w-20 text-xs"
                            aria-label="New on-hand stock"
                          />
                          {quickNewStock !== '' && Number.isFinite(Number(quickNewStock)) && (
                            <span className="text-[11px] text-muted-foreground">
                              {(() => {
                                const nextStock = Number(quickNewStock)
                                const delta = nextStock - variant.stock_quantity
                                const nextAvail = Math.max(
                                  0,
                                  nextStock -
                                    variant.reserved_quantity -
                                    (variant.damaged_quantity ?? 0) -
                                    (variant.quarantined_quantity ?? 0)
                                )
                                return `${delta >= 0 ? `+${delta}` : delta} · ATS ${nextAvail}`
                              })()}
                            </span>
                          )}
                        </div>
                        <Select value={quickReason} onValueChange={(v) => setQuickReason(v ?? 'manual_adjustment')}>
                          <SelectTrigger className="h-7 w-full text-xs">
                            <SelectValue placeholder="Reason category">
                              {(val: string) => (val ? reasonLabel(val) : 'Reason category')}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            {REASONS.map((r) => (
                              <SelectItem key={r.value} value={r.value}>
                                {r.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Input
                          placeholder="Reason (required) *"
                          value={quickNote}
                          onChange={(e) => setQuickNote(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              handleQuickSave(variant)
                            } else if (e.key === 'Escape') {
                              closeQuickEdit()
                            }
                          }}
                          className="h-7 text-xs"
                          aria-label="Reason for stock change"
                        />
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            size="sm"
                            className="h-6 px-2 text-xs"
                            disabled={quickSaving}
                            onClick={() => handleQuickSave(variant)}
                          >
                            {quickSaving ? 'Saving…' : 'Save'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-xs"
                            disabled={quickSaving}
                            onClick={closeQuickEdit}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => openQuickEdit(variant)}
                        title="Click to quick-edit stock"
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium underline decoration-muted-foreground/40 decoration-dashed underline-offset-4 transition-colors hover:bg-muted"
                      >
                        {variant.stock_quantity}
                        <PencilLine className="size-3 text-muted-foreground" />
                      </button>
                    )}
                  </TableCell>
                  <TableCell>{variant.reserved_quantity}</TableCell>
                  <TableCell>
                    <div className="flex flex-col gap-0.5">
                      <Badge variant="outline" className={STATUS_META[variant.status].className}>
                        {variant.available} · {STATUS_META[variant.status].label}
                      </Badge>
                      <span className="text-[11px] text-muted-foreground">
                        Alert ≤ {variant.low_stock_threshold ?? DEFAULT_LOW_STOCK_THRESHOLD}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell>{variant.inbound_quantity ?? 0}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {variant.damaged_quantity ?? 0} / {variant.quarantined_quantity ?? 0}
                  </TableCell>
                  <TableCell>{variant.safety_stock ?? 0}</TableCell>
                  <TableCell>
                    <div className="flex flex-col text-xs">
                      {variant.suggested_reorder_qty > 0 ? (
                        <Badge variant="outline" className="w-fit border-amber-500/40 text-amber-600 dark:text-amber-400">
                          Order +{variant.suggested_reorder_qty}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">Healthy</span>
                      )}
                      <span className="text-[11px] text-muted-foreground">
                        ROP {variant.reorder_point} · {variant.days_of_cover !== null ? `${variant.days_of_cover}d cover` : 'No recent demand'}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" />}>
                        <MoreHorizontal />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onClick={() => openAdjust(variant)}>
                          <PencilLine />
                          Adjust stock
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => openPlanning(variant)}>
                          <SlidersHorizontal />
                          Alert &amp; reorder rules
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => setHistoryVariant(variant)}>
                          <History />
                          View ledger history
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
          </TableBody>
        </Table>
      </div>
        </>
      )}

      {/* Adjust stock dialog */}
      <Dialog open={target !== null} onOpenChange={(next) => !next && setTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Adjust stock — {target?.product?.name} ({formatVariantLabel(target)})
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleAdjust} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="qty">Quantity change</Label>
              <Input
                id="qty"
                type="number"
                placeholder="e.g. 10 to add, -5 to remove"
                value={changeQuantity}
                onChange={(e) => setChangeQuantity(e.target.value)}
                required
              />
              {target && changeQuantity && !Number.isNaN(Number(changeQuantity)) && Number(changeQuantity) !== 0 && (
                <p className="text-xs text-muted-foreground">
                  On hand: {target.stock_quantity} → {target.stock_quantity + Number(changeQuantity)} · Available:{' '}
                  {target.available} → {target.available + Number(changeQuantity)}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label>Reason</Label>
              <Select value={reason} onValueChange={(value) => setReason(value ?? 'manual_adjustment')}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {REASONS.map((r) => (
                    <SelectItem key={r.value} value={r.value}>
                      {r.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="note">Note (optional)</Label>
              <Textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Apply'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Planning & threshold dialog */}
      <Dialog open={planningTarget !== null} onOpenChange={(next) => !next && setPlanningTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Alert &amp; Replenishment — {planningTarget?.product?.name} ({formatVariantLabel(planningTarget)})
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSavePlanning} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="threshold">Low-stock alert threshold (ATS)</Label>
              <Input
                id="threshold"
                type="number"
                min={0}
                placeholder={`Default (${DEFAULT_LOW_STOCK_THRESHOLD})`}
                value={thresholdValue}
                onChange={(e) => setThresholdValue(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Leave empty for store default ({DEFAULT_LOW_STOCK_THRESHOLD} units available).
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-2">
                <Label htmlFor="safety-stock">Safety Stock</Label>
                <Input
                  id="safety-stock"
                  type="number"
                  min={0}
                  value={safetyStockValue}
                  onChange={(e) => setSafetyStockValue(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="lead-time">Supplier Lead Time (days)</Label>
                <Input
                  id="lead-time"
                  type="number"
                  min={1}
                  value={leadTimeValue}
                  onChange={(e) => setLeadTimeValue(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingPlanning}>
                {savingPlanning ? 'Saving…' : 'Save rules'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Ledger history drawer */}
      <Sheet open={historyVariant !== null} onOpenChange={(next) => !next && setHistoryVariant(null)}>
        <SheetContent className="sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{historyVariant?.product?.name}</SheetTitle>
            <SheetDescription>{formatVariantLabel(historyVariant)} · Stock movement ledger</SheetDescription>
          </SheetHeader>

          {!historyLoading && historySummary && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 p-3 text-xs">
              <div className="flex items-center gap-4">
                <div>
                  <span className="text-muted-foreground">On hand: </span>
                  <span className="font-semibold">{historySummary.on_hand}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Ledger sum: </span>
                  <span className="font-semibold">{historySummary.ledger_sum}</span>
                </div>
              </div>
              <Badge
                variant="outline"
                className={
                  historySummary.matches
                    ? 'border-transparent bg-green-500/10 text-green-600 dark:text-green-400'
                    : 'border-transparent bg-red-500/10 text-red-600 dark:text-red-400'
                }
              >
                {historySummary.matches
                  ? 'Sum matches on_hand'
                  : `Mismatch (${historySummary.discrepancy >= 0 ? '+' : ''}${historySummary.discrepancy})`}
              </Badge>
            </div>
          )}

          <div className="flex flex-1 flex-col gap-2 overflow-y-auto">
            {historyLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
            {!historyLoading && history && history.length === 0 && (
              <p className="text-sm text-muted-foreground">No adjustments recorded yet.</p>
            )}
            {!historyLoading &&
              history?.map((a) => (
                <div key={a.id} className="flex flex-col gap-1 rounded-lg border p-2.5 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant="outline"
                        className={cn(
                          'text-[10px] uppercase',
                          a.change_quantity > 0
                            ? 'border-transparent bg-green-500/10 text-green-600 dark:text-green-400'
                            : 'border-transparent bg-red-500/10 text-red-600 dark:text-red-400'
                        )}
                      >
                        {a.type ?? (a.change_quantity > 0 ? 'in' : 'out')}
                      </Badge>
                      <span
                        className={cn(
                          'font-medium',
                          a.change_quantity > 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'
                        )}
                      >
                        {a.change_quantity > 0 ? '+' : ''}
                        {a.change_quantity}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        Bal: {a.running_balance ?? a.balance_after ?? '—'}
                      </span>
                    </div>
                    <span className="text-xs text-muted-foreground" title={formatRelativeTime(a.created_at)}>
                      {new Date(a.created_at).toLocaleString('en-IN', {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {reasonLabel(a.reason)}
                      {a.bucket ? ` · ${a.bucket}` : ''}
                    </span>
                    <span>{a.actor_email || 'System'}</span>
                  </div>
                  {a.note && <span className="text-xs">{a.note}</span>}
                </div>
              ))}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
