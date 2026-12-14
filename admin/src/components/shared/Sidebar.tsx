import { NavLink } from 'react-router-dom'
import { cn } from '@/lib/utils'
import { useAuth } from '@/context/AuthContext'
import {
  LayoutDashboard, FolderTree, Package, Boxes, ClipboardList, Undo2, Users,
  Wallet, Newspaper, HelpCircle, Tag, BarChart3, Warehouse, LifeBuoy,
  ScrollText, Image, ImagePlus, UserCog, Megaphone, LineChart, Truck,
  Contact, Sparkles, Settings, Barcode, Quote, ShoppingCart, Mail, X,
  PanelLeftClose, PanelLeftOpen, MessageSquare, Eye, Heart, MessageSquareQuote
} from 'lucide-react'

interface NavItem {
  to: string
  label: string
  icon: typeof LayoutDashboard
  permission: string
}

interface NavGroup {
  title: string
  items: NavItem[]
}

const navGroups: NavGroup[] = [
  {
    title: 'Overview',
    items: [
      { to: '/', label: 'Dashboard', icon: LayoutDashboard, permission: 'dashboard.view' },
      { to: '/reports', label: 'Reports', icon: BarChart3, permission: 'reports.view' },
      { to: '/finance', label: 'Finance', icon: Wallet, permission: 'finance.view' },
      { to: '/ai', label: 'AI Center', icon: Sparkles, permission: 'ai.use' },
    ],
  },
  {
    title: 'Commerce',
    items: [
      { to: '/orders', label: 'Orders', icon: ClipboardList, permission: 'orders.view' },
      { to: '/products', label: 'Products', icon: Package, permission: 'products.view' },
      { to: '/categories', label: 'Categories', icon: FolderTree, permission: 'products.view' },
      { to: '/inventory', label: 'Inventory', icon: Boxes, permission: 'inventory.view' },
      { to: '/warehouse', label: 'Warehouse', icon: Warehouse, permission: 'inventory.view' },
      { to: '/barcode-scanner', label: 'Barcode Scanner', icon: Barcode, permission: 'inventory.view' },
      { to: '/shipping', label: 'Shipping', icon: Truck, permission: 'shipping.manage' },
      { to: '/returns', label: 'Returns', icon: Undo2, permission: 'returns.manage' },
    ],
  },
  {
    title: 'Customers & Growth',
    items: [
      { to: '/customers', label: 'Customers', icon: Users, permission: 'customers.view' },
      { to: '/crm', label: 'CRM', icon: Contact, permission: 'customers.view' },
      { to: '/recently-viewed', label: 'Recently Viewed', icon: Eye, permission: 'customers.view' },
      { to: '/wishlist', label: 'Wishlist', icon: Heart, permission: 'customers.view' },
      { to: '/reviews', label: 'Reviews', icon: MessageSquareQuote, permission: 'products.view' },
      { to: '/abandoned-carts', label: 'Abandoned Carts', icon: ShoppingCart, permission: 'marketing.manage' },
      { to: '/communications', label: 'WhatsApp & Email', icon: MessageSquare, permission: 'marketing.manage' },
      { to: '/coupons', label: 'Coupons', icon: Tag, permission: 'marketing.manage' },
      { to: '/influencers', label: 'Influencers', icon: Megaphone, permission: 'marketing.manage' },
      { to: '/marketing', label: 'Marketing', icon: LineChart, permission: 'marketing.manage' },
      { to: '/newsletter', label: 'Newsletter', icon: Mail, permission: 'marketing.manage' },
      { to: '/support', label: 'Support', icon: LifeBuoy, permission: 'support.manage' },
    ],
  },
  {
    title: 'Content & System',
    items: [
      { to: '/banners', label: 'Banners', icon: Image, permission: 'cms.manage' },
      { to: '/testimonials', label: 'Testimonials', icon: Quote, permission: 'cms.manage' },
      { to: '/media', label: 'Media Library', icon: ImagePlus, permission: 'cms.manage' },
      { to: '/blog-posts', label: 'Blog Posts', icon: Newspaper, permission: 'cms.manage' },
      { to: '/faqs', label: 'FAQs', icon: HelpCircle, permission: 'cms.manage' },
      { to: '/team', label: 'Team', icon: UserCog, permission: 'team.manage' },
      { to: '/audit-logs', label: 'Audit Logs', icon: ScrollText, permission: 'audit.view' },
      { to: '/settings', label: 'Settings', icon: Settings, permission: 'settings.manage' },
    ],
  },
]

