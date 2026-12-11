import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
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
}

interface DuplicateGroup {
  match_type: 'email' | 'phone'
  match_value: string
  customers: Customer[]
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
    total: number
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
  const { data, loading, error, status, refetch } = useApiResource<{
    customers: Customer[]
    pii_masked?: boolean
  }>('/customers')

  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)

  // Customer 360 state
  const [profile360, setProfile360] = useState<Customer360Response | null>(null)
  const [loading360, setLoading360] = useState(false)
  const [savingConsent, setSavingConsent] = useState(false)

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

  async function openCustomer360(id: string) {
    setLoading360(true)
    try {
      const res = await apiFetch(`/customers/${id}/360`)
      setProfile360(res)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load Customer 360')
    } finally {
      setLoading360(false)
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
    const reason = window.prompt(`Merge "${sourceName}" into "${targetName}"? Enter a reason for the audit log:`, 'Duplicate customer record')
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
        toast.success('Customer updated')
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
          <h1 className="text-2xl font-semibold">Customers</h1>
          {data?.pii_masked && (
            <p className="text-xs text-muted-foreground">
              PII masking active for your role — email and phone values are partially masked.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={loadDuplicates}>
            Find duplicates
          </Button>
          <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogTrigger render={<Button>New customer</Button>} />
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
                  <Label htmlFor="c-notes">Notes</Label>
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

      {loading && <p className="text-sm text-muted-foreground">Loading customers…</p>}
      {!loading && error && status === 403 && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          Permission denied — your role does not have access to view customers.
        </div>
      )}
      {!loading && error && status !== 403 && (
        <div className="flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          <span>Couldn&apos;t load customers: {error}</span>
          <Button variant="outline" size="sm" onClick={refetch}>
            Retry
          </Button>
        </div>
      )}

      {data && (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>Phone</TableHead>
                <TableHead>Orders</TableHead>
                <TableHead>Lifetime value</TableHead>
                <TableHead className="w-48 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.customers.map((customer) => (
                <TableRow key={customer.id}>
                  <TableCell className="font-medium">{customer.name}</TableCell>
                  <TableCell className="text-muted-foreground">{customer.email ?? '—'}</TableCell>
                  <TableCell className="text-muted-foreground">{customer.phone ?? '—'}</TableCell>
                  <TableCell>{customer.order_count}</TableCell>
                  <TableCell>{formatCurrency(Number(customer.lifetime_value || 0))}</TableCell>
                  <TableCell className="flex justify-end gap-1">
                    <Button variant="ghost" size="sm" onClick={() => openCustomer360(customer.id)}>
                      360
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
                  <TableCell colSpan={6} className="text-center text-muted-foreground">
                    No customers yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {/* Customer 360 Modal */}
      <Dialog open={Boolean(profile360) || loading360} onOpenChange={(o) => !o && setProfile360(null)}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Customer 360 — {profile360?.customer.name ?? 'Loading…'}</DialogTitle>
          </DialogHeader>
          {loading360 && <p className="text-sm text-muted-foreground">Loading customer profile…</p>}
          {profile360 && (
            <div className="flex flex-col gap-5 text-sm">
              <div className="grid grid-cols-2 gap-3 rounded-md border p-3">
                <div>
                  <span className="text-muted-foreground">Email:</span> {profile360.customer.email ?? '—'}
                </div>
                <div>
                  <span className="text-muted-foreground">Phone:</span> {profile360.customer.phone ?? '—'}
                </div>
              </div>

              <div className="flex flex-col gap-2 rounded-md border p-3">
                <p className="font-medium">Channel Consent & Suppression</p>
                <div className="grid grid-cols-2 gap-2">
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
                  <label className="flex items-center gap-2">
                    <Checkbox
                      checked={Boolean(profile360.customer.whatsapp_opted_out)}
                      disabled={savingConsent}
                      onCheckedChange={(v) => updateConsent('whatsapp_opted_out', Boolean(v))}
                    />
                    <span className="text-destructive">WhatsApp opted out (STOP)</span>
                  </label>
                </div>
              </div>

              <div>
                <p className="mb-2 font-medium">Orders ({profile360.orders.length})</p>
                {profile360.orders.length === 0 ? (
                  <p className="text-muted-foreground">No orders yet.</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {profile360.orders.map((o) => (
                      <div key={o.id} className="flex items-center justify-between rounded border px-3 py-1.5">
                        <span className="font-medium">{o.order_number}</span>
                        <Badge variant="outline">{o.status}</Badge>
                        <span>{formatCurrency(Number(o.total || 0))}</span>
                        <span className="text-xs text-muted-foreground">
                          {new Date(o.created_at).toLocaleDateString('en-IN')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <p className="mb-2 font-medium">Support Tickets ({profile360.tickets.length})</p>
                {profile360.tickets.length === 0 ? (
                  <p className="text-muted-foreground">No support tickets.</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {profile360.tickets.map((t) => (
                      <div key={t.id} className="flex items-center justify-between rounded border px-3 py-1.5">
                        <span>{t.ticket_number} — {t.subject}</span>
                        <Badge variant="outline">{t.status}</Badge>
                      </div>
                    ))}
                  </div>
                )}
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
                  <div key={`${group.match_type}-${group.match_value}`} className="rounded-md border p-3 text-sm">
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
