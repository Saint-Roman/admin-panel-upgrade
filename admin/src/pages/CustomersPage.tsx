import { useMemo, useState, type FormEvent } from 'react'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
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

interface Customer {
  id: string
  name: string
  email: string | null
  phone: string | null
  notes: string | null
  order_count: number
  lifetime_value: number
  status?: 'active' | 'inactive'
  created_at?: string
}

interface DuplicateGroup {
  match_type: 'email' | 'phone'
  match_value: string
  customers: Customer[]
}

interface OrderLineItem {
  id: string
  order_id: string
  order_number: string
  order_date: string
  product_id: string
  sku: string | null
  product_name: string
  variant_label: string | null
  unit_price: number
  quantity: number
  line_total: number
}

interface Customer360Response {
  customer: Customer & {
    email_marketing_consent?: boolean
    whatsapp_marketing_consent?: boolean
    sms_marketing_consent?: boolean
    whatsapp_opted_out?: boolean
  }
  orders: {
    id: string
    order_number: string
    status: string
    payment_status: string | null
    payment_method: string | null
    total: number
    created_at: string
    items: OrderLineItem[]
  }[]
  returns: {
    id: string
    status: string
    refund_amount: number
    reason?: string | null
    created_at: string
  }[]
  tickets: {
    id: string
    ticket_number: string
    subject: string
    status: string
    priority: string
    created_at: string
  }[]
  pii_masked: boolean
}

