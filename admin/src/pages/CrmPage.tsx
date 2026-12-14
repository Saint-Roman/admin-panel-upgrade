import { Fragment, useMemo, useState, type FormEvent } from 'react'
import { Crown, RefreshCw, Search, Sparkles, UserCheck, UserPlus, UserX, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'

interface Overview {
  total_customers: number
  new_customers: number
  returning_customers: number
  active_customers: number
  inactive_customers: number
  high_value_customers: number
}

interface CrmCustomer {
  id: string
  name: string
  email: string | null
  phone: string | null
  address_summary: string | null
  order_count: number
  net_spend: number
  average_order_value: number
  last_active_date: string | null
  last_order_date: string | null
  status: 'active' | 'inactive'
  auto_segments: string[]
  created_at: string
}

interface AutoSegment {
  id: string
  name: string
  rule: string
  member_count: number
}

interface CustomSegment {
  id: string
  name: string
  description: string | null
  min_orders: number
  min_spend: number
  member_count: number
  members: { id: string; name: string; email: string | null; order_count: number; net_spend: number }[]
}

interface CrmProfile {
  customer: CrmCustomer & { notes?: string | null }
  metrics: {
    order_count: number
    net_spend: number
    total_refunded: number
    average_order_value: number
    first_order_date: string | null
    last_order_date: string | null
    last_active_date: string | null
    status: string
    auto_segments: string[]
  }
  most_purchased_products: { product_id: string | null; product_name: string; units: number; total_spent: number }[]
  orders: { id: string; order_number: string; status: string; total: number; created_at: string }[]
  returns: { id: string; status: string; refund_amount: number; reason?: string | null; created_at: string }[]
  tickets: { id: string; ticket_number: string; subject: string; status: string; created_at: string }[]
  custom_segments: { id: string; name: string }[]
  consent: {
    email_marketing_consent: boolean
    whatsapp_marketing_consent: boolean
    sms_marketing_consent: boolean
    whatsapp_opted_out: boolean
    transactional_enabled: boolean
    consent_updated_at: string | null
  }
}

function StatCard({ label, value, icon: Icon, accent }: { label: string; value: number; icon: typeof Users; accent?: string }) {
  return (
    <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
      <CardContent className="flex items-center justify-between p-4">
        <div>
          <p className="text-xs text-muted-foreground">{label}</p>
          <p className={`mt-1 text-2xl font-bold ${accent ?? 'text-foreground'}`}>{value}</p>
        </div>
        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-4 w-4" />
        </div>
      </CardContent>
    </Card>
  )
}

export function CrmPage() {
  const [tab, setTab] = useState<'directory' | 'segments'>('directory')

  // Directory filters
  const [search, setSearch] = useState('')
  const [segmentFilter, setSegmentFilter] = useState('all')
  const [minSpend, setMinSpend] = useState('')
  const [minOrders, setMinOrders] = useState('')
  const [regFrom, setRegFrom] = useState('')
  const [activeFrom, setActiveFrom] = useState('')
  const [sort, setSort] = useState('newest')
  const [page, setPage] = useState(1)

  const dirPath = useMemo(() => {
    const p = new URLSearchParams()
    if (search.trim()) p.set('search', search.trim())
    if (segmentFilter !== 'all') p.set('segment', segmentFilter)
    if (minSpend) p.set('min_spend', minSpend)
    if (minOrders) p.set('min_orders', minOrders)
    if (regFrom) p.set('reg_from', regFrom)
    if (activeFrom) p.set('active_from', activeFrom)
    p.set('sort', sort)
    p.set('page', String(page))
    p.set('limit', '15')
    return `/crm/directory?${p.toString()}`
  }, [search, segmentFilter, minSpend, minOrders, regFrom, activeFrom, sort, page])

  const { data: overview, refetch: refetchOverview } = useApiResource<Overview>('/crm/overview')
  const { data: dirData, loading: dirLoading, error: dirError, status: dirStatus, refetch: refetchDir } =
    useApiResource<{
      customers: CrmCustomer[]
      total: number
      page: number
      total_pages: number
      pii_masked?: boolean
    }>(dirPath)
  const { data: segData, loading: segLoading, refetch: refetchSegs } = useApiResource<{
    auto_segments: AutoSegment[]
    segments: CustomSegment[]
    total_customers: number
  }>('/crm/segments')

  // CRM Profile modal
  const [profile, setProfile] = useState<CrmProfile | null>(null)
  const [loadingProfile, setLoadingProfile] = useState(false)
  const [savingConsent, setSavingConsent] = useState(false)

  // Custom Segment modal
  const [segModalOpen, setSegModalOpen] = useState(false)
  const [editingSegId, setEditingSegId] = useState<string | null>(null)
  const [segName, setSegName] = useState('')
  const [segDesc, setSegDesc] = useState('')
  const [segMinOrders, setSegMinOrders] = useState('0')
  const [segMinSpend, setSegMinSpend] = useState('0')
  const [savingSeg, setSavingSeg] = useState(false)
  const [expandedSeg, setExpandedSeg] = useState<string | null>(null)

  function refreshAll() {
    refetchOverview()
    refetchDir()
    refetchSegs()
  }

  async function openProfile(id: string) {
    setLoadingProfile(true)
    try {
      const res = await apiFetch(`/crm/customers/${id}`)
      setProfile(res)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load CRM profile')
    } finally {
      setLoadingProfile(false)
    }
  }

  async function updateConsent(field: string, value: boolean) {
    if (!profile) return
    setSavingConsent(true)
    try {
      await apiFetch(`/customers/${profile.customer.id}/consent`, {
        method: 'PUT',
        body: JSON.stringify({ [field]: value }),
      })
      setProfile({
        ...profile,
        consent: { ...profile.consent, [field]: value, consent_updated_at: new Date().toISOString() },
      })
      toast.success('Communication consent updated')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update consent')
    } finally {
      setSavingConsent(false)
    }
  }

  function openNewSegment() {
    setEditingSegId(null)
    setSegName('')
    setSegDesc('')
    setSegMinOrders('0')
    setSegMinSpend('0')
    setSegModalOpen(true)
  }

  function openEditSegment(seg: CustomSegment) {
    setEditingSegId(seg.id)
    setSegName(seg.name)
    setSegDesc(seg.description ?? '')
    setSegMinOrders(String(seg.min_orders))
    setSegMinSpend(String(seg.min_spend))
    setSegModalOpen(true)
  }

  async function handleSaveSegment(e: FormEvent) {
    e.preventDefault()
    setSavingSeg(true)
    try {
      const payload = {
        name: segName,
        description: segDesc || null,
        min_orders: Number(segMinOrders) || 0,
        min_spend: Number(segMinSpend) || 0,
      }
      if (editingSegId) {
        await apiFetch(`/crm/segments/${editingSegId}`, { method: 'PUT', body: JSON.stringify(payload) })
        toast.success('Segment updated')
      } else {
        await apiFetch('/crm/segments', { method: 'POST', body: JSON.stringify(payload) })
        toast.success('Segment created')
      }
      setSegModalOpen(false)
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save segment')
    } finally {
      setSavingSeg(false)
    }
  }

  async function handleDeleteSegment(seg: CustomSegment) {
    if (!window.confirm(`Delete segment "${seg.name}"?`)) return
    try {
      await apiFetch(`/crm/segments/${seg.id}`, { method: 'DELETE' })
      toast.success('Segment deleted')
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete segment')
    }
  }

  if (!dirLoading && dirError && dirStatus === 403) {
    return (
      <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-6 text-sm text-destructive">
        Permission denied — your role does not have access to CRM.
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">CRM — Customer Relationship Management</h1>
          <p className="text-sm text-muted-foreground">
            Analyze customer lifetime spending, purchasing behaviour, dynamic segments, and communication consent.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={refreshAll}>
            <RefreshCw className="mr-1.5 h-4 w-4" />
            Refresh
          </Button>
          <Button size="sm" onClick={openNewSegment}>
            New Segment
          </Button>
        </div>
      </div>

      {/* 6 Overview Summary Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard label="Total Customers" value={overview?.total_customers ?? 0} icon={Users} />
        <StatCard label="New (30d)" value={overview?.new_customers ?? 0} icon={UserPlus} accent="text-sky-400" />
        <StatCard label="Returning (2+)" value={overview?.returning_customers ?? 0} icon={Sparkles} accent="text-primary" />
        <StatCard label="Active" value={overview?.active_customers ?? 0} icon={UserCheck} accent="text-emerald-400" />
        <StatCard label="Inactive" value={overview?.inactive_customers ?? 0} icon={UserX} accent="text-amber-400" />
        <StatCard label="High-Value" value={overview?.high_value_customers ?? 0} icon={Crown} accent="text-pink-400" />
      </div>

      {/* Tabs */}
      <div className="flex gap-2 border-b border-border pb-3">
        <Button size="sm" variant={tab === 'directory' ? 'default' : 'ghost'} onClick={() => setTab('directory')}>
          Customer CRM Directory
        </Button>
        <Button size="sm" variant={tab === 'segments' ? 'default' : 'ghost'} onClick={() => setTab('segments')}>
          Customer Segmentation ({(segData?.auto_segments.length ?? 0) + (segData?.segments.length ?? 0)})
        </Button>
      </div>

      {/* ─── TAB 1: CRM DIRECTORY ─── */}
      {tab === 'directory' && (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
            <div className="relative lg:col-span-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => { setSearch(e.target.value); setPage(1) }}
                placeholder="Search ID, name, email, phone…"
                className="pl-9"
              />
            </div>
            <Select value={segmentFilter} onValueChange={(v) => { setSegmentFilter(v ?? 'all'); setPage(1) }}>
              <SelectTrigger>
                <SelectValue placeholder="All segments" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All segments</SelectItem>
                {(segData?.auto_segments ?? []).map((s) => (
                  <SelectItem key={s.id} value={s.id}>{s.name} ({s.member_count})</SelectItem>
                ))}
                {(segData?.segments ?? []).map((s) => (
                  <SelectItem key={s.id} value={s.id}>Custom: {s.name} ({s.member_count})</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              type="number"
              min={0}
              placeholder="Min spend (₹)"
              value={minSpend}
              onChange={(e) => { setMinSpend(e.target.value); setPage(1) }}
            />
            <Input
              type="number"
              min={0}
              placeholder="Min orders"
              value={minOrders}
              onChange={(e) => { setMinOrders(e.target.value); setPage(1) }}
            />
            <Select value={sort} onValueChange={(v) => setSort(v ?? 'newest')}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="newest">Newest customer</SelectItem>
                <SelectItem value="highest_spend">Highest spending</SelectItem>
                <SelectItem value="recent_activity">Most recent activity</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <label className="flex items-center gap-1.5">
              <span>Registered from:</span>
              <Input type="date" value={regFrom} onChange={(e) => { setRegFrom(e.target.value); setPage(1) }} className="h-8 w-36 text-xs" />
            </label>
            <label className="flex items-center gap-1.5">
              <span>Active from:</span>
              <Input type="date" value={activeFrom} onChange={(e) => { setActiveFrom(e.target.value); setPage(1) }} className="h-8 w-36 text-xs" />
            </label>
            {(search || segmentFilter !== 'all' || minSpend || minOrders || regFrom || activeFrom) && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSearch('')
                  setSegmentFilter('all')
                  setMinSpend('')
                  setMinOrders('')
                  setRegFrom('')
                  setActiveFrom('')
                  setPage(1)
                }}
              >
                Reset filters
              </Button>
            )}
          </div>

          {dirLoading && <p className="text-sm text-muted-foreground">Loading CRM directory…</p>}
          {dirError && (
            <div className="flex items-center justify-between rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
              <span>Couldn&apos;t load CRM directory: {dirError}</span>
              <Button variant="outline" size="sm" onClick={refetchDir}>Retry</Button>
            </div>
          )}

          {dirData && (
            <>
              <div className="overflow-x-auto rounded-xl border border-border bg-card">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Customer ID</TableHead>
                      <TableHead>Customer</TableHead>
                      <TableHead>Contact</TableHead>
                      <TableHead>Address</TableHead>
                      <TableHead>Total Orders</TableHead>
                      <TableHead>Net Spent</TableHead>
                      <TableHead>Last Active</TableHead>
                      <TableHead>Last Order</TableHead>
                      <TableHead className="text-right">Profile</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {dirData.customers.map((c) => (
                      <TableRow key={c.id} className="cursor-pointer hover:bg-white/[0.02]" onClick={() => openProfile(c.id)}>
                        <TableCell className="font-mono text-xs text-muted-foreground">{c.id.slice(0, 8)}</TableCell>
                        <TableCell>
                          <div className="font-medium">{c.name}</div>
                          <div className="mt-0.5 flex flex-wrap gap-1">
                            {c.auto_segments.slice(0, 2).map((s) => (
                              <Badge key={s} variant="outline" className="text-[10px] capitalize">
                                {s.replace('_', ' ')}
                              </Badge>
                            ))}
                          </div>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          <div>{c.email ?? '—'}</div>
                          <div>{c.phone ?? '—'}</div>
                        </TableCell>
                        <TableCell className="max-w-[180px] truncate text-xs text-muted-foreground" title={c.address_summary || ''}>
                          {c.address_summary ?? '—'}
                        </TableCell>
                        <TableCell>{c.order_count}</TableCell>
                        <TableCell className="font-medium">{formatCurrency(c.net_spend)}</TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {c.last_active_date ? new Date(c.last_active_date).toLocaleDateString('en-IN') : 'Not Available'}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {c.last_order_date ? new Date(c.last_order_date).toLocaleDateString('en-IN') : '—'}
                        </TableCell>
                        <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                          <Button size="sm" variant="ghost" onClick={() => openProfile(c.id)}>
                            View CRM
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                    {dirData.customers.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={9} className="py-8 text-center text-muted-foreground">
                          No customers match these CRM filters.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>

              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  Showing page {dirData.page} of {dirData.total_pages} ({dirData.total} customers)
                </span>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page >= dirData.total_pages}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* ─── TAB 2: SEGMENTATION ─── */}
      {tab === 'segments' && (
        <div className="flex flex-col gap-6">
          <div>
            <h2 className="mb-3 text-sm font-semibold text-muted-foreground uppercase">Automatic Segments (Live Calculated)</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {(segData?.auto_segments ?? []).map((seg) => (
                <Card key={seg.id} className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between">
                      <CardTitle className="text-sm">{seg.name}</CardTitle>
                      <Badge>{seg.member_count}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>{seg.rule}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => {
                        setSegmentFilter(seg.id)
                        setPage(1)
                        setTab('directory')
                      }}
                    >
                      Filter
                    </Button>
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>

          <div>
            <h2 className="mb-3 text-sm font-semibold text-muted-foreground uppercase">Custom Rule Segments</h2>
            {segLoading ? (
              <p className="text-sm text-muted-foreground">Loading segments…</p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-border bg-card">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Segment</TableHead>
                      <TableHead>Rule</TableHead>
                      <TableHead>Members</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(segData?.segments ?? []).map((seg) => (
                      <Fragment key={seg.id}>
                        <TableRow>
                          <TableCell className="font-medium">
                            {seg.name}
                            {seg.description && <span className="block text-xs text-muted-foreground">{seg.description}</span>}
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            ≥ {seg.min_orders} orders · ≥ {formatCurrency(Number(seg.min_spend || 0))} net spend
                          </TableCell>
                          <TableCell>
                            <button
                              type="button"
                              className="font-medium text-primary underline-offset-2 hover:underline"
                              onClick={() => setExpandedSeg(expandedSeg === seg.id ? null : seg.id)}
                            >
                              {seg.member_count} customers
                            </button>
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setSegmentFilter(seg.id)
                                setPage(1)
                                setTab('directory')
                              }}
                            >
                              View
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => openEditSegment(seg)}>
                              Edit
                            </Button>
                            <Button size="sm" variant="ghost" className="text-destructive" onClick={() => handleDeleteSegment(seg)}>
                              Delete
                            </Button>
                          </TableCell>
                        </TableRow>
                        {expandedSeg === seg.id && (
                          <TableRow>
                            <TableCell colSpan={4} className="bg-muted/30">
                              {seg.members.length === 0 ? (
                                <p className="text-xs text-muted-foreground">No matching customers right now.</p>
                              ) : (
                                <ul className="flex flex-col gap-1 text-xs">
                                  {seg.members.map((m) => (
                                    <li key={m.id} className="flex justify-between">
                                      <span>{m.name}{m.email ? ` · ${m.email}` : ''}</span>
                                      <span className="text-muted-foreground">
                                        {m.order_count} orders · {formatCurrency(m.net_spend)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    ))}
                    {(segData?.segments ?? []).length === 0 && (
                      <TableRow>
                        <TableCell colSpan={4} className="py-6 text-center text-muted-foreground">
                          No custom segments yet. Click <strong>New Segment</strong> to create one.
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ─── CUSTOMER CRM PROFILE MODAL ─── */}
      <Dialog open={Boolean(profile) || loadingProfile} onOpenChange={(o) => !o && setProfile(null)}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>CRM Profile — {profile?.customer.name ?? 'Loading…'}</DialogTitle>
          </DialogHeader>
          {loadingProfile && <p className="text-sm text-muted-foreground">Loading CRM profile…</p>}
          {profile && (
            <div className="flex flex-col gap-5 text-sm">
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-border p-3 text-xs sm:grid-cols-4">
                <div>
                  <span className="text-muted-foreground">Customer ID</span>
                  <div className="font-mono font-medium">{profile.customer.id.slice(0, 12)}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">Eligible Orders</span>
                  <div className="text-base font-bold">{profile.metrics.order_count}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">Net Spent</span>
                  <div className="text-base font-bold text-primary">{formatCurrency(profile.metrics.net_spend)}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">Avg. Order Value</span>
                  <div className="text-base font-bold">{formatCurrency(profile.metrics.average_order_value)}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">First Order</span>
                  <div>{profile.metrics.first_order_date ? new Date(profile.metrics.first_order_date).toLocaleDateString('en-IN') : '—'}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">Last Order</span>
                  <div>{profile.metrics.last_order_date ? new Date(profile.metrics.last_order_date).toLocaleDateString('en-IN') : '—'}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">Last Active</span>
                  <div>{profile.metrics.last_active_date ? new Date(profile.metrics.last_active_date).toLocaleDateString('en-IN') : 'Not Available'}</div>
                </div>
                <div>
                  <span className="text-muted-foreground">Refunds Deducted</span>
                  <div>{formatCurrency(profile.metrics.total_refunded)}</div>
                </div>
              </div>

              {/* Segments & Tags */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Segments:</span>
                {profile.metrics.auto_segments.map((s) => (
                  <Badge key={s} variant="outline" className="capitalize">{s.replace('_', ' ')}</Badge>
                ))}
                {profile.custom_segments.map((s) => (
                  <Badge key={s.id}>{s.name}</Badge>
                ))}
              </div>

              {/* Most Purchased Products */}
              <div>
                <p className="mb-2 text-xs font-semibold text-muted-foreground uppercase">Most Purchased Products</p>
                {profile.most_purchased_products.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No eligible product purchases yet.</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {profile.most_purchased_products.map((p) => (
                      <div key={p.product_name} className="flex items-center justify-between rounded-lg border border-border px-3 py-1.5 text-xs">
                        <span className="font-medium">{p.product_name}</span>
                        <span className="text-muted-foreground">{p.units} units · {formatCurrency(p.total_spent)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Consent Management (Promotional separated from Transactional) */}
              <div className="rounded-xl border border-border p-3">
                <p className="mb-2 text-xs font-semibold text-muted-foreground uppercase">Communication Preferences & Consent</p>
                <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={profile.consent.email_marketing_consent}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('email_marketing_consent', Boolean(v))}
                    />
                    <span>Email Marketing Consent</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={profile.consent.whatsapp_marketing_consent}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('whatsapp_marketing_consent', Boolean(v))}
                    />
                    <span>WhatsApp Marketing Consent</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={profile.consent.sms_marketing_consent}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('sms_marketing_consent', Boolean(v))}
                    />
                    <span>SMS Marketing Consent</span>
                  </label>
                  <div className="flex items-center gap-2 text-muted-foreground">
                    <Badge variant="outline" className="text-[10px]">Transactional Active</Badge>
                    <span>Order/shipping alerts (separate from marketing)</span>
                  </div>
                </div>
                {profile.consent.consent_updated_at && (
                  <p className="mt-2 text-[11px] text-muted-foreground">
                    Consent last updated: {new Date(profile.consent.consent_updated_at).toLocaleString('en-IN')}
                  </p>
                )}
              </div>

              {/* Returns & Support Summary */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <p className="mb-1.5 text-xs font-semibold text-muted-foreground uppercase">Returns ({profile.returns.length})</p>
                  {profile.returns.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No returns recorded.</p>
                  ) : (
                    <div className="flex flex-col gap-1 text-xs">
                      {profile.returns.slice(0, 5).map((r) => (
                        <div key={r.id} className="flex justify-between rounded border border-border px-2.5 py-1">
                          <Badge variant="outline">{r.status}</Badge>
                          <span>{formatCurrency(Number(r.refund_amount || 0))}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <p className="mb-1.5 text-xs font-semibold text-muted-foreground uppercase">Support Tickets ({profile.tickets.length})</p>
                  {profile.tickets.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No support tickets.</p>
                  ) : (
                    <div className="flex flex-col gap-1 text-xs">
                      {profile.tickets.slice(0, 5).map((t) => (
                        <div key={t.id} className="flex justify-between rounded border border-border px-2.5 py-1">
                          <span className="truncate">{t.subject}</span>
                          <Badge variant="outline">{t.status}</Badge>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ─── CREATE / EDIT CUSTOM SEGMENT MODAL ─── */}
      <Dialog open={segModalOpen} onOpenChange={setSegModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingSegId ? 'Edit Custom Segment' : 'Create Custom Segment'}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveSegment} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label>Segment name *</Label>
              <Input value={segName} onChange={(e) => setSegName(e.target.value)} required placeholder="e.g. VIP Repeat Buyers" />
            </div>
            <div className="flex flex-col gap-2">
              <Label>Description</Label>
              <Input value={segDesc} onChange={(e) => setSegDesc(e.target.value)} />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="flex flex-col gap-2">
                <Label>Min. eligible orders</Label>
                <Input type="number" min={0} value={segMinOrders} onChange={(e) => setSegMinOrders(e.target.value)} />
              </div>
              <div className="flex flex-col gap-2">
                <Label>Min. net spend (₹)</Label>
                <Input type="number" min={0} value={segMinSpend} onChange={(e) => setSegMinSpend(e.target.value)} />
              </div>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingSeg}>
                {savingSeg ? 'Saving…' : editingSegId ? 'Save changes' : 'Create segment'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
