import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Eye, Search, Settings2, Users, UserCheck } from 'lucide-react'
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'

interface RecentlyViewedItem {
  id: string
  product_id: string
  product: { id: string; name: string; slug: string; sku: string | null; image_url: string | null } | null
  visitor_type: 'customer' | 'guest'
  customer: { id: string; name: string | null; email: string | null; phone: string | null } | null
  visitor_id: string | null
  visitor_reference: string
  view_count: number
  last_viewed_at: string
}

interface RecentlyViewedSettings {
  enabled: boolean
  max_items: number
  sort_by: 'recently_viewed' | 'most_viewed'
  only_in_stock: boolean
  dedup_window_minutes: number
}

interface ProductOption {
  id: string
  name: string
}

export function RecentlyViewedPage() {
  const [productFilter, setProductFilter] = useState('all')
  const [visitorType, setVisitorType] = useState('all')
  const [sortBy, setSortBy] = useState<'recently_viewed' | 'most_viewed'>('recently_viewed')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput), 250)
    return () => clearTimeout(t)
  }, [searchInput])

  const queryPath = useMemo(() => {
    const usp = new URLSearchParams()
    if (productFilter !== 'all') usp.set('product_id', productFilter)
    if (visitorType !== 'all') usp.set('visitor_type', visitorType)
    if (sortBy) usp.set('sort', sortBy)
    if (dateFrom) usp.set('date_from', dateFrom)
    if (dateTo) usp.set('date_to', dateTo)
    if (debouncedSearch.trim()) usp.set('search', debouncedSearch.trim())
    return `/recently-viewed?${usp.toString()}`
  }, [productFilter, visitorType, sortBy, dateFrom, dateTo, debouncedSearch])

  const { data, loading, error, refetch } = useApiResource<{
    items: RecentlyViewedItem[]
    total: number
    summary: {
      total_records: number
      total_views: number
      customer_views: number
      guest_views: number
      unique_products: number
    }
    settings: RecentlyViewedSettings
  }>(queryPath)

  const { data: productsData } = useApiResource<{ products: ProductOption[] }>('/products')

  // Rules config modal
  const [rulesOpen, setRulesOpen] = useState(false)
  const [cfgEnabled, setCfgEnabled] = useState(true)
  const [cfgMaxItems, setCfgMaxItems] = useState('6')
  const [cfgSortBy, setCfgSortBy] = useState<'recently_viewed' | 'most_viewed'>('recently_viewed')
  const [cfgOnlyInStock, setCfgOnlyInStock] = useState(false)
  const [cfgDedupMinutes, setCfgDedupMinutes] = useState('30')
  const [savingRules, setSavingRules] = useState(false)

  function openRules() {
    if (data?.settings) {
      setCfgEnabled(data.settings.enabled)
      setCfgMaxItems(String(data.settings.max_items))
      setCfgSortBy(data.settings.sort_by)
      setCfgOnlyInStock(data.settings.only_in_stock)
      setCfgDedupMinutes(String(data.settings.dedup_window_minutes))
    }
    setRulesOpen(true)
  }

  async function handleSaveRules(e: FormEvent) {
    e.preventDefault()
    setSavingRules(true)
    try {
      await apiFetch('/recently-viewed/settings', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: cfgEnabled,
          max_items: Number(cfgMaxItems) || 6,
          sort_by: cfgSortBy,
          only_in_stock: cfgOnlyInStock,
          dedup_window_minutes: Number(cfgDedupMinutes) || 30,
        }),
      })
      toast.success('Storefront display rules saved')
      setRulesOpen(false)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save rules')
    } finally {
      setSavingRules(false)
    }
  }

  const summary = data?.summary

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Recently Viewed Products</h1>
          <p className="text-sm text-muted-foreground">
            Track product-view activity across logged-in customers and guest visitors with refresh deduplication.
          </p>
        </div>
        <Button variant="outline" onClick={openRules}>
          <Settings2 className="mr-1.5 h-4 w-4" />
          Storefront Display Rules
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Eye className="h-3.5 w-3.5" />
              Total Views
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.total_views ?? 0}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <UserCheck className="h-3.5 w-3.5" />
              Customer Views
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.customer_views ?? 0}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Users className="h-3.5 w-3.5" />
              Guest Views
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.guest_views ?? 0}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-xs font-medium text-muted-foreground">Unique Products Viewed</CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.unique_products ?? 0}</CardContent>
        </Card>
      </div>

      {data && data.items.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">Most-Viewed Products</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {Object.values(
              data.items.reduce<Record<string, { name: string; views: number }>>((acc, item) => {
                const pid = item.product_id
                const name = item.product?.name ?? pid
                if (!acc[pid]) acc[pid] = { name, views: 0 }
                acc[pid].views += Number(item.view_count || 1)
                return acc
              }, {})
            )
              .sort((a, b) => b.views - a.views)
              .slice(0, 5)
              .map((p) => (
                <Badge key={p.name} variant="secondary" className="gap-1.5 py-1">
                  <span>{p.name}</span>
                  <span className="font-semibold">{p.views} views</span>
                </Badge>
              ))}
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search product name, ID, customer, or visitor…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-8"
          />
        </div>

        <Select value={productFilter} onValueChange={(v) => setProductFilter(v ?? 'all')}>
          <SelectTrigger className="w-48">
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

        <Select value={visitorType} onValueChange={(v) => setVisitorType(v ?? 'all')}>
          <SelectTrigger className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All visitors</SelectItem>
            <SelectItem value="customer">Logged-in</SelectItem>
            <SelectItem value="guest">Guests</SelectItem>
          </SelectContent>
        </Select>

        <Select value={sortBy} onValueChange={(v) => setSortBy((v as 'recently_viewed' | 'most_viewed') ?? 'recently_viewed')}>
          <SelectTrigger className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="recently_viewed">Sort: Recently Viewed</SelectItem>
            <SelectItem value="most_viewed">Sort: Most Viewed</SelectItem>
          </SelectContent>
        </Select>

        <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-36" />
        <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-36" />
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading activity…</p>}
      {error && <p className="text-sm text-destructive">Failed to load recently viewed activity.</p>}

      {data && (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Product</TableHead>
                <TableHead>Product ID</TableHead>
                <TableHead>Visitor Type</TableHead>
                <TableHead>Customer / Visitor Reference</TableHead>
                <TableHead>View Count</TableHead>
                <TableHead>Last Viewed (IST)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.items.map((item) => (
                <TableRow key={item.id}>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      {item.product?.image_url ? (
                        <img src={item.product.image_url} alt="" className="h-9 w-9 rounded-md border object-cover" />
                      ) : (
                        <div className="h-9 w-9 rounded-md border bg-muted" />
                      )}
                      <span className="font-medium">{item.product?.name ?? 'Unknown product'}</span>
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {item.product_id.slice(0, 8)}…
                  </TableCell>
                  <TableCell>
                    <Badge variant={item.visitor_type === 'customer' ? 'default' : 'secondary'}>
                      {item.visitor_type === 'customer' ? 'Customer' : 'Guest'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col text-sm">
                      <span>{item.visitor_reference}</span>
                      {item.customer?.email && (
                        <span className="text-xs text-muted-foreground">{item.customer.email}</span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="font-semibold">{item.view_count}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(item.last_viewed_at).toLocaleString('en-IN', {
                      timeZone: 'Asia/Kolkata',
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </TableCell>
                </TableRow>
              ))}
              {data.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-10 text-center text-muted-foreground">
                    No product view records found.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      <Dialog open={rulesOpen} onOpenChange={setRulesOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Storefront Display &amp; Deduplication Rules</DialogTitle>
            <DialogDescription>
              Configure how recently viewed products render on the storefront and how page refreshes are deduplicated.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveRules} className="flex flex-col gap-4">
            <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
              <Checkbox checked={cfgEnabled} onCheckedChange={(c) => setCfgEnabled(Boolean(c))} />
              Enable Recently Viewed section on storefront
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
              <Checkbox checked={cfgOnlyInStock} onCheckedChange={(c) => setCfgOnlyInStock(Boolean(c))} />
              Only show in-stock products (ATS &gt; 0)
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="rv-max">Max items displayed</Label>
                <Input
                  id="rv-max"
                  type="number"
                  min={1}
                  max={24}
                  value={cfgMaxItems}
                  onChange={(e) => setCfgMaxItems(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="rv-dedup">Dedup window (minutes)</Label>
                <Input
                  id="rv-dedup"
                  type="number"
                  min={1}
                  max={1440}
                  value={cfgDedupMinutes}
                  onChange={(e) => setCfgDedupMinutes(e.target.value)}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label>Storefront Ordering</Label>
              <Select
                value={cfgSortBy}
                onValueChange={(v) => setCfgSortBy((v as 'recently_viewed' | 'most_viewed') ?? 'recently_viewed')}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="recently_viewed">Most recently viewed first</SelectItem>
                  <SelectItem value="most_viewed">Most viewed count first</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingRules}>
                {savingRules ? 'Saving…' : 'Save rules'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
