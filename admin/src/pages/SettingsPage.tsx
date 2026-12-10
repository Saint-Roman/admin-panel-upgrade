import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'
import { ImageUpload } from '@/components/shared/ImageUpload'

interface Settings {
  site_title?: string
  currency?: string
  tax_percent?: number
  announcement_text?: string
  footer_copyright_text?: string
  maintenance_mode?: boolean
  testimonial_bg_image_url?: string
  low_stock_alert_phone?: string
  support_email?: string
  support_phone?: string
  business_address?: string
  business_hours?: string
  instagram_url?: string
  facebook_url?: string
  pinterest_url?: string
  twitter_url?: string
  delivery_estimate_min_days?: number | null
  delivery_estimate_max_days?: number | null
}

export function SettingsPage() {
  const { data, loading, error } = useApiResource<{ settings: Settings }>('/settings')
  const [form, setForm] = useState<Settings>({})
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)

  // An explicit dirty flag, not `form.site_title !== undefined`. That test meant edits were
  // only kept once site_title specifically held a value, so on a store that had never set a
  // site title, typing into any other field was silently discarded on the next render — the
  // field would appear to reject input.
  const settings = dirty ? form : data?.settings ?? {}

  function update(patch: Partial<Settings>) {
    setForm({ ...settings, ...patch })
    setDirty(true)
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      await apiFetch('/settings', { method: 'PUT', body: JSON.stringify(settings) })
      toast.success('Settings saved')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save settings')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Settings</h1>
      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle>Site Configuration</CardTitle>
        </CardHeader>
        <CardContent>
          {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {error && (
            <p className="text-sm text-destructive">
              Couldn't load settings yet — connect Supabase and create the `settings` table to enable this.
            </p>
          )}
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="site_title">Site title</Label>
              <Input
                id="site_title"
                value={settings.site_title ?? ''}
                onChange={(e) => update({ site_title: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="currency">Currency</Label>
              <Input
                id="currency"
                value={settings.currency ?? ''}
                onChange={(e) => update({ currency: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="tax_percent">Tax %</Label>
              <Input
                id="tax_percent"
                type="number"
                value={settings.tax_percent ?? ''}
                onChange={(e) => update({ tax_percent: Number(e.target.value) })}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="announcement_text">Announcement bar text</Label>
              <Input
                id="announcement_text"
                value={settings.announcement_text ?? ''}
                onChange={(e) => update({ announcement_text: e.target.value })}
                placeholder="Get a Flat 10% Off — Limited Time Only"
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="footer_copyright_text">Footer copyright text</Label>
              <Input
                id="footer_copyright_text"
                value={settings.footer_copyright_text ?? ''}
                onChange={(e) => update({ footer_copyright_text: e.target.value })}
                placeholder="Copyright © 2026 All Rights Reserved."
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label>Testimonials section background</Label>
              <ImageUpload
                value={settings.testimonial_bg_image_url ?? ''}
                onChange={(url) => update({ testimonial_bg_image_url: url })}
                folder="saint-roman/settings"
              />
              <p className="text-xs text-muted-foreground">
                Background for the homepage "Voices of our happy customers" section. Leave empty to use the default.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="low_stock_alert_phone">Low stock alert WhatsApp number</Label>
              <Input
                id="low_stock_alert_phone"
                value={settings.low_stock_alert_phone ?? ''}
                onChange={(e) => update({ low_stock_alert_phone: e.target.value })}
                placeholder="e.g. 919876543210"
              />
              <p className="text-xs text-muted-foreground">
                Sent a message here whenever a variant crosses into low/out-of-stock. Requires the WhatsApp
                integration to be configured (server/.env) — this field is inert until then.
              </p>
            </div>
            <div className="flex items-center gap-2 rounded-md border border-destructive/30 p-3">
              <input
                id="maintenance_mode"
                type="checkbox"
                checked={settings.maintenance_mode ?? false}
                onChange={(e) => update({ maintenance_mode: e.target.checked })}
              />
              <Label htmlFor="maintenance_mode" className="text-destructive">
                Maintenance mode — takes the storefront offline for shoppers
              </Label>
            </div>
            <Button type="submit" disabled={saving} className="w-fit">
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle>Contact &amp; Social</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-4 text-sm text-muted-foreground">
            Shown in the storefront header, footer, Contact page and FAQ sidebar. Anything left
            blank is hidden on the site rather than shown empty — so it is safe to fill these in
            one at a time.
          </p>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="support_email">Support email</Label>
              <Input
                id="support_email"
                type="email"
                value={settings.support_email ?? ''}
                onChange={(e) => update({ support_email: e.target.value })}
                placeholder="care@saintroman.in"
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="support_phone">Support phone</Label>
              <Input
                id="support_phone"
                value={settings.support_phone ?? ''}
                onChange={(e) => update({ support_phone: e.target.value })}
                placeholder="+91 98765 43210"
              />
              <p className="text-xs text-muted-foreground">
                Displayed as typed. The tap-to-call link strips everything but digits.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="business_address">Registered business address</Label>
              <Textarea
                id="business_address"
                rows={3}
                value={settings.business_address ?? ''}
                onChange={(e) => update({ business_address: e.target.value })}
                placeholder={'Saint Roman Private Limited\n12 Example Street\nBengaluru, Karnataka 560001'}
              />
              <p className="text-xs text-muted-foreground">
                Line breaks are preserved. Indian e-commerce sellers are expected to publish
                contact details under the Consumer Protection (E-Commerce) Rules, 2020.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="business_hours">Opening hours</Label>
              <Input
                id="business_hours"
                value={settings.business_hours ?? ''}
                onChange={(e) => update({ business_hours: e.target.value })}
                placeholder="Mon–Sat, 10am – 7pm IST"
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="instagram_url">Instagram URL</Label>
              <Input
                id="instagram_url"
                value={settings.instagram_url ?? ''}
                onChange={(e) => update({ instagram_url: e.target.value })}
                placeholder="https://instagram.com/saintroman"
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="facebook_url">Facebook URL</Label>
              <Input
                id="facebook_url"
                value={settings.facebook_url ?? ''}
                onChange={(e) => update({ facebook_url: e.target.value })}
                placeholder="https://facebook.com/saintroman"
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="pinterest_url">Pinterest URL</Label>
              <Input
                id="pinterest_url"
                value={settings.pinterest_url ?? ''}
                onChange={(e) => update({ pinterest_url: e.target.value })}
                placeholder="https://pinterest.com/saintroman"
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="twitter_url">X (Twitter) URL</Label>
              <Input
                id="twitter_url"
                value={settings.twitter_url ?? ''}
                onChange={(e) => update({ twitter_url: e.target.value })}
                placeholder="https://x.com/saintroman"
              />
              <p className="text-xs text-muted-foreground">
                Full URLs, not handles — the footer links straight to these. A blank network just
                drops that one icon.
              </p>
            </div>
            <Button type="submit" disabled={saving} className="w-fit">
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card className="max-w-xl">
        <CardHeader>
          <CardTitle>Delivery</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="mb-4 text-sm text-muted-foreground">
            The delivery window shown on the order confirmation page, counted in working days
            from the day the order is placed. Leave both blank and the confirmation page shows
            no delivery estimate at all — better than a number nobody has committed to.
          </p>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex gap-4">
              <div className="flex flex-1 flex-col gap-2">
                <Label htmlFor="delivery_estimate_min_days">Fastest (working days)</Label>
                <Input
                  id="delivery_estimate_min_days"
                  type="number"
                  min={0}
                  max={90}
                  value={settings.delivery_estimate_min_days ?? ''}
                  onChange={(e) =>
                    update({
                      delivery_estimate_min_days: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  placeholder="3"
                />
              </div>
              <div className="flex flex-1 flex-col gap-2">
                <Label htmlFor="delivery_estimate_max_days">Slowest (working days)</Label>
                <Input
                  id="delivery_estimate_max_days"
                  type="number"
                  min={0}
                  max={90}
                  value={settings.delivery_estimate_max_days ?? ''}
                  onChange={(e) =>
                    update({
                      delivery_estimate_max_days: e.target.value === '' ? null : Number(e.target.value),
                    })
                  }
                  placeholder="7"
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              Set both, and a customer ordering today sees a dated range. Fastest must not be
              larger than slowest — the database rejects the save otherwise.
            </p>
            <Button type="submit" disabled={saving} className="w-fit">
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
