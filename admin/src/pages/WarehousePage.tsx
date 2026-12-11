import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  ArrowRightLeft,
  Building2,
  ClipboardCheck,
  PackageCheck,
  Plus,
  ShoppingBag,
  Trash2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'

type WarehouseTab = 'transfers' | 'procurement' | 'grn' | 'cycle_counts'

interface Location {
  id: string
  name: string
  code: string
  city: string | null
  state: string | null
  pincode: string | null
  is_default: boolean
  is_active: boolean
  stock_totals: { on_hand: number; reserved: number; in_transit: number; damaged: number; quarantined: number }
}

interface VariantOption {
  id: string
  sku: string | null
  size: string | null
  cup_size: string | null
  color: string | null
  stock_quantity: number
  available: number
  product: { id: string; name: string } | null
}

interface Transfer {
  id: string
  transfer_number: string
  quantity: number
  status: 'requested' | 'approved' | 'in_transit' | 'received' | 'cancelled'
  note: string | null
  created_at: string
  from_location: { id: string; name: string; code: string } | null
  to_location: { id: string; name: string; code: string } | null
  variant: {
    id: string
    sku: string | null
    size: string | null
    cup_size: string | null
    color: string | null
    product: { id: string; name: string } | null
  } | null
}

interface Supplier {
  id: string
  name: string
  code: string | null
  contact_name: string | null
  email: string | null
  phone: string | null
  lead_time_days: number
  payment_terms: string | null
  is_active: boolean
}

interface PoLine {
  id: string
  variant_id: string
  ordered_qty: number
  received_qty: number
  damaged_qty: number
  unit_cost: number
  variant: {
    id: string
    sku: string | null
    size: string | null
    cup_size: string | null
    color: string | null
    product: { id: string; name: string } | null
  } | null
}

interface PurchaseOrder {
  id: string
  po_number: string
  status: string
  expected_date: string | null
  total_cost: number
  notes: string | null
  created_at: string
  supplier: { id: string; name: string; code: string | null } | null
  location: { id: string; name: string; code: string } | null
  lines: PoLine[]
}

interface Grn {
  id: string
  grn_number: string
  status: 'draft' | 'accepted' | 'cancelled'
  supplier_batch: string | null
  notes: string | null
  created_at: string
  accepted_at: string | null
  purchase_order: { id: string; po_number: string; supplier: { id: string; name: string } | null } | null
  location: { id: string; name: string; code: string } | null
  lines: {
    id: string
    variant_id: string
    received_qty: number
    damaged_qty: number
    variant: {
      id: string
      sku: string | null
      size: string | null
      cup_size: string | null
      color: string | null
      product: { id: string; name: string } | null
    } | null
  }[]
}

interface CycleCountLine {
  id: string
  variant_id: string
  expected_qty: number
  counted_qty: number | null
  variance: number
  note: string | null
  variant: {
    id: string
    sku: string | null
    size: string | null
    cup_size: string | null
    color: string | null
    product: { id: string; name: string } | null
  } | null
}

interface CycleCount {
  id: string
  count_number: string
  status: 'draft' | 'in_progress' | 'pending_approval' | 'approved' | 'cancelled'
  notes: string | null
  created_at: string
  location: { id: string; name: string; code: string } | null
  lines: CycleCountLine[]
}

function variantLabel(v: {
  sku?: string | null
  size?: string | null
  cup_size?: string | null
  color?: string | null
  product?: { name: string } | null
} | null) {
  if (!v) return 'Unknown variant'
  const sizePart = v.cup_size ? `${v.size ?? ''}${v.cup_size}` : v.size
  const attrs = [sizePart, v.color].filter(Boolean).join(' / ')
  return `${v.product?.name ?? 'Product'}${attrs ? ` (${attrs})` : ''}${v.sku ? ` · ${v.sku}` : ''}`
}

