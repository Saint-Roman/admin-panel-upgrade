import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bell, Menu, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { useAuth } from '@/context/AuthContext'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'

interface Notification {
  id: string
  persisted?: boolean
  type: string
  severity?: string
  title?: string
  message: string
  linkPath?: string
  isRead?: boolean
}

interface SearchResults {
  orders: { id: string; order_number: string; customer_name: string; status: string }[]
  products: { id: string; name: string; sku: string | null; status: string }[]
  customers: { id: string; name: string; email: string | null; phone: string | null }[]
}

interface HeaderProps {
  onOpenMobileMenu?: () => void
}

export function Header({ onOpenMobileMenu }: HeaderProps) {
  const navigate = useNavigate()
  const { user, role, signOut } = useAuth()
  const { data, refetch } = useApiResource<{ notifications: Notification[]; count: number }>('/notifications')
  const [open, setOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)

  // Global search state
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResults | null>(null)
  const [searching, setSearching] = useState(false)
  const searchRef = useRef<HTMLDivElement>(null)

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
    }, 250)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) setOpen(false)
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setResults(null)
    }
    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpen(false)
        setResults(null)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [])

  async function handleNotificationClick(n: Notification) {
    if (n.persisted && !n.isRead) {
      await apiFetch(`/notifications/${n.id}/read`, { method: 'PATCH' }).catch(() => {})
      refetch()
    }
    setOpen(false)
    if (n.linkPath) navigate(n.linkPath)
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
    <header className="relative flex h-14 shrink-0 items-center justify-between gap-3 border-b bg-background px-4">
      <div className="flex flex-1 items-center gap-2">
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

        {/* Global Admin Search (D1 §3.3) */}
        <div className="relative w-full max-w-sm" ref={searchRef}>
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search orders, SKUs, customers…"
            className="h-9 pl-8 text-sm"
            aria-label="Global admin search"
          />
          {results && (
            <div className="absolute left-0 top-10 z-50 w-full min-w-[280px] rounded-md border bg-popover p-2 shadow-lg">
              {searching && <p className="px-2 py-1 text-xs text-muted-foreground">Searching…</p>}
              {!searching && totalMatches === 0 && (
                <p className="px-2 py-1.5 text-sm text-muted-foreground">No matching records.</p>
              )}
              {results.orders.length > 0 && (
                <div className="mb-2">
                  <p className="px-2 py-0.5 text-xs font-semibold uppercase text-muted-foreground">Orders</p>
                  {results.orders.map((o) => (
                    <button
                      key={o.id}
                      type="button"
                      onClick={() => jumpTo('/orders')}
                      className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-sm hover:bg-accent"
                    >
                      <span className="truncate font-medium">{o.order_number} · {o.customer_name}</span>
                      <Badge variant="outline" className="ml-2 shrink-0 text-xs">{o.status}</Badge>
                    </button>
                  ))}
                </div>
              )}
              {results.products.length > 0 && (
                <div className="mb-2">
                  <p className="px-2 py-0.5 text-xs font-semibold uppercase text-muted-foreground">Products</p>
                  {results.products.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => jumpTo('/products')}
                      className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-sm hover:bg-accent"
                    >
                      <span className="truncate font-medium">{p.name}</span>
                      {p.sku && <span className="ml-2 text-xs text-muted-foreground">{p.sku}</span>}
                    </button>
                  ))}
                </div>
              )}
              {results.customers.length > 0 && (
                <div>
                  <p className="px-2 py-0.5 text-xs font-semibold uppercase text-muted-foreground">Customers</p>
                  {results.customers.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => jumpTo('/customers')}
                      className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-sm hover:bg-accent"
                    >
                      <span className="truncate font-medium">{c.name}</span>
                      <span className="ml-2 truncate text-xs text-muted-foreground">{c.phone || c.email || ''}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3">
        <div className="relative" ref={dropdownRef}>
          <Button variant="outline" size="sm" onClick={() => setOpen((o) => !o)} aria-label="Notifications">
            <Bell className="h-4 w-4" />
            {data && data.count > 0 && (
              <span className="ml-1 rounded-full bg-destructive px-1.5 text-xs text-destructive-foreground">
                {data.count}
              </span>
            )}
          </Button>
          {open && (
            <div className="absolute right-0 top-10 z-50 w-80 rounded-md border bg-popover p-2 shadow-md">
              <div className="flex items-center justify-between px-2 py-1">
                <p className="text-sm font-medium">Notifications</p>
                <button
                  type="button"
                  onClick={handleMarkAllRead}
                  className="text-xs text-muted-foreground hover:text-foreground"
                >
                  Mark all read
                </button>
              </div>
              <div className="flex max-h-80 flex-col gap-1 overflow-y-auto">
                {data && data.notifications.length > 0 ? (
                  data.notifications.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => handleNotificationClick(n)}
                      className={`rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent ${
                        n.isRead ? 'opacity-60' : 'font-medium'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs uppercase text-muted-foreground">{n.type}</span>
                        {!n.isRead && <span className="h-2 w-2 rounded-full bg-primary" />}
                      </div>
                      <p className="text-sm">{n.message}</p>
                    </button>
                  ))
                ) : (
                  <p className="px-2 py-1.5 text-sm text-muted-foreground">Nothing to show right now.</p>
                )}
              </div>
            </div>
          )}
        </div>
        <span className="hidden text-sm text-muted-foreground sm:inline">
          {user?.email}
          {role ? ` (${role})` : ''}
        </span>
        <Button variant="outline" size="sm" onClick={() => signOut()}>
          Sign out
        </Button>
      </div>
    </header>
  )
}
