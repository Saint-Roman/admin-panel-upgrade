import { useEffect, useMemo, useState } from 'react'
import { Heart, Search, UserCheck, Users } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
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
import { formatCurrency } from '@/lib/currency'

interface WishlistItem {
  id: string
  product_id: string
  product: {
    id: string
    name: string
    slug: string
    sku: string | null
    image_url: string | null
    base_price: number
  } | null
  variant: { id: string; sku: string | null; size: string | null; cup_size: string | null; color: string | null } | null
  visitor_type: 'customer' | 'guest'
  customer: { id: string; name: string | null; email: string | null; phone: string | null } | null
  visitor_id: string | null
  visitor_reference: string
  created_at: string
}

interface ProductWishlistCount {
  product_id: string
  product_name: string
  sku: string | null
  image_url: string | null
  base_price: number
  total_wishlists: number
  customer_wishlists: number
  guest_wishlists: number
  last_wishlisted_at: string
}

interface ProductOption {
  id: string
  name: string
}

function variantSummary(v: WishlistItem['variant']) {
  if (!v) return 'Any variant'
  const sizePart = v.cup_size ? `${v.size ?? ''}${v.cup_size}` : v.size
  return [sizePart, v.color].filter(Boolean).join(' / ') || v.sku || 'Default'
}

export function WishlistPage() {
  const [activeTab, setActiveTab] = useState<'activity' | 'counts'>('activity')
  const [productFilter, setProductFilter] = useState('all')
  const [visitorType, setVisitorType] = useState('all')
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
    if (dateFrom) usp.set('date_from', dateFrom)
    if (dateTo) usp.set('date_to', dateTo)
    if (debouncedSearch.trim()) usp.set('search', debouncedSearch.trim())
    return `/wishlist?${usp.toString()}`
  }, [productFilter, visitorType, dateFrom, dateTo, debouncedSearch])

  const { data, loading, error } = useApiResource<{
    items: WishlistItem[]
    product_counts: ProductWishlistCount[]
    summary: {
      total_items: number
      customer_items: number
      guest_items: number
      unique_products: number
    }
  }>(queryPath)
  const { data: productsData } = useApiResource<{ products: ProductOption[] }>('/products')

  const summary = data?.summary

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Wishlist Management</h1>
          <p className="text-sm text-muted-foreground">
            Customer and guest wishlist demand by product and variant, with role-based PII masking.
          </p>
        </div>

        <div className="flex rounded-lg border p-1">
          <button
            type="button"
            onClick={() => setActiveTab('activity')}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === 'activity' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Wishlist Items ({data?.items.length ?? 0})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('counts')}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === 'counts' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Counts by Product ({data?.product_counts.length ?? 0})
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Heart className="h-3.5 w-3.5" />
              Total Wishlisted
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.total_items ?? 0}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <UserCheck className="h-3.5 w-3.5" />
              Customer Items
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.customer_items ?? 0}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Users className="h-3.5 w-3.5" />
              Guest Items
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.guest_items ?? 0}</CardContent>
        </Card>
        <Card size="sm">
          <CardHeader>
            <CardTitle className="text-xs font-medium text-muted-foreground">Unique Products</CardTitle>
          </CardHeader>
          <CardContent className="text-xl font-semibold">{summary?.unique_products ?? 0}</CardContent>
        </Card>
      </div>

      {data && data.product_counts.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">Trending Wishlisted Products</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {data.product_counts.slice(0, 5).map((p) => (
              <Badge key={p.product_id} variant="secondary" className="gap-1.5 py-1">
                <span>{p.product_name}</span>
                <span className="font-semibold">{p.total_wishlists} saves</span>
              </Badge>
            ))}
          </CardContent>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search product, SKU, or customer/visitor…"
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

        <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-36" />
        <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-36" />
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading wishlist records…</p>}
      {error && <p className="text-sm text-destructive">Failed to load wishlist data.</p>}

      {data && activeTab === 'activity' && (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Product</TableHead>
                <TableHead>Selected Variant</TableHead>
                <TableHead>Visitor Type</TableHead>
                <TableHead>Customer / Visitor Reference</TableHead>
                <TableHead>Date Added (IST)</TableHead>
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
                      <div>
                        <p className="font-medium">{item.product?.name ?? 'Unknown product'}</p>
                        <p className="text-xs text-muted-foreground">
                          {item.product?.sku ?? '—'} ·{' '}
                          {item.product ? formatCurrency(item.product.base_price) : '—'}
                        </p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{variantSummary(item.variant)}</TableCell>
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
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(item.created_at).toLocaleString('en-IN', {
                      timeZone: 'Asia/Kolkata',
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </TableCell>
                </TableRow>
              ))}
              {data.items.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                    No wishlist records match these filters.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {data && activeTab === 'counts' && (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Product</TableHead>
                <TableHead>Total Wishlists</TableHead>
                <TableHead>Customers</TableHead>
                <TableHead>Guests</TableHead>
                <TableHead>Last Added (IST)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.product_counts.map((row) => (
                <TableRow key={row.product_id}>
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      {row.image_url ? (
                        <img src={row.image_url} alt="" className="h-9 w-9 rounded-md border object-cover" />
                      ) : (
                        <div className="h-9 w-9 rounded-md border bg-muted" />
                      )}
                      <div>
                        <p className="font-medium">{row.product_name}</p>
                        <p className="text-xs text-muted-foreground">
                          {row.sku ?? '—'} · {formatCurrency(row.base_price)}
                        </p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="font-semibold">{row.total_wishlists}</TableCell>
                  <TableCell>{row.customer_wishlists}</TableCell>
                  <TableCell>{row.guest_wishlists}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {new Date(row.last_wishlisted_at).toLocaleString('en-IN', {
                      timeZone: 'Asia/Kolkata',
                      dateStyle: 'medium',
                      timeStyle: 'short',
                    })}
                  </TableCell>
                </TableRow>
              ))}
              {data.product_counts.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                    No wishlisted products found.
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
