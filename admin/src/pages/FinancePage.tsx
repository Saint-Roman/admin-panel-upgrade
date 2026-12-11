import { useMemo, useState, type FormEvent } from 'react'
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'
import { Download, Plus, CheckCircle2, XCircle } from 'lucide-react'

interface SettlementBatch {
  id: string
  gateway: string
  settlement_id: string
  settlement_date: string
  gross_amount: number
  fees: number
  tax_on_fees: number
  net_amount: number
  utr: string | null
  status: string
  discrepancy_amount: number
}

interface CodRemittance {
  id: string
  courier: string
  remittance_id: string
  remittance_date: string
  expected_amount: number
  received_amount: number
  shortage_amount: number
  utr: string | null
  status: string
}

interface RefundRow {
  id: string
  order_id: string
  gateway: string
  gateway_refund_id: string | null
  amount: number
  reason: string | null
  status: string
  approval_status: string
  requested_by: string | null
  approved_by: string | null
  created_at: string
  order: { order_number: string; customer_name: string } | null
}

interface Summary {
  totalRevenue: number
  totalRefunds: number
  netRevenue: number
  orderCount: number
  averageOrderValue: number
  pendingReturns: number
  ordersByStatus: Record<string, number>
  revenueBridge: {
    gmv: number
    cancellations: number
    discounts: number
    refunds: number
    netSales: number
    shippingCollected: number
    taxCollected: number
  }
  contribution: {
    netSales: number
    cogs: number
    grossMargin: number
    grossMarginPct: number
    paymentFees: number
    forwardShippingCost: number
    reverseLogisticsCost: number
    contributionBeforeMarketing: number
    contributionPct: number
  }
  reconciliation: {
    settlements: SettlementBatch[]
    codRemittances: CodRemittance[]
  }
  refreshedAt: string
}

type TabKey = 'overview' | 'settlements' | 'cod' | 'refunds'

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-xs font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-2xl font-semibold">{value}</p>
        {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
      </CardContent>
    </Card>
  )
}

