import { useState, useEffect, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'
import { ExternalLink, Truck, AlertTriangle, BarChart3, Pencil, RefreshCw, MapPin } from 'lucide-react'

interface Rate {
  id: string
  zone_name: string
  min_order: number
  rate: number
  free_above: number | null
  active: boolean
}

interface Shipment {
  id: string
  order_number: string
  customer_name: string
  customer_phone: string | null
  status: string
  payment_method: string | null
  courier: string | null
  tracking_number: string | null
  awb: string | null
  label_url: string | null
  shipment_status: string | null
  provider: string | null
  total: number
  created_at: string
}

interface CourierConfig {
  provider: string
  configured: boolean
  webhook_configured: boolean
  pickup_location: string
}

interface TrackingEvent {
  id: string
  provider_status: string | null
  normalized_status: string
  location: string | null
  description: string | null
  event_time: string
}

interface NdrCase {
  id: string
  order_id: string
  awb: string | null
  courier: string | null
  reason: string
  reason_detail: string | null
  attempt_count: number
  deadline: string | null
  action_taken: string | null
  customer_contact_outcome: string | null
  status: string
  created_at: string
  order: {
    id: string
    order_number: string
    customer_name: string
    customer_phone: string | null
    total: number
    payment_method: string | null
  } | null
}

interface AnalyticsResponse {
  summary: {
    totalShipped: number
    totalDelivered: number
    totalRto: number
    deliveryRate: number
    rtoRate: number
    totalNdr: number
    openNdr: number
    ndrRecoveryRate: number
  }
  scorecard: {
    courier: string
    shipped: number
    delivered: number
    rto: number
    delivery_rate: number
    rto_rate: number
    avg_transit_days: number | null
  }[]
  paymentModeStats: {
    cod: { shipped: number; delivered: number; rto: number }
    prepaid: { shipped: number; delivered: number; rto: number }
  }
  topRtoPincodes: { pincode: string; count: number }[]
}

type TabKey = 'shipments' | 'ndr' | 'analytics' | 'rates'

export function ShippingPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const initialTab = (['shipments', 'ndr', 'analytics', 'rates'].includes(searchParams.get('tab') || '')
    ? searchParams.get('tab')
    : 'shipments') as TabKey

  const [tab, setTab] = useState<TabKey>(initialTab)

  const shipmentsRes = useApiResource<{ shipments: Shipment[]; courier_config: CourierConfig }>('/shipping/shipments')
  const ndrRes = useApiResource<{ cases: NdrCase[] }>('/shipping/ndr')
  const analyticsRes = useApiResource<AnalyticsResponse>('/shipping/analytics')
  const ratesRes = useApiResource<{ rates: Rate[] }>('/shipping/rates')

  // Tracking modal state
  const [trackingOrder, setTrackingOrder] = useState<Shipment | null>(null)
  const [trackingEvents, setTrackingEvents] = useState<TrackingEvent[]>([])
  const [trackingLoading, setTrackingLoading] = useState(false)

  // NDR action modal state
  const [activeNdr, setActiveNdr] = useState<NdrCase | null>(null)
  const [ndrAction, setNdrAction] = useState('reattempt')
  const [ndrOutcome, setNdrOutcome] = useState('')
  const [ndrSaving, setNdrSaving] = useState(false)

  // Rate rule create / edit dialog
  const [rateDialogOpen, setRateDialogOpen] = useState(false)
  const [editingRate, setEditingRate] = useState<Rate | null>(null)
  const [zoneName, setZoneName] = useState('')
  const [minOrder, setMinOrder] = useState('0')
  const [rateVal, setRateVal] = useState('')
  const [freeAbove, setFreeAbove] = useState('')
  const [rateActive, setRateActive] = useState(true)
  const [savingRate, setSavingRate] = useState(false)

  function switchTab(next: TabKey) {
    setTab(next)
    setSearchParams(next === 'shipments' ? {} : { tab: next })
  }

  function openNewRate() {
    setEditingRate(null)
    setZoneName('')
    setMinOrder('0')
    setRateVal('')
    setFreeAbove('')
    setRateActive(true)
    setRateDialogOpen(true)
  }

  function openEditRate(r: Rate) {
    setEditingRate(r)
    setZoneName(r.zone_name)
    setMinOrder(String(r.min_order))
    setRateVal(String(r.rate))
    setFreeAbove(r.free_above != null ? String(r.free_above) : '')
    setRateActive(r.active)
    setRateDialogOpen(true)
  }

  async function handleSaveRate(e: FormEvent) {
    e.preventDefault()
    setSavingRate(true)
    try {
      const payload = {
        zone_name: zoneName,
        min_order: Number(minOrder) || 0,
        rate: Number(rateVal) || 0,
        free_above: freeAbove ? Number(freeAbove) : null,
        active: rateActive,
      }
      if (editingRate) {
        await apiFetch(`/shipping/rates/${editingRate.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        })
        toast.success('Rate rule updated')
      } else {
        await apiFetch('/shipping/rates', {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        toast.success('Rate rule created')
      }
      setRateDialogOpen(false)
      ratesRes.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save rate rule')
    } finally {
      setSavingRate(false)
    }
  }

  async function handleDeleteRate(id: string, zone: string) {
    if (!window.confirm(`Delete rate rule "${zone}"?`)) return
    try {
      await apiFetch(`/shipping/rates/${id}`, { method: 'DELETE' })
      toast.success('Rate rule deleted')
      ratesRes.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete rate')
    }
  }

  async function openTracking(s: Shipment, sync = false) {
    setTrackingOrder(s)
    setTrackingLoading(true)
    try {
      const res: { events: TrackingEvent[] } = await apiFetch(
        `/shipping/shipments/${s.id}/track${sync ? '?sync=true' : ''}`
      )
      setTrackingEvents(res.events || [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load tracking timeline')
    } finally {
      setTrackingLoading(false)
    }
  }

  async function handleNdrSubmit(e: FormEvent) {
    e.preventDefault()
    if (!activeNdr) return
    setNdrSaving(true)
    try {
      await apiFetch(`/shipping/ndr/${activeNdr.id}/action`, {
        method: 'POST',
        body: JSON.stringify({
          action_taken: ndrAction,
          customer_contact_outcome: ndrOutcome || null,
        }),
      })
      toast.success(`NDR action "${ndrAction.replace(/_/g, ' ')}" recorded`)
      setActiveNdr(null)
      setNdrOutcome('')
      ndrRes.refetch()
      analyticsRes.refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to submit NDR action')
    } finally {
      setNdrSaving(false)
    }
  }

  const courierConfigured = shipmentsRes.data?.courier_config?.configured ?? false
  const openNdrCount = (ndrRes.data?.cases || []).filter((c) => c.status === 'open' || c.status === 'action_sent').length

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Shipping, NDR &amp; RTO</h1>
          <p className="text-sm text-muted-foreground">
            Courier-neutral dispatch desk, Shiprocket automation, NDR workbench, and shipping rate rules.
          </p>
        </div>
        <Badge variant={courierConfigured ? 'default' : 'secondary'}>
          {courierConfigured ? 'Shiprocket Connected' : 'Shiprocket Unconfigured (Manual Mode)'}
        </Badge>
      </div>

      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b pb-2">
        <Button size="sm" variant={tab === 'shipments' ? 'default' : 'outline'} onClick={() => switchTab('shipments')}>
          <Truck className="mr-1.5 size-4" />
          Shipments Queue ({shipmentsRes.data?.shipments.length ?? 0})
        </Button>
        <Button size="sm" variant={tab === 'ndr' ? 'default' : 'outline'} onClick={() => switchTab('ndr')}>
          <AlertTriangle className="mr-1.5 size-4" />
          NDR Workbench {openNdrCount > 0 && <Badge variant="destructive" className="ml-1.5">{openNdrCount}</Badge>}
        </Button>
        <Button size="sm" variant={tab === 'analytics' ? 'default' : 'outline'} onClick={() => switchTab('analytics')}>
          <BarChart3 className="mr-1.5 size-4" />
          RTO &amp; Courier Scorecard
        </Button>
        <Button size="sm" variant={tab === 'rates' ? 'default' : 'outline'} onClick={() => switchTab('rates')}>
          <MapPin className="mr-1.5 size-4" />
          Shipping Rates ({ratesRes.data?.rates.length ?? 0})
        </Button>
      </div>

      {/* ── Tab 1: Shipments Queue ── */}
      {tab === 'shipments' && (
        <section className="flex flex-col gap-4">
          {!courierConfigured && shipmentsRes.data && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
              Shiprocket API credentials are not set on the server. Automated booking will return an unconfigured notice (never fake AWBs); you can still record manual courier &amp; AWB numbers below.
            </div>
          )}
          {shipmentsRes.loading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {shipmentsRes.error && <p className="text-sm text-destructive">Couldn&apos;t load shipments.</p>}
          {shipmentsRes.data && (
            <div className="rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Courier</TableHead>
                    <TableHead>AWB / Tracking</TableHead>
                    <TableHead>Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shipmentsRes.data.shipments.map((s) => (
                    <ShipmentRow
                      key={s.id}
                      shipment={s}
                      courierConfigured={courierConfigured}
                      onSaved={shipmentsRes.refetch}
                      onTrack={() => openTracking(s, false)}
                    />
                  ))}
                  {shipmentsRes.data.shipments.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-muted-foreground">
                        No shipments yet. Orders appear here once confirmed or processing.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      )}

      {/* ── Tab 2: NDR Workbench ── */}
      {tab === 'ndr' && (
        <section className="flex flex-col gap-4">
          {ndrRes.loading && <p className="text-sm text-muted-foreground">Loading NDR cases…</p>}
          {ndrRes.error && <p className="text-sm text-destructive">Couldn&apos;t load NDR cases — ensure Phase 23 migration has been applied.</p>}
          {ndrRes.data && (
            <div className="rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order / AWB</TableHead>
                    <TableHead>Customer</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead>Attempts</TableHead>
                    <TableHead>Status / Action</TableHead>
                    <TableHead className="w-28" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {ndrRes.data.cases.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <div className="font-medium">{c.order?.order_number ?? '—'}</div>
                        <div className="text-xs text-muted-foreground">{c.awb || 'No AWB'} · {c.courier || 'Courier'}</div>
                      </TableCell>
                      <TableCell>
                        <div>{c.order?.customer_name ?? '—'}</div>
                        <div className="text-xs text-muted-foreground">{c.order?.customer_phone ?? ''}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="capitalize">{c.reason.replace(/_/g, ' ')}</Badge>
                        {c.reason_detail && <div className="mt-0.5 text-xs text-muted-foreground">{c.reason_detail}</div>}
                      </TableCell>
                      <TableCell>{c.attempt_count}</TableCell>
                      <TableCell>
                        <Badge variant={c.status === 'resolved' ? 'default' : c.status === 'rto' ? 'destructive' : 'secondary'}>
                          {c.status.replace(/_/g, ' ')}
                        </Badge>
                        {c.action_taken && (
                          <div className="mt-0.5 text-xs text-muted-foreground capitalize">
                            Action: {c.action_taken.replace(/_/g, ' ')}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setActiveNdr(c)
                            setNdrAction(c.action_taken || 'reattempt')
                            setNdrOutcome(c.customer_contact_outcome || '')
                          }}
                        >
                          Take action
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {ndrRes.data.cases.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-muted-foreground">
                        No NDR cases. Delivery failure webhooks automatically create actionable cases here.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      )}

      {/* ── Tab 3: RTO Analytics & Courier Scorecard ── */}
      {tab === 'analytics' && (
        <section className="flex flex-col gap-6">
          {analyticsRes.loading && <p className="text-sm text-muted-foreground">Loading analytics…</p>}
          {analyticsRes.data && (
            <>
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <Card>
                  <CardHeader><CardTitle className="text-sm font-normal text-muted-foreground">Total Shipped</CardTitle></CardHeader>
                  <CardContent className="text-2xl font-semibold">{analyticsRes.data.summary.totalShipped}</CardContent>
                </Card>
                <Card>
                  <CardHeader><CardTitle className="text-sm font-normal text-muted-foreground">Delivery Success Rate</CardTitle></CardHeader>
                  <CardContent className="text-2xl font-semibold">{analyticsRes.data.summary.deliveryRate}%</CardContent>
                </Card>
                <Card>
                  <CardHeader><CardTitle className="text-sm font-normal text-muted-foreground">RTO Rate</CardTitle></CardHeader>
                  <CardContent className="text-2xl font-semibold text-destructive">{analyticsRes.data.summary.rtoRate}%</CardContent>
                </Card>
                <Card>
                  <CardHeader><CardTitle className="text-sm font-normal text-muted-foreground">NDR Recovery Rate</CardTitle></CardHeader>
                  <CardContent className="text-2xl font-semibold">{analyticsRes.data.summary.ndrRecoveryRate}%</CardContent>
                </Card>
              </div>

              <Card>
                <CardHeader><CardTitle>Courier Scorecard</CardTitle></CardHeader>
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Courier</TableHead>
                        <TableHead>Shipped</TableHead>
                        <TableHead>Delivered</TableHead>
                        <TableHead>RTO</TableHead>
                        <TableHead>Delivery %</TableHead>
                        <TableHead>RTO %</TableHead>
                        <TableHead>Avg Transit (Days)</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {analyticsRes.data.scorecard.map((c) => (
                        <TableRow key={c.courier}>
                          <TableCell className="font-medium">{c.courier}</TableCell>
                          <TableCell>{c.shipped}</TableCell>
                          <TableCell>{c.delivered}</TableCell>
                          <TableCell>{c.rto}</TableCell>
                          <TableCell>{c.delivery_rate}%</TableCell>
                          <TableCell>{c.rto_rate}%</TableCell>
                          <TableCell>{c.avg_transit_days != null ? `${c.avg_transit_days}d` : '—'}</TableCell>
                        </TableRow>
                      ))}
                      {analyticsRes.data.scorecard.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={7} className="text-center text-muted-foreground">No shipped orders yet.</TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Card>
                  <CardHeader><CardTitle>RTO by Payment Mode</CardTitle></CardHeader>
                  <CardContent>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Mode</TableHead>
                          <TableHead>Shipped</TableHead>
                          <TableHead>Delivered</TableHead>
                          <TableHead>RTO</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        <TableRow>
                          <TableCell className="font-medium">COD</TableCell>
                          <TableCell>{analyticsRes.data.paymentModeStats.cod.shipped}</TableCell>
                          <TableCell>{analyticsRes.data.paymentModeStats.cod.delivered}</TableCell>
                          <TableCell>{analyticsRes.data.paymentModeStats.cod.rto}</TableCell>
                        </TableRow>
                        <TableRow>
                          <TableCell className="font-medium">Prepaid</TableCell>
                          <TableCell>{analyticsRes.data.paymentModeStats.prepaid.shipped}</TableCell>
                          <TableCell>{analyticsRes.data.paymentModeStats.prepaid.delivered}</TableCell>
                          <TableCell>{analyticsRes.data.paymentModeStats.prepaid.rto}</TableCell>
                        </TableRow>
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle>Top RTO PIN Codes</CardTitle></CardHeader>
                  <CardContent>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>PIN Code</TableHead>
                          <TableHead>RTO Count</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {analyticsRes.data.topRtoPincodes.map((p) => (
                          <TableRow key={p.pincode}>
                            <TableCell className="font-mono">{p.pincode}</TableCell>
                            <TableCell>{p.count}</TableCell>
                          </TableRow>
                        ))}
                        {analyticsRes.data.topRtoPincodes.length === 0 && (
                          <TableRow>
                            <TableCell colSpan={2} className="text-center text-muted-foreground">No RTOs recorded.</TableCell>
                          </TableRow>
                        )}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              </div>
            </>
          )}
        </section>
      )}

      {/* ── Tab 4: Shipping Rate Rules (Create, Edit, Delete) ── */}
      {tab === 'rates' && (
        <section className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-medium">Shipping rate rules (applied server-side at checkout)</h2>
            <Button onClick={openNewRate}>New rate rule</Button>
          </div>
          {ratesRes.loading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {ratesRes.error && <p className="text-sm text-destructive">Couldn&apos;t load rates.</p>}
          {ratesRes.data && (
            <div className="rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Zone</TableHead>
                    <TableHead>Subtotal ≥</TableHead>
                    <TableHead>Fee</TableHead>
                    <TableHead>Free above</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-36" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {ratesRes.data.rates.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium">{r.zone_name}</TableCell>
                      <TableCell>{formatCurrency(r.min_order)}</TableCell>
                      <TableCell>{formatCurrency(r.rate)}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {r.free_above != null ? formatCurrency(r.free_above) : '—'}
                      </TableCell>
                      <TableCell>
                        <Badge variant={r.active ? 'default' : 'secondary'}>{r.active ? 'Active' : 'Inactive'}</Badge>
                      </TableCell>
                      <TableCell className="flex items-center gap-1">
                        <Button variant="ghost" size="sm" onClick={() => openEditRate(r)}>
                          <Pencil className="mr-1 size-3.5" />
                          Edit
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => handleDeleteRate(r.id, r.zone_name)}>
                          Delete
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {ratesRes.data.rates.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-muted-foreground">
                        No rate rules yet.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      )}

      {/* Rate Rule Create/Edit Dialog */}
      <Dialog open={rateDialogOpen} onOpenChange={setRateDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingRate ? 'Edit rate rule' : 'New rate rule'}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveRate} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="s-zone">Zone name</Label>
              <Input id="s-zone" value={zoneName} onChange={(e) => setZoneName(e.target.value)} required placeholder="e.g. All India" />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="s-min">Applies when subtotal ≥ (₹)</Label>
              <Input id="s-min" type="number" value={minOrder} onChange={(e) => setMinOrder(e.target.value)} />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="s-rate">Shipping fee (₹)</Label>
              <Input id="s-rate" type="number" value={rateVal} onChange={(e) => setRateVal(e.target.value)} required />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="s-free">Free above (₹, optional)</Label>
              <Input id="s-free" type="number" value={freeAbove} onChange={(e) => setFreeAbove(e.target.value)} />
            </div>
            <div className="flex items-center gap-2">
              <input
                id="s-active"
                type="checkbox"
                checked={rateActive}
                onChange={(e) => setRateActive(e.target.checked)}
                className="size-4"
              />
              <Label htmlFor="s-active">Rule active at checkout</Label>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingRate}>
                {savingRate ? 'Saving…' : editingRate ? 'Save changes' : 'Create'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Tracking Timeline Modal */}
      <Dialog open={trackingOrder !== null} onOpenChange={(open) => !open && setTrackingOrder(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Tracking Timeline — {trackingOrder?.order_number}</DialogTitle>
          </DialogHeader>
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>AWB: <strong className="font-mono text-foreground">{trackingOrder?.awb || 'Not assigned'}</strong></span>
            {trackingOrder?.awb && courierConfigured && (
              <Button size="sm" variant="outline" onClick={() => trackingOrder && openTracking(trackingOrder, true)}>
                <RefreshCw className="mr-1 size-3.5" />
                Sync live
              </Button>
            )}
          </div>
          {trackingLoading ? (
            <p className="text-sm text-muted-foreground">Loading events…</p>
          ) : trackingEvents.length === 0 ? (
            <p className="text-sm text-muted-foreground">No tracking scans recorded yet.</p>
          ) : (
            <div className="flex max-h-80 flex-col gap-2 overflow-y-auto">
              {trackingEvents.map((ev) => (
                <div key={ev.id} className="rounded-md border p-2.5 text-sm">
                  <div className="flex items-center justify-between">
                    <Badge variant="outline" className="capitalize">{ev.normalized_status.replace(/_/g, ' ')}</Badge>
                    <span className="text-xs text-muted-foreground">{new Date(ev.event_time).toLocaleString('en-IN')}</span>
                  </div>
                  {ev.description && <p className="mt-1 text-sm">{ev.description}</p>}
                  {ev.location && <p className="text-xs text-muted-foreground">{ev.location}</p>}
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* NDR Action Modal */}
      <Dialog open={activeNdr !== null} onOpenChange={(open) => !open && setActiveNdr(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>NDR Action — {activeNdr?.order?.order_number}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleNdrSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label>Action to take</Label>
              <Select value={ndrAction} onValueChange={(v) => v && setNdrAction(v)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="reattempt">Request Delivery Reattempt</SelectItem>
                  <SelectItem value="address_correction">Address Correction</SelectItem>
                  <SelectItem value="callback">Schedule Customer Callback</SelectItem>
                  <SelectItem value="hold">Hold at Hub</SelectItem>
                  <SelectItem value="rto">Trigger Return to Origin (RTO)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="ndr-outcome">Customer contact outcome / notes</Label>
              <Textarea
                id="ndr-outcome"
                value={ndrOutcome}
                onChange={(e) => setNdrOutcome(e.target.value)}
                placeholder="e.g. Customer confirmed availability tomorrow 2-5 PM…"
                rows={3}
              />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={ndrSaving}>
                {ndrSaving ? 'Saving…' : 'Submit NDR action'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ShipmentRow({
  shipment,
  courierConfigured,
  onSaved,
  onTrack,
}: {
  shipment: Shipment
  courierConfigured: boolean
  onSaved: () => void
  onTrack: () => void
}) {
  const [courier, setCourier] = useState(shipment.courier ?? '')
  const [tracking, setTracking] = useState(shipment.awb ?? shipment.tracking_number ?? '')
  const [saving, setSaving] = useState(false)
  const [booking, setBooking] = useState(false)

  useEffect(() => {
    setCourier(shipment.courier ?? '')
    setTracking(shipment.awb ?? shipment.tracking_number ?? '')
  }, [shipment.courier, shipment.awb, shipment.tracking_number])

  const dirty = courier !== (shipment.courier ?? '') || tracking !== (shipment.awb ?? shipment.tracking_number ?? '')

  async function handleSave() {
    setSaving(true)
    try {
      await apiFetch(`/shipping/shipments/${shipment.id}`, {
        method: 'PUT',
        body: JSON.stringify({ courier: courier || null, tracking_number: tracking || null }),
      })
      toast.success('Shipment updated')
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update shipment')
    } finally {
      setSaving(false)
    }
  }

  async function handleBook() {
    setBooking(true)
    try {
      const res: { idempotent?: boolean; shipment?: { awb?: string } } = await apiFetch(
        `/shipping/shipments/${shipment.id}/book`,
        { method: 'POST', body: JSON.stringify({}) }
      )
      toast.success(
        res.idempotent
          ? `Active shipment already exists (AWB: ${res.shipment?.awb || 'assigned'})`
          : `Shipment booked${res.shipment?.awb ? ` — AWB ${res.shipment.awb}` : ''}`
      )
      onSaved()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Booking failed')
    } finally {
      setBooking(false)
    }
  }

  return (
    <TableRow>
      <TableCell className="font-medium">
        <div>{shipment.order_number}</div>
        <div className="text-xs text-muted-foreground">{formatCurrency(shipment.total)} · {(shipment.payment_method || 'cod').toUpperCase()}</div>
      </TableCell>
      <TableCell>{shipment.customer_name}</TableCell>
      <TableCell>
        <Badge variant="outline" className="capitalize">{(shipment.shipment_status || shipment.status).replace(/_/g, ' ')}</Badge>
      </TableCell>
      <TableCell>
        <Input value={courier} onChange={(e) => setCourier(e.target.value)} placeholder="Courier" className="h-8 w-32" />
      </TableCell>
      <TableCell>
        <Input value={tracking} onChange={(e) => setTracking(e.target.value)} placeholder="AWB / Tracking #" className="h-8 w-36" />
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1.5">
          {dirty && (
            <Button size="sm" variant="outline" disabled={saving} onClick={handleSave}>
              {saving ? '…' : 'Save'}
            </Button>
          )}
          {!shipment.awb && (
            <Button size="sm" variant={courierConfigured ? 'default' : 'secondary'} disabled={booking} onClick={handleBook}>
              {booking ? 'Booking…' : 'Book Shipment'}
            </Button>
          )}
          {shipment.label_url && (
            <a
              href={shipment.label_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted"
            >
              Label PDF <ExternalLink className="size-3" />
            </a>
          )}
          <Button size="sm" variant="ghost" onClick={onTrack}>
            Track
          </Button>
        </div>
      </TableCell>
    </TableRow>
  )
}