interface SidebarProps {
  collapsed?: boolean
  onToggleCollapse?: () => void
  mobileOpen?: boolean
  onClose?: () => void
}

export function Sidebar({
  collapsed = false,
  onToggleCollapse,
  mobileOpen = false,
  onClose,
}: SidebarProps) {
  const { permissions, hasPermission } = useAuth()

  const visibleGroups = navGroups
    .map((group) => ({
      ...group,
      items:
        permissions.length > 0
          ? group.items.filter((item) => !item.permission || hasPermission(item.permission))
          : group.items,
    }))
    .filter((group) => group.items.length > 0)

  const renderNavContent = (isCompact: boolean, isMobile = false) => (
    <>
      {/* Brand header */}
      <div
        className={cn(
          'flex h-16 shrink-0 items-center border-b border-sidebar-border',
          isCompact ? 'justify-center px-2' : 'justify-between px-4'
        )}
      >
        <NavLink to="/" className="flex items-center gap-2.5 overflow-hidden">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] p-1 ring-1 ring-white/15">
            <img
              src="/favicon.png"
              alt="Saint Roman Logo"
              className="h-full w-full object-contain"
            />
          </div>
          {!isCompact && (
            <div className="flex flex-col leading-tight">
              <span className="truncate text-sm font-semibold tracking-[0.14em] text-sidebar-foreground">
                SAINT ROMAN
              </span>
              <span className="text-[10px] tracking-wider text-sidebar-foreground/55 uppercase">
                Admin Dashboard
              </span>
            </div>
          )}
        </NavLink>
        {isMobile && onClose && (
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-sidebar-foreground/70 hover:bg-white/10 hover:text-sidebar-foreground"
            aria-label="Close navigation menu"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Independent scrollable navigation */}
      <nav className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-4">
        {visibleGroups.map((group) => (
          <div key={group.title} className="flex flex-col gap-1">
            {!isCompact && (
              <p className="px-3 pb-1 text-[10px] font-semibold tracking-[0.12em] text-sidebar-foreground/45 uppercase">
                {group.title}
              </p>
            )}
            {group.items.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                end={to === '/'}
                title={isCompact ? label : undefined}
                onClick={() => isMobile && onClose?.()}
                className={({ isActive }) =>
                  cn(
                    'group relative flex shrink-0 items-center rounded-xl text-sm transition-all duration-150',
                    isCompact ? 'h-10 justify-center px-0' : 'gap-3 px-3 py-2',
                    isActive
                      ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground shadow-xs ring-1 ring-sidebar-primary/30'
                      : 'text-sidebar-foreground/75 hover:bg-white/[0.06] hover:text-sidebar-foreground'
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <Icon
                      className={cn(
                        'h-4 w-4 shrink-0 transition-colors',
                        isActive ? 'text-sidebar-primary' : 'text-sidebar-foreground/55 group-hover:text-sidebar-foreground'
                      )}
                    />
                    {!isCompact && <span className="truncate">{label}</span>}
                  </>
                )}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>

      {/* Desktop collapse/expand footer */}
      {!isMobile && onToggleCollapse && (
        <div className="shrink-0 border-t border-sidebar-border p-2.5">
          <button
            type="button"
            onClick={onToggleCollapse}
            title={isCompact ? 'Expand sidebar' : 'Collapse sidebar'}
            className={cn(
              'flex w-full items-center rounded-xl py-2 text-xs text-sidebar-foreground/65 transition-colors hover:bg-white/[0.06] hover:text-sidebar-foreground',
              isCompact ? 'justify-center px-0' : 'gap-2.5 px-3'
            )}
          >
            {isCompact ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <>
                <PanelLeftClose className="h-4 w-4" />
                <span>Collapse menu</span>
              </>
            )}
          </button>
        </div>
      )}
    </>
  )

  return (
    <>
      {/* Desktop / Tablet fixed-height collapsible sidebar */}
      <aside
        className={cn(
          'hidden h-svh shrink-0 border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200 md:flex md:flex-col',
          collapsed ? 'w-[72px]' : 'w-64'
        )}
      >
        {renderNavContent(collapsed, false)}
      </aside>

      {/* Mobile slide-over navigation drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={onClose}
            aria-hidden="true"
          />
          <aside className="relative z-10 flex h-svh w-72 max-w-[82vw] flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground shadow-2xl">
            {renderNavContent(false, true)}
          </aside>
        </div>
      )}
    </>
  )
}
