import { useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { formatCurrency } from '@/lib/currency'
import {
  GripVertical,
  Eye,
  EyeOff,
  Settings2,
  Info,
  ArrowUpRight,
  AlertTriangle,
  Clock,
  CreditCard,
  RotateCcw,
  PackageX,
} from 'lucide-react'

interface RecentOrder {
  id: string
  order_number: string
  customer_name: string
  total: number
  status: string
}

interface LowStockVariant {
  id: string
  sku?: string | null
  productName: string
  variantLabel: string | null
  stockQuantity: number
}

interface Summary {
  range: string
  refreshedAt: string
  totalOrders: number
  totalRevenue: number
  totalCustomers: number
  totalActiveProducts: number
  pendingReturns: number
  ordersByStatus: Record<string, number>
  lowStockVariants: LowStockVariant[]
  recentOrders: RecentOrder[]
  kpis: {
    gmv: { value: number; changePct: number }
    netSales: { value: number; changePct: number }
    orders: { value: number; cancelled: number; changePct: number }
    aov: { value: number; changePct: number }
    contributionMargin: { value: number; marginPct: number; changePct: number }
    repeatRate: { value: number; changePct: number }
    rtoRate: { value: number; changePct: number }
    stockRisk: { value: number; outOfStock: number }
    cashPending: { value: number }
  }
  actionCentre: {
    slaBreachedCount: number
    failedPaymentsCount: number
    pendingRefundsCount: number
    pendingReturnsCount: number
    openNdrCount: number
    lowStockCount: number
  }
}

type DateRangeKey = 'today' | 'yesterday' | '7d' | '30d' | 'mtd' | 'custom'

const RANGE_OPTIONS: { key: DateRangeKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7d', label: '7d' },
  { key: '30d', label: '30d' },
  { key: 'mtd', label: 'MTD' },
  { key: 'custom', label: 'Custom' },
]

function ChangePill({ pct, invertGood = false }: { pct: number; invertGood?: boolean }) {
  const positive = pct >= 0
  const good = invertGood ? !positive : positive
  return (
    <span
      className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[11px] font-medium ${
        pct === 0
          ? 'bg-muted text-muted-foreground'
          : good
            ? 'bg-green-500/10 text-green-600 dark:text-green-400'
            : 'bg-red-500/10 text-red-600 dark:text-red-400'
      }`}
    >
      {pct > 0 ? '+' : ''}
      {pct}% vs prev
    </span>
  )
}

function KpiCard({
  label,
  value,
  subtext,
  tooltip,
  changePct,
  invertGood,
  onClick,
}: {
  label: string
  value: string
  subtext?: string
  tooltip: string
  changePct?: number
  invertGood?: boolean
  onClick?: () => void
}) {
  return (
    <Card
      onClick={onClick}
      className={onClick ? 'cursor-pointer transition-colors hover:border-primary/50 hover:bg-muted/30' : undefined}
    >
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span className="flex items-center gap-1" title={tooltip}>
            {label}
            <Info className="size-3 text-muted-foreground/70" />
          </span>
          {onClick && <ArrowUpRight className="size-3.5 text-muted-foreground" />}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-1">
        <div className="text-2xl font-semibold">{value}</div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {changePct !== undefined && <ChangePill pct={changePct} invertGood={invertGood} />}
          {subtext && <span>{subtext}</span>}
        </div>
      </CardContent>
    </Card>
  )
}

interface WidgetDef {
  id: string
  label: string
  render: (data: Summary, navigate: ReturnType<typeof useNavigate>) => ReactNode
}

const WIDGETS: WidgetDef[] = [
  {
    id: 'kpis',
    label: 'Executive KPIs',
    render: (data, navigate) => (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <KpiCard
          label="GMV"
          value={formatCurrency(data.kpis.gmv.value)}
          tooltip="Sum of item selling values (before discounts/refunds) for non-cancelled orders in the selected period."
          changePct={data.kpis.gmv.changePct}
          onClick={() => navigate('/orders')}
        />
        <KpiCard
          label="Net Sales"
          value={formatCurrency(data.kpis.netSales.value)}
          tooltip="GMV less discounts and refunded returns (no double-deduction)."
          changePct={data.kpis.netSales.changePct}
          onClick={() => navigate('/finance')}
        />
        <KpiCard
          label="Qualifying Orders"
          value={String(data.kpis.orders.value)}
          subtext={`${data.kpis.orders.cancelled} cancelled`}
          tooltip="Non-cancelled, non-fully-refunded orders placed in the selected period."
          changePct={data.kpis.orders.changePct}
          onClick={() => navigate('/orders')}
        />
        <KpiCard
          label="AOV"
          value={formatCurrency(data.kpis.aov.value)}
          tooltip="Net Sales divided by qualifying orders in the selected period."
          changePct={data.kpis.aov.changePct}
          onClick={() => navigate('/reports')}
        />
        <KpiCard
          label="Contribution Margin"
          value={formatCurrency(data.kpis.contributionMargin.value)}
          subtext={`${data.kpis.contributionMargin.marginPct}% of Net Sales`}
          tooltip="Operational contribution: Net Sales minus COGS, estimated payment gateway fees, and forward shipping."
          changePct={data.kpis.contributionMargin.changePct}
          onClick={() => navigate('/finance')}
        />
        <KpiCard
          label="Repeat Customer Rate"
          value={`${data.kpis.repeatRate.value}%`}
          tooltip="Share of customers in the period with 2 or more qualifying orders."
          changePct={data.kpis.repeatRate.changePct}
          onClick={() => navigate('/customers')}
        />
        <KpiCard
          label="RTO Rate"
          value={`${data.kpis.rtoRate.value}%`}
          tooltip="Returned/RTO orders divided by shipped + delivered + returned orders."
          changePct={data.kpis.rtoRate.changePct}
          invertGood
          onClick={() => navigate('/shipping?tab=analytics')}
        />
        <KpiCard
          label="Stock Risk Variants"
          value={String(data.kpis.stockRisk.value)}
          subtext={`${data.kpis.stockRisk.outOfStock} out of stock`}
          tooltip="SKUs at or below their configured low-stock threshold or out of stock."
          onClick={() => navigate('/inventory')}
        />
        <KpiCard
          label="Cash Pending"
          value={formatCurrency(data.kpis.cashPending.value)}
          tooltip="Unreconciled gateway settlements + pending COD remittances + unpaid delivered COD orders."
          onClick={() => navigate('/finance')}
        />
      </div>
    ),
  },
  {
    id: 'actionCentre',
    label: 'Action Centre',
    render: (data, navigate) => {
      const items = [
        {
          label: 'Orders breaching SLA (>24h)',
          count: data.actionCentre.slaBreachedCount,
          icon: Clock,
          href: '/orders?status=pending',
          urgent: data.actionCentre.slaBreachedCount > 0,
        },
        {
          label: 'Failed payments requiring review',
          count: data.actionCentre.failedPaymentsCount,
          icon: CreditCard,
          href: '/orders?payment_status=failed',
          urgent: data.actionCentre.failedPaymentsCount > 0,
        },
        {
          label: 'Open NDR delivery cases',
          count: data.actionCentre.openNdrCount,
          icon: AlertTriangle,
          href: '/shipping?tab=ndr',
          urgent: data.actionCentre.openNdrCount > 0,
        },
        {
          label: 'Pending refunds / returns',
          count: data.actionCentre.pendingRefundsCount + data.actionCentre.pendingReturnsCount,
          icon: RotateCcw,
          href: '/returns',
          urgent: data.actionCentre.pendingRefundsCount > 0,
        },
        {
          label: 'Low-stock / OOS variants',
          count: data.actionCentre.lowStockCount,
          icon: PackageX,
          href: '/inventory',
          urgent: data.actionCentre.lowStockCount > 0,
        },
      ]
      return (
        <Card>
          <CardHeader>
            <CardTitle>Action Centre</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {items.map((item) => {
              const Icon = item.icon
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => navigate(item.href)}
                  className="flex items-center justify-between rounded-lg border p-3 text-left transition-colors hover:border-primary/50 hover:bg-muted/40"
                >
                  <div className="flex items-center gap-2.5">
                    <Icon className={`size-4 shrink-0 ${item.urgent ? 'text-destructive' : 'text-muted-foreground'}`} />
                    <span className="text-xs font-medium">{item.label}</span>
                  </div>
                  <Badge variant={item.urgent ? 'destructive' : 'secondary'}>{item.count}</Badge>
                </button>
              )
            })}
          </CardContent>
        </Card>
      )
    },
  },
  {
    id: 'recentOrders',
    label: 'Recent orders',
    render: (data, navigate) => (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>Recent orders</CardTitle>
          <Button variant="ghost" size="sm" onClick={() => navigate('/orders')}>
            View all <ArrowUpRight className="ml-1 size-3.5" />
          </Button>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Order #</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Total</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.recentOrders.map((order) => (
                <TableRow key={order.id} className="cursor-pointer" onClick={() => navigate('/orders')}>
                  <TableCell className="font-medium">{order.order_number}</TableCell>
                  <TableCell>{order.customer_name}</TableCell>
                  <TableCell>{formatCurrency(order.total)}</TableCell>
                  <TableCell>
                    <Badge variant="secondary">{order.status.replace(/_/g, ' ')}</Badge>
                  </TableCell>
                </TableRow>
              ))}
              {data.recentOrders.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-muted-foreground">
                    No orders yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    ),
  },
  {
    id: 'lowStock',
    label: 'Low stock',
    render: (data, navigate) => (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>Low stock variants</CardTitle>
          <Button variant="ghost" size="sm" onClick={() => navigate('/inventory')}>
            Replenish <ArrowUpRight className="ml-1 size-3.5" />
          </Button>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Product</TableHead>
                <TableHead>Variant / SKU</TableHead>
                <TableHead>Stock</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.lowStockVariants.map((variant) => (
                <TableRow key={variant.id}>
                  <TableCell className="font-medium">{variant.productName}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {variant.variantLabel ?? '—'}{variant.sku ? ` · ${variant.sku}` : ''}
                  </TableCell>
                  <TableCell>
                    <Badge variant={variant.stockQuantity === 0 ? 'destructive' : 'secondary'}>
                      {variant.stockQuantity}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
              {data.lowStockVariants.length === 0 && (
                <TableRow>
                  <TableCell colSpan={3} className="text-center text-muted-foreground">
                    Nothing low on stock.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    ),
  },
  {
    id: 'ordersByStatus',
    label: 'Orders by status',
    render: (data, navigate) => (
      <Card>
        <CardHeader>
          <CardTitle>Orders by status (selected period)</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {Object.entries(data.ordersByStatus).map(([status, count]) => (
            <button
              key={status}
              type="button"
              onClick={() => navigate(`/orders?status=${encodeURIComponent(status)}`)}
            >
              <Badge variant="outline" className="cursor-pointer text-sm hover:bg-muted">
                {status.replace(/_/g, ' ')}: {count}
              </Badge>
            </button>
          ))}
          {Object.keys(data.ordersByStatus).length === 0 && (
            <p className="text-sm text-muted-foreground">No orders in this period.</p>
          )}
        </CardContent>
      </Card>
    ),
  },
]

const DEFAULT_ORDER = WIDGETS.map((w) => w.id)
const ORDER_KEY = 'saint-roman.dashboard.order.v2'
const HIDDEN_KEY = 'saint-roman.dashboard.hidden.v2'

function loadOrder(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(ORDER_KEY) || 'null') as string[] | null
    if (!Array.isArray(saved)) return DEFAULT_ORDER
    const known = saved.filter((id) => DEFAULT_ORDER.includes(id))
    const missing = DEFAULT_ORDER.filter((id) => !known.includes(id))
    return [...known, ...missing]
  } catch {
    return DEFAULT_ORDER
  }
}

function loadHidden(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_KEY) || 'null') as string[] | null
    return Array.isArray(saved) ? saved : []
  } catch {
    return []
  }
}

export function DashboardPage() {
  const navigate = useNavigate()
  const [range, setRange] = useState<DateRangeKey>('30d')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')

  const queryPath = useMemo(() => {
    const usp = new URLSearchParams({ range })
    if (range === 'custom' && customFrom) usp.set('date_from', customFrom)
    if (range === 'custom' && customTo) usp.set('date_to', customTo)
    return `/dashboard/summary?${usp.toString()}`
  }, [range, customFrom, customTo])

  const { data, loading, error } = useApiResource<Summary>(queryPath)

  const [editing, setEditing] = useState(false)
  const [order, setOrder] = useState<string[]>(loadOrder)
  const [hidden, setHidden] = useState<string[]>(loadHidden)
  const [dragId, setDragId] = useState<string | null>(null)

  function persistOrder(next: string[]) {
    setOrder(next)
    localStorage.setItem(ORDER_KEY, JSON.stringify(next))
  }

  function persistHidden(next: string[]) {
    setHidden(next)
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(next))
  }

  function toggleHidden(id: string) {
    persistHidden(hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id])
  }

  function handleDrop(targetId: string) {
    if (!dragId || dragId === targetId) return
    const next = [...order]
    const from = next.indexOf(dragId)
    const to = next.indexOf(targetId)
    next.splice(from, 1)
    next.splice(to, 0, dragId)
    persistOrder(next)
    setDragId(null)
  }

  function resetLayout() {
    persistOrder(DEFAULT_ORDER)
    persistHidden([])
  }

  const widgetsById = Object.fromEntries(WIDGETS.map((w) => [w.id, w]))

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Executive Dashboard</h1>
          {data?.refreshedAt && (
            <p className="text-xs text-muted-foreground">
              Last refreshed: {new Date(data.refreshedAt).toLocaleString('en-IN')} · Click any KPI or alert to drill down.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg border p-1">
            {RANGE_OPTIONS.map((opt) => (
              <Button
                key={opt.key}
                size="sm"
                variant={range === opt.key ? 'default' : 'ghost'}
                onClick={() => setRange(opt.key)}
                className="h-7 px-2.5 text-xs"
              >
                {opt.label}
              </Button>
            ))}
          </div>
          {range === 'custom' && (
            <div className="flex items-center gap-1">
              <Input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="h-8 w-36" />
              <span className="text-xs text-muted-foreground">to</span>
              <Input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="h-8 w-36" />
            </div>
          )}
          {editing && (
            <Button variant="ghost" size="sm" onClick={resetLayout}>
              Reset layout
            </Button>
          )}
          <Button variant={editing ? 'default' : 'outline'} size="sm" onClick={() => setEditing((v) => !v)}>
            <Settings2 className="mr-1 h-4 w-4" />
            {editing ? 'Done' : 'Customize'}
          </Button>
        </div>
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && <p className="text-sm text-destructive">Couldn&apos;t load dashboard data.</p>}

      {data && (
        <div className="flex flex-col gap-4">
          {order.map((id) => {
            const widget = widgetsById[id]
            if (!widget) return null
            const isHidden = hidden.includes(id)
            if (isHidden && !editing) return null

            if (!editing) {
              return <div key={id}>{widget.render(data, navigate)}</div>
            }

            return (
              <div
                key={id}
                draggable
                onDragStart={() => setDragId(id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => handleDrop(id)}
                className={`rounded-lg border-2 border-dashed p-3 transition-opacity ${
                  dragId === id ? 'opacity-50' : 'opacity-100'
                } ${isHidden ? 'bg-muted/40' : ''}`}
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                    <GripVertical className="h-4 w-4 cursor-grab" />
                    {widget.label}
                    {isHidden && <span className="text-xs">(hidden)</span>}
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => toggleHidden(id)}>
                    {isHidden ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                  </Button>
                </div>
                <div className={isHidden ? 'pointer-events-none opacity-50' : ''}>
                  {widget.render(data, navigate)}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
