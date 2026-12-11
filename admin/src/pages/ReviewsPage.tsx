import { useEffect, useMemo, useState } from 'react'
import { Check, CheckCircle2, Search, ShieldCheck, Star, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'

type ModerationStatus = 'pending' | 'approved' | 'rejected' | 'reported'

interface ReviewItem {
  id: string
  product_id: string
  author_name: string
  rating: number
  title: string | null
  body: string | null
  is_published: boolean
  moderation_status: ModerationStatus
  rejection_reason?: string | null
  fit_feedback?: 'runs_small' | 'true_to_size' | 'runs_large' | null
  verified_purchase: boolean
  moderated_by: string | null
  created_at: string
  product: { id: string; name: string; slug: string; image_url: string | null } | null
}

interface FitTrend {
  product_id: string
  product_name: string
  runs_small: number
  true_to_size: number
  runs_large: number
  total: number
}

interface ProductOption {
  id: string
  name: string
}

const STATUS_TABS: { value: '' | ModerationStatus; label: string }[] = [
  { value: '', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'reported', label: 'Reported' },
]

const STATUS_STYLE: Record<ModerationStatus, string> = {
  pending: 'border-transparent bg-amber-500/15 text-amber-600 dark:text-amber-400',
  approved: 'border-transparent bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  rejected: 'border-transparent bg-red-500/15 text-red-600 dark:text-red-400',
  reported: 'border-transparent bg-orange-500/15 text-orange-600 dark:text-orange-400',
}

export function ReviewsPage() {
  const [statusFilter, setStatusFilter] = useState<'' | ModerationStatus>('')
  const [productFilter, setProductFilter] = useState('all')
  const [ratingFilter, setRatingFilter] = useState('all')
  const [verifiedOnly, setVerifiedOnly] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput), 250)
    return () => clearTimeout(t)
  }, [searchInput])

  const queryPath = useMemo(() => {
    const usp = new URLSearchParams()
    if (statusFilter) usp.set('status', statusFilter)
    if (productFilter !== 'all') usp.set('product_id', productFilter)
    if (ratingFilter !== 'all') usp.set('rating', ratingFilter)
    if (verifiedOnly) usp.set('verified', 'true')
    if (debouncedSearch.trim()) usp.set('search', debouncedSearch.trim())
    const qs = usp.toString()
    return qs ? `/reviews?${qs}` : '/reviews'
  }, [statusFilter, productFilter, ratingFilter, verifiedOnly, debouncedSearch])

  const { data, loading, error, refetch } = useApiResource<{
    reviews: ReviewItem[]
    counts: Record<string, number>
    fit_trends?: FitTrend[]
  }>(queryPath)
  const { data: productsData } = useApiResource<{ products: ProductOption[] }>('/products')

  const reviews = data?.reviews ?? []
  const counts = data?.counts ?? { all: 0, pending: 0, approved: 0, rejected: 0, reported: 0 }
  const fitTrends = data?.fit_trends ?? []

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleSelectAll() {
    setSelectedIds((prev) =>
      prev.size === reviews.length ? new Set() : new Set(reviews.map((r) => r.id))
    )
  }

  async function moderateSingle(id: string, moderation_status: ModerationStatus) {
    let rejection_reason: string | undefined
    if (moderation_status === 'rejected' || moderation_status === 'reported') {
      const entered = window.prompt(`Optional reason for marking review ${moderation_status}:`, '')
      if (entered === null) return
      if (entered.trim()) rejection_reason = entered.trim()
    }
    try {
      await apiFetch(`/reviews/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ moderation_status, rejection_reason }),
      })
      toast.success(`Review ${moderation_status}`)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update review')
    }
  }

  async function bulkModerate(moderation_status: ModerationStatus) {
    if (selectedIds.size === 0) return
    try {
      await apiFetch('/reviews/bulk', {
        method: 'POST',
        body: JSON.stringify({ ids: Array.from(selectedIds), moderation_status }),
      })
      toast.success(`${selectedIds.size} review(s) marked ${moderation_status}`)
      setSelectedIds(new Set())
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk update failed')
    }
  }

  async function handleDelete(id: string) {
    if (!window.confirm('Delete this review permanently?')) return
    try {
      await apiFetch(`/reviews/${id}`, { method: 'DELETE' })
      toast.success('Review deleted')
      setSelectedIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete review')
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Reviews Moderation</h1>
        <p className="text-sm text-muted-foreground">
          Moderate customer reviews across all products, verify purchase eligibility, and publish approved feedback.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-xs font-medium text-muted-foreground">Total Reviews</CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{counts.all}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-xs font-medium text-muted-foreground">Pending Queue</CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold text-amber-600 dark:text-amber-400">
            {counts.pending}
          </CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-xs font-medium text-muted-foreground">Approved / Live</CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold text-emerald-600 dark:text-emerald-400">
            {counts.approved}
          </CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-xs font-medium text-muted-foreground">Rejected</CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold text-red-600 dark:text-red-400">
            {counts.rejected}
          </CardContent>
        </Card>
      </div>

      {fitTrends.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">Fit &amp; Size Feedback Trends</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {fitTrends.map((ft) => (
              <Badge key={ft.product_id} variant="secondary" className="gap-1.5 py-1 text-xs font-normal">
                <span className="font-medium">{ft.product_name}:</span>
                <span>Small {ft.runs_small}</span> · <span>True {ft.true_to_size}</span> · <span>Large {ft.runs_large}</span>
              </Badge>
            ))}
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search author, product, title, or content…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-8"
          />
        </div>

        <Select value={productFilter} onValueChange={(v) => setProductFilter(v ?? 'all')}>
          <SelectTrigger className="w-52">
            <SelectValue placeholder="All products">
              {(val: string) =>
                val === 'all'
                  ? 'All products'
                  : (productsData?.products.find((p) => p.id === val)?.name ?? 'All products')
              }
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All products</SelectItem>
            {productsData?.products.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={ratingFilter} onValueChange={(v) => setRatingFilter(v ?? 'all')}>
          <SelectTrigger className="w-36">
            <SelectValue placeholder="All ratings" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All ratings</SelectItem>
            {['5', '4', '3', '2', '1'].map((r) => (
              <SelectItem key={r} value={r}>
                {r} Star{r === '1' ? '' : 's'}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <label className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium">
          <Checkbox checked={verifiedOnly} onCheckedChange={(c) => setVerifiedOnly(Boolean(c))} />
          Verified purchase only
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {STATUS_TABS.map((tab) => {
          const count = tab.value === '' ? counts.all : counts[tab.value]
          const active = statusFilter === tab.value
          return (
            <button
              key={tab.label}
              type="button"
              onClick={() => setStatusFilter(tab.value)}
              className={cn(
                'flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
              )}
            >
              {tab.label}
              <span className={cn('rounded-full px-1.5 text-[10px]', active ? 'bg-primary-foreground/20' : 'bg-muted')}>
                {count}
              </span>
            </button>
          )
        })}
      </div>

      {selectedIds.size > 0 && (
        <div className="flex items-center gap-2 rounded-md bg-accent px-3 py-2 text-sm">
          <span className="font-medium">{selectedIds.size} selected</span>
          <Button size="sm" variant="outline" onClick={() => bulkModerate('approved')}>
            <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
            Approve selected
          </Button>
          <Button size="sm" variant="outline" onClick={() => bulkModerate('rejected')}>
            <X className="mr-1 h-3.5 w-3.5" />
            Reject selected
          </Button>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSelectedIds(new Set())}>
            Clear
          </Button>
        </div>
      )}

      {loading && <p className="text-sm text-muted-foreground">Loading reviews…</p>}
      {error && <p className="text-sm text-destructive">Failed to load reviews.</p>}

      {data && (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <Checkbox
                    checked={reviews.length > 0 && selectedIds.size === reviews.length}
                    onCheckedChange={toggleSelectAll}
                    aria-label="Select all reviews"
                  />
                </TableHead>
                <TableHead>Product</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Rating</TableHead>
                <TableHead>Review</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Date (IST)</TableHead>
                <TableHead className="w-40" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {reviews.map((rev) => (
                <TableRow key={rev.id}>
                  <TableCell>
                    <Checkbox
                      checked={selectedIds.has(rev.id)}
                      onCheckedChange={() => toggleSelected(rev.id)}
                      aria-label={`Select review by ${rev.author_name}`}
                    />
                  </TableCell>
                  <TableCell className="font-medium">{rev.product?.name ?? '—'}</TableCell>
                  <TableCell>
                    <div className="flex flex-col gap-1">
                      <span className="font-medium">{rev.author_name}</span>
                      {rev.verified_purchase && (
                        <Badge variant="outline" className="w-fit gap-1 text-[10px] text-emerald-600">
                          <ShieldCheck className="h-3 w-3" />
                          Verified
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex items-center gap-1 font-medium">
                      {rev.rating}
                      <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />
                    </span>
                  </TableCell>
                  <TableCell className="max-w-md whitespace-normal">
                    {rev.title && <p className="font-medium">{rev.title}</p>}
                    {rev.body && <p className="line-clamp-2 text-xs text-muted-foreground">{rev.body}</p>}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className={STATUS_STYLE[rev.moderation_status]}>
                      {rev.moderation_status}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(rev.created_at).toLocaleString('en-IN', {
                      timeZone: 'Asia/Kolkata',
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </TableCell>
                  <TableCell className="flex justify-end gap-1">
                    {rev.moderation_status !== 'approved' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        title="Approve"
                        onClick={() => moderateSingle(rev.id, 'approved')}
                      >
                        <Check className="h-4 w-4 text-emerald-600" />
                      </Button>
                    )}
                    {rev.moderation_status !== 'rejected' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        title="Reject"
                        onClick={() => moderateSingle(rev.id, 'rejected')}
                      >
                        <X className="h-4 w-4 text-amber-600" />
                      </Button>
                    )}
                    {rev.moderation_status !== 'reported' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        title="Flag as Reported"
                        onClick={() => moderateSingle(rev.id, 'reported')}
                      >
                        Report
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" title="Delete" onClick={() => handleDelete(rev.id)}>
                      <Trash2 className="h-4 w-4 text-destructive" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {reviews.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-10 text-center text-muted-foreground">
                    No reviews match these filters.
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
