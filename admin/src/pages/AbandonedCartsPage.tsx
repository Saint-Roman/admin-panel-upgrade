import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'

interface CartItem {
  id: string
  quantity: number
  size: string | null
  color: string | null
  price: number | null
  product_name: string | null
  image_url: string | null
}

interface Customer {
  id: string
  first_name: string | null
  last_name: string | null
  name: string | null
  email: string | null
  phone: string | null
  whatsapp_opted_out?: boolean
  email_marketing_consent?: boolean
}

interface AbandonedCart {
  id: string
  updated_at: string
  notified_at: string | null
  value: number
  customer: Customer | null
  items: CartItem[]
}

interface WhatsAppHealth {
  configured: boolean
  whatsapp_api_configured: boolean
  email_fallback_configured?: boolean
  email_provider?: string
  any_channel_configured?: boolean
  template_name: string | null
  template_lang: string
  enabled?: boolean
  abandon_hours: number
  retry_limit?: number
  frequency_cap_hours: number
}

interface AbandonedCartsResponse {
  configured: boolean
  any_channel_configured?: boolean
  health?: WhatsAppHealth
  hours: number
  carts: AbandonedCart[]
}

interface WhatsAppLog {
  id: string
  phone: string
  template_name: string | null
  status: 'sent' | 'failed' | 'suppressed'
  error_message: string | null
  suppression_reason: string | null
  created_at: string
}

const HOUR_FILTERS = [
  { hours: 1, label: '1h' },
  { hours: 12, label: '12h' },
  { hours: 24, label: '24h' },
] as const

function customerName(customer: Customer | null) {
  if (!customer) return 'Unknown customer'
  return (
    customer.name ||
    [customer.first_name, customer.last_name].filter(Boolean).join(' ') ||
    customer.email ||
    'Unknown customer'
  )
}

export function AbandonedCartsPage() {
  const [hours, setHours] = useState<number>(24)
  const { data, loading, error, refetch } = useApiResource<AbandonedCartsResponse>(
    `/abandoned-carts?hours=${hours}`
  )
  const { data: logsData, refetch: refetchLogs } = useApiResource<{ logs: WhatsAppLog[] }>('/abandoned-carts/logs')
  const [sendingId, setSendingId] = useState<string | null>(null)

  async function handleSendReminder(cart: AbandonedCart) {
    setSendingId(cart.id)
    try {
      const res = await apiFetch(`/abandoned-carts/${cart.id}/send-reminder`, { method: 'POST' })
      const channelLabel = res?.channel === 'email' ? 'via Email' : 'via WhatsApp'
      toast.success(`Reminder sent ${channelLabel} to ${customerName(cart.customer)}`)
      refetch()
      refetchLogs()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send reminder')
      refetchLogs()
    } finally {
      setSendingId(null)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Abandoned Carts</h1>
          <p className="text-sm text-muted-foreground">
            Customers who added items to their cart and left — idle {hours}h+ with no order placed.
            {hours < 24 && ' The WhatsApp reminder itself still only fires after 24h.'}
          </p>
        </div>
        <div className="flex gap-1 rounded-md border p-1">
          {HOUR_FILTERS.map((filter) => (
            <Button
              key={filter.hours}
              size="sm"
              variant={hours === filter.hours ? 'default' : 'ghost'}
              onClick={() => setHours(filter.hours)}
            >
              {filter.label}
            </Button>
          ))}
        </div>
      </div>

      {data?.health && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border bg-muted/30 p-3 text-sm">
          <Badge variant={data.health.configured ? 'default' : 'destructive'}>
            {data.health.configured ? 'WhatsApp Connected' : 'WhatsApp Not Configured'}
          </Badge>
          <Badge variant={data.health.email_fallback_configured ? 'default' : 'outline'}>
            {data.health.email_fallback_configured
              ? `Email Fallback Ready (${data.health.email_provider || 'email'})`
              : 'Email Fallback Not Configured'}
          </Badge>
          <Badge variant={data.health.enabled ? 'default' : 'secondary'}>
            {data.health.enabled ? 'Scheduler Enabled' : 'Scheduler Paused'}
          </Badge>
          <span className="text-muted-foreground">
            Template: <code>{data.health.template_name || 'unset'}</code> ({data.health.template_lang})
          </span>
          <span className="text-muted-foreground">
            Delay: {data.health.abandon_hours}h · Retries: {data.health.retry_limit ?? 1} · Frequency cap: 1 per {data.health.frequency_cap_hours}h
          </span>
        </div>
      )}

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && (
        <p className="text-sm text-destructive">
          Couldn't load abandoned carts — verify AWS RDS connectivity and API status.
        </p>
      )}

      {data && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Customer</TableHead>
              <TableHead>Items</TableHead>
              <TableHead>Value</TableHead>
              <TableHead>Last activity</TableHead>
              <TableHead className="text-right">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.carts.map((cart) => (
              <TableRow key={cart.id}>
                <TableCell>
                  <div className="font-medium">{customerName(cart.customer)}</div>
                  <div className="text-sm text-muted-foreground">
                    {cart.customer?.phone || cart.customer?.email || '—'}
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {cart.items.map((item) => {
                    const variant = [item.size, item.color].filter(Boolean).join(' / ')
                    return (
                      <div key={item.id}>
                        {item.product_name || 'Unknown product'}
                        {variant ? ` (${variant})` : ''} × {item.quantity}
                      </div>
                    )
                  })}
                </TableCell>
                <TableCell>{formatCurrency(cart.value)}</TableCell>
                <TableCell className="text-muted-foreground">
                  {new Date(cart.updated_at).toLocaleString('en-IN')}
                </TableCell>
                <TableCell className="text-right">
                  {(() => {
                    const canWhatsApp = Boolean(data.configured && cart.customer?.phone && !cart.customer?.whatsapp_opted_out)
                    const canEmail = Boolean(
                      data.health?.email_fallback_configured &&
                        cart.customer?.email &&
                        cart.customer?.email_marketing_consent
                    )
                    const canSend = canWhatsApp || canEmail
                    return (
                      <Button
                        size="sm"
                        disabled={!canSend || sendingId === cart.id}
                        onClick={() => handleSendReminder(cart)}
                      >
                        {!canSend && cart.customer?.whatsapp_opted_out
                          ? 'Opted out'
                          : sendingId === cart.id
                          ? 'Sending…'
                          : canWhatsApp
                          ? 'Send reminder'
                          : canEmail
                          ? 'Send email'
                          : 'Send reminder'}
                      </Button>
                    )
                  })()}
                </TableCell>
              </TableRow>
            ))}
            {data.carts.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-muted-foreground">
                  No abandoned carts right now.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      )}

      {logsData && logsData.logs.length > 0 && (
        <div className="flex flex-col gap-2">
          <h2 className="text-base font-semibold">Recent WhatsApp Delivery & Suppression Log</h2>
          <div className="overflow-x-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Phone</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Details</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logsData.logs.map((log) => (
                  <TableRow key={log.id}>
                    <TableCell className="whitespace-nowrap text-muted-foreground">
                      {new Date(log.created_at).toLocaleString('en-IN')}
                    </TableCell>
                    <TableCell>{log.phone}</TableCell>
                    <TableCell>
                      <Badge variant={log.status === 'sent' ? 'default' : 'outline'}>{log.status}</Badge>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {log.error_message || log.suppression_reason || log.template_name || '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
    </div>
  )
}