export function CustomersPage() {
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [sort, setSort] = useState('newest')
  const [page, setPage] = useState(1)

  const queryPath = useMemo(() => {
    const p = new URLSearchParams()
    if (search.trim()) p.set('search', search.trim())
    if (statusFilter !== 'all') p.set('status', statusFilter)
    p.set('sort', sort)
    p.set('page', String(page))
    p.set('limit', '15')
    return `/customers?${p.toString()}`
  }, [search, statusFilter, sort, page])

  const { data, loading, error, status, refetch } = useApiResource<{
    customers: Customer[]
    total?: number
    page?: number
    total_pages?: number
    pii_masked?: boolean
  }>(queryPath)

  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)

  // Customer Details & Purchase History state
  const [profile360, setProfile360] = useState<Customer360Response | null>(null)
  const [loading360, setLoading360] = useState(false)
  const [expandedOrderIds, setExpandedOrderIds] = useState<Record<string, boolean>>({})
  const [savingConsent, setSavingConsent] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const [savingNote, setSavingNote] = useState(false)

  // Duplicate audit & merge state
  const [dupOpen, setDupOpen] = useState(false)
  const [dupGroups, setDupGroups] = useState<DuplicateGroup[]>([])
  const [loadingDups, setLoadingDups] = useState(false)
  const [merging, setMerging] = useState(false)

  function resetForm() {
    setEditingId(null)
    setName('')
    setEmail('')
    setPhone('')
    setNotes('')
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (!nextOpen) resetForm()
  }

  function handleEdit(customer: Customer) {
    setEditingId(customer.id)
    setName(customer.name)
    setEmail(customer.email ?? '')
    setPhone(customer.phone ?? '')
    setNotes(customer.notes ?? '')
    setOpen(true)
  }

  async function openCustomerDetails(id: string) {
    setLoading360(true)
    try {
      const res: Customer360Response = await apiFetch(`/customers/${id}/360`)
      setProfile360(res)
      setNoteDraft(res.customer.notes ?? '')
      // Auto-expand the most recent 2 orders for immediate visibility
      const initExpanded: Record<string, boolean> = {}
      res.orders.slice(0, 2).forEach((o) => { initExpanded[o.id] = true })
      setExpandedOrderIds(initExpanded)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load customer details')
    } finally {
      setLoading360(false)
    }
  }

  async function saveInternalNote() {
    if (!profile360) return
    setSavingNote(true)
    try {
      await apiFetch(`/customers/${profile360.customer.id}`, {
        method: 'PUT',
        body: JSON.stringify({ notes: noteDraft }),
      })
      toast.success('Internal customer note saved')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save note')
    } finally {
      setSavingNote(false)
    }
  }

  async function updateConsent(field: string, value: boolean) {
    if (!profile360) return
    setSavingConsent(true)
    try {
      const res = await apiFetch(`/customers/${profile360.customer.id}/consent`, {
        method: 'PUT',
        body: JSON.stringify({ [field]: value }),
      })
      setProfile360({ ...profile360, customer: { ...profile360.customer, ...res.customer } })
      toast.success('Consent preferences updated')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update consent')
    } finally {
      setSavingConsent(false)
    }
  }

  async function loadDuplicates() {
    setDupOpen(true)
    setLoadingDups(true)
    try {
      const res = await apiFetch('/customers/duplicates')
      setDupGroups(res.groups ?? [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to scan duplicates')
    } finally {
      setLoadingDups(false)
    }
  }

  async function handleMerge(sourceId: string, targetId: string, sourceName: string, targetName: string) {
    const reason = window.prompt(
      `Merge "${sourceName}" into "${targetName}"? Enter a reason for the audit log:`,
      'Duplicate customer record'
    )
    if (!reason || reason.trim().length < 3) return
    setMerging(true)
    try {
      await apiFetch('/customers/merge', {
        method: 'POST',
        body: JSON.stringify({ source_id: sourceId, target_id: targetId, reason: reason.trim() }),
      })
      toast.success('Customer records merged with full history preserved')
      refetch()
      loadDuplicates()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to merge customers')
    } finally {
      setMerging(false)
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      const body = { name, email: email || null, phone: phone || null, notes: notes || null }
      if (editingId) {
        await apiFetch(`/customers/${editingId}`, { method: 'PUT', body: JSON.stringify(body) })
        toast.success('Customer updated (historical order records remain preserved)')
      } else {
        await apiFetch('/customers', { method: 'POST', body: JSON.stringify(body) })
        toast.success('Customer created')
      }
      setOpen(false)
      resetForm()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save customer')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: string, customerName: string) {
    if (!window.confirm(`Delete "${customerName}"? This can't be undone.`)) return
    try {
      await apiFetch(`/customers/${id}`, { method: 'DELETE' })
      toast.success('Customer deleted')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete customer')
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Customers Directory</h1>
          <p className="text-sm text-muted-foreground">
            Manage individual customer records, line-item purchase history grouped by Order ID, returns, and notes.
          </p>
          {data?.pii_masked && (
            <p className="mt-1 text-xs text-amber-400">
              PII masking active for your role — email and phone values are partially masked.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={loadDuplicates}>
            Find duplicates
          </Button>
          <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogTrigger render={<Button size="sm">New customer</Button>} />
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{editingId ? 'Edit customer' : 'New customer'}</DialogTitle>
              </DialogHeader>
              <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="c-name">Name</Label>
                  <Input id="c-name" value={name} onChange={(e) => setName(e.target.value)} required />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="c-email">Email</Label>
                    <Input id="c-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="c-phone">Phone (+91 / 10 digits)</Label>
                    <Input
                      id="c-phone"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="+919876543210"
                    />
                  </div>
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="c-notes">Internal Notes</Label>
                  <Textarea id="c-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
                </div>
                <DialogFooter>
                  <Button type="submit" disabled={saving}>
                    {saving ? 'Saving…' : editingId ? 'Save changes' : 'Create'}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1) }}
            placeholder="Search by Customer ID, name, email, phone…"
            className="pl-9"
          />
        </div>
        <Select value={statusFilter} onValueChange={(v) => { setStatusFilter(v ?? 'all'); setPage(1) }}>
          <SelectTrigger className="w-36">
            <SelectValue placeholder="All status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All status</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="inactive">Inactive</SelectItem>
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(v) => setSort(v ?? 'newest')}>
          <SelectTrigger className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="newest">Newest registered</SelectItem>
            <SelectItem value="orders">Most orders</SelectItem>
            <SelectItem value="spend">Highest spend</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading customers…</p>}
      {!loading && error && status === 403 && (
        <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          Permission denied — your role does not have access to view customers.
        </div>
      )}
      {!loading && error && status !== 403 && (
        <div className="flex items-center justify-between rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <span>Couldn&apos;t load customers: {error}</span>
          <Button variant="outline" size="sm" onClick={refetch}>
            Retry
          </Button>
        </div>
      )}

      {data && (
        <>
          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Customer ID</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Registered</TableHead>
                  <TableHead>Orders</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.customers.map((customer) => (
                  <TableRow key={customer.id}>
                    <TableCell className="font-mono text-xs text-muted-foreground">{customer.id.slice(0, 8)}</TableCell>
                    <TableCell className="font-medium">{customer.name}</TableCell>
                    <TableCell className="text-muted-foreground">{customer.email ?? '—'}</TableCell>
                    <TableCell className="text-muted-foreground">{customer.phone ?? '—'}</TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                      {customer.created_at ? new Date(customer.created_at).toLocaleDateString('en-IN') : '—'}
                    </TableCell>
                    <TableCell>{customer.order_count}</TableCell>
                    <TableCell>
                      <Badge variant={customer.status === 'inactive' ? 'secondary' : 'default'}>
                        {customer.status === 'inactive' ? 'Inactive' : 'Active'}
                      </Badge>
                    </TableCell>
                    <TableCell className="flex justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => openCustomerDetails(customer.id)}>
                        View Details
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => handleEdit(customer)}>
                        Edit
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => handleDelete(customer.id, customer.name)}>
                        Delete
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
                {data.customers.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                      No customers found.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          {data.total_pages && data.total_pages > 1 && (
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                Page {data.page ?? page} of {data.total_pages} ({data.total ?? data.customers.length} customers)
              </span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  Previous
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={page >= data.total_pages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Customer Details & Expandable Order-Grouped Purchase History Modal */}
      <Dialog open={Boolean(profile360) || loading360} onOpenChange={(o) => !o && setProfile360(null)}>
        <DialogContent className="max-h-[90vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              Customer Details — {profile360?.customer.name ?? 'Loading…'}{' '}
              {profile360 && <span className="font-mono text-xs text-muted-foreground">({profile360.customer.id.slice(0, 8)})</span>}
            </DialogTitle>
          </DialogHeader>
          {loading360 && <p className="text-sm text-muted-foreground">Loading customer purchase history…</p>}
          {profile360 && (
            <div className="flex flex-col gap-5 text-sm">
              <div className="grid grid-cols-1 gap-3 rounded-xl border border-border p-3 text-xs sm:grid-cols-3">
                <div><span className="text-muted-foreground">Email:</span> {profile360.customer.email ?? '—'}</div>
                <div><span className="text-muted-foreground">Phone:</span> {profile360.customer.phone ?? '—'}</div>
                <div>
                  <span className="text-muted-foreground">Registered:</span>{' '}
                  {profile360.customer.created_at ? new Date(profile360.customer.created_at).toLocaleDateString('en-IN') : '—'}
                </div>
              </div>

              {/* Purchase History grouped by Order ID */}
              <div>
                <p className="mb-2 text-xs font-semibold tracking-wider text-primary uppercase">
                  Purchase History ({profile360.orders.length} Orders)
                </p>
                {profile360.orders.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No orders placed by this customer yet.</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {profile360.orders.map((order) => {
                      const isExpanded = Boolean(expandedOrderIds[order.id])
                      return (
                        <div key={order.id} className="overflow-hidden rounded-xl border border-border">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedOrderIds((prev) => ({ ...prev, [order.id]: !prev[order.id] }))
                            }
                            className="flex w-full items-center justify-between bg-muted/30 px-3 py-2.5 text-left text-xs hover:bg-muted/50"
                          >
                            <div className="flex items-center gap-2">
                              {isExpanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              <span className="font-mono font-semibold text-foreground">{order.order_number}</span>
                              <Badge variant="outline">{order.status}</Badge>
                              <span className="text-muted-foreground">({order.items.length} items)</span>
                            </div>
                            <div className="flex items-center gap-3">
                              <span className="font-semibold">{formatCurrency(Number(order.total || 0))}</span>
                              <span className="text-muted-foreground">
                                {new Date(order.created_at).toLocaleString('en-IN')}
                              </span>
                            </div>
                          </button>

                          {isExpanded && (
                            <div className="overflow-x-auto">
                              <Table>
                                <TableHeader>
                                  <TableRow>
                                    <TableHead className="text-xs">Order ID</TableHead>
                                    <TableHead className="text-xs">Product ID</TableHead>
                                    <TableHead className="text-xs">Product Name</TableHead>
                                    <TableHead className="text-xs">Unit Price</TableHead>
                                    <TableHead className="text-xs">Qty</TableHead>
                                    <TableHead className="text-xs text-right">Subtotal</TableHead>
                                  </TableRow>
                                </TableHeader>
                                <TableBody>
                                  {order.items.map((item) => (
                                    <TableRow key={item.id}>
                                      <TableCell className="font-mono text-xs">{order.order_number}</TableCell>
                                      <TableCell className="font-mono text-xs text-muted-foreground">
                                        {item.product_id.slice(0, 8)}
                                      </TableCell>
                                      <TableCell className="text-xs font-medium">
                                        {item.product_name}
                                        {item.variant_label && (
                                          <span className="ml-1 text-muted-foreground">({item.variant_label})</span>
                                        )}
                                      </TableCell>
                                      <TableCell className="text-xs">{formatCurrency(item.unit_price)}</TableCell>
                                      <TableCell className="text-xs">{item.quantity}</TableCell>
                                      <TableCell className="text-right text-xs font-medium">
                                        {formatCurrency(item.line_total)}
                                      </TableCell>
                                    </TableRow>
                                  ))}
                                </TableBody>
                              </Table>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Returns & Support */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <p className="mb-1.5 text-xs font-semibold text-muted-foreground uppercase">Returns & Refunds ({profile360.returns.length})</p>
                  {profile360.returns.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No returns recorded.</p>
                  ) : (
                    <div className="flex flex-col gap-1 text-xs">
                      {profile360.returns.map((r) => (
                        <div key={r.id} className="flex justify-between rounded border border-border px-2.5 py-1.5">
                          <Badge variant="outline">{r.status}</Badge>
                          <span>{formatCurrency(Number(r.refund_amount || 0))}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div>
                  <p className="mb-1.5 text-xs font-semibold text-muted-foreground uppercase">Support Tickets ({profile360.tickets.length})</p>
                  {profile360.tickets.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No support tickets.</p>
                  ) : (
                    <div className="flex flex-col gap-1 text-xs">
                      {profile360.tickets.map((t) => (
                        <div key={t.id} className="flex justify-between rounded border border-border px-2.5 py-1.5">
                          <span className="truncate">{t.ticket_number} — {t.subject}</span>
                          <Badge variant="outline">{t.status}</Badge>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Consent & Internal Notes */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-2 rounded-xl border border-border p-3 text-xs">
                  <p className="font-semibold text-muted-foreground uppercase">Communication Preferences</p>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={Boolean(profile360.customer.email_marketing_consent)}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('email_marketing_consent', Boolean(v))}
                    />
                    <span>Email marketing opt-in</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={Boolean(profile360.customer.whatsapp_marketing_consent)}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('whatsapp_marketing_consent', Boolean(v))}
                    />
                    <span>WhatsApp marketing opt-in</span>
                  </label>
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={Boolean(profile360.customer.sms_marketing_consent)}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('sms_marketing_consent', Boolean(v))}
                    />
                    <span>SMS marketing opt-in</span>
                  </label>
                </div>

                <div className="flex flex-col gap-2 rounded-xl border border-border p-3 text-xs">
                  <p className="font-semibold text-muted-foreground uppercase">Internal Customer Notes</p>
                  <Textarea value={noteDraft} onChange={(e) => setNoteDraft(e.target.value)} rows={3} placeholder="Staff-only notes…" />
                  <Button size="sm" variant="outline" onClick={saveInternalNote} disabled={savingNote}>
                    {savingNote ? 'Saving…' : 'Save note'}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Duplicate Detection & Merge Modal */}
      <Dialog open={dupOpen} onOpenChange={setDupOpen}>
        <DialogContent className="max-h-[80vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Duplicate Customer Audit & Controlled Merge</DialogTitle>
          </DialogHeader>
          {loadingDups && <p className="text-sm text-muted-foreground">Scanning customer records…</p>}
          {!loadingDups && dupGroups.length === 0 && (
            <p className="text-sm text-muted-foreground">No duplicate customers detected by email or phone.</p>
          )}
          {!loadingDups && dupGroups.length > 0 && (
            <div className="flex flex-col gap-4">
              {dupGroups.map((group) => {
                const primary = group.customers[0]
                return (
                  <div key={`${group.match_type}-${group.match_value}`} className="rounded-xl border border-border p-3 text-sm">
                    <p className="mb-2 font-medium">
                      Matched {group.match_type}: <code>{group.match_value}</code>
                    </p>
                    <div className="flex flex-col gap-2">
                      {group.customers.map((c, idx) => (
                        <div key={c.id} className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1.5">
                          <div>
                            <span className="font-medium">{c.name}</span> ({c.order_count} orders ·{' '}
                            {formatCurrency(c.lifetime_value)})
                          </div>
                          {idx === 0 ? (
                            <Badge>Keep Primary</Badge>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={merging}
                              onClick={() => handleMerge(c.id, primary.id, c.name, primary.name)}
                            >
                              Merge into {primary.name}
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
