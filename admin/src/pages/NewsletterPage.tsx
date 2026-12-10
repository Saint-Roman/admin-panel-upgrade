import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { supabase } from '@/lib/supabaseClient'
import { toast } from 'sonner'

interface Subscriber {
  id: string
  email: string
  source: string | null
  is_subscribed: boolean
  unsubscribed_at: string | null
  created_at: string
}

interface SubscribersResponse {
  subscribers: Subscriber[]
  total: number
  limit: number
  offset: number
}

const PAGE_SIZE = 50
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:4000/api'

type Filter = 'all' | 'true' | 'false'

export function NewsletterPage() {
  const [page, setPage] = useState(0)
  const [filter, setFilter] = useState<Filter>('all')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(page * PAGE_SIZE) })
  if (filter !== 'all') query.set('subscribed', filter)

  const { data, loading, error, refetch } = useApiResource<SubscribersResponse>(
    `/newsletter?${query.toString()}`
  )

  const subscribers = data?.subscribers ?? []
  const total = data?.total ?? 0
  const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1)

  async function toggle(subscriber: Subscriber) {
    setBusyId(subscriber.id)
    try {
      await apiFetch(`/newsletter/${subscriber.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_subscribed: !subscriber.is_subscribed }),
      })
      toast.success(subscriber.is_subscribed ? 'Marked as unsubscribed' : 'Resubscribed')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update subscriber')
    } finally {
      setBusyId(null)
    }
  }

  // The export endpoint answers with a CSV body and a Content-Disposition header, not JSON,
  // so apiFetch (which always parses JSON) can't be used. Fetch it directly with the same
  // bearer token and hand the blob to the browser as a download.
  async function exportCsv() {
    setExporting(true)
    try {
      const { data: sessionData } = await supabase.auth.getSession()
      const res = await fetch(`${API_BASE_URL}/newsletter/export`, {
        headers: sessionData.session
          ? { Authorization: `Bearer ${sessionData.session.access_token}` }
          : {},
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: res.statusText }))
        throw new Error(body.error ?? 'Export failed')
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `saint-roman-newsletter-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed')
    } finally {
      setExporting(false)
    }
  }

  function changeFilter(next: Filter) {
    setFilter(next)
    setPage(0)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Newsletter</h1>
          <p className="text-sm text-muted-foreground">
            Signups from the &ldquo;Join the Saint Roman Club&rdquo; form in the storefront footer.
          </p>
        </div>
        <Button onClick={exportCsv} disabled={exporting || total === 0}>
          {exporting ? 'Preparing…' : 'Export CSV'}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {([
          ['all', 'All'],
          ['true', 'Subscribed'],
          ['false', 'Unsubscribed'],
        ] as const).map(([value, label]) => (
          <Button
            key={value}
            size="sm"
            variant={filter === value ? 'default' : 'outline'}
            onClick={() => changeFilter(value)}
          >
            {label}
          </Button>
        ))}
        <span className="ml-auto text-sm text-muted-foreground">
          {total} {total === 1 ? 'address' : 'addresses'}
        </span>
      </div>

      {error && <p className="text-sm text-destructive">Couldn&apos;t load subscribers — {error}</p>}

      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : subscribers.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No signups yet. The form is live in the storefront footer on every page.
        </p>
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Email</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Signed up from</TableHead>
                <TableHead>Date</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {subscribers.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-medium">{s.email}</TableCell>
                  <TableCell>
                    <Badge variant={s.is_subscribed ? 'default' : 'outline'}>
                      {s.is_subscribed ? 'Subscribed' : 'Unsubscribed'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{s.source ?? '—'}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {new Date(s.created_at).toLocaleDateString('en-IN', {
                      year: 'numeric',
                      month: 'short',
                      day: 'numeric',
                    })}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyId === s.id}
                      onClick={() => toggle(s)}
                    >
                      {s.is_subscribed ? 'Unsubscribe' : 'Resubscribe'}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          {total > PAGE_SIZE && (
            <div className="flex items-center justify-between">
              <Button
                size="sm"
                variant="outline"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                Previous
              </Button>
              <span className="text-sm text-muted-foreground">
                Page {page + 1} of {lastPage + 1}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={page >= lastPage}
                onClick={() => setPage((p) => Math.min(lastPage, p + 1))}
              >
                Next
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
