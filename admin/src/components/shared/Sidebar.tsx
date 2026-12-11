import { NavLink } from 'react-router-dom'
import { cn } from '@/lib/utils'
import { useAuth } from '@/context/AuthContext'
import {
  LayoutDashboard, FolderTree, Package, Boxes, ClipboardList, Undo2, Users,
  Wallet, Newspaper, HelpCircle, Tag, BarChart3, Warehouse, LifeBuoy,
  ScrollText, Image, ImagePlus, UserCog, Megaphone, LineChart, Truck,
  Contact, Sparkles, Settings, Barcode, Quote, ShoppingCart, Mail, X
} from 'lucide-react'

const navItems = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, permission: 'dashboard.view' },
  { to: '/categories', label: 'Categories', icon: FolderTree, permission: 'products.view' },
  { to: '/products', label: 'Products', icon: Package, permission: 'products.view' },
  { to: '/barcode-scanner', label: 'Barcode Scanner', icon: Barcode, permission: 'inventory.view' },
  { to: '/inventory', label: 'Inventory', icon: Boxes, permission: 'inventory.view' },
  { to: '/orders', label: 'Orders', icon: ClipboardList, permission: 'orders.view' },
  { to: '/warehouse', label: 'Warehouse', icon: Warehouse, permission: 'inventory.view' },
  { to: '/shipping', label: 'Shipping', icon: Truck, permission: 'shipping.manage' },
  { to: '/returns', label: 'Returns', icon: Undo2, permission: 'returns.manage' },
  { to: '/abandoned-carts', label: 'Abandoned Carts', icon: ShoppingCart, permission: 'marketing.manage' },
  { to: '/customers', label: 'Customers', icon: Users, permission: 'customers.view' },
  { to: '/crm', label: 'CRM', icon: Contact, permission: 'customers.view' },
  { to: '/coupons', label: 'Coupons', icon: Tag, permission: 'marketing.manage' },
  { to: '/influencers', label: 'Influencers', icon: Megaphone, permission: 'marketing.manage' },
  { to: '/marketing', label: 'Marketing', icon: LineChart, permission: 'marketing.manage' },
  { to: '/finance', label: 'Finance', icon: Wallet, permission: 'finance.view' },
  { to: '/reports', label: 'Reports', icon: BarChart3, permission: 'reports.view' },
  { to: '/ai', label: 'AI Center', icon: Sparkles, permission: 'ai.use' },
  { to: '/support', label: 'Support', icon: LifeBuoy, permission: 'support.manage' },
  { to: '/audit-logs', label: 'Audit Logs', icon: ScrollText, permission: 'audit.view' },
  { to: '/team', label: 'Team', icon: UserCog, permission: 'team.manage' },
  { to: '/banners', label: 'Banners', icon: Image, permission: 'cms.manage' },
  { to: '/testimonials', label: 'Testimonials', icon: Quote, permission: 'cms.manage' },
  { to: '/media', label: 'Media Library', icon: ImagePlus, permission: 'cms.manage' },
  { to: '/blog-posts', label: 'Blog Posts', icon: Newspaper, permission: 'cms.manage' },
  { to: '/faqs', label: 'FAQs', icon: HelpCircle, permission: 'cms.manage' },
  { to: '/newsletter', label: 'Newsletter', icon: Mail, permission: 'marketing.manage' },
  { to: '/settings', label: 'Settings', icon: Settings, permission: 'settings.manage' },
]

interface SidebarProps {
  mobileOpen?: boolean
  onClose?: () => void
}

export function Sidebar({ mobileOpen = false, onClose }: SidebarProps) {
  const { permissions, hasPermission } = useAuth()

  const visibleItems =
    permissions.length > 0
      ? navItems.filter((item) => !item.permission || hasPermission(item.permission))
      : navItems

  const navContent = (
    <>
      <div className="flex h-14 shrink-0 items-center justify-between border-b px-4">
        <span className="text-base font-semibold tracking-tight">Saint Roman Admin</span>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent md:hidden"
            aria-label="Close navigation menu"
          >
            <X className="h-5 w-5" />
          </button>
        )}
      </div>
      <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 py-3">
        {visibleItems.map(({ to, label, icon: Icon }) => (
          <NavLink
            key={to}
            to={to}
            end={to === '/'}
            onClick={() => onClose?.()}
            className={({ isActive }) =>
              cn(
                'flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors',
                isActive
                  ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                  : 'hover:bg-sidebar-accent/60'
              )
            }
          >
            <Icon className="h-4 w-4 shrink-0" />
            <span className="truncate">{label}</span>
          </NavLink>
        ))}
      </nav>
    </>
  )

  return (
    <>
      <aside className="hidden h-svh w-60 shrink-0 border-r bg-sidebar text-sidebar-foreground md:flex md:flex-col">
        {navContent}
      </aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div className="fixed inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
          <aside className="relative z-10 flex h-svh w-64 max-w-[80vw] flex-col border-r bg-sidebar text-sidebar-foreground shadow-xl">
            {navContent}
          </aside>
        </div>
      )}
    </>
  )
}