export function WarehousePage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const initialTab = (searchParams.get('tab') as WarehouseTab) || 'transfers'
  const preselectedVariantId = searchParams.get('variant_id') || ''

  const [activeTab, setActiveTab] = useState<WarehouseTab>(
    ['transfers', 'procurement', 'grn', 'cycle_counts'].includes(initialTab) ? initialTab : 'transfers'
  )

  useEffect(() => {
    const tabParam = searchParams.get('tab') as WarehouseTab | null
    if (tabParam && ['transfers', 'procurement', 'grn', 'cycle_counts'].includes(tabParam)) {
      setActiveTab(tabParam)
    }
  }, [searchParams])

  function switchTab(tab: WarehouseTab) {
    setActiveTab(tab)
    const next = new URLSearchParams(searchParams)
    next.set('tab', tab)
    setSearchParams(next, { replace: true })
  }

  const { data: locData, refetch: refetchLocations } = useApiResource<{ locations: Location[] }>(
    '/procurement/locations'
  )
  const { data: trfData, refetch: refetchTransfers } = useApiResource<{ transfers: Transfer[] }>(
    '/procurement/transfers'
  )
  const { data: supData, refetch: refetchSuppliers } = useApiResource<{ suppliers: Supplier[] }>(
    '/procurement/suppliers'
  )
  const { data: poData, refetch: refetchPos } = useApiResource<{ purchase_orders: PurchaseOrder[] }>(
    '/procurement/purchase-orders'
  )
  const { data: grnData, refetch: refetchGrns } = useApiResource<{ grns: Grn[] }>('/procurement/grns')
  const { data: ccData, refetch: refetchCycleCounts } = useApiResource<{ cycle_counts: CycleCount[] }>(
    '/procurement/cycle-counts'
  )
  const { data: invData, refetch: refetchInventory } = useApiResource<{ variants: VariantOption[] }>('/inventory')

  const locations = locData?.locations ?? []
  const transfers = trfData?.transfers ?? []
  const suppliers = supData?.suppliers ?? []
  const purchaseOrders = poData?.purchase_orders ?? []
  const grns = grnData?.grns ?? []
  const cycleCounts = ccData?.cycle_counts ?? []
  const variants = invData?.variants ?? []

  // ── Location Modal ────────────────────────────────────────────────────
  const [locOpen, setLocOpen] = useState(false)
  const [locName, setLocName] = useState('')
  const [locCode, setLocCode] = useState('')
  const [locCity, setLocCity] = useState('')
  const [locState, setLocState] = useState('')
  const [locDefault, setLocDefault] = useState(false)
  const [savingLoc, setSavingLoc] = useState(false)

  async function handleCreateLocation(e: FormEvent) {
    e.preventDefault()
    setSavingLoc(true)
    try {
      await apiFetch('/procurement/locations', {
        method: 'POST',
        body: JSON.stringify({
          name: locName,
          code: locCode,
          city: locCity || null,
          state: locState || null,
          is_default: locDefault,
        }),
      })
      toast.success('Warehouse location created')
      setLocOpen(false)
      setLocName('')
      setLocCode('')
      setLocCity('')
      setLocState('')
      setLocDefault(false)
      refetchLocations()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create location')
    } finally {
      setSavingLoc(false)
    }
  }

  // ── Transfer Modal ────────────────────────────────────────────────────
  const [trfOpen, setTrfOpen] = useState(false)
  const [trfFrom, setTrfFrom] = useState('')
  const [trfTo, setTrfTo] = useState('')
  const [trfVariant, setTrfVariant] = useState('')
  const [trfQty, setTrfQty] = useState('1')
  const [trfNote, setTrfNote] = useState('')
  const [savingTrf, setSavingTrf] = useState(false)

  async function handleCreateTransfer(e: FormEvent) {
    e.preventDefault()
    setSavingTrf(true)
    try {
      await apiFetch('/procurement/transfers', {
        method: 'POST',
        body: JSON.stringify({
          from_location_id: trfFrom,
          to_location_id: trfTo,
          variant_id: trfVariant,
          quantity: Number(trfQty),
          note: trfNote || null,
        }),
      })
      toast.success('Stock transfer requested')
      setTrfOpen(false)
      setTrfNote('')
      refetchTransfers()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to request transfer')
    } finally {
      setSavingTrf(false)
    }
  }

  async function transitionTransfer(id: string, action: 'approve' | 'dispatch' | 'receive' | 'cancel') {
    try {
      await apiFetch(`/procurement/transfers/${id}/${action}`, { method: 'POST' })
      toast.success(`Transfer ${action}d`)
      refetchTransfers()
      refetchLocations()
      refetchInventory()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${action} transfer`)
    }
  }

  // ── Supplier Modal ────────────────────────────────────────────────────
  const [supOpen, setSupOpen] = useState(false)
  const [supName, setSupName] = useState('')
  const [supCode, setSupCode] = useState('')
  const [supContact, setSupContact] = useState('')
  const [supEmail, setSupEmail] = useState('')
  const [supPhone, setSupPhone] = useState('')
  const [supLeadDays, setSupLeadDays] = useState('7')
  const [supTerms, setSupTerms] = useState('')
  const [savingSup, setSavingSup] = useState(false)

  async function handleCreateSupplier(e: FormEvent) {
    e.preventDefault()
    setSavingSup(true)
    try {
      await apiFetch('/procurement/suppliers', {
        method: 'POST',
        body: JSON.stringify({
          name: supName,
          code: supCode || null,
          contact_name: supContact || null,
          email: supEmail || null,
          phone: supPhone || null,
          lead_time_days: Number(supLeadDays) || 7,
          payment_terms: supTerms || null,
        }),
      })
      toast.success('Supplier added')
      setSupOpen(false)
      setSupName('')
      setSupCode('')
      setSupContact('')
      setSupEmail('')
      setSupPhone('')
      setSupLeadDays('7')
      setSupTerms('')
      refetchSuppliers()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to add supplier')
    } finally {
      setSavingSup(false)
    }
  }

  // ── Purchase Order Modal ──────────────────────────────────────────────
  const [poOpen, setPoOpen] = useState(false)
  const [poSupplierId, setPoSupplierId] = useState('')
  const [poLocationId, setPoLocationId] = useState('')
  const [poExpectedDate, setPoExpectedDate] = useState('')
  const [poNotes, setPoNotes] = useState('')
  const [poLines, setPoLines] = useState<{ variant_id: string; ordered_qty: string; unit_cost: string }[]>([
    { variant_id: '', ordered_qty: '10', unit_cost: '0' },
  ])
  const [savingPo, setSavingPo] = useState(false)

  async function handleCreatePo(e: FormEvent) {
    e.preventDefault()
    setSavingPo(true)
    try {
      await apiFetch('/procurement/purchase-orders', {
        method: 'POST',
        body: JSON.stringify({
          supplier_id: poSupplierId,
          location_id: poLocationId,
          expected_date: poExpectedDate || null,
          notes: poNotes || null,
          lines: poLines.map((l) => ({
            variant_id: l.variant_id,
            ordered_qty: Number(l.ordered_qty),
            unit_cost: Number(l.unit_cost),
          })),
        }),
      })
      toast.success('Purchase order created (Draft)')
      setPoOpen(false)
      setPoNotes('')
      setPoLines([{ variant_id: '', ordered_qty: '10', unit_cost: '0' }])
      refetchPos()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create PO')
    } finally {
      setSavingPo(false)
    }
  }

  async function transitionPo(id: string, action: 'approve' | 'send' | 'close' | 'cancel') {
    try {
      await apiFetch(`/procurement/purchase-orders/${id}/${action}`, { method: 'POST' })
      toast.success(`PO updated (${action})`)
      refetchPos()
      refetchInventory()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${action} PO`)
    }
  }

  // ── GRN Modal ─────────────────────────────────────────────────────────
  const receivablePos = useMemo(
    () => purchaseOrders.filter((po) => ['approved', 'sent', 'partially_received'].includes(po.status)),
    [purchaseOrders]
  )
  const [grnOpen, setGrnOpen] = useState(false)
  const [grnPoId, setGrnPoId] = useState('')
  const [grnBatch, setGrnBatch] = useState('')
  const [grnNotes, setGrnNotes] = useState('')
  const [grnLineInputs, setGrnLineInputs] = useState<
    { purchase_order_line_id: string; variant_id: string; label: string; remaining: number; received_qty: string; damaged_qty: string }[]
  >([])
  const [savingGrn, setSavingGrn] = useState(false)

  function selectPoForGrn(poId: string) {
    setGrnPoId(poId)
    const po = receivablePos.find((p) => p.id === poId)
    if (!po) {
      setGrnLineInputs([])
      return
    }
    setGrnLineInputs(
      (po.lines || []).map((l) => {
        const remaining = Math.max(0, l.ordered_qty - (l.received_qty + l.damaged_qty))
        return {
          purchase_order_line_id: l.id,
          variant_id: l.variant_id,
          label: variantLabel(l.variant),
          remaining,
          received_qty: preselectedVariantId && l.variant_id !== preselectedVariantId ? '0' : String(remaining),
          damaged_qty: '0',
        }
      })
    )
  }

  async function handleCreateGrn(e: FormEvent) {
    e.preventDefault()
    setSavingGrn(true)
    try {
      await apiFetch('/procurement/grns', {
        method: 'POST',
        body: JSON.stringify({
          purchase_order_id: grnPoId,
          supplier_batch: grnBatch || null,
          notes: grnNotes || null,
          lines: grnLineInputs.map((l) => ({
            purchase_order_line_id: l.purchase_order_line_id,
            variant_id: l.variant_id,
            received_qty: Number(l.received_qty) || 0,
            damaged_qty: Number(l.damaged_qty) || 0,
          })),
        }),
      })
      toast.success('GRN recorded as draft — click Accept to post stock')
      setGrnOpen(false)
      setGrnBatch('')
      setGrnNotes('')
      refetchGrns()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create GRN')
    } finally {
      setSavingGrn(false)
    }
  }

  async function acceptGrn(id: string) {
    try {
      await apiFetch(`/procurement/grns/${id}/accept`, { method: 'POST' })
      toast.success('GRN accepted — stock posted to ledger')
      refetchGrns()
      refetchPos()
      refetchInventory()
      refetchLocations()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to accept GRN')
    }
  }

  // ── Cycle Count Modal & Sheet ─────────────────────────────────────────
  const [ccOpen, setCcOpen] = useState(false)
  const [ccLocationId, setCcLocationId] = useState('')
  const [ccSelectedVariants, setCcSelectedVariants] = useState<Set<string>>(new Set())
  const [ccNotes, setCcNotes] = useState('')
  const [savingCc, setSavingCc] = useState(false)

  const [editingCc, setEditingCc] = useState<CycleCount | null>(null)
  const [ccCountEdits, setCcCountEdits] = useState<Record<string, string>>({})

  async function handleCreateCycleCount(e: FormEvent) {
    e.preventDefault()
    if (ccSelectedVariants.size === 0) {
      toast.error('Select at least one variant to count')
      return
    }
    setSavingCc(true)
    try {
      await apiFetch('/procurement/cycle-counts', {
        method: 'POST',
        body: JSON.stringify({
          location_id: ccLocationId,
          variant_ids: Array.from(ccSelectedVariants),
          notes: ccNotes || null,
        }),
      })
      toast.success('Cycle count sheet created')
      setCcOpen(false)
      setCcSelectedVariants(new Set())
      setCcNotes('')
      refetchCycleCounts()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create cycle count')
    } finally {
      setSavingCc(false)
    }
  }

  function openCycleCountEditor(cc: CycleCount) {
    setEditingCc(cc)
    const map: Record<string, string> = {}
    for (const l of cc.lines || []) {
      map[l.id] = l.counted_qty !== null ? String(l.counted_qty) : String(l.expected_qty)
    }
    setCcCountEdits(map)
  }

  async function saveCycleCountLines(submitForApproval: boolean) {
    if (!editingCc) return
    try {
      await apiFetch(`/procurement/cycle-counts/${editingCc.id}/lines`, {
        method: 'PUT',
        body: JSON.stringify({
          submit_for_approval: submitForApproval,
          lines: (editingCc.lines || []).map((l) => ({
            id: l.id,
            counted_qty: Number(ccCountEdits[l.id] ?? l.expected_qty),
          })),
        }),
      })
      toast.success(submitForApproval ? 'Submitted for approval' : 'Counts saved')
      setEditingCc(null)
      refetchCycleCounts()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save counts')
    }
  }

  async function approveCycleCount(id: string) {
    if (!window.confirm('Approve this cycle count and apply variances to the inventory ledger?')) return
    try {
      await apiFetch(`/procurement/cycle-counts/${id}/approve`, { method: 'POST' })
      toast.success('Cycle count approved & ledger adjusted')
      refetchCycleCounts()
      refetchInventory()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to approve cycle count')
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Warehouse &amp; Procurement</h1>
          <p className="text-sm text-muted-foreground">
            Manage warehouse locations, inter-warehouse transfers, suppliers, purchase orders, GRNs, and cycle counts.
          </p>
        </div>
      </div>

      {preselectedVariantId && activeTab === 'grn' && (
        <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
          Ready to receive scanned variant <code className="font-mono">{preselectedVariantId}</code> — click{' '}
          <strong>New GRN</strong> and choose an approved Purchase Order.
        </div>
      )}

      {/* Navigation tabs */}
      <div className="flex flex-wrap gap-2 border-b pb-3">
        <Button
          variant={activeTab === 'transfers' ? 'default' : 'outline'}
          size="sm"
          onClick={() => switchTab('transfers')}
        >
          <Building2 className="mr-1.5 h-4 w-4" />
          Locations &amp; Transfers
        </Button>
        <Button
          variant={activeTab === 'procurement' ? 'default' : 'outline'}
          size="sm"
          onClick={() => switchTab('procurement')}
        >
          <ShoppingBag className="mr-1.5 h-4 w-4" />
          Suppliers &amp; POs
        </Button>
        <Button variant={activeTab === 'grn' ? 'default' : 'outline'} size="sm" onClick={() => switchTab('grn')}>
          <PackageCheck className="mr-1.5 h-4 w-4" />
          Goods Received (GRN)
        </Button>
        <Button
          variant={activeTab === 'cycle_counts' ? 'default' : 'outline'}
          size="sm"
          onClick={() => switchTab('cycle_counts')}
        >
          <ClipboardCheck className="mr-1.5 h-4 w-4" />
          Cycle Counts
        </Button>
      </div>

      {/* ─── TAB 1: LOCATIONS & TRANSFERS ─────────────────────────────── */}
      {activeTab === 'transfers' && (
        <div className="flex flex-col gap-6">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Warehouse Locations</h2>
            <Button size="sm" onClick={() => setLocOpen(true)}>
              <Plus className="mr-1 h-4 w-4" />
              New location
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {locations.map((loc) => (
              <Card key={loc.id}>
                <CardHeader>
                  <div className="flex items-center justify-between">
                    <CardTitle className="text-base">
                      {loc.name} <span className="text-xs font-mono text-muted-foreground">({loc.code})</span>
                    </CardTitle>
                    {loc.is_default && <Badge>Default</Badge>}
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <span>{[loc.city, loc.state, loc.pincode].filter(Boolean).join(', ') || 'No address set'}</span>
                  <div className="mt-2 flex gap-4 text-sm text-foreground">
                    <span>On hand: {loc.stock_totals.on_hand}</span>
                    <span>In transit: {loc.stock_totals.in_transit}</span>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Stock Transfers</h2>
            <Button
              size="sm"
              disabled={locations.length < 2}
              title={locations.length < 2 ? 'Add a second warehouse location first' : undefined}
              onClick={() => {
                setTrfFrom(locations[0]?.id ?? '')
                setTrfTo(locations[1]?.id ?? '')
                setTrfOpen(true)
              }}
            >
              <ArrowRightLeft className="mr-1 h-4 w-4" />
              Request transfer
            </Button>
          </div>

          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Transfer #</TableHead>
                  <TableHead>Variant</TableHead>
                  <TableHead>Route</TableHead>
                  <TableHead>Qty</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-56" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {transfers.map((trf) => (
                  <TableRow key={trf.id}>
                    <TableCell className="font-mono text-xs">{trf.transfer_number}</TableCell>
                    <TableCell>{variantLabel(trf.variant)}</TableCell>
                    <TableCell className="text-sm">
                      {trf.from_location?.code} → {trf.to_location?.code}
                    </TableCell>
                    <TableCell className="font-semibold">{trf.quantity}</TableCell>
                    <TableCell>
                      <Badge variant={trf.status === 'received' ? 'default' : 'secondary'}>
                        {trf.status.replace(/_/g, ' ')}
                      </Badge>
                    </TableCell>
                    <TableCell className="flex justify-end gap-1">
                      {trf.status === 'requested' && (
                        <Button size="sm" variant="outline" onClick={() => transitionTransfer(trf.id, 'approve')}>
                          Approve
                        </Button>
                      )}
                      {(trf.status === 'requested' || trf.status === 'approved') && (
                        <Button size="sm" variant="outline" onClick={() => transitionTransfer(trf.id, 'dispatch')}>
                          Dispatch
                        </Button>
                      )}
                      {trf.status === 'in_transit' && (
                        <Button size="sm" onClick={() => transitionTransfer(trf.id, 'receive')}>
                          Receive
                        </Button>
                      )}
                      {(trf.status === 'requested' || trf.status === 'approved') && (
                        <Button size="sm" variant="ghost" onClick={() => transitionTransfer(trf.id, 'cancel')}>
                          Cancel
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {transfers.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                      No stock transfers recorded.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* ─── TAB 2: SUPPLIERS & PURCHASE ORDERS ───────────────────────── */}
      {activeTab === 'procurement' && (
        <div className="flex flex-col gap-6">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Suppliers ({suppliers.length})</h2>
            <Button size="sm" variant="outline" onClick={() => setSupOpen(true)}>
              <Plus className="mr-1 h-4 w-4" />
              Add supplier
            </Button>
          </div>

          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Code</TableHead>
                  <TableHead>Contact</TableHead>
                  <TableHead>Lead Time</TableHead>
                  <TableHead>Payment Terms</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {suppliers.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">{s.name}</TableCell>
                    <TableCell className="font-mono text-xs">{s.code ?? '—'}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {[s.contact_name, s.email, s.phone].filter(Boolean).join(' · ') || '—'}
                    </TableCell>
                    <TableCell>{s.lead_time_days} days</TableCell>
                    <TableCell className="text-muted-foreground">{s.payment_terms ?? '—'}</TableCell>
                  </TableRow>
                ))}
                {suppliers.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                      No suppliers yet — add a supplier before creating a purchase order.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Purchase Orders ({purchaseOrders.length})</h2>
            <Button
              size="sm"
              disabled={suppliers.length === 0 || locations.length === 0}
              onClick={() => {
                setPoSupplierId(suppliers[0]?.id ?? '')
                setPoLocationId(locations.find((l) => l.is_default)?.id ?? locations[0]?.id ?? '')
                setPoOpen(true)
              }}
            >
              <Plus className="mr-1 h-4 w-4" />
              New purchase order
            </Button>
          </div>

          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>PO #</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead>Destination</TableHead>
                  <TableHead>Items / Progress</TableHead>
                  <TableHead>Total Cost</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-56" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {purchaseOrders.map((po) => {
                  const ordered = po.lines.reduce((s, l) => s + l.ordered_qty, 0)
                  const received = po.lines.reduce((s, l) => s + l.received_qty + l.damaged_qty, 0)
                  return (
                    <TableRow key={po.id}>
                      <TableCell className="font-mono text-xs">{po.po_number}</TableCell>
                      <TableCell className="font-medium">{po.supplier?.name ?? '—'}</TableCell>
                      <TableCell>{po.location?.code ?? '—'}</TableCell>
                      <TableCell className="text-xs">
                        {received}/{ordered} units ({po.lines.length} SKU{po.lines.length === 1 ? '' : 's'})
                      </TableCell>
                      <TableCell>{formatCurrency(po.total_cost)}</TableCell>
                      <TableCell>
                        <Badge variant={po.status === 'received' || po.status === 'closed' ? 'default' : 'secondary'}>
                          {po.status.replace(/_/g, ' ')}
                        </Badge>
                      </TableCell>
                      <TableCell className="flex justify-end gap-1">
                        {po.status === 'draft' && (
                          <Button size="sm" variant="outline" onClick={() => transitionPo(po.id, 'approve')}>
                            Approve
                          </Button>
                        )}
                        {po.status === 'approved' && (
                          <Button size="sm" variant="outline" onClick={() => transitionPo(po.id, 'send')}>
                            Mark sent
                          </Button>
                        )}
                        {['approved', 'sent', 'partially_received', 'received'].includes(po.status) && (
                          <Button size="sm" variant="ghost" onClick={() => transitionPo(po.id, 'close')}>
                            Close
                          </Button>
                        )}
                        {['draft', 'approved', 'sent'].includes(po.status) && (
                          <Button size="sm" variant="ghost" onClick={() => transitionPo(po.id, 'cancel')}>
                            Cancel
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
                {purchaseOrders.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                      No purchase orders yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* ─── TAB 3: GOODS RECEIVED NOTES (GRN) ────────────────────────── */}
      {activeTab === 'grn' && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Goods Received Notes ({grns.length})</h2>
            <Button
              size="sm"
              disabled={receivablePos.length === 0}
              title={receivablePos.length === 0 ? 'Approve a Purchase Order first' : undefined}
              onClick={() => {
                const firstPo = receivablePos[0]
                if (firstPo) selectPoForGrn(firstPo.id)
                setGrnOpen(true)
              }}
            >
              <Plus className="mr-1 h-4 w-4" />
              New GRN
            </Button>
          </div>

          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>GRN #</TableHead>
                  <TableHead>PO # / Supplier</TableHead>
                  <TableHead>Location</TableHead>
                  <TableHead>Batch</TableHead>
                  <TableHead>Received / Damaged</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-32" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {grns.map((g) => {
                  const rec = g.lines.reduce((s, l) => s + l.received_qty, 0)
                  const dmg = g.lines.reduce((s, l) => s + l.damaged_qty, 0)
                  return (
                    <TableRow key={g.id}>
                      <TableCell className="font-mono text-xs">{g.grn_number}</TableCell>
                      <TableCell>
                        <div className="text-sm font-medium">{g.purchase_order?.po_number ?? '—'}</div>
                        <div className="text-xs text-muted-foreground">{g.purchase_order?.supplier?.name ?? '—'}</div>
                      </TableCell>
                      <TableCell>{g.location?.code ?? '—'}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{g.supplier_batch ?? '—'}</TableCell>
                      <TableCell className="text-xs">
                        +{rec} good · {dmg} damaged
                      </TableCell>
                      <TableCell>
                        <Badge variant={g.status === 'accepted' ? 'default' : 'secondary'}>{g.status}</Badge>
                      </TableCell>
                      <TableCell className="flex justify-end">
                        {g.status === 'draft' && (
                          <Button size="sm" onClick={() => acceptGrn(g.id)}>
                            Accept &amp; Post
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
                {grns.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                      No Goods Received Notes recorded yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* ─── TAB 4: CYCLE COUNTS ──────────────────────────────────────── */}
      {activeTab === 'cycle_counts' && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Cycle Counts ({cycleCounts.length})</h2>
            <Button
              size="sm"
              disabled={locations.length === 0 || variants.length === 0}
              onClick={() => {
                setCcLocationId(locations.find((l) => l.is_default)?.id ?? locations[0]?.id ?? '')
                setCcOpen(true)
              }}
            >
              <Plus className="mr-1 h-4 w-4" />
              New cycle count
            </Button>
          </div>

          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Count #</TableHead>
                  <TableHead>Location</TableHead>
                  <TableHead>SKUs</TableHead>
                  <TableHead>Net Variance</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-48" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {cycleCounts.map((cc) => {
                  const netVar = cc.lines.reduce((s, l) => s + (l.variance || 0), 0)
                  return (
                    <TableRow key={cc.id}>
                      <TableCell className="font-mono text-xs">{cc.count_number}</TableCell>
                      <TableCell>{cc.location?.code ?? '—'}</TableCell>
                      <TableCell>{cc.lines.length}</TableCell>
                      <TableCell className={netVar !== 0 ? 'font-semibold text-amber-600' : 'text-muted-foreground'}>
                        {netVar > 0 ? `+${netVar}` : netVar}
                      </TableCell>
                      <TableCell>
                        <Badge variant={cc.status === 'approved' ? 'default' : 'secondary'}>
                          {cc.status.replace(/_/g, ' ')}
                        </Badge>
                      </TableCell>
                      <TableCell className="flex justify-end gap-1">
                        {['draft', 'in_progress', 'pending_approval'].includes(cc.status) && (
                          <>
                            <Button size="sm" variant="outline" onClick={() => openCycleCountEditor(cc)}>
                              Enter counts
                            </Button>
                            <Button size="sm" onClick={() => approveCycleCount(cc.id)}>
                              Approve
                            </Button>
                          </>
                        )}
                      </TableCell>
                    </TableRow>
                  )
                })}
                {cycleCounts.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                      No cycle counts created yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* ─── MODALS ───────────────────────────────────────────────────── */}

      {/* New Location */}
      <Dialog open={locOpen} onOpenChange={setLocOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New Warehouse Location</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateLocation} className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Name</Label>
                <Input value={locName} onChange={(e) => setLocName(e.target.value)} required placeholder="Mumbai Hub" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Code</Label>
                <Input value={locCode} onChange={(e) => setLocCode(e.target.value)} required placeholder="BOM-01" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>City</Label>
                <Input value={locCity} onChange={(e) => setLocCity(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>State</Label>
                <Input value={locState} onChange={(e) => setLocState(e.target.value)} />
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={locDefault} onCheckedChange={(c) => setLocDefault(Boolean(c))} />
              Set as default fulfillment location
            </label>
            <DialogFooter>
              <Button type="submit" disabled={savingLoc}>
                {savingLoc ? 'Saving…' : 'Create location'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Request Transfer */}
      <Dialog open={trfOpen} onOpenChange={setTrfOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Request Stock Transfer</DialogTitle>
            <DialogDescription>
              Dispatching deducts from source sellable stock and marks units in-transit until received at destination.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateTransfer} className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>From Location</Label>
                <Select value={trfFrom} onValueChange={(v) => setTrfFrom(v ?? '')}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {locations.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name} ({l.code})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>To Location</Label>
                <Select value={trfTo} onValueChange={(v) => setTrfTo(v ?? '')}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {locations.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name} ({l.code})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Variant</Label>
              <Select value={trfVariant} onValueChange={(v) => setTrfVariant(v ?? '')}>
                <SelectTrigger>
                  <SelectValue placeholder="Choose variant" />
                </SelectTrigger>
                <SelectContent>
                  {variants.map((v) => (
                    <SelectItem key={v.id} value={v.id}>
                      {variantLabel(v)} (ATS: {v.available})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Quantity</Label>
              <Input type="number" min={1} value={trfQty} onChange={(e) => setTrfQty(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Note</Label>
              <Input value={trfNote} onChange={(e) => setTrfNote(e.target.value)} placeholder="Optional transfer note" />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingTrf}>
                {savingTrf ? 'Requesting…' : 'Create transfer'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Add Supplier */}
      <Dialog open={supOpen} onOpenChange={setSupOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add Supplier</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateSupplier} className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Supplier Name</Label>
                <Input value={supName} onChange={(e) => setSupName(e.target.value)} required />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Code</Label>
                <Input value={supCode} onChange={(e) => setSupCode(e.target.value)} placeholder="SUP-01" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Contact Person</Label>
                <Input value={supContact} onChange={(e) => setSupContact(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Phone</Label>
                <Input value={supPhone} onChange={(e) => setSupPhone(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Email</Label>
                <Input type="email" value={supEmail} onChange={(e) => setSupEmail(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Lead Time (days)</Label>
                <Input type="number" min={1} value={supLeadDays} onChange={(e) => setSupLeadDays(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Payment Terms</Label>
              <Input value={supTerms} onChange={(e) => setSupTerms(e.target.value)} placeholder="e.g. Net 30" />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingSup}>
                {savingSup ? 'Saving…' : 'Create supplier'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* New Purchase Order */}
      <Dialog open={poOpen} onOpenChange={setPoOpen}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>New Purchase Order</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreatePo} className="flex flex-col gap-4">
            <div className="grid grid-cols-3 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Supplier</Label>
                <Select value={poSupplierId} onValueChange={(v) => setPoSupplierId(v ?? '')}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {suppliers.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Receiving Warehouse</Label>
                <Select value={poLocationId} onValueChange={(v) => setPoLocationId(v ?? '')}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {locations.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name} ({l.code})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Expected Date</Label>
                <Input type="date" value={poExpectedDate} onChange={(e) => setPoExpectedDate(e.target.value)} />
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Label>Order Lines</Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setPoLines((prev) => [...prev, { variant_id: '', ordered_qty: '10', unit_cost: '0' }])}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add line
                </Button>
              </div>
              {poLines.map((line, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2">
                  <div className="col-span-6">
                    <Select
                      value={line.variant_id}
                      onValueChange={(v) =>
                        setPoLines((prev) => prev.map((x, i) => (i === idx ? { ...x, variant_id: v ?? '' } : x)))
                      }
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="Choose variant" />
                      </SelectTrigger>
                      <SelectContent>
                        {variants.map((v) => (
                          <SelectItem key={v.id} value={v.id}>
                            {variantLabel(v)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="col-span-3">
                    <Input
                      type="number"
                      min={1}
                      placeholder="Qty"
                      value={line.ordered_qty}
                      onChange={(e) =>
                        setPoLines((prev) => prev.map((x, i) => (i === idx ? { ...x, ordered_qty: e.target.value } : x)))
                      }
                    />
                  </div>
                  <div className="col-span-2">
                    <Input
                      type="number"
                      min={0}
                      placeholder="Unit cost"
                      value={line.unit_cost}
                      onChange={(e) =>
                        setPoLines((prev) => prev.map((x, i) => (i === idx ? { ...x, unit_cost: e.target.value } : x)))
                      }
                    />
                  </div>
                  <div className="col-span-1 flex justify-end">
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      disabled={poLines.length === 1}
                      onClick={() => setPoLines((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>Notes</Label>
              <Textarea rows={2} value={poNotes} onChange={(e) => setPoNotes(e.target.value)} />
            </div>

            <DialogFooter>
              <Button type="submit" disabled={savingPo}>
                {savingPo ? 'Creating…' : 'Create draft PO'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* New GRN */}
      <Dialog open={grnOpen} onOpenChange={setGrnOpen}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Record Goods Received Note (GRN)</DialogTitle>
            <DialogDescription>
              Stock increases only when the GRN is accepted. Damaged units are recorded in the damaged bucket.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateGrn} className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Purchase Order</Label>
                <Select value={grnPoId} onValueChange={(v) => v && selectPoForGrn(v)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {receivablePos.map((po) => (
                      <SelectItem key={po.id} value={po.id}>
                        {po.po_number} · {po.supplier?.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Supplier Batch / Lot #</Label>
                <Input value={grnBatch} onChange={(e) => setGrnBatch(e.target.value)} placeholder="Optional batch ref" />
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <Label>Received Quantities</Label>
              {grnLineInputs.map((l, idx) => (
                <div key={l.purchase_order_line_id} className="grid grid-cols-12 items-center gap-2 rounded-md border p-2 text-xs">
                  <div className="col-span-6">
                    <div className="font-medium">{l.label}</div>
                    <div className="text-muted-foreground">Remaining on PO: {l.remaining}</div>
                  </div>
                  <div className="col-span-3">
                    <Label className="text-[11px] text-muted-foreground">Good Qty</Label>
                    <Input
                      type="number"
                      min={0}
                      value={l.received_qty}
                      onChange={(e) =>
                        setGrnLineInputs((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, received_qty: e.target.value } : x))
                        )
                      }
                    />
                  </div>
                  <div className="col-span-3">
                    <Label className="text-[11px] text-muted-foreground">Damaged Qty</Label>
                    <Input
                      type="number"
                      min={0}
                      value={l.damaged_qty}
                      onChange={(e) =>
                        setGrnLineInputs((prev) =>
                          prev.map((x, i) => (i === idx ? { ...x, damaged_qty: e.target.value } : x))
                        )
                      }
                    />
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>Notes</Label>
              <Input value={grnNotes} onChange={(e) => setGrnNotes(e.target.value)} />
            </div>

            <DialogFooter>
              <Button type="submit" disabled={savingGrn}>
                {savingGrn ? 'Saving…' : 'Create GRN draft'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* New Cycle Count */}
      <Dialog open={ccOpen} onOpenChange={setCcOpen}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Create Cycle Count Sheet</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCreateCycleCount} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label>Warehouse Location</Label>
              <Select value={ccLocationId} onValueChange={(v) => setCcLocationId(v ?? '')}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {locations.map((l) => (
                    <SelectItem key={l.id} value={l.id}>
                      {l.name} ({l.code})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Select Variants to Count ({ccSelectedVariants.size} selected)</Label>
              <div className="max-h-56 overflow-y-auto rounded-md border p-2">
                {variants.map((v) => (
                  <label key={v.id} className="flex cursor-pointer items-center gap-2 py-1 text-xs">
                    <Checkbox
                      checked={ccSelectedVariants.has(v.id)}
                      onCheckedChange={(checked) =>
                        setCcSelectedVariants((prev) => {
                          const next = new Set(prev)
                          if (checked) next.add(v.id)
                          else next.delete(v.id)
                          return next
                        })
                      }
                    />
                    <span>
                      {variantLabel(v)} — {v.stock_quantity} on hand
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Notes</Label>
              <Input value={ccNotes} onChange={(e) => setCcNotes(e.target.value)} />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingCc}>
                {savingCc ? 'Creating…' : 'Create count sheet'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Enter Cycle Count Quantities */}
      <Dialog open={editingCc !== null} onOpenChange={(next) => !next && setEditingCc(null)}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Enter Cycle Count — {editingCc?.count_number}</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            {editingCc?.lines.map((l) => {
              const counted = Number(ccCountEdits[l.id] ?? l.expected_qty)
              const variance = counted - l.expected_qty
              return (
                <div key={l.id} className="grid grid-cols-12 items-center gap-2 rounded-md border p-2 text-xs">
                  <div className="col-span-6 font-medium">{variantLabel(l.variant)}</div>
                  <div className="col-span-2 text-muted-foreground">Expected: {l.expected_qty}</div>
                  <div className="col-span-2">
                    <Input
                      type="number"
                      min={0}
                      value={ccCountEdits[l.id] ?? ''}
                      onChange={(e) => setCcCountEdits((prev) => ({ ...prev, [l.id]: e.target.value }))}
                    />
                  </div>
                  <div className="col-span-2 text-right font-semibold">
                    Var: {variance > 0 ? `+${variance}` : variance}
                  </div>
                </div>
              )
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => saveCycleCountLines(false)}>
              Save draft
            </Button>
            <Button onClick={() => saveCycleCountLines(true)}>Submit for approval</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
