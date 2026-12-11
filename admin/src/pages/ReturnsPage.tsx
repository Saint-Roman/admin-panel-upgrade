import { useState, useEffect, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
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
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'
import { Search, ShieldCheck } from 'lucide-react'

const STATUSES = ['requested', 'approved', 'picked_up', 'received', 'inspecting', 'refunded', 'exchanged', 'rejected'] as const
type Status = (typeof STATUSES)[number]

const NEXT_STATUSES: Record<Status, Status[]> = {
  requested: ['approved', 'rejected'],
  approved: ['picked_up', 'received', 'rejected'],
  picked_up: ['received', 'inspecting'],
  received: ['inspecting'],
  inspecting: ['refunded', 'exchanged', 'rejected'],
  refunded: [],
  exchanged: [],
  rejected: [],
}

const statusVariant: Record<Status, 'default' | 'secondary' | 'outline' | 'destructive'> = {
  requested: 'secondary',
  approved: 'outline',
  picked_up: 'outline',
  received: 'outline',
  inspecting: 'outline',
  refunded: 'default',
  exchanged: 'default',
  rejected: 'destructive',
}

interface OrderItem {
  id: string
  variant_id?: string | null
  product_name: string
  variant_label: string | null
  quantity: number
  unit_price: number
}

interface Order {
  id: string
  order_number: string
  customer_name: string
  order_items: OrderItem[]
}

interface InventoryVariant {
  id: string
  sku: string | null
  size: string | null
  color: string | null
  stock_quantity: number
  reserved_quantity: number
  product: { name: string } | null
}

interface ReturnRow {
  id: string
  order_id: string
  quantity: number
  reason: string | null
  status: Status
  refund_amount: number | null
  qc_status?: string | null
  qc_notes?: string | null
  hygiene_seal_intact?: boolean | null
  disposition?: string | null
  exchange_variant_id?: string | null
  approval_status?: string | null
  order: {
    id: string
    order_number: string
    customer_name: string
    payment_method?: string | null
  } | null
  order_item: { product_name: string; variant_label: string | null } | null
}

export function ReturnsPage() {
  const { data, loading, error, refetch } = useApiResource<{ returns: ReturnRow[] }>('/returns')
  const { data: inventoryData } = useApiResource<{ variants: InventoryVariant[] }>('/inventory')

  // Searchable order lookup (fixes the 25-order dropdown cap!)
  const [open, setOpen] = useState(false)
  const [orderSearch, setOrderSearch] = useState('')
  const [orderResults, setOrderResults] = useState<Order[]>([])
  const [searchingOrders, setSearchingOrders] = useState(false)
  const [orderId, setOrderId] = useState('')
  const [orderItemId, setOrderItemId] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  // QC Inspection & Resolution modal
  const [qcReturn, setQcReturn] = useState<ReturnRow | null>(null)
  const [qcStatus, setQcStatus] = useState<'passed' | 'failed'>('passed')
  const [hygieneIntact, setHygieneIntact] = useState(true)
  const [disposition, setDisposition] = useState<'restock' | 'quarantine' | 'damaged'>('restock')
  const [qcNotes, setQcNotes] = useState('')
  const [resolution, setResolution] = useState<'refunded' | 'exchanged' | 'rejected'>('refunded')
  const [exchangeVariantId, setExchangeVariantId] = useState('')
  const [savingQc, setSavingQc] = useState(false)

  useEffect(() => {
    if (!open) return
    const t = setTimeout(() => {
      setSearchingOrders(true)
      const q = orderSearch.trim() ? `?search=${encodeURIComponent(orderSearch.trim())}&limit=25` : '?limit=25'
      apiFetch(`/orders${q}`)
        .then((res: { orders: Order[] }) => setOrderResults(res.orders || []))
        .catch(() => {})
        .finally(() => setSearchingOrders(false))
    }, 250)
    return () => clearTimeout(t)
  }, [open, orderSearch])

  const selectedOrder = orderResults.find((o) => o.id === orderId)

  function resetForm() {
    setOrderSearch('')
    setOrderId('')
    setOrderItemId('')
    setQuantity('1')
    setReason('')
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (!nextOpen) resetForm()
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!orderId || !orderItemId) {
      toast.error('Select an order and item')
      return
    }
    setSaving(true)
    try {
      await apiFetch('/returns', {
        method: 'POST',
        body: JSON.stringify({
          order_id: orderId,
          order_item_id: orderItemId,
          quantity: Number(quantity) || 1,
          reason: reason || null,
        }),
      })
      toast.success('Return requested')
      setOpen(false)
      resetForm()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create return')
    } finally {
      setSaving(false)
    }
  }

  async function handleStatusChange(ret: ReturnRow, status: Status | null) {
    if (!status || status === ret.status) return
    // Direct terminal transitions from inspecting open the QC modal so disposition & hygiene seal are verified
    if (status === 'refunded' || status === 'exchanged') {
      openQcModal(ret, status)
      return
    }
    try {
      await apiFetch(`/returns/${ret.id}`, { method: 'PUT', body: JSON.stringify({ status }) })
      toast.success(`Return marked ${status.replace(/_/g, ' ')}`)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update return')
    }
  }

  function openQcModal(ret: ReturnRow, defaultResolution: 'refunded' | 'exchanged' | 'rejected' = 'refunded') {
    setQcReturn(ret)
    setQcStatus(ret.qc_status === 'failed' ? 'failed' : 'passed')
    setHygieneIntact(ret.hygiene_seal_intact !== false)
    setDisposition(ret.hygiene_seal_intact === false || ret.qc_status === 'failed' ? 'quarantine' : 'restock')
    setQcNotes(ret.qc_notes || '')
    setResolution(defaultResolution)
    setExchangeVariantId(ret.exchange_variant_id || '')
  }

  async function handleQcSubmit(e: FormEvent) {
    e.preventDefault()
    if (!qcReturn) return
    if (resolution === 'exchanged' && !exchangeVariantId) {
      toast.error('Select a replacement variant for the exchange')
      return
    }
    setSavingQc(true)
    try {
      const res: { warning?: string | null } = await apiFetch(`/returns/${qcReturn.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          status: resolution,
          qc_status: qcStatus,
          qc_notes: qcNotes || null,
          hygiene_seal_intact: hygieneIntact,
          disposition,
          exchange_variant_id: resolution === 'exchanged' ? exchangeVariantId : null,
        }),
      })
      if (res.warning) {
        toast.warning(res.warning)
      } else {
        toast.success(`Return ${resolution} (disposition: ${disposition})`)
      }
      setQcReturn(null)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'QC resolution failed')
    } finally {
      setSavingQc(false)
    }
  }

  const canRestock = hygieneIntact && qcStatus === 'passed'

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Returns, QC &amp; Refunds</h1>
          <p className="text-sm text-muted-foreground">
            Strict state machine with item-level QC, hygiene seal verification, single-restock protection, and Razorpay refund sync.
          </p>
        </div>
        <Dialog open={open} onOpenChange={handleOpenChange}>
          <DialogTrigger render={<Button>New return</Button>} />
          <DialogContent>
            <DialogHeader>
              <DialogTitle>New return request</DialogTitle>
            </DialogHeader>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="r-search">Search order (#, customer, phone)</Label>
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="r-search"
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                    placeholder="Type order # or customer name…"
                    className="pl-8"
                  />
                </div>
                <Select value={orderId} onValueChange={(value) => { setOrderId(value ?? ''); setOrderItemId('') }}>
                  <SelectTrigger>
                    <SelectValue placeholder={searchingOrders ? 'Searching orders…' : 'Select matching order'} />
                  </SelectTrigger>
                  <SelectContent>
                    {orderResults.map((o) => (
                      <SelectItem key={o.id} value={o.id}>
                        {o.order_number} — {o.customer_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2">
                <Label>Item</Label>
                <Select value={orderItemId} onValueChange={(value) => setOrderItemId(value ?? '')}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select an item" />
                  </SelectTrigger>
                  <SelectContent>
                    {selectedOrder?.order_items.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.product_name} {item.variant_label ? `(${item.variant_label})` : ''} — qty {item.quantity}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="r-qty">Quantity</Label>
                <Input id="r-qty" type="number" min={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="r-reason">Reason</Label>
                <Textarea id="r-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Size/fit, damaged, defective, wrong item…" />
              </div>
              <DialogFooter>
                <Button type="submit" disabled={saving}>
                  {saving ? 'Saving…' : 'Create return'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && (
        <p className="text-sm text-destructive">
          Couldn&apos;t load returns — connect Supabase and run the Phase 4 + Phase 24 returns schema to enable this.
        </p>
      )}

      {data && (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Item</TableHead>
                <TableHead>Qty</TableHead>
                <TableHead>Refund</TableHead>
                <TableHead>QC &amp; Disposition</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-32" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.returns.map((ret) => {
                const allowedNext = NEXT_STATUSES[ret.status] || []
                const isTerminal = allowedNext.length === 0
                return (
                  <TableRow key={ret.id}>
                    <TableCell className="font-medium">
                      <div>{ret.order?.order_number ?? '—'}</div>
                      <div className="text-xs text-muted-foreground">{ret.order?.customer_name}</div>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      <div>{ret.order_item?.product_name} {ret.order_item?.variant_label ? `(${ret.order_item.variant_label})` : ''}</div>
                      {ret.reason && <div className="text-xs">{ret.reason}</div>}
                    </TableCell>
                    <TableCell>{ret.quantity}</TableCell>
                    <TableCell>{ret.refund_amount != null ? formatCurrency(ret.refund_amount) : '—'}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        <Badge variant="outline" className="text-xs capitalize">
                          QC: {ret.qc_status || 'pending'}
                        </Badge>
                        {ret.disposition && (
                          <Badge variant={ret.disposition === 'restock' ? 'default' : 'secondary'} className="text-xs capitalize">
                            {ret.disposition}
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      {isTerminal ? (
                        <Badge variant={statusVariant[ret.status]}>{ret.status.replace(/_/g, ' ')}</Badge>
                      ) : (
                        <Select value={ret.status} onValueChange={(value) => handleStatusChange(ret, value as Status | null)}>
                          <SelectTrigger className="w-40">
                            <SelectValue>
                              <Badge variant={statusVariant[ret.status]}>{ret.status.replace(/_/g, ' ')}</Badge>
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={ret.status}>{ret.status.replace(/_/g, ' ')} (current)</SelectItem>
                            {allowedNext.map((s) => (
                              <SelectItem key={s} value={s}>
                                {s.replace(/_/g, ' ')}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </TableCell>
                    <TableCell>
                      {ret.status === 'inspecting' && (
                        <Button size="sm" variant="outline" onClick={() => openQcModal(ret, 'refunded')}>
                          <ShieldCheck className="mr-1 size-3.5" />
                          QC &amp; Resolve
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
              {data.returns.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-muted-foreground">
                    No returns yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Item-Level QC Inspection & Resolution Modal */}
      <Dialog open={qcReturn !== null} onOpenChange={(o) => !o && setQcReturn(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>QC Inspection &amp; Resolution — {qcReturn?.order?.order_number}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleQcSubmit} className="flex flex-col gap-4">
            <div className="rounded-md bg-muted/50 p-3 text-sm">
              <div><strong>Item:</strong> {qcReturn?.order_item?.product_name} {qcReturn?.order_item?.variant_label ? `(${qcReturn.order_item.variant_label})` : ''} &times; {qcReturn?.quantity}</div>
              <div><strong>Refund value:</strong> {qcReturn?.refund_amount != null ? formatCurrency(qcReturn.refund_amount) : '—'} ({(qcReturn?.order?.payment_method || 'cod').toUpperCase()})</div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <Label>QC Result</Label>
                <Select
                  value={qcStatus}
                  onValueChange={(v) => {
                    const next = (v as 'passed' | 'failed') || 'passed'
                    setQcStatus(next)
                    if (next === 'failed' && disposition === 'restock') setDisposition('quarantine')
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="passed">Passed QC</SelectItem>
                    <SelectItem value="failed">Failed QC (Defect / Used)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2">
                <Label>Hygiene Seal Intact?</Label>
                <Select
                  value={hygieneIntact ? 'yes' : 'no'}
                  onValueChange={(v) => {
                    const intact = v === 'yes'
                    setHygieneIntact(intact)
                    if (!intact && disposition === 'restock') setDisposition('quarantine')
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="yes">Yes — Seal &amp; Tags Intact</SelectItem>
                    <SelectItem value="no">No — Hygiene Seal Broken</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <Label>Inventory Disposition</Label>
              <Select value={disposition} onValueChange={(v) => v && setDisposition(v as 'restock' | 'quarantine' | 'damaged')}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="restock" disabled={!canRestock}>
                    Restock to sellable inventory {!canRestock ? '(blocked by QC/hygiene)' : ''}
                  </SelectItem>
                  <SelectItem value="quarantine">Quarantine (do not restock)</SelectItem>
                  <SelectItem value="damaged">Damaged / Write-off (do not restock)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-2">
              <Label>Final Resolution</Label>
              <Select value={resolution} onValueChange={(v) => v && setResolution(v as 'refunded' | 'exchanged' | 'rejected')}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="refunded">Issue Refund (syncs Razorpay &amp; Order)</SelectItem>
                  <SelectItem value="exchanged">Issue Exchange (reserves replacement stock)</SelectItem>
                  <SelectItem value="rejected">Reject Return</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {resolution === 'exchanged' && (
              <div className="flex flex-col gap-2">
                <Label>Replacement Variant</Label>
                <Select value={exchangeVariantId} onValueChange={(v) => setExchangeVariantId(v ?? '')}>
                  <SelectTrigger><SelectValue placeholder="Choose replacement size/colour" /></SelectTrigger>
                  <SelectContent>
                    {(inventoryData?.variants || []).map((v) => {
                      const avail = Math.max(0, v.stock_quantity - (v.reserved_quantity || 0))
                      return (
                        <SelectItem key={v.id} value={v.id} disabled={avail < (qcReturn?.quantity || 1)}>
                          {v.product?.name} — {[v.size, v.color].filter(Boolean).join('/') || 'default'} ({avail} avail)
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="flex flex-col gap-2">
              <Label htmlFor="qc-notes">QC Inspection Notes</Label>
              <Textarea
                id="qc-notes"
                value={qcNotes}
                onChange={(e) => setQcNotes(e.target.value)}
                placeholder="Record garment condition, packaging, or defect details…"
                rows={2}
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setQcReturn(null)}>Cancel</Button>
              <Button type="submit" disabled={savingQc}>
                {savingQc ? 'Processing…' : 'Confirm QC & Resolve'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
