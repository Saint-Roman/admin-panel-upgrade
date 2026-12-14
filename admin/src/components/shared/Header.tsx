import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { AlertTriangle, Bell, CheckCheck, LogOut, Menu, Package, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { useAuth } from '@/context/AuthContext'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'

interface StockNotification {
  id: string
  persisted?: boolean
  type: 'low_stock'
  severity: 'warning' | 'critical'
  title: string
  message: string
  productName?: string
  sku?: string
  variantLabel?: string
  availableStock?: number | null
  threshold?: number
  linkPath?: string
  isRead: boolean
  createdAt?: string | null
}

interface NotificationsResponse {
  notifications: StockNotification[]
  count: number
  unreadCount?: number
  total?: number
  threshold?: number
}

interface SearchResults {
  orders: { id: string; order_number: string; customer_name: string; status: string }[]
  products: { id: string; name: string; sku: string | null; status: string }[]
  customers: { id: string; name: string; email: string | null; phone: string | null }[]
}

interface HeaderProps {
  onOpenMobileMenu?: () => void
}

const ROUTE_TITLES: Record<string, string> = {
  '/': 'Dashboard',
  '/orders': 'Orders & Fulfilment',
  '/products': 'Products',
  '/categories': 'Categories',
  '/inventory': 'Inventory',
  '/warehouse': 'Warehouse',
  '/barcode-scanner': 'Barcode Scanner',
  '/shipping': 'Shipping & Delivery',
  '/returns': 'Returns & Refunds',
  '/abandoned-carts': 'Abandoned Carts',
  '/communications': 'WhatsApp & Email',
  '/customers': 'Customers',
  '/crm': 'CRM Segments',
  '/reviews': 'Product Reviews',
  '/recently-viewed': 'Recently Viewed',
  '/wishlist': 'Wishlist Analytics',
  '/coupons': 'Coupons',
  '/influencers': 'Influencers',
  '/marketing': 'Marketing',
  '/finance': 'Finance',
  '/reports': 'Reports & Analytics',
  '/ai': 'AI Control Center',
  '/support': 'Support Tickets',
  '/audit-logs': 'Audit Logs',
  '/team': 'Team & Access',
  '/banners': 'Banners',
  '/testimonials': 'Testimonials',
  '/media': 'Media Library',
  '/blog-posts': 'Blog Posts',
  '/faqs': 'FAQs',
  '/newsletter': 'Newsletter',
  '/settings': 'Settings',
}

function formatTimeAgo(iso?: string | null) {
  if (!iso) return ''
  const diffMs = Date.now() - new Date(iso).getTime()
  const mins = Math.max(1, Math.floor(diffMs / 60000))
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
}

export function Header({ onOpenMobileMenu }: HeaderProps) {
  const navigate = useNavigate()
  const location = useLocation()
  const { user, fullName, role, signOut } = useAuth()
  const { data, refetch } = useApiResource<NotificationsResponse>('/notifications')

  const [open, setOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)

  // Global search state
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResults | null>(null)
  const [searching, setSearching] = useState(false)
  const searchRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const pageTitle = ROUTE_TITLES[location.pathname] ?? 'Saint Roman Admin'
  const unreadCount = data?.unreadCount ?? data?.count ?? 0
  const displayName = fullName || user?.email?.split('@')[0] || 'Admin'
  const initials = displayName.slice(0, 2).toUpperCase()

  // Refresh stock notifications periodically (every 60s)
  useEffect(() => {
    const id = setInterval(() => {
      refetch()
    }, 60_000)
    return () => clearInterval(id)
  }, [refetch])

  // Debounced global search
  useEffect(() => {
    if (query.trim().length < 2) {
      setResults(null)
      return
    }
    const timer = setTimeout(async () => {
      setSearching(true)
      try {
        const res = await apiFetch(`/search?q=${encodeURIComponent(query.trim())}`)
        setResults(res)
      } catch {
        setResults(null)
      } finally {
        setSearching(false)
      }
    }, 220)
    return () => clearTimeout(timer)
  }, [query])

  // Outside click, Escape, and Ctrl+K shortcut for global search
  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) setOpen(false)
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setResults(null)
    }
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        searchInputRef.current?.focus()
      } else if (e.key === 'Escape') {
        setOpen(false)
        setResults(null)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [])

  async function handleNotificationClick(n: StockNotification) {
    if (!n.isRead) {
      await apiFetch(`/notifications/${n.id}/read`, { method: 'PATCH' }).catch(() => {})
      refetch()
    }
    setOpen(false)
    navigate(n.linkPath || '/inventory')
  }

  async function handleMarkAllRead() {
    await apiFetch('/notifications/read-all', { method: 'POST' }).catch(() => {})
    refetch()
  }

  function jumpTo(path: string) {
    setResults(null)
    setQuery('')
    navigate(path)
  }

  const totalMatches =
    (results?.orders.length ?? 0) + (results?.products.length ?? 0) + (results?.customers.length ?? 0)

  return (
    <header className="relative flex h-16 shrink-0 items-center justify-between gap-4 border-b border-border bg-card/90 px-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] backdrop-blur-md md:px-6">
      {/* Left: Mobile menu + Modern Global Search */}
      <div className="flex flex-1 items-center gap-3">
        {onOpenMobileMenu && (
          <Button
            variant="ghost"
            size="sm"
            className="md:hidden"
            onClick={onOpenMobileMenu}
            aria-label="Open navigation menu"
          >
            <Menu className="h-5 w-5" />
          </Button>
        )}

        <div className="relative w-full max-w-xs lg:max-w-sm" ref={searchRef}>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchInputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search orders, SKUs, customers…"
            className="h-9 rounded-xl border-border bg-secondary/70 pl-9 pr-14 text-sm placeholder:text-muted-foreground/75 focus-visible:border-primary/60 focus-visible:bg-card"
            aria-label="Global admin search"
          />
          <kbd className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-border bg-card px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground sm:inline-block">
            Ctrl K
          </kbd>

          {results && (
            <div className="absolute left-0 top-11 z-50 w-full min-w-[300px] rounded-xl border border-border bg-popover p-2.5 shadow-xl">
              {searching && <p className="px-2 py-1.5 text-xs text-muted-foreground">Searching…</p>}
              {!searching && totalMatches === 0 && (
                <p className="px-2 py-2 text-sm text-muted-foreground">No matching records found.</p>
              )}
              {results.orders.length > 0 && (
                <div className="mb-2">
                  <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Orders
                  </p>
                  {results.orders.map((o) => (
                    <button
                      key={o.id}
                      type="button"
                      onClick={() => jumpTo('/orders')}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-accent"
                    >
                      <span className="truncate font-medium">
                        {o.order_number} · {o.customer_name}
                      </span>
                      <Badge variant="outline" className="ml-2 shrink-0 text-[11px]">
                        {o.status}
                      </Badge>
                    </button>
                  ))}
                </div>
              )}
              {results.products.length > 0 && (
                <div className="mb-2">
                  <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Products
                  </p>
                  {results.products.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => jumpTo('/products')}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-accent"
                    >
                      <span className="truncate font-medium">{p.name}</span>
                      {p.sku && <span className="ml-2 font-mono text-xs text-muted-foreground">{p.sku}</span>}
                    </button>
                  ))}
                </div>
              )}
              {results.customers.length > 0 && (
                <div>
                  <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                    Customers
                  </p>
                  {results.customers.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => jumpTo('/customers')}
                      className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-accent"
                    >
                      <span className="truncate font-medium">{c.name}</span>
                      <span className="ml-2 truncate text-xs text-muted-foreground">
                        {c.phone || c.email || ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Center: Dynamic Page Title (inspired by reference layout) */}
      <div className="hidden lg:block">
        <h2 className="text-base font-semibold tracking-tight text-foreground">{pageTitle}</h2>
      </div>

      {/* Right: Low-Stock Alert Bell + User Profile */}
      <div className="flex flex-1 items-center justify-end gap-3">
        <div className="relative" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => {
              const next = !open
              setOpen(next)
              if (next) refetch()
            }}
            aria-label="Low-stock notifications"
            className="relative flex h-9 w-9 items-center justify-center rounded-xl border border-border bg-secondary/60 text-foreground transition-colors hover:border-primary/50 hover:bg-accent"
          >
            <Bell className="h-4 w-4" />
            {unreadCount > 0 && (
              <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground shadow-sm">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </button>

          {open && (
            <div className="absolute right-0 top-11 z-50 w-96 max-w-[92vw] rounded-xl border border-border bg-popover p-3 shadow-xl">
              <div className="mb-2 flex items-center justify-between border-b border-border pb-2">
                <div>
                  <p className="text-sm font-semibold text-foreground">Low Stock Alerts</p>
                  <p className="text-[11px] text-muted-foreground">
                    Triggered only when available stock falls below {data?.threshold ?? 50} units
                  </p>
                </div>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={handleMarkAllRead}
                    className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-primary transition-colors hover:bg-primary/10"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                    Mark all read
                  </button>
                )}
              </div>

              <div className="flex max-h-80 flex-col gap-1.5 overflow-y-auto">
                {data && data.notifications.length > 0 ? (
                  data.notifications.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => handleNotificationClick(n)}
                      className={`flex w-full items-start gap-3 rounded-xl border p-2.5 text-left transition-colors hover:bg-accent/70 ${
                        n.isRead
                          ? 'border-transparent bg-transparent opacity-65'
                          : 'border-primary/25 bg-primary/[0.06]'
                      }`}
                    >
                      <div
                        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                          n.severity === 'critical'
                            ? 'bg-destructive/12 text-destructive'
                            : 'bg-amber-500/15 text-amber-700'
                        }`}
                      >
                        <AlertTriangle className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {n.productName || n.title}
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {formatTimeAgo(n.createdAt)}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span className="font-mono">SKU: {n.sku || '—'}</span>
                          {n.variantLabel && <span>· {n.variantLabel}</span>}
                        </div>
                        <div className="mt-1.5 flex items-center justify-between">
                          <span
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                              (n.availableStock ?? 0) === 0
                                ? 'bg-destructive/12 text-destructive'
                                : 'bg-amber-500/15 text-amber-800'
                            }`}
                          >
                            <Package className="h-3 w-3" />
                            {n.availableStock ?? 0} available
                          </span>
                          {!n.isRead && <span className="h-2 w-2 rounded-full bg-primary" />}
                        </div>
                      </div>
                    </button>
                  ))
                ) : (
                  <div className="flex flex-col items-center justify-center gap-1 py-8 text-center">
                    <Package className="h-7 w-7 text-muted-foreground/50" />
                    <p className="text-sm font-medium text-foreground">All stock healthy</p>
                    <p className="text-xs text-muted-foreground">
                      No products currently below {data?.threshold ?? 50} available units.
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* User profile pill */}
        <div className="hidden items-center gap-2.5 rounded-xl border border-border bg-secondary/50 py-1 pl-1.5 pr-3 sm:flex">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/15 text-xs font-semibold text-primary">
            {initials}
          </div>
          <div className="flex flex-col leading-tight">
            <span className="max-w-[130px] truncate text-xs font-medium text-foreground">{displayName}</span>
            {role && <span className="text-[10px] capitalize text-muted-foreground">{role}</span>}
          </div>
        </div>

        <Button
          variant="ghost"
          size="sm"
          onClick={() => signOut()}
          className="h-9 rounded-xl border border-border bg-secondary/50 px-2.5 text-muted-foreground hover:border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
          title="Sign out"
        >
          <LogOut className="h-4 w-4" />
          <span className="ml-1.5 hidden xl:inline">Sign out</span>
        </Button>
      </div>
    </header>
  )
}
