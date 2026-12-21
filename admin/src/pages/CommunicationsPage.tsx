import { useState, type FormEvent } from 'react'
import { Mail, MessageSquare, RefreshCw, Send, Settings2, CheckCircle2, AlertCircle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'

interface EmailTemplate {
  key: string
  name: string
  category: string
  subject: string
  previewText: string
  body: string
}

interface CommsStatus {
  whatsapp: {
    status: string
    configured: boolean
    whatsapp_api_configured: boolean
    template_name: string | null
    eligible_audience_count: number
    opted_out_count: number
  }
  email: {
    status: string
    provider: string
    configured: boolean
    from: string | null
    message?: string | null
    consented_customers_count: number
    newsletter_subscribers_count: number
    templates: EmailTemplate[]
  }
  settings: {
    welcome_enabled: boolean
    welcome_template: string
    promo_enabled: boolean
    abandoned_cart_enabled: boolean
    abandoned_cart_delay_hours: number
    abandoned_cart_retry_limit: number
    frequency_cap_hours: number
  }
}

interface WaLog {
  id: string
  customer_id: string | null
  customer_name: string
  masked_phone: string
  message_type: string
  campaign_name: string | null
  template_name: string | null
  status: string
  error_message: string | null
  suppression_reason: string | null
  consent_status: string
  created_at: string
}

interface EmailLog {
  id: string
  recipient: string
  subject: string
  category: string
  campaign_name: string | null
  status: string
  error_message: string | null
  created_at: string
}

export function CommunicationsPage() {
  const [tab, setTab] = useState<'whatsapp' | 'wa_logs' | 'email' | 'email_logs'>('whatsapp')

  const { data, loading, error, status, refetch } = useApiResource<CommsStatus>('/communications/status')
  const { data: waLogs, refetch: refetchWaLogs } = useApiResource<{ logs: WaLog[] }>('/communications/whatsapp/logs')
  const { data: emailLogs, refetch: refetchEmailLogs } = useApiResource<{ logs: EmailLog[] }>('/communications/email/logs')

  const [testingWa, setTestingWa] = useState(false)
  const [testingEmail, setTestingEmail] = useState(false)

  // WhatsApp campaign form
  const [waCampaignName, setWaCampaignName] = useState('')
  const [waTemplateName, setWaTemplateName] = useState('')
  const [waLink, setWaLink] = useState('')
  const [waPreview, setWaPreview] = useState('')
  const [sendingWa, setSendingWa] = useState(false)

  // Email broadcast form
  const [emailCampaignName, setEmailCampaignName] = useState('')
  const [emailAudience, setEmailAudience] = useState<'newsletter_subscribers' | 'consented_customers'>('newsletter_subscribers')
  const [emailTemplateKey, setEmailTemplateKey] = useState('new_collection')
  const [emailSubject, setEmailSubject] = useState('')
  const [emailBody, setEmailBody] = useState('')
  const [sendingEmail, setSendingEmail] = useState(false)

  // Automation settings
  const [savingSettings, setSavingSettings] = useState(false)

  async function handleTestWhatsApp() {
    setTestingWa(true)
    try {
      const res = await apiFetch('/communications/whatsapp/test', { method: 'POST' })
      toast.success(`WhatsApp Connected: ${res.verified_name || res.display_phone_number || 'Verified'}`)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'WhatsApp test failed')
    } finally {
      setTestingWa(false)
    }
  }

  async function handleTestEmail() {
    setTestingEmail(true)
    try {
      const res = await apiFetch('/communications/email/test', { method: 'POST' })
      toast.success(`Email Connected (${res.provider}): ${res.from}`)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Email connection test failed')
    } finally {
      setTestingEmail(false)
    }
  }

  async function updateSetting(patch: Partial<CommsStatus['settings']>) {
    setSavingSettings(true)
    try {
      await apiFetch('/communications/settings', { method: 'PUT', body: JSON.stringify(patch) })
      toast.success('Automation settings saved')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save settings')
    } finally {
      setSavingSettings(false)
    }
  }

  async function handleSendWaCampaign(e: FormEvent) {
    e.preventDefault()
    setSendingWa(true)
    try {
      const res = await apiFetch('/communications/whatsapp/campaigns/send', {
        method: 'POST',
        body: JSON.stringify({
          campaign_name: waCampaignName,
          template_name: waTemplateName,
          preview_message: waPreview,
          link_url: waLink,
        }),
      })
      toast.success(`WhatsApp campaign processed: ${res.sent} sent, ${res.failed} failed (${res.eligible} eligible)`)
      setWaCampaignName('')
      setWaTemplateName('')
      setWaPreview('')
      refetchWaLogs()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send WhatsApp campaign')
    } finally {
      setSendingWa(false)
    }
  }

  function applyEmailTemplate(key: string) {
    setEmailTemplateKey(key)
    const tpl = data?.email.templates.find((t) => t.key === key)
    if (tpl) {
      setEmailSubject(tpl.subject)
      setEmailBody(tpl.body)
    }
  }

  async function handleSendEmailBroadcast(e: FormEvent) {
    e.preventDefault()
    setSendingEmail(true)
    try {
      const res = await apiFetch('/communications/email/send-broadcast', {
        method: 'POST',
        body: JSON.stringify({
          campaign_name: emailCampaignName,
          audience: emailAudience,
          template_key: emailTemplateKey,
          subject: emailSubject,
          body: emailBody,
        }),
      })
      toast.success(`Email broadcast processed: ${res.sent} sent, ${res.failed} failed`)
      setEmailCampaignName('')
      refetchEmailLogs()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not send email broadcast')
    } finally {
      setSendingEmail(false)
    }
  }

  if (!loading && error && status === 403) {
    return (
      <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-6 text-sm text-destructive">
        Permission denied — your role does not have access to WhatsApp & Email Management.
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">WhatsApp & Email Management</h1>
          <p className="text-sm text-muted-foreground">
            Manage consent-verified WhatsApp Business automations, promotional campaigns, branded emails, and delivery logs.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => { refetch(); refetchWaLogs(); refetchEmailLogs() }}>
          <RefreshCw className="mr-1.5 h-4 w-4" />
          Refresh
        </Button>
      </div>

      {/* Provider Status Strip */}
      {data && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between">
                <CardTitle className="flex items-center gap-2 text-base">
                  <MessageSquare className="h-4 w-4 text-primary" /> WhatsApp Business API
                </CardTitle>
                <Badge variant={data.whatsapp.whatsapp_api_configured ? 'default' : 'destructive'}>
                  {data.whatsapp.whatsapp_api_configured ? 'Connected' : 'Not Configured'}
                </Badge>
              </div>
              <CardDescription>
                Eligible consented audience: <strong>{data.whatsapp.eligible_audience_count}</strong> · Opted-out suppression: <strong>{data.whatsapp.opted_out_count}</strong>
              </CardDescription>
            </CardHeader>
            <CardContent className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {data.whatsapp.whatsapp_api_configured
                  ? `Template: ${data.whatsapp.template_name || 'Not set'}`
                  : 'Set WHATSAPP_TOKEN & WHATSAPP_PHONE_NUMBER_ID in server/.env'}
              </span>
              <Button size="sm" variant="outline" onClick={handleTestWhatsApp} disabled={testingWa}>
                {testingWa ? 'Testing…' : 'Test connection'}
              </Button>
            </CardContent>
          </Card>

          <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Mail className="h-4 w-4 text-primary" /> Email Service ({data.email.provider})
                </CardTitle>
                <Badge variant={data.email.configured ? 'default' : 'destructive'}>
                  {data.email.configured
                    ? 'Connected'
                    : data.email.status === 'unsupported_provider'
                    ? 'Unsupported Provider'
                    : 'Not Configured'}
                </Badge>
              </div>
              <CardDescription>
                Newsletter subscribers: <strong>{data.email.newsletter_subscribers_count}</strong> · Email-consented customers: <strong>{data.email.consented_customers_count}</strong>
              </CardDescription>
            </CardHeader>
            <CardContent className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {data.email.configured && data.email.from
                  ? `From: ${data.email.from}`
                  : data.email.message || 'Set BREVO_API_KEY (or RESEND_API_KEY) & EMAIL_FROM in server/.env'}
              </span>
              <Button size="sm" variant="outline" onClick={handleTestEmail} disabled={testingEmail}>
                {testingEmail ? 'Testing…' : 'Test connection'}
              </Button>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-border pb-3">
        {[
          { id: 'whatsapp', label: 'WhatsApp Campaigns & Automation' },
          { id: 'wa_logs', label: `WhatsApp Logs (${waLogs?.logs.length ?? 0})` },
          { id: 'email', label: 'Email Templates & Broadcasts' },
          { id: 'email_logs', label: `Email Logs (${emailLogs?.logs.length ?? 0})` },
        ].map((t) => (
          <Button key={t.id} size="sm" variant={tab === t.id ? 'default' : 'ghost'} onClick={() => setTab(t.id as typeof tab)}>
            {t.label}
          </Button>
        ))}
      </div>

      {/* ─── TAB 1: WHATSAPP CAMPAIGNS & SETTINGS ─── */}
      {tab === 'whatsapp' && data && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
            <CardHeader>
              <CardTitle className="text-base">Send Promotional WhatsApp Campaign</CardTitle>
              <CardDescription>
                Sent strictly to customers who explicitly opted in ({data.whatsapp.eligible_audience_count} eligible). Opted-out numbers are suppressed automatically.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSendWaCampaign} className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label>Campaign Name *</Label>
                  <Input value={waCampaignName} onChange={(e) => setWaCampaignName(e.target.value)} placeholder="e.g. Winter Velvet Collection Launch" required />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>Approved Meta Template Name *</Label>
                  <Input value={waTemplateName} onChange={(e) => setWaTemplateName(e.target.value)} placeholder="e.g. saint_roman_new_collection" required />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>Website / Collection Link</Label>
                  <Input value={waLink} onChange={(e) => setWaLink(e.target.value)} placeholder="https://saintroman.com/products" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>Message Preview Notes</Label>
                  <Textarea value={waPreview} onChange={(e) => setWaPreview(e.target.value)} rows={3} placeholder="Preview copy for team review…" />
                </div>
                <Button type="submit" disabled={sendingWa || !data.whatsapp.whatsapp_api_configured}>
                  <Send className="mr-1.5 h-4 w-4" />
                  {!data.whatsapp.whatsapp_api_configured
                    ? 'Configure WhatsApp API to Send'
                    : sendingWa
                    ? 'Sending…'
                    : `Send to ${data.whatsapp.eligible_audience_count} Consented Customers`}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <Settings2 className="h-4 w-4 text-primary" /> WhatsApp Automation Settings
              </CardTitle>
              <CardDescription>Control automated journeys, delays, retries, and anti-spam frequency caps.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4 text-sm">
              <label className="flex items-center justify-between rounded-lg border border-border p-3">
                <div>
                  <p className="font-medium">First-Purchase Welcome Automation</p>
                  <p className="text-xs text-muted-foreground">Sends once on first completed order if customer opted in to WhatsApp updates.</p>
                </div>
                <Checkbox
                  checked={data.settings.welcome_enabled}
                  disabled={savingSettings}
                  onCheckedChange={(v) => updateSetting({ welcome_enabled: Boolean(v) })}
                />
              </label>

              <label className="flex items-center justify-between rounded-lg border border-border p-3">
                <div>
                  <p className="font-medium">New Collection & Offer Campaigns</p>
                  <p className="text-xs text-muted-foreground">Allows marketing team to dispatch approved promotional templates.</p>
                </div>
                <Checkbox
                  checked={data.settings.promo_enabled}
                  disabled={savingSettings}
                  onCheckedChange={(v) => updateSetting({ promo_enabled: Boolean(v) })}
                />
              </label>

              <label className="flex items-center justify-between rounded-lg border border-border p-3">
                <div>
                  <p className="font-medium">Abandoned-Cart Reminders</p>
                  <p className="text-xs text-muted-foreground">
                    Delay: {data.settings.abandoned_cart_delay_hours}h · Max retries: {data.settings.abandoned_cart_retry_limit} · Cap: 1 per {data.settings.frequency_cap_hours}h
                  </p>
                </div>
                <Checkbox
                  checked={data.settings.abandoned_cart_enabled}
                  disabled={savingSettings}
                  onCheckedChange={(v) => updateSetting({ abandoned_cart_enabled: Boolean(v) })}
                />
              </label>

              <div className="flex items-center gap-2 rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                <span>Inbound STOP / UNSUBSCRIBE keywords automatically add customers to the opt-out suppression list.</span>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ─── TAB 2: WHATSAPP LOGS ─── */}
      {tab === 'wa_logs' && (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Phone (Masked)</TableHead>
                <TableHead>Type / Campaign</TableHead>
                <TableHead>Consent</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Provider Response / Error</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(waLogs?.logs ?? []).map((log) => (
                <TableRow key={log.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {new Date(log.created_at).toLocaleString('en-IN')}
                  </TableCell>
                  <TableCell className="text-sm font-medium">{log.customer_name}</TableCell>
                  <TableCell className="font-mono text-xs">{log.masked_phone}</TableCell>
                  <TableCell className="text-xs">
                    {log.campaign_name || log.message_type}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-[10px]">{log.consent_status}</Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={log.status === 'sent' ? 'default' : 'destructive'}>{log.status}</Badge>
                  </TableCell>
                  <TableCell className="max-w-xs truncate text-xs text-muted-foreground">
                    {log.error_message || log.suppression_reason || log.template_name || '—'}
                  </TableCell>
                </TableRow>
              ))}
              {(waLogs?.logs ?? []).length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">
                    No WhatsApp message logs yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {/* ─── TAB 3: EMAIL TEMPLATES & BROADCAST ─── */}
      {tab === 'email' && data && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
            <CardHeader>
              <CardTitle className="text-base">Send Branded Email / Newsletter</CardTitle>
              <CardDescription>Automatically skips unsubscribed addresses and logs every delivery attempt.</CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSendEmailBroadcast} className="flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <Label>Campaign Name *</Label>
                    <Input value={emailCampaignName} onChange={(e) => setEmailCampaignName(e.target.value)} placeholder="e.g. Festive Lookbook" required />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Audience</Label>
                    <Select value={emailAudience} onValueChange={(v) => v && setEmailAudience(v as typeof emailAudience)}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="newsletter_subscribers">
                          Newsletter Subscribers ({data.email.newsletter_subscribers_count})
                        </SelectItem>
                        <SelectItem value="consented_customers">
                          Email-Consented Customers ({data.email.consented_customers_count})
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label>Load Reusable Saint Roman Template</Label>
                  <Select value={emailTemplateKey} onValueChange={(v) => v && applyEmailTemplate(v)}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {data.email.templates.map((t) => (
                        <SelectItem key={t.key} value={t.key}>{t.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label>Subject *</Label>
                  <Input value={emailSubject} onChange={(e) => setEmailSubject(e.target.value)} required />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label>Message Body *</Label>
                  <Textarea value={emailBody} onChange={(e) => setEmailBody(e.target.value)} rows={5} required />
                </div>

                <Button type="submit" disabled={sendingEmail || !data.email.configured}>
                  <Send className="mr-1.5 h-4 w-4" />
                  {!data.email.configured ? 'Configure Email Provider to Send' : sendingEmail ? 'Sending…' : 'Send Broadcast'}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
            <CardHeader>
              <CardTitle className="text-base">Saint Roman Email Templates</CardTitle>
              <CardDescription>Click any template to load it into the composer.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              {data.email.templates.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  onClick={() => applyEmailTemplate(tpl.key)}
                  className="flex flex-col items-start gap-1 rounded-xl border border-border p-3 text-left transition-colors hover:border-primary/40 hover:bg-white/[0.02]"
                >
                  <div className="flex w-full items-center justify-between">
                    <span className="text-sm font-medium">{tpl.name}</span>
                    <Badge variant="outline" className="text-[10px] capitalize">{tpl.category}</Badge>
                  </div>
                  <span className="text-xs text-muted-foreground">{tpl.subject}</span>
                </button>
              ))}
            </CardContent>
          </Card>
        </div>
      )}

      {/* ─── TAB 4: EMAIL LOGS ─── */}
      {tab === 'email_logs' && (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Recipient</TableHead>
                <TableHead>Subject</TableHead>
                <TableHead>Campaign / Category</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Provider Error</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(emailLogs?.logs ?? []).map((log) => (
                <TableRow key={log.id}>
                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                    {new Date(log.created_at).toLocaleString('en-IN')}
                  </TableCell>
                  <TableCell className="text-sm">{log.recipient}</TableCell>
                  <TableCell className="text-sm font-medium">{log.subject}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{log.campaign_name || log.category}</TableCell>
                  <TableCell>
                    <Badge variant={log.status === 'sent' ? 'default' : log.status === 'skipped' ? 'secondary' : 'destructive'}>
                      {log.status}
                    </Badge>
                  </TableCell>
                  <TableCell className="max-w-xs truncate text-xs text-muted-foreground">
                    {log.error_message || '—'}
                  </TableCell>
                </TableRow>
              ))}
              {(emailLogs?.logs ?? []).length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                    <div className="flex flex-col items-center gap-1">
                      <AlertCircle className="h-5 w-5 opacity-50" />
                      <span>No email logs recorded yet.</span>
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