export function FinancePage() {
  const [tab, setTab] = useState<TabKey>('overview')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  const queryPath = useMemo(() => {
    const usp = new URLSearchParams()
    if (dateFrom) usp.set('date_from', dateFrom)
    if (dateTo) usp.set('date_to', dateTo)
    const qs = usp.toString()
    return `/finance/summary${qs ? `?${qs}` : ''}`
  }, [dateFrom, dateTo])

  const { data, loading, error, refetch } = useApiResource<Summary>(queryPath)
  const refundsRes = useApiResource<{ refunds: RefundRow[]; approval_threshold: number }>('/payments/refunds')
  const paymentConfig = useApiResource<{ configured: boolean; key_id: string | null }>('/payments/config')

  // Add settlement modal
  const [settlementOpen, setSettlementOpen] = useState(false)
  const [sId, setSId] = useState('')
  const [sDate, setSDate] = useState(new Date().toISOString().slice(0, 10))
  const [sGross, setSGross] = useState('')
  const [sFees, setSFees] = useState('0')
  const [sNet, setSNet] = useState('')
  const [sUtr, setSUtr] = useState('')
  const [savingSettlement, setSavingSettlement] = useState(false)

  // Add COD remittance modal
  const [codOpen, setCodOpen] = useState(false)
  const [cCourier, setCCourier] = useState('Shiprocket')
  const [cId, setCId] = useState('')
  const [cDate, setCDate] = useState(new Date().toISOString().slice(0, 10))
  const [cExpected, setCExpected] = useState('')
  const [cReceived, setCReceived] = useState('')
  const [cUtr, setCUtr] = useState('')
  const [savingCod, setSavingCod] = useState(false)

  async function handleExportGstRegister() {
    try {
      const usp = new URLSearchParams()
      if (dateFrom) usp.set('date_from', dateFrom)
      if (dateTo) usp.set('date_to', dateTo)
      const qs = usp.toString()
      const res: { rows: Record<string, unknown>[] } = await apiFetch(`/finance/gst-register${qs ? `?${qs}` : ''}`)
      const cols = [
        'invoice_number', 'invoice_date', 'customer_name', 'state', 'product_name',
        'hsn_code', 'quantity', 'taxable_value', 'gst_percent', 'cgst', 'sgst', 'total_gst', 'line_total', 'payment_method',
      ]
      const header = cols.join(',')
      const body = (res.rows || []).map((r) =>
        cols.map((k) => `"${String(r[k] ?? '').replace(/"/g, '""')}"`).join(',')
      )
      const csv = [header, ...body].join('\n')
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `gst-invoice-register-${new Date().toISOString().slice(0, 10)}.csv`
      a.click()
      URL.revokeObjectURL(url)
      toast.success(`Exported ${res.rows.length} GST invoice lines`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'GST export failed')
    }
  }

  async function handleAddSettlement(e: FormEvent) {
    e.preventDefault()
    setSavingSettlement(true)
    try {
      await apiFetch('/finance/settlements', {
        method: 'POST',
        body: JSON.stringify({
          settlement_id: sId,
          settlement_date: sDate,
          gross_amount: Number(sGross) || 0,
          fees: Number(sFees) || 0,
          net_amount: Number(sNet) || Math.max(0, (Number(sGross) || 0) - (Number(sFees) || 0)),
          utr: sUtr || null,
          status: sUtr ? 'reconciled' : 'pending',
        }),
      })
      toast.success('Settlement batch recorded')
      setSettlementOpen(false)
      setSId('')
      setSGross('')
      setSNet('')
      setSUtr('')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save settlement')
    } finally {
      setSavingSettlement(false)
    }
  }

  async function handleAddCod(e: FormEvent) {
    e.preventDefault()
    setSavingCod(true)
    try {
      await apiFetch('/finance/cod-remittances', {
        method: 'POST',
        body: JSON.stringify({
          courier: cCourier,
          remittance_id: cId,
          remittance_date: cDate,
          expected_amount: Number(cExpected) || 0,
          received_amount: Number(cReceived) || 0,
          utr: cUtr || null,
        }),
      })
      toast.success('COD remittance recorded')
      setCodOpen(false)
      setCId('')
      setCExpected('')
      setCReceived('')
      setCUtr('')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save COD remittance')
    } finally {
      setSavingCod(false)
    }
  }

  async function handleRefundDecision(id: string, decision: 'approve' | 'reject') {
    try {
      await apiFetch(`/payments/refund/${id}/${decision}`, {
        method: 'POST',
        body: JSON.stringify(decision === 'reject' ? { reason: 'Rejected in Finance console' } : {}),
      })
      toast.success(`Refund ${decision === 'approve' ? 'approved' : 'rejected'}`)
      refundsRes.refetch()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${decision} refund`)
    }
  }

  const pendingApprovals = (refundsRes.data?.refunds || []).filter((r) => r.approval_status === 'pending').length

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-semibold">Finance &amp; Unit Economics</h1>
            {paymentConfig.data && (
              <Badge variant={paymentConfig.data.configured ? 'default' : 'secondary'}>
                {paymentConfig.data.configured
                  ? paymentConfig.data.key_id?.startsWith('rzp_live_')
                    ? 'Razorpay Live Connected'
                    : 'Razorpay Test Connected'
                  : 'Razorpay Unconfigured'}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            Revenue bridge (zero double-deduction), operational contribution margin, settlements, COD remittances, and GST register.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-36" />
          <span className="text-xs text-muted-foreground">to</span>
          <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-36" />
          <Button variant="outline" size="sm" onClick={handleExportGstRegister}>
            <Download className="mr-1.5 size-4" />
            GST Register CSV
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 border-b pb-2">
        <Button size="sm" variant={tab === 'overview' ? 'default' : 'outline'} onClick={() => setTab('overview')}>
          Revenue Bridge &amp; Margin
        </Button>
        <Button size="sm" variant={tab === 'settlements' ? 'default' : 'outline'} onClick={() => setTab('settlements')}>
          Gateway Settlements ({data?.reconciliation.settlements.length ?? 0})
        </Button>
        <Button size="sm" variant={tab === 'cod' ? 'default' : 'outline'} onClick={() => setTab('cod')}>
          COD Remittances ({data?.reconciliation.codRemittances.length ?? 0})
        </Button>
        <Button size="sm" variant={tab === 'refunds' ? 'default' : 'outline'} onClick={() => setTab('refunds')}>
          Refunds &amp; Approvals {pendingApprovals > 0 && <Badge variant="destructive" className="ml-1.5">{pendingApprovals}</Badge>}
        </Button>
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && <p className="text-sm text-destructive">Couldn&apos;t load finance summary.</p>}

      {data && tab === 'overview' && (
        <>
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-5">
            <StatCard label="GMV" value={formatCurrency(data.revenueBridge.gmv)} />
            <StatCard label="Net Sales" value={formatCurrency(data.revenueBridge.netSales)} />
            <StatCard label="Total Refunds" value={formatCurrency(data.revenueBridge.refunds)} />
            <StatCard
              label="Contribution Margin"
              value={formatCurrency(data.contribution.contributionBeforeMarketing)}
              sub={`${data.contribution.contributionPct}% of Net Sales`}
            />
            <StatCard label="Avg. Order Value" value={formatCurrency(data.averageOrderValue)} sub={`${data.pendingReturns} pending returns`} />
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader><CardTitle>Revenue Bridge</CardTitle></CardHeader>
              <CardContent>
                <Table>
                  <TableBody>
                    <TableRow><TableCell>Gross Merchandise Value (GMV)</TableCell><TableCell className="text-right font-medium">{formatCurrency(data.revenueBridge.gmv)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: Cancellations</TableCell><TableCell className="text-right text-destructive">-{formatCurrency(data.revenueBridge.cancellations)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: Discounts / Coupons</TableCell><TableCell className="text-right text-destructive">-{formatCurrency(data.revenueBridge.discounts)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: Deduplicated Refunds</TableCell><TableCell className="text-right text-destructive">-{formatCurrency(data.revenueBridge.refunds)}</TableCell></TableRow>
                    <TableRow className="font-semibold"><TableCell>Net Sales</TableCell><TableCell className="text-right">{formatCurrency(data.revenueBridge.netSales)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-xs text-muted-foreground">Memo: GST Collected (incl.)</TableCell><TableCell className="text-right text-xs text-muted-foreground">{formatCurrency(data.revenueBridge.taxCollected)}</TableCell></TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle>Operational Contribution View</CardTitle></CardHeader>
              <CardContent>
                <Table>
                  <TableBody>
                    <TableRow><TableCell>Net Sales</TableCell><TableCell className="text-right font-medium">{formatCurrency(data.contribution.netSales)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: COGS (Product Cost)</TableCell><TableCell className="text-right">-{formatCurrency(data.contribution.cogs)}</TableCell></TableRow>
                    <TableRow><TableCell>Gross Margin ({data.contribution.grossMarginPct}%)</TableCell><TableCell className="text-right font-medium">{formatCurrency(data.contribution.grossMargin)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: Payment Gateway Fees</TableCell><TableCell className="text-right">-{formatCurrency(data.contribution.paymentFees)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: Forward Shipping</TableCell><TableCell className="text-right">-{formatCurrency(data.contribution.forwardShippingCost)}</TableCell></TableRow>
                    <TableRow><TableCell className="text-muted-foreground">Less: Reverse / RTO Logistics</TableCell><TableCell className="text-right">-{formatCurrency(data.contribution.reverseLogisticsCost)}</TableCell></TableRow>
                    <TableRow className="font-semibold"><TableCell>Contribution Before Marketing ({data.contribution.contributionPct}%)</TableCell><TableCell className="text-right">{formatCurrency(data.contribution.contributionBeforeMarketing)}</TableCell></TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </>
      )}

      {data && tab === 'settlements' && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle>Razorpay / Gateway Settlement Reconciliation</CardTitle>
            <Button size="sm" onClick={() => setSettlementOpen(true)}>
              <Plus className="mr-1 size-4" /> Record Settlement
            </Button>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Settlement ID</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead>Gross</TableHead>
                  <TableHead>Fees</TableHead>
                  <TableHead>Net Credited</TableHead>
                  <TableHead>UTR</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.reconciliation.settlements.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-mono text-xs">{s.settlement_id}</TableCell>
                    <TableCell>{s.settlement_date}</TableCell>
                    <TableCell>{formatCurrency(s.gross_amount)}</TableCell>
                    <TableCell>{formatCurrency(s.fees)}</TableCell>
                    <TableCell className="font-medium">{formatCurrency(s.net_amount)}</TableCell>
                    <TableCell className="font-mono text-xs">{s.utr || '—'}</TableCell>
                    <TableCell><Badge variant={s.status === 'reconciled' ? 'default' : 'secondary'}>{s.status}</Badge></TableCell>
                  </TableRow>
                ))}
                {data.reconciliation.settlements.length === 0 && (
                  <TableRow><TableCell colSpan={7} className="text-center text-muted-foreground">No settlement batches recorded yet.</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {data && tab === 'cod' && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle>COD Courier Remittance Reconciliation</CardTitle>
            <Button size="sm" onClick={() => setCodOpen(true)}>
              <Plus className="mr-1 size-4" /> Record COD Remittance
            </Button>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Remittance ID</TableHead>
                  <TableHead>Courier</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead>Expected</TableHead>
                  <TableHead>Received</TableHead>
                  <TableHead>Shortage</TableHead>
                  <TableHead>UTR</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.reconciliation.codRemittances.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="font-mono text-xs">{c.remittance_id}</TableCell>
                    <TableCell>{c.courier}</TableCell>
                    <TableCell>{c.remittance_date}</TableCell>
                    <TableCell>{formatCurrency(c.expected_amount)}</TableCell>
                    <TableCell className="font-medium">{formatCurrency(c.received_amount)}</TableCell>
                    <TableCell className={c.shortage_amount > 0 ? 'text-destructive font-medium' : ''}>
                      {formatCurrency(c.shortage_amount)}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{c.utr || '—'}</TableCell>
                    <TableCell><Badge variant={c.status === 'reconciled' ? 'default' : c.status === 'discrepancy' ? 'destructive' : 'secondary'}>{c.status}</Badge></TableCell>
                  </TableRow>
                ))}
                {data.reconciliation.codRemittances.length === 0 && (
                  <TableRow><TableCell colSpan={8} className="text-center text-muted-foreground">No COD remittances recorded yet.</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {tab === 'refunds' && (
        <Card>
          <CardHeader>
            <CardTitle>
              Refunds Register &amp; Maker-Checker Queue
              {refundsRes.data && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  (Approval threshold: {formatCurrency(refundsRes.data.approval_threshold)})
                </span>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Order</TableHead>
                  <TableHead>Gateway / Ref</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Requested By</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Approval</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(refundsRes.data?.refunds || []).map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-medium">{r.order?.order_number ?? '—'}</TableCell>
                    <TableCell className="text-xs">
                      <span className="uppercase">{r.gateway}</span>
                      {r.gateway_refund_id && <div className="font-mono text-muted-foreground">{r.gateway_refund_id}</div>}
                    </TableCell>
                    <TableCell className="font-medium">{formatCurrency(r.amount)}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{r.requested_by || '—'}</TableCell>
                    <TableCell><Badge variant={r.status === 'processed' ? 'default' : r.status === 'failed' || r.status === 'rejected' ? 'destructive' : 'secondary'}>{r.status.replace(/_/g, ' ')}</Badge></TableCell>
                    <TableCell>
                      {r.approval_status === 'pending' ? (
                        <div className="flex items-center gap-1">
                          <Button size="sm" variant="outline" onClick={() => handleRefundDecision(r.id, 'approve')}>
                            <CheckCircle2 className="mr-1 size-3.5 text-green-600" /> Approve
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => handleRefundDecision(r.id, 'reject')}>
                            <XCircle className="mr-1 size-3.5 text-destructive" /> Reject
                          </Button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground capitalize">
                          {r.approval_status.replace(/_/g, ' ')}{r.approved_by ? ` (${r.approved_by})` : ''}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
                {(refundsRes.data?.refunds || []).length === 0 && (
                  <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground">No refunds recorded yet.</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Settlement Dialog */}
      <Dialog open={settlementOpen} onOpenChange={setSettlementOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Record Gateway Settlement Batch</DialogTitle></DialogHeader>
          <form onSubmit={handleAddSettlement} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label>Settlement ID</Label>
              <Input value={sId} onChange={(e) => setSId(e.target.value)} required placeholder="setl_..." />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Date</Label>
                <Input type="date" value={sDate} onChange={(e) => setSDate(e.target.value)} required />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Bank UTR</Label>
                <Input value={sUtr} onChange={(e) => setSUtr(e.target.value)} placeholder="Optional" />
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Gross (₹)</Label>
                <Input type="number" value={sGross} onChange={(e) => setSGross(e.target.value)} required />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Fees (₹)</Label>
                <Input type="number" value={sFees} onChange={(e) => setSFees(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Net (₹)</Label>
                <Input type="number" value={sNet} onChange={(e) => setSNet(e.target.value)} placeholder="Auto" />
              </div>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingSettlement}>{savingSettlement ? 'Saving…' : 'Save batch'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* COD Remittance Dialog */}
      <Dialog open={codOpen} onOpenChange={setCodOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Record COD Courier Remittance</DialogTitle></DialogHeader>
          <form onSubmit={handleAddCod} className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Courier</Label>
                <Input value={cCourier} onChange={(e) => setCCourier(e.target.value)} required />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Remittance ID</Label>
                <Input value={cId} onChange={(e) => setCId(e.target.value)} required placeholder="REM-..." />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Date</Label>
                <Input type="date" value={cDate} onChange={(e) => setCDate(e.target.value)} required />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Bank UTR</Label>
                <Input value={cUtr} onChange={(e) => setCUtr(e.target.value)} placeholder="Optional" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>Expected COD (₹)</Label>
                <Input type="number" value={cExpected} onChange={(e) => setCExpected(e.target.value)} required />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>Received COD (₹)</Label>
                <Input type="number" value={cReceived} onChange={(e) => setCReceived(e.target.value)} required />
              </div>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingCod}>{savingCod ? 'Saving…' : 'Save remittance'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
