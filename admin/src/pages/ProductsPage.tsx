import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Search,
  X,
  Plus,
  Pencil,
  Barcode as BarcodeIcon,
  Trash2,
  Copy,
  CopyCheck,
  Tags as TagsIcon,
  Wand2,
  Download,
  Upload,
  History as HistoryIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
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
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/currency'
import { toast } from 'sonner'
import { ImageUpload } from '@/components/shared/ImageUpload'
import { BarcodeSvg } from '@/components/shared/BarcodeSvg'
import { printBarcodeLabels } from '@/lib/barcodePrint'

interface Category {
  id: string
  name: string
}

interface Tag {
  id: string
  name: string
  slug: string
}

interface Variant {
  id?: string
  sku: string
  barcode: string
  size: string
  color: string
  cup_size: string
  price: number
  compare_at_price: number | null
  stock_quantity: number
}

interface Spec {
  label: string
  value: string
}

interface ProductImage {
  id?: string
  variant_id?: string | null
  color: string | null
  url: string
  alt_text?: string | null
  position: 'main' | 'side'
  sort_order: number
}

interface Product {
  id: string
  name: string
  slug: string
  description: string | null
  short_description: string | null
  image_url: string | null
  sku: string | null
  barcode: string | null
  brand: string | null
  hsn_code: string | null
  gst_percent: number | null
  cost_price: number | null
  base_price: number
  compare_at_price: number | null
  seo_title: string | null
  seo_description: string | null
  fabric_composition: string | null
  care_instructions: string | null
  fit_notes: string | null
  country_of_origin: string | null
  discreet_packaging: boolean
  status: 'draft' | 'active' | 'archived'
  publish_at?: string | null
  unpublish_at?: string | null
  category: Category | null
  product_variants: Variant[]
  product_images: ProductImage[]
  tags: string[]
  specifications: Record<string, string> | null
}

interface BulkActionResult {
  id: string
  name: string
  ok: boolean
  message?: string
  error?: string
}

interface ProductHistoryEvent {
  id: string
  source: string
  action: string
  actor_email: string | null
  created_at: string
  summary: string
  details?: {
    changes?: { field: string; from: unknown; to: unknown; sku?: string }[]
    change_quantity?: number
    reason?: string
    note?: string
    sku?: string
    tag?: string
  }
}

interface CsvPreviewRow {
  row: number
  product_name: string
  slug: string
  variant_sku: string
  category: string
  ok: boolean
  errors: string[]
}

interface DuplicateGroup {
  reason: 'duplicate_name' | 'duplicate_sku'
  key: string
  products: {
    id: string
    name: string
    slug: string
    sku: string | null
    status: string
    base_price: number
    image_url: string | null
    created_at: string
    variant_count: number
    order_item_count: number
  }[]
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
}

interface Review {
  id: string
  author_name: string
  rating: number
  title: string | null
  body: string | null
  is_published: boolean
  created_at: string
}

const emptyVariant: Variant = {
  sku: '',
  barcode: '',
  size: '',
  color: '',
  cup_size: '',
  price: 0,
  compare_at_price: null,
  stock_quantity: 0,
}

const COLOR_ABBR: Record<string, string> = {
  black: 'BLK',
  white: 'WHT',
  nude: 'NUD',
  beige: 'BGE',
  ivory: 'IVR',
  cream: 'CRM',
  red: 'RED',
  crimson: 'CRM',
  burgundy: 'BRG',
  wine: 'WNE',
  maroon: 'MRN',
  pink: 'PNK',
  rose: 'RSE',
  blush: 'BLS',
  blue: 'BLU',
  navy: 'NVY',
  teal: 'TEL',
  green: 'GRN',
  olive: 'OLV',
  sage: 'SGE',
  emerald: 'EMR',
  purple: 'PRP',
  plum: 'PLM',
  lavender: 'LAV',
  lilac: 'LIL',
  grey: 'GRY',
  gray: 'GRY',
  charcoal: 'CHR',
  silver: 'SLV',
  gold: 'GLD',
  champagne: 'CHM',
  brown: 'BRN',
  espresso: 'ESP',
  chocolate: 'CHC',
  mocha: 'MCH',
  taupe: 'TPE',
  yellow: 'YLW',
  orange: 'ORG',
  coral: 'CRL',
  peach: 'PCH',
}

function getCategorySkuCode(catName: string): string {
  const cleaned = catName.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
  return cleaned.slice(0, 3) || 'PRD'
}

function getColorSkuCode(color: string): string {
  const normalized = color.trim().toLowerCase()
  if (!normalized) return ''
  if (COLOR_ABBR[normalized]) return COLOR_ABBR[normalized]
  return normalized.replace(/[^a-z0-9]/g, '').toUpperCase().slice(0, 3)
}

function getSizeSkuCode(size: string, cupSize: string): string {
  const cleanSize = size.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
  const cleanCup = cupSize.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
  return `${cleanSize}${cleanCup}`
}

function buildSkuBase(catName: string, color?: string, size?: string, cupSize?: string): string {
  const parts = ['SR', getCategorySkuCode(catName)]
  const cCode = getColorSkuCode(color ?? '')
  const sCode = getSizeSkuCode(size ?? '', cupSize ?? '')
  if (cCode) parts.push(cCode)
  if (sCode) parts.push(sCode)
  return parts.join('-')
}

function csvCell(val: unknown) {
  const s = String(val ?? '')
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function productsToCsv(products: Product[]) {
  const headers = [
    'product_name',
    'slug',
    'category',
    'status',
    'base_price',
    'product_sku',
    'variant_sku',
    'size',
    'cup_size',
    'color',
    'variant_price',
    'stock_quantity',
    'fabric_composition',
    'care_instructions',
  ]
  const lines = [headers.join(',')]
  for (const p of products) {
    const vars = p.product_variants && p.product_variants.length > 0 ? p.product_variants : [emptyVariant]
    for (const v of vars) {
      lines.push(
        [
          p.name,
          p.slug,
          p.category?.name ?? '',
          p.status,
          p.base_price,
          p.sku ?? '',
          v.sku ?? '',
          v.size ?? '',
          v.cup_size ?? '',
          v.color ?? '',
          v.price ?? p.base_price,
          v.stock_quantity ?? 0,
          p.fabric_composition ?? '',
          p.care_instructions ?? '',
        ]
          .map(csvCell)
          .join(',')
      )
    }
  }
  return lines.join('\n')
}

function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"'
        i += 1
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur.trim())
  return out
}

function parseProductCsv(text: string): Record<string, string>[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length < 2) return []
  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'))
  return lines.slice(1).map((line) => {
    const vals = parseCsvLine(line)
    const row: Record<string, string> = {}
    headers.forEach((h, idx) => {
      row[h] = vals[idx] ?? ''
    })
    return row
  })
}

function toDatetimeLocal(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function printLabelSheet(products: Product[]) {
  const items = products.flatMap((p) => {
    const vars = p.product_variants && p.product_variants.length > 0 ? p.product_variants : []
    if (vars.length > 0) {
      return vars.map((v) => ({
        name: p.name,
        sku: v.sku || p.sku || '—',
        barcode: v.barcode || p.barcode || '',
        price: v.price ?? p.base_price,
      }))
    }
    return [{ name: p.name, sku: p.sku || '—', barcode: p.barcode || '', price: p.base_price }]
  })
  const win = window.open('', '_blank', 'width=900,height=700')
  if (!win) return
  const cards = items
    .map(
      (it) => `
      <div style="border:1px solid #ddd;padding:10px;border-radius:6px;display:flex;flex-direction:column;gap:4px;break-inside:avoid;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <img src="/logo.png" alt="" style="height:18px;object-fit:contain;" onerror="this.style.display='none'" />
          <span style="font-size:11px;font-weight:600;">₹${Number(it.price || 0).toFixed(0)}</span>
        </div>
        <div style="font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${it.name}</div>
        <div style="font-size:11px;font-family:monospace;">SKU: ${it.sku}</div>
        <div style="font-size:12px;font-family:monospace;letter-spacing:1px;border-top:1px dashed #ccc;padding-top:4px;">${it.barcode || 'NO BARCODE'}</div>
      </div>`
    )
    .join('')
  win.document.write(
    `<html><head><title>Barcode Label Sheet</title></head><body style="font-family:sans-serif;padding:16px;"><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;">${cards}</div><script>window.onload=()=>window.print();</script></body></html>`
  )
  win.document.close()
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent className="text-2xl font-semibold">{value}</CardContent>
    </Card>
  )
}

export function ProductsPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const { data, loading, error, refetch } = useApiResource<{ products: Product[] }>('/products')
  const { data: categoriesData } = useApiResource<{ categories: Category[] }>('/categories')
  const { data: tagsData, refetch: refetchTags } = useApiResource<{ tags: Tag[] }>('/tags')

  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [slugInput, setSlugInput] = useState('')
  const [description, setDescription] = useState('')
  const [shortDescription, setShortDescription] = useState('')
  const [images, setImages] = useState<ProductImage[]>([])
  const [sku, setSku] = useState('')
  const [barcode, setBarcode] = useState('')
  const [brand, setBrand] = useState('')
  const [hsnCode, setHsnCode] = useState('')
  const [gstPercent, setGstPercent] = useState('')
  const [costPrice, setCostPrice] = useState('')
  const [basePrice, setBasePrice] = useState('')
  const [compareAtPrice, setCompareAtPrice] = useState('')
  const [seoTitle, setSeoTitle] = useState('')
  const [seoDescription, setSeoDescription] = useState('')
  const [fabricComposition, setFabricComposition] = useState('')
  const [careInstructions, setCareInstructions] = useState('')
  const [fitNotes, setFitNotes] = useState('')
  const [countryOfOrigin, setCountryOfOrigin] = useState('')
  const [discreetPackaging, setDiscreetPackaging] = useState(false)
  const [status, setStatus] = useState<Product['status']>('draft')
  const [publishAt, setPublishAt] = useState('')
  const [unpublishAt, setUnpublishAt] = useState('')
  const [categoryId, setCategoryId] = useState<string>('')
  const [variants, setVariants] = useState<Variant[]>([{ ...emptyVariant }])
  const [bulkSizes, setBulkSizes] = useState('')
  const [bulkCups, setBulkCups] = useState('')
  const [bulkColors, setBulkColors] = useState('')
  const [bulkPrice, setBulkPrice] = useState('')
  const [bulkStock, setBulkStock] = useState('')
  const [specs, setSpecs] = useState<Spec[]>([])
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [newTagName, setNewTagName] = useState('')
  const [addingTag, setAddingTag] = useState(false)
  const [saving, setSaving] = useState(false)
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null)
  const [generatingSkuKey, setGeneratingSkuKey] = useState<string | null>(null)

  // Bulk action controls & per-row results
  const [bulkCategoryId, setBulkCategoryId] = useState('')
  const [bulkTag, setBulkTag] = useState('')
  const [bulkRunning, setBulkRunning] = useState(false)
  const [bulkResults, setBulkResults] = useState<BulkActionResult[] | null>(null)

  // Product change history timeline
  const [historyEvents, setHistoryEvents] = useState<ProductHistoryEvent[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  // CSV Import / Export
  const [csvOpen, setCsvOpen] = useState(false)
  const [csvRaw, setCsvRaw] = useState('')
  const [csvParsed, setCsvParsed] = useState<Record<string, string>[]>([])
  const [csvPreview, setCsvPreview] = useState<{
    valid_count: number
    error_count: number
    rows: CsvPreviewRow[]
  } | null>(null)
  const [csvBusy, setCsvBusy] = useState(false)

  const selectedCategoryName = useMemo(
    () => categoriesData?.categories.find((c) => c.id === categoryId)?.name ?? '',
    [categoriesData, categoryId],
  )

  const completeness = useMemo(() => {
    const checks = [
      { key: 'title', label: 'Title', met: Boolean(name.trim()) },
      { key: 'category', label: 'Category', met: Boolean(categoryId) },
      { key: 'price', label: 'Price', met: Number(basePrice) > 0 },
      { key: 'images', label: 'Images', met: images.some((img) => Boolean(img.url?.trim())) },
      {
        key: 'variant_sku',
        label: 'At least one variant with SKU',
        met: variants.length > 0 && variants.every((v) => Boolean(v.sku.trim())),
      },
      { key: 'fabric_composition', label: 'Fabric composition', met: Boolean(fabricComposition.trim()) },
      { key: 'care_instructions', label: 'Care instructions', met: Boolean(careInstructions.trim()) },
    ]
    const completed = checks.filter((c) => c.met).length
    const percent = Math.round((completed / checks.length) * 100)
    const missing = checks.filter((c) => !c.met).map((c) => c.label)
    return { completed, total: checks.length, percent, missing }
  }, [name, categoryId, basePrice, images, variants, fabricComposition, careInstructions])

  // Duplicate audit dialog
  const [dupOpen, setDupOpen] = useState(false)
  const [dupLoading, setDupLoading] = useState(false)
  const [dupGroups, setDupGroups] = useState<DuplicateGroup[]>([])
  const [archivingId, setArchivingId] = useState<string | null>(null)

  // Tags management dialog
  const [tagsDialogOpen, setTagsDialogOpen] = useState(false)
  const [editingTagId, setEditingTagId] = useState<string | null>(null)
  const [editingTagName, setEditingTagName] = useState('')

  // Reviews inside edit dialog
  const [reviews, setReviews] = useState<Review[]>([])
  const [reviewsLoading, setReviewsLoading] = useState(false)
  const [editingReviewId, setEditingReviewId] = useState<string | null>(null)
  const [newReviewAuthor, setNewReviewAuthor] = useState('')
  const [newReviewRating, setNewReviewRating] = useState('5')
  const [newReviewTitle, setNewReviewTitle] = useState('')
  const [newReviewBody, setNewReviewBody] = useState('')
  const [addingReview, setAddingReview] = useState(false)

  // Table controls
  const [searchQuery, setSearchQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [stockFilter, setStockFilter] = useState('all')
  const [sortKey, setSortKey] = useState<'price' | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const LOW_STOCK_THRESHOLD = 10

  // Deep-link ?edit=<productId> from Barcode Scanner
  useEffect(() => {
    const editParam = searchParams.get('edit')
    if (!editParam || !data?.products) return
    const target = data.products.find((p) => p.id === editParam)
    if (target) {
      handleEdit(target)
      const next = new URLSearchParams(searchParams)
      next.delete('edit')
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, data?.products])

  // Load product change history timeline when editing a product
  useEffect(() => {
    if (!editingId || !open) {
      setHistoryEvents([])
      return
    }
    setHistoryLoading(true)
    apiFetch(`/products/${editingId}/history`)
      .then((res: { events: ProductHistoryEvent[] }) => setHistoryEvents(res.events || []))
      .catch(() => setHistoryEvents([]))
      .finally(() => setHistoryLoading(false))
  }, [editingId, open])

  function stockOf(product: Product) {
    return product.product_variants.reduce((sum, v) => sum + (v.stock_quantity || 0), 0)
  }

  function stockLevel(product: Product): 'out' | 'low' | 'in' {
    const stock = stockOf(product)
    if (stock === 0) return 'out'
    if (stock < LOW_STOCK_THRESHOLD) return 'low'
    return 'in'
  }

  function resetForm() {
    setEditingId(null)
    setName('')
    setSlugInput('')
    setDescription('')
    setShortDescription('')
    setImages([])
    setSku('')
    setBarcode('')
    setBrand('')
    setHsnCode('')
    setGstPercent('')
    setCostPrice('')
    setBasePrice('')
    setCompareAtPrice('')
    setSeoTitle('')
    setSeoDescription('')
    setFabricComposition('')
    setCareInstructions('')
    setFitNotes('')
    setCountryOfOrigin('')
    setDiscreetPackaging(false)
    setStatus('draft')
    setPublishAt('')
    setUnpublishAt('')
    setCategoryId('')
    setVariants([{ ...emptyVariant }])
    setBulkSizes('')
    setBulkCups('')
    setBulkColors('')
    setBulkPrice('')
    setBulkStock('')
    setSpecs([])
    setSelectedTags([])
    setNewTagName('')
    setReviews([])
    setEditingReviewId(null)
    setNewReviewAuthor('')
    setNewReviewRating('5')
    setNewReviewTitle('')
    setNewReviewBody('')
  }

  function updateVariant(index: number, patch: Partial<Variant>) {
    setVariants((prev) => prev.map((v, i) => (i === index ? { ...v, ...patch } : v)))
  }

  function removeVariant(index: number) {
    setVariants((prev) => {
      if (prev.length <= 1) return [{ ...emptyVariant }]
      return prev.filter((_, i) => i !== index)
    })
  }

  function splitList(value: string) {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }

  function generateVariants() {
    const sizes = splitList(bulkSizes)
    if (sizes.length === 0) {
      toast.error('Enter at least one size to generate variants.')
      return
    }
    const cups = splitList(bulkCups)
    const colors = splitList(bulkColors)
    const price = bulkPrice === '' ? Number(basePrice) || 0 : Number(bulkPrice)
    const stock = bulkStock === '' ? 0 : Number(bulkStock)
    const baseSkuPrefix = (sku || slugify(name) || 'SR').toUpperCase().replace(/[^A-Z0-9-]/g, '')

    const cupList = cups.length > 0 ? cups : ['']
    const colorList = colors.length > 0 ? colors : ['']

    const generated: Variant[] = []
    for (const size of sizes) {
      for (const cup of cupList) {
        for (const color of colorList) {
          const skuParts = [baseSkuPrefix, color, size, cup].filter(Boolean).map((p) => p.toUpperCase().replace(/\s+/g, ''))
          generated.push({
            sku: skuParts.join('-'),
            barcode: '',
            size,
            cup_size: cup,
            color,
            price,
            compare_at_price: compareAtPrice ? Number(compareAtPrice) : null,
            stock_quantity: stock,
          })
        }
      }
    }

    setVariants((prev) => {
      const base = prev.length === 1 && !prev[0].size && !prev[0].color && !prev[0].cup_size && !prev[0].id ? [] : prev
      const existingKeys = new Set(base.map((v) => `${v.size}|${v.color}|${v.cup_size}`))
      const toAdd = generated.filter((v) => !existingKeys.has(`${v.size}|${v.color}|${v.cup_size}`))
      if (toAdd.length === 0) {
        toast.error('Those combinations are already in the list.')
        return prev
      }
      return [...base, ...toAdd]
    })
  }

  const colorGroups = useMemo(() => {
    const colors = Array.from(new Set(variants.map((v) => v.color.trim()).filter(Boolean)))
    return colors.length > 0 ? colors : [null]
  }, [variants])

  function colorKey(color: string | null | undefined) {
    return (color ?? '').trim().toLowerCase()
  }

  function getImageSlot(color: string | null, position: 'main' | 'side', sortOrder: number) {
    return (
      images.find((img) => colorKey(img.color) === colorKey(color) && img.position === position && img.sort_order === sortOrder)
        ?.url || ''
    )
  }

  function setImageSlot(color: string | null, position: 'main' | 'side', sortOrder: number, url: string) {
    setImages((prev) => {
      const rest = prev.filter(
        (img) => !(colorKey(img.color) === colorKey(color) && img.position === position && img.sort_order === sortOrder)
      )
      return url ? [...rest, { color, position, sort_order: sortOrder, url }] : rest
    })
  }

  function updateSpec(index: number, patch: Partial<Spec>) {
    setSpecs((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)))
  }

  function removeSpec(index: number) {
    setSpecs((prev) => prev.filter((_, i) => i !== index))
  }

  const visibleProducts = useMemo(() => {
    let list = data?.products ?? []

    const query = searchQuery.trim().toLowerCase()
    if (query) {
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(query) ||
          (p.sku ?? '').toLowerCase().includes(query) ||
          (p.brand ?? '').toLowerCase().includes(query) ||
          p.product_variants.some((v) => (v.sku ?? '').toLowerCase().includes(query))
      )
    }
    if (categoryFilter !== 'all') {
      list = list.filter((p) => p.category?.id === categoryFilter)
    }
    if (statusFilter !== 'all') {
      list = list.filter((p) => p.status === statusFilter)
    }
    if (stockFilter !== 'all') {
      list = list.filter((p) => stockLevel(p) === stockFilter)
    }
    if (sortKey === 'price') {
      list = [...list].sort((a, b) => (sortDir === 'asc' ? a.base_price - b.base_price : b.base_price - a.base_price))
    }
    return list
  }, [data, searchQuery, categoryFilter, statusFilter, stockFilter, sortKey, sortDir])

  function toggleSort() {
    if (sortKey !== 'price') {
      setSortKey('price')
      setSortDir('asc')
    } else {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
    }
  }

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
      prev.size === visibleProducts.length ? new Set() : new Set(visibleProducts.map((p) => p.id))
    )
  }

  async function runBulkAction(action: 'publish' | 'archive' | 'category' | 'add_tag') {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) return
    if (action === 'category' && !bulkCategoryId) {
      toast.error('Choose a category first')
      return
    }
    if (action === 'add_tag' && !bulkTag.trim()) {
      toast.error('Enter or select a tag first')
      return
    }

    setBulkRunning(true)
    try {
      const res = (await apiFetch('/products/bulk-action', {
        method: 'POST',
        body: JSON.stringify({
          product_ids: ids,
          action,
          category_id: action === 'category' ? bulkCategoryId : undefined,
          tag: action === 'add_tag' ? bulkTag.trim() : undefined,
        }),
      })) as { results: BulkActionResult[]; succeeded: number; failed: number }
      setBulkResults(res.results)
      if (res.failed > 0) {
        toast.warning(`${res.succeeded} succeeded, ${res.failed} failed validation`)
      } else {
        toast.success(`Bulk action applied to ${res.succeeded} product${res.succeeded === 1 ? '' : 's'}`)
      }
      setSelectedIds(new Set())
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk action failed')
    } finally {
      setBulkRunning(false)
    }
  }

  function handleExportProductsCsv() {
    if (!data?.products) return
    const csv = productsToCsv(data.products)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `products-variants-${Date.now()}.csv`
    a.click()
    URL.revokeObjectURL(url)
    toast.success(`Exported ${data.products.length} product${data.products.length === 1 ? '' : 's'}`)
  }

  function handleCsvTextChange(text: string) {
    setCsvRaw(text)
    setCsvParsed(parseProductCsv(text))
    setCsvPreview(null)
  }

  async function handleCsvDryRun() {
    const parsed = csvParsed.length > 0 ? csvParsed : parseProductCsv(csvRaw)
    if (parsed.length === 0) {
      toast.error('Paste or upload CSV data with a header row and at least 1 data row')
      return
    }
    setCsvParsed(parsed)
    setCsvBusy(true)
    try {
      const res = await apiFetch('/products/import-csv', {
        method: 'POST',
        body: JSON.stringify({ rows: parsed, dry_run: true }),
      })
      setCsvPreview(res)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Dry-run validation failed')
    } finally {
      setCsvBusy(false)
    }
  }

  async function handleCsvCommit() {
    if (!csvPreview || csvPreview.error_count > 0 || csvParsed.length === 0) return
    setCsvBusy(true)
    try {
      const res = await apiFetch('/products/import-csv', {
        method: 'POST',
        body: JSON.stringify({ rows: csvParsed, dry_run: false }),
      })
      toast.success(`Imported ${res.imported_products} products (${res.imported_variants} variants)`)
      setCsvOpen(false)
      setCsvRaw('')
      setCsvParsed([])
      setCsvPreview(null)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'CSV import failed')
    } finally {
      setCsvBusy(false)
    }
  }

  async function bulkDelete() {
    if (!window.confirm(`Delete ${selectedIds.size} selected product${selectedIds.size === 1 ? '' : 's'}? This can't be undone.`))
      return
    try {
      await Promise.all(Array.from(selectedIds).map((id) => apiFetch(`/products/${id}`, { method: 'DELETE' })))
      toast.success(`${selectedIds.size} product${selectedIds.size === 1 ? '' : 's'} deleted`)
      setSelectedIds(new Set())
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk delete failed')
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (!nextOpen) resetForm()
  }

  function handleEdit(product: Product) {
    setEditingId(product.id)
    setName(product.name)
    setSlugInput(product.slug)
    setDescription(product.description ?? '')
    setShortDescription(product.short_description ?? '')
    setImages(
      (product.product_images || []).map((img) => ({
        variant_id: img.variant_id ?? null,
        color: img.color ?? null,
        position: img.position === 'main' ? 'main' : 'side',
        sort_order: img.sort_order,
        url: img.url,
        alt_text: img.alt_text ?? null,
      }))
    )
    setSku(product.sku ?? '')
    setBarcode(product.barcode ?? '')
    setBrand(product.brand ?? '')
    setHsnCode(product.hsn_code ?? '')
    setGstPercent(product.gst_percent != null ? String(product.gst_percent) : '')
    setCostPrice(product.cost_price != null ? String(product.cost_price) : '')
    setBasePrice(String(product.base_price))
    setCompareAtPrice(product.compare_at_price != null ? String(product.compare_at_price) : '')
    setSeoTitle(product.seo_title ?? '')
    setSeoDescription(product.seo_description ?? '')
    setFabricComposition(product.fabric_composition ?? '')
    setCareInstructions(product.care_instructions ?? '')
    setFitNotes(product.fit_notes ?? '')
    setCountryOfOrigin(product.country_of_origin ?? '')
    setDiscreetPackaging(Boolean(product.discreet_packaging))
    setStatus(product.status)
    setPublishAt(toDatetimeLocal(product.publish_at))
    setUnpublishAt(toDatetimeLocal(product.unpublish_at))
    setCategoryId(product.category?.id ?? '')
    setVariants(
      product.product_variants.length > 0
        ? product.product_variants.map((v) => ({
            id: v.id,
            sku: v.sku ?? '',
            barcode: v.barcode ?? '',
            size: v.size ?? '',
            color: v.color ?? '',
            cup_size: v.cup_size ?? '',
            price: v.price ?? 0,
            compare_at_price: v.compare_at_price ?? null,
            stock_quantity: v.stock_quantity ?? 0,
          }))
        : [{ ...emptyVariant }]
    )
    setSelectedTags(product.tags || [])
    setSpecs(Object.entries(product.specifications || {}).map(([label, value]) => ({ label, value: String(value) })))
    setOpen(true)
    loadReviews(product.id)
  }

  // Duplicate audit
  async function openDuplicateAudit() {
    setDupOpen(true)
    setDupLoading(true)
    try {
      const res = await apiFetch('/products/duplicates')
      setDupGroups(res.groups || [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load duplicate audit')
    } finally {
      setDupLoading(false)
    }
  }

  async function archiveDuplicate(productId: string, canonicalId: string) {
    setArchivingId(productId)
    try {
      await apiFetch(`/products/${productId}/archive`, {
        method: 'POST',
        body: JSON.stringify({ merged_into_product_id: canonicalId }),
      })
      toast.success('Duplicate archived cleanly (historical order references preserved)')
      refetch()
      const res = await apiFetch('/products/duplicates')
      setDupGroups(res.groups || [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to archive product')
    } finally {
      setArchivingId(null)
    }
  }

  // Review helpers
  async function loadReviews(productId: string) {
    setReviewsLoading(true)
    try {
      const res = await apiFetch(`/reviews?product_id=${productId}`)
      setReviews(res.reviews || [])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load reviews')
    } finally {
      setReviewsLoading(false)
    }
  }

  function resetReviewForm() {
    setEditingReviewId(null)
    setNewReviewAuthor('')
    setNewReviewRating('5')
    setNewReviewTitle('')
    setNewReviewBody('')
  }

  function handleEditReview(review: Review) {
    setEditingReviewId(review.id)
    setNewReviewAuthor(review.author_name)
    setNewReviewRating(String(review.rating))
    setNewReviewTitle(review.title ?? '')
    setNewReviewBody(review.body ?? '')
  }

  async function handleSaveReview() {
    if (!editingId || !newReviewAuthor.trim()) return
    setAddingReview(true)
    try {
      const payload = {
        author_name: newReviewAuthor.trim(),
        rating: Number(newReviewRating),
        title: newReviewTitle.trim() || null,
        body: newReviewBody.trim() || null,
      }
      if (editingReviewId) {
        await apiFetch(`/reviews/${editingReviewId}`, { method: 'PUT', body: JSON.stringify(payload) })
        toast.success('Review updated')
      } else {
        await apiFetch('/reviews', {
          method: 'POST',
          body: JSON.stringify({ product_id: editingId, ...payload }),
        })
        toast.success('Review added')
      }
      resetReviewForm()
      loadReviews(editingId)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save review')
    } finally {
      setAddingReview(false)
    }
  }

  async function handleToggleReviewPublished(review: Review) {
    if (!editingId) return
    try {
      await apiFetch(`/reviews/${review.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_published: !review.is_published }),
      })
      setReviews((prev) => prev.map((r) => (r.id === review.id ? { ...r, is_published: !r.is_published } : r)))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update review')
    }
  }

  async function handleDeleteReview(id: string) {
    if (!editingId) return
    if (!window.confirm('Delete this review? This cannot be undone.')) return
    try {
      await apiFetch(`/reviews/${id}`, { method: 'DELETE' })
      setReviews((prev) => prev.filter((r) => r.id !== id))
      if (editingReviewId === id) resetReviewForm()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete review')
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()

    const submittedVariants = variants.filter((v) => v.size || v.color || v.sku || v.id)
    if (status === 'active') {
      const missing: string[] = []
      if (!name.trim()) missing.push('Name')
      if (!(Number(basePrice) > 0)) missing.push('Base price > 0')
      if (!categoryId) missing.push('Category')
      if (submittedVariants.length === 0) missing.push('At least 1 variant')
      if (submittedVariants.some((v) => !v.sku.trim())) missing.push('SKU on every variant')

      if (missing.length > 0) {
        toast.error(`Cannot publish as Active — missing: ${missing.join(', ')}`)
        return
      }
    }

    setSaving(true)
    try {
      const validColors = new Set(colorGroups.map(colorKey))
      const matchedImages = images.filter((img) => validColors.has(colorKey(img.color)))
      const keptImages = matchedImages.length === 0 && images.length > 0 ? images : matchedImages
      const submittedImages = keptImages.map(({ variant_id, color, url, position, sort_order, alt_text }) => ({
        variant_id: variant_id ?? null,
        color,
        url,
        position,
        sort_order,
        alt_text: alt_text ?? null,
      }))

      const primaryImageUrl =
        submittedImages.find((img) => colorKey(img.color) === colorKey(colorGroups[0]) && img.position === 'main')?.url ||
        submittedImages.find((img) => img.position === 'main')?.url ||
        submittedImages[0]?.url ||
        null

      const body = {
        name: name.trim(),
        slug: slugInput.trim() || slugify(name),
        description,
        short_description: shortDescription || null,
        image_url: primaryImageUrl,
        images: submittedImages,
        clear_images: images.length === 0,
        sku: sku.trim() || null,
        brand: brand.trim() || null,
        hsn_code: hsnCode.trim() || null,
        gst_percent: gstPercent === '' ? 0 : Number(gstPercent),
        cost_price: costPrice === '' ? null : Number(costPrice),
        base_price: Number(basePrice) || 0,
        compare_at_price: compareAtPrice === '' ? null : Number(compareAtPrice),
        seo_title: seoTitle.trim() || null,
        seo_description: seoDescription.trim() || null,
        fabric_composition: fabricComposition.trim() || null,
        care_instructions: careInstructions.trim() || null,
        fit_notes: fitNotes.trim() || null,
        country_of_origin: countryOfOrigin.trim() || null,
        discreet_packaging: discreetPackaging,
        status,
        publish_at: publishAt ? new Date(publishAt).toISOString() : null,
        unpublish_at: unpublishAt ? new Date(unpublishAt).toISOString() : null,
        category_id: categoryId || null,
        tags: selectedTags,
        variants: submittedVariants,
        specifications: Object.fromEntries(specs.filter((s) => s.label.trim()).map((s) => [s.label.trim(), s.value])),
      }

      if (editingId) {
        await apiFetch(`/products/${editingId}`, { method: 'PUT', body: JSON.stringify(body) })
        toast.success('Product updated')
      } else {
        await apiFetch('/products', { method: 'POST', body: JSON.stringify(body) })
        toast.success('Product created')
      }
      setOpen(false)
      resetForm()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save product')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: string, prodName: string) {
    if (!window.confirm(`Delete "${prodName}"? This can't be undone.`)) return
    try {
      await apiFetch(`/products/${id}`, { method: 'DELETE' })
      toast.success('Product deleted')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete product')
    }
  }

  async function checkSkuCandidate(
    candidate: string,
    target: { isProduct?: boolean; variantId?: string | null },
  ): Promise<boolean> {
    try {
      const payload = target.isProduct
        ? { product_id: editingId, sku: candidate }
        : { product_id: editingId, variants: [{ id: target.variantId ?? null, sku: candidate }] }
      await apiFetch('/products/check-sku', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      return true
    } catch (err) {
      if (err instanceof Error && /already (used|exists)|duplicate/i.test(err.message)) {
        return false
      }
      throw err
    }
  }

  async function findUniqueSku(
    base: string,
    localTaken: Set<string>,
    target: { isProduct?: boolean; variantId?: string | null },
  ): Promise<string> {
    for (let suffix = 1; suffix <= 50; suffix += 1) {
      const candidate = suffix === 1 ? base : `${base}-${suffix}`
      if (localTaken.has(candidate.toLowerCase())) continue
      const ok = await checkSkuCandidate(candidate, target)
      if (ok) {
        localTaken.add(candidate.toLowerCase())
        return candidate
      }
    }
    throw new Error(`Could not find a unique SKU for ${base}`)
  }

  async function handleGenerateProductSku() {
    setGeneratingSkuKey('product')
    try {
      const refVariant = variants[0]
      const base = buildSkuBase(
        selectedCategoryName,
        refVariant?.color,
        refVariant?.size,
        refVariant?.cup_size,
      )
      const localTaken = new Set(
        variants.map((v) => v.sku.trim().toLowerCase()).filter(Boolean),
      )
      const unique = await findUniqueSku(base, localTaken, { isProduct: true })
      setSku(unique)
      toast.success(`Generated SKU: ${unique}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to generate SKU')
    } finally {
      setGeneratingSkuKey(null)
    }
  }

  async function handleGenerateVariantSku(index: number) {
    const targetVariant = variants[index]
    if (!targetVariant) return
    setGeneratingSkuKey(String(index))
    try {
      const base = buildSkuBase(
        selectedCategoryName,
        targetVariant.color,
        targetVariant.size,
        targetVariant.cup_size,
      )
      const localTaken = new Set<string>()
      if (sku.trim()) localTaken.add(sku.trim().toLowerCase())
      variants.forEach((v, idx) => {
        if (idx !== index && v.sku.trim()) {
          localTaken.add(v.sku.trim().toLowerCase())
        }
      })
      const unique = await findUniqueSku(base, localTaken, { variantId: targetVariant.id ?? null })
      updateVariant(index, { sku: unique })
      toast.success(`Generated SKU: ${unique}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to generate variant SKU')
    } finally {
      setGeneratingSkuKey(null)
    }
  }

  async function handleGenerateAllVariantSkus() {
    if (variants.length === 0) return
    setGeneratingSkuKey('bulk')
    try {
      const onlyFillBlank = variants.some((v) => !v.sku.trim())
      const localTaken = new Set<string>()
      if (sku.trim()) localTaken.add(sku.trim().toLowerCase())
      if (onlyFillBlank) {
        variants.forEach((v) => {
          if (v.sku.trim()) localTaken.add(v.sku.trim().toLowerCase())
        })
      }

      const nextVariants = [...variants]
      let updatedCount = 0
      for (let i = 0; i < nextVariants.length; i += 1) {
        if (onlyFillBlank && nextVariants[i].sku.trim()) continue
        const base = buildSkuBase(
          selectedCategoryName,
          nextVariants[i].color,
          nextVariants[i].size,
          nextVariants[i].cup_size,
        )
        const unique = await findUniqueSku(base, localTaken, { variantId: nextVariants[i].id ?? null })
        nextVariants[i] = { ...nextVariants[i], sku: unique }
        updatedCount += 1
      }
      setVariants(nextVariants)
      toast.success(`Generated ${updatedCount} variant SKU${updatedCount === 1 ? '' : 's'}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to generate variant SKUs')
    } finally {
      setGeneratingSkuKey(null)
    }
  }

  async function handleDuplicate(id: string, prodName: string, openCopy = false) {
    setDuplicatingId(id)
    try {
      const res = await apiFetch(`/products/${id}/duplicate`, { method: 'POST' })
      toast.success(`Duplicated "${prodName}" as draft`)
      refetch()
      if (openCopy && res?.product) {
        handleEdit(res.product)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to duplicate product')
    } finally {
      setDuplicatingId(null)
    }
  }

  // Tag helpers
  function addTag(slug: string) {
    if (!selectedTags.includes(slug)) {
      setSelectedTags((prev) => [...prev, slug])
    }
  }

  function removeTag(slug: string) {
    setSelectedTags((prev) => prev.filter((t) => t !== slug))
  }

  async function handleCreateTag() {
    if (!newTagName.trim()) return
    setAddingTag(true)
    try {
      const res = await apiFetch('/tags', { method: 'POST', body: JSON.stringify({ name: newTagName.trim() }) })
      const created = res.tag
      toast.success(`Tag "${created.name}" created`)
      setNewTagName('')
      refetchTags()
      addTag(created.slug)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create tag')
    } finally {
      setAddingTag(false)
    }
  }

  async function handleRenameTag(tagId: string) {
    if (!editingTagName.trim()) return
    try {
      await apiFetch(`/tags/${tagId}`, { method: 'PUT', body: JSON.stringify({ name: editingTagName.trim() }) })
      toast.success('Tag renamed')
      setEditingTagId(null)
      setEditingTagName('')
      refetchTags()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to rename tag')
    }
  }

  async function handleDeleteGlobalTag(tag: Tag) {
    if (!window.confirm(`Delete tag "${tag.name}"?`)) return
    try {
      await apiFetch(`/tags/${tag.id}`, { method: 'DELETE' })
      toast.success('Tag deleted')
      refetchTags()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete tag')
    }
  }

  function getTagName(slug: string) {
    const tag = tagsData?.tags.find((t) => t.slug === slug)
    return tag ? tag.name : slug
  }

  const availableTags = (tagsData?.tags || []).filter((t) => !selectedTags.includes(t.slug))

  const statusVariant: Record<Product['status'], 'default' | 'secondary' | 'outline'> = {
    active: 'default',
    draft: 'secondary',
    archived: 'outline',
  }

  const totalProductsCount = data?.products.length ?? 0
  const activeProductsCount = data?.products.filter((p) => p.status === 'active').length ?? 0
  const lowStockCount = data?.products.filter((p) => stockLevel(p) === 'low').length ?? 0
  const outOfStockCount = data?.products.filter((p) => stockLevel(p) === 'out').length ?? 0

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Products</h1>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleExportProductsCsv} disabled={!data?.products?.length}>
            <Download className="mr-1 h-4 w-4" />
            Export CSV
          </Button>
          <Button variant="outline" size="sm" onClick={() => setCsvOpen(true)}>
            <Upload className="mr-1 h-4 w-4" />
            Import CSV
          </Button>
          <Button variant="outline" size="sm" onClick={() => setTagsDialogOpen(true)}>
            <TagsIcon className="mr-1 h-4 w-4" />
            Manage tags
          </Button>
          <Button variant="outline" size="sm" onClick={openDuplicateAudit}>
            <CopyCheck className="mr-1 h-4 w-4" />
            Duplicate audit
          </Button>
          <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogTrigger render={<Button size="sm">New product</Button>} />
            <DialogContent className="max-h-[90vh] max-w-[95vw] overflow-y-auto sm:max-w-7xl">
              <DialogHeader>
                <DialogTitle>{editingId ? 'Edit product' : 'New product'}</DialogTitle>
              </DialogHeader>
              <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                {/* Publish Readiness / Completeness */}
                <Card>
                  <CardHeader>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <CardTitle className="text-sm font-medium text-muted-foreground">
                        Publish Readiness
                      </CardTitle>
                      <Badge variant={completeness.percent === 100 ? 'default' : 'secondary'}>
                        {completeness.percent}% ready to publish
                      </Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2.5">
                    <div
                      className="h-2 w-full overflow-hidden rounded-full bg-muted"
                      role="progressbar"
                      aria-valuenow={completeness.percent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="h-full bg-primary transition-all duration-300"
                        style={{ width: `${completeness.percent}%` }}
                      />
                    </div>
                    {completeness.missing.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span>Missing ({completeness.missing.length}):</span>
                        {completeness.missing.map((field) => (
                          <Badge key={field} variant="outline" className="text-xs font-normal">
                            {field}
                          </Badge>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        All {completeness.total} readiness fields completed.
                      </p>
                    )}
                  </CardContent>
                </Card>

                {/* Basic Information */}
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm font-medium text-muted-foreground">Basic Information</CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-name">Name</Label>
                      <Input
                        id="p-name"
                        value={name}
                        onChange={(e) => {
                          setName(e.target.value)
                          if (!editingId) setSlugInput(slugify(e.target.value))
                        }}
                        required
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-slug">Handle / Slug</Label>
                      <Input id="p-slug" value={slugInput} onChange={(e) => setSlugInput(e.target.value)} required />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
                    <div className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-2">
                        <Label htmlFor="p-sku">SKU</Label>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 px-2 text-xs"
                          disabled={generatingSkuKey !== null}
                          onClick={handleGenerateProductSku}
                        >
                          <Wand2 className="mr-1 h-3 w-3" />
                          {generatingSkuKey === 'product' ? 'Checking…' : 'Generate SKU'}
                        </Button>
                      </div>
                      <Input id="p-sku" value={sku} onChange={(e) => setSku(e.target.value)} />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-mrp">MRP (Compare-at)</Label>
                      <Input
                        id="p-mrp"
                        type="number"
                        value={compareAtPrice}
                        onChange={(e) => setCompareAtPrice(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-price">Selling / Base price</Label>
                      <Input
                        id="p-price"
                        type="number"
                        value={basePrice}
                        onChange={(e) => setBasePrice(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-cost">Cost price</Label>
                      <Input
                        id="p-cost"
                        type="number"
                        value={costPrice}
                        onChange={(e) => setCostPrice(e.target.value)}
                      />
                      <p className="text-xs text-muted-foreground">Internal only.</p>
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-brand">Brand</Label>
                      <Input id="p-brand" value={brand} onChange={(e) => setBrand(e.target.value)} />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-4">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-hsn">HSN code</Label>
                      <Input id="p-hsn" value={hsnCode} onChange={(e) => setHsnCode(e.target.value)} />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-gst">GST %</Label>
                      <Input
                        id="p-gst"
                        type="number"
                        value={gstPercent}
                        onChange={(e) => setGstPercent(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label>Barcode</Label>
                      {editingId ? (
                        barcode ? (
                          <div className="flex flex-col gap-2 rounded-md border p-2">
                            <BarcodeSvg value={barcode} height={40} fontSize={11} />
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                printBarcodeLabels([
                                  { id: editingId, name, sku, barcode, base_price: Number(basePrice) || 0 },
                                ])
                              }
                            >
                              Print label
                            </Button>
                          </div>
                        ) : (
                          <p className="text-sm text-muted-foreground">Generating…</p>
                        )
                      ) : (
                        <p className="text-sm text-muted-foreground">Auto-generated after you save</p>
                      )}
                    </div>
                  </div>
                  </CardContent>
                </Card>

                {/* Organization */}
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm font-medium text-muted-foreground">Organization</CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-4">
                  <div className="grid grid-cols-2 gap-4">
                    <div className="flex flex-col gap-2">
                      <Label>Category</Label>
                      <Select value={categoryId} onValueChange={(value) => setCategoryId(value ?? '')}>
                        <SelectTrigger>
                          <SelectValue placeholder="Select a category">
                            {(value: string) => categoriesData?.categories.find((c) => c.id === value)?.name}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {categoriesData?.categories.map((c) => (
                            <SelectItem key={c.id} value={c.id}>
                              {c.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label>Status</Label>
                      <Select value={status} onValueChange={(value) => setStatus((value as Product['status']) ?? 'draft')}>
                        <SelectTrigger>
                          <SelectValue>
                            {(value: Product['status']) =>
                              ({ draft: 'Draft', active: 'Active', archived: 'Archived' })[value]
                            }
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="draft">Draft</SelectItem>
                          <SelectItem value="active">Active</SelectItem>
                          <SelectItem value="archived">Archived</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  {/* Scheduled publishing */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-publish-at">Scheduled Publish At (optional)</Label>
                      <Input
                        id="p-publish-at"
                        type="datetime-local"
                        value={publishAt}
                        onChange={(e) => setPublishAt(e.target.value)}
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-unpublish-at">Scheduled Unpublish At (optional)</Label>
                      <Input
                        id="p-unpublish-at"
                        type="datetime-local"
                        value={unpublishAt}
                        onChange={(e) => setUnpublishAt(e.target.value)}
                      />
                    </div>
                  </div>

                  {/* Tags */}
                  <div className="flex flex-col gap-2">
                    <Label>Tags (collections)</Label>
                    {selectedTags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {selectedTags.map((slug) => (
                          <Badge key={slug} variant="secondary" className="gap-1 py-1 pr-1 pl-2">
                            {getTagName(slug)}
                            <button
                              type="button"
                              onClick={() => removeTag(slug)}
                              className="ml-0.5 rounded-full p-0.5 hover:bg-muted-foreground/20"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </Badge>
                        ))}
                      </div>
                    )}

                    <div className="flex gap-2">
                      <Select
                        value=""
                        onValueChange={(value) => {
                          if (value) addTag(value)
                        }}
                      >
                        <SelectTrigger className="flex-1">
                          <SelectValue placeholder="Select a tag to add" />
                        </SelectTrigger>
                        <SelectContent>
                          {availableTags.length === 0 ? (
                            <div className="px-2 py-1.5 text-sm text-muted-foreground">
                              {tagsData?.tags.length === 0 ? 'No tags yet — create one below' : 'All tags selected'}
                            </div>
                          ) : (
                            availableTags.map((t) => (
                              <SelectItem key={t.id} value={t.slug}>
                                {t.name}
                              </SelectItem>
                            ))
                          )}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex gap-2">
                      <Input
                        value={newTagName}
                        onChange={(e) => setNewTagName(e.target.value)}
                        placeholder="New tag name..."
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleCreateTag()
                          }
                        }}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={handleCreateTag}
                        disabled={addingTag || !newTagName.trim()}
                        className="shrink-0"
                      >
                        <Plus className="mr-1 h-4 w-4" />
                        Add tag
                      </Button>
                    </div>
                  </div>
                  </CardContent>
                </Card>

                {/* Luxury Fashion / Lingerie Details & SEO */}
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm font-medium text-muted-foreground">
                      Fashion Specifications, Packaging &amp; SEO
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-fabric">Fabric &amp; Composition</Label>
                      <Input
                        id="p-fabric"
                        value={fabricComposition}
                        onChange={(e) => setFabricComposition(e.target.value)}
                        placeholder="e.g. 82% Polyamide, 18% Elastane"
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-origin">Country of Origin</Label>
                      <Input
                        id="p-origin"
                        value={countryOfOrigin}
                        onChange={(e) => setCountryOfOrigin(e.target.value)}
                        placeholder="e.g. India"
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-care">Care Instructions</Label>
                      <Textarea
                        id="p-care"
                        rows={2}
                        value={careInstructions}
                        onChange={(e) => setCareInstructions(e.target.value)}
                        placeholder="Hand wash cold, dry flat in shade"
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-fit">Fit &amp; Sizing Notes</Label>
                      <Textarea
                        id="p-fit"
                        rows={2}
                        value={fitNotes}
                        onChange={(e) => setFitNotes(e.target.value)}
                        placeholder="True to size; full coverage cup with adjustable straps"
                      />
                    </div>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                    <Checkbox
                      checked={discreetPackaging}
                      onCheckedChange={(c) => setDiscreetPackaging(Boolean(c))}
                    />
                    Discreet packaging required for fulfillment (internal packing flag)
                  </label>
                  <div className="grid grid-cols-1 gap-4 border-t pt-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-seo-title">SEO Title</Label>
                      <Input id="p-seo-title" value={seoTitle} onChange={(e) => setSeoTitle(e.target.value)} />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="p-seo-desc">SEO Meta Description</Label>
                      <Input id="p-seo-desc" value={seoDescription} onChange={(e) => setSeoDescription(e.target.value)} />
                    </div>
                  </div>
                  </CardContent>
                </Card>

                {/* Content & Descriptions */}
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm font-medium text-muted-foreground">
                      Content &amp; Descriptions
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="p-short-description">Short Description</Label>
                    <Textarea
                      id="p-short-description"
                      rows={2}
                      value={shortDescription}
                      onChange={(e) => setShortDescription(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="p-description">Description</Label>
                    <Textarea
                      id="p-description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>

                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between">
                      <Label>Additional Information</Label>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setSpecs((prev) => [...prev, { label: '', value: '' }])}
                      >
                        <Plus className="mr-1 h-4 w-4" />
                        Add specification
                      </Button>
                    </div>
                    {specs.length === 0 && <p className="text-sm text-muted-foreground">No specifications added.</p>}
                    {specs.map((spec, index) => (
                      <div key={index} className="flex gap-2">
                        <Input
                          placeholder="Label (e.g. Material)"
                          value={spec.label}
                          onChange={(e) => updateSpec(index, { label: e.target.value })}
                        />
                        <Input
                          placeholder="Value (e.g. Cotton)"
                          value={spec.value}
                          onChange={(e) => updateSpec(index, { value: e.target.value })}
                        />
                        <Button type="button" variant="ghost" size="sm" onClick={() => removeSpec(index)}>
                          <X className="h-4 w-4" />
                        </Button>
                      </div>
                    ))}
                  </div>
                  </CardContent>
                </Card>

                {/* Variant Matrix */}
                <Card>
                  <CardHeader>
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle className="text-sm font-medium text-muted-foreground">
                        Variant Matrix (UUID &amp; Ledger Preserved)
                      </CardTitle>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={variants.length === 0 || generatingSkuKey !== null}
                          onClick={handleGenerateAllVariantSkus}
                        >
                          <Wand2 className="mr-1 h-3.5 w-3.5" />
                          {generatingSkuKey === 'bulk' ? 'Generating…' : 'Generate SKUs'}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setVariants((prev) => [...prev, { ...emptyVariant }])}
                        >
                          Add variant
                        </Button>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                  <p className="text-xs text-muted-foreground">
                    Each size/cup/color combination is a distinct sellable SKU. Stock edits here automatically write
                    atomic ledger entries instead of overwriting balances silently.
                  </p>

                  <div className="flex flex-col gap-2 rounded-md border p-3">
                    <span className="text-sm font-medium">Quickly add many variants</span>
                    <div className="grid grid-cols-5 gap-2">
                      <Input placeholder="Sizes: 32, 34, 36" value={bulkSizes} onChange={(e) => setBulkSizes(e.target.value)} />
                      <Input placeholder="Cups: B, C, D" value={bulkCups} onChange={(e) => setBulkCups(e.target.value)} />
                      <Input placeholder="Colors: White, Black" value={bulkColors} onChange={(e) => setBulkColors(e.target.value)} />
                      <Input type="number" placeholder="Price" value={bulkPrice} onChange={(e) => setBulkPrice(e.target.value)} />
                      <Input type="number" placeholder="Stock" value={bulkStock} onChange={(e) => setBulkStock(e.target.value)} />
                    </div>
                    <Button type="button" variant="outline" size="sm" className="self-start" onClick={generateVariants}>
                      Generate rows
                    </Button>
                  </div>

                  <div className="overflow-x-auto">
                    <div className="flex min-w-[820px] flex-col gap-2">
                      {variants.length > 0 && (
                        <div className="grid grid-cols-12 gap-2 px-1">
                          <Label className="col-span-2 text-xs text-muted-foreground">SKU *</Label>
                          <Label className="col-span-2 text-xs text-muted-foreground">Barcode</Label>
                          <Label className="col-span-1 text-xs text-muted-foreground">Size</Label>
                          <Label className="col-span-1 text-xs text-muted-foreground">Cup</Label>
                          <Label className="col-span-2 text-xs text-muted-foreground">Color</Label>
                          <Label className="col-span-1 text-xs text-muted-foreground">MRP</Label>
                          <Label className="col-span-1 text-xs text-muted-foreground">Price</Label>
                          <Label className="col-span-1 text-xs text-muted-foreground">Stock</Label>
                          <span className="col-span-1" />
                        </div>
                      )}
                      {variants.map((variant, index) => (
                        <div key={variant.id ?? `new-${index}`} className="grid grid-cols-12 items-center gap-2">
                          <div className="col-span-2 flex items-center gap-1">
                            <Input
                              className="font-mono text-xs"
                              placeholder="SKU"
                              value={variant.sku}
                              onChange={(e) => updateVariant(index, { sku: e.target.value })}
                            />
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-8 shrink-0 px-2"
                              title="Generate SKU"
                              aria-label="Generate SKU"
                              disabled={generatingSkuKey !== null}
                              onClick={() => handleGenerateVariantSku(index)}
                            >
                              <Wand2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                          <Input
                            className="col-span-2 font-mono text-xs"
                            placeholder="Auto if blank"
                            value={variant.barcode}
                            onChange={(e) => updateVariant(index, { barcode: e.target.value })}
                          />
                          <Input
                            className="col-span-1"
                            placeholder="Size"
                            value={variant.size}
                            onChange={(e) => updateVariant(index, { size: e.target.value })}
                          />
                          <Input
                            className="col-span-1"
                            placeholder="Cup"
                            value={variant.cup_size}
                            onChange={(e) => updateVariant(index, { cup_size: e.target.value })}
                          />
                          <Input
                            className="col-span-2"
                            placeholder="Color"
                            value={variant.color}
                            onChange={(e) => updateVariant(index, { color: e.target.value })}
                          />
                          <Input
                            className="col-span-1"
                            type="number"
                            placeholder="MRP"
                            value={variant.compare_at_price ?? ''}
                            onChange={(e) =>
                              updateVariant(index, {
                                compare_at_price: e.target.value === '' ? null : Number(e.target.value),
                              })
                            }
                          />
                          <Input
                            className="col-span-1"
                            type="number"
                            placeholder="Price"
                            value={variant.price || ''}
                            onChange={(e) => updateVariant(index, { price: Number(e.target.value) })}
                          />
                          <Input
                            className="col-span-1"
                            type="number"
                            placeholder="Stock"
                            value={variant.stock_quantity || ''}
                            onChange={(e) => updateVariant(index, { stock_quantity: Number(e.target.value) })}
                          />
                          <div className="col-span-1 flex justify-end">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              title="Delete variant"
                              onClick={() => removeVariant(index)}
                            >
                              <Trash2 className="h-4 w-4 text-destructive" />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  </CardContent>
                </Card>

                {/* Images */}
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm font-medium text-muted-foreground">Images</CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                  {colorGroups.map((color) => (
                    <div key={color ?? '_default'} className="flex flex-col gap-2 rounded-md border p-3">
                      <span className="text-sm font-medium capitalize">{color ? `${color} photos` : 'Product photos'}</span>
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        {[0, 1, 2, 3].map((slot) => {
                          const pos = slot === 0 ? 'main' : 'side'
                          const url = getImageSlot(color, pos, slot)
                          const existingImg = images.find(
                            (img) =>
                              (img.color ?? '').toLowerCase() === (color ?? '').toLowerCase() &&
                              img.position === pos &&
                              img.sort_order === slot
                          )
                          return (
                            <div key={slot} className="flex flex-col gap-1.5">
                              <ImageUpload
                                variant="tile"
                                value={url}
                                onChange={(nextUrl) => setImageSlot(color, pos, slot, nextUrl)}
                                folder="saint-roman/products"
                              />
                              <span className="text-center text-xs text-muted-foreground">
                                {slot === 0 ? 'Main' : `Side ${slot}`}
                              </span>
                              {url && (
                                <>
                                  <Input
                                    placeholder="Alt text"
                                    value={existingImg?.alt_text ?? ''}
                                    onChange={(e) =>
                                      setImages((prev) =>
                                        prev.map((img) =>
                                          img === existingImg ? { ...img, alt_text: e.target.value } : img
                                        )
                                      )
                                    }
                                    className="h-7 text-xs"
                                  />
                                  {variants.some((v) => v.id) && (
                                    <Select
                                      value={existingImg?.variant_id ?? '_none'}
                                      onValueChange={(val) =>
                                        setImages((prev) =>
                                          prev.map((img) =>
                                            img === existingImg
                                              ? { ...img, variant_id: val === '_none' ? null : val }
                                              : img
                                          )
                                        )
                                      }
                                    >
                                      <SelectTrigger className="h-7 text-xs">
                                        <SelectValue placeholder="Link variant" />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="_none">All variants</SelectItem>
                                        {variants
                                          .filter((v) => v.id)
                                          .map((v) => (
                                            <SelectItem key={v.id!} value={v.id!}>
                                              {v.sku || `${v.size} ${v.color}`}
                                            </SelectItem>
                                          ))}
                                      </SelectContent>
                                    </Select>
                                  )}
                                </>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  </CardContent>
                </Card>

                {/* Reviews */}
                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm font-medium text-muted-foreground">Reviews</CardTitle>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-2">
                  {!editingId && <p className="text-sm text-muted-foreground">Save the product first to add reviews.</p>}
                  {editingId && (
                    <>
                      {reviewsLoading && <p className="text-sm text-muted-foreground">Loading reviews…</p>}
                      {!reviewsLoading && reviews.length === 0 && (
                        <p className="text-sm text-muted-foreground">No reviews yet.</p>
                      )}
                      {reviews.map((review) => (
                        <div
                          key={review.id}
                          className={`flex items-start justify-between gap-2 rounded-md border p-2 ${review.is_published ? '' : 'opacity-60'}`}
                        >
                          <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-2 text-sm">
                              <span className="font-medium">{review.author_name}</span>
                              <span className="text-muted-foreground">{review.rating}★</span>
                              <Badge variant={review.is_published ? 'default' : 'secondary'}>
                                {review.is_published ? 'Enabled' : 'Disabled'}
                              </Badge>
                            </div>
                            {review.title && <div className="text-sm font-medium">{review.title}</div>}
                            {review.body && <div className="text-sm text-muted-foreground">{review.body}</div>}
                          </div>
                          <div className="flex items-center gap-1">
                            <Button type="button" variant="ghost" size="sm" onClick={() => handleEditReview(review)}>
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button type="button" variant="ghost" size="sm" onClick={() => handleToggleReviewPublished(review)}>
                              {review.is_published ? 'Disable' : 'Enable'}
                            </Button>
                            <Button type="button" variant="ghost" size="sm" onClick={() => handleDeleteReview(review.id)}>
                              <X className="h-4 w-4" />
                            </Button>
                          </div>
                        </div>
                      ))}

                      <div className="flex flex-col gap-2 rounded-md border p-2">
                        {editingReviewId && (
                          <p className="text-xs text-muted-foreground">Editing review — Save changes or Cancel.</p>
                        )}
                        <div className="grid grid-cols-2 gap-2">
                          <Input
                            placeholder="Reviewer name"
                            value={newReviewAuthor}
                            onChange={(e) => setNewReviewAuthor(e.target.value)}
                          />
                          <Select value={newReviewRating} onValueChange={(value) => setNewReviewRating(value ?? '5')}>
                            <SelectTrigger>
                              <SelectValue>{(value: string) => `${value} star${value === '1' ? '' : 's'}`}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {['5', '4', '3', '2', '1'].map((r) => (
                                <SelectItem key={r} value={r}>
                                  {r} star{r === '1' ? '' : 's'}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <Input
                          placeholder="Title (optional)"
                          value={newReviewTitle}
                          onChange={(e) => setNewReviewTitle(e.target.value)}
                        />
                        <Textarea
                          placeholder="Review text (optional)"
                          value={newReviewBody}
                          onChange={(e) => setNewReviewBody(e.target.value)}
                        />
                        <div className="flex gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={addingReview || !newReviewAuthor.trim()}
                            onClick={handleSaveReview}
                          >
                            {editingReviewId ? (
                              'Save changes'
                            ) : (
                              <>
                                <Plus className="mr-1 h-4 w-4" />
                                Add review
                              </>
                            )}
                          </Button>
                          {editingReviewId && (
                            <Button type="button" variant="ghost" size="sm" onClick={resetReviewForm}>
                              Cancel
                            </Button>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                  </CardContent>
                </Card>

                {/* Change History Timeline */}
                {editingId && (
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
                        <HistoryIcon className="h-4 w-4" />
                        Change History (Price, Status, SKU &amp; Stock)
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="flex flex-col gap-2">
                      {historyLoading && <p className="text-xs text-muted-foreground">Loading history…</p>}
                      {!historyLoading && historyEvents.length === 0 && (
                        <p className="text-xs text-muted-foreground">No changes recorded yet.</p>
                      )}
                      {!historyLoading &&
                        historyEvents.slice(0, 20).map((ev) => (
                          <div key={ev.id} className="flex flex-col gap-0.5 rounded-md border p-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium capitalize">{ev.summary}</span>
                              <span className="text-muted-foreground">
                                {new Date(ev.created_at).toLocaleString('en-IN', {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })}
                              </span>
                            </div>
                            <span className="text-muted-foreground">by {ev.actor_email || 'System'}</span>
                            {ev.details?.changes && ev.details.changes.length > 0 && (
                              <div className="mt-1 flex flex-wrap gap-1.5">
                                {ev.details.changes.map((c, idx) => (
                                  <Badge key={idx} variant="outline" className="text-[11px] font-normal">
                                    {c.field}: {String(c.from ?? '—')} → {String(c.to ?? '—')}
                                  </Badge>
                                ))}
                              </div>
                            )}
                            {ev.details?.note && (
                              <span className="text-muted-foreground">{ev.details.note}</span>
                            )}
                          </div>
                        ))}
                    </CardContent>
                  </Card>
                )}

                <DialogFooter className="gap-2">
                  {editingId && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={saving || duplicatingId === editingId}
                      onClick={() => handleDuplicate(editingId, name || 'product', true)}
                    >
                      <Copy className="mr-1.5 h-3.5 w-3.5" />
                      {duplicatingId === editingId ? 'Duplicating…' : 'Duplicate product'}
                    </Button>
                  )}
                  <Button type="submit" disabled={saving}>
                    {saving ? 'Saving…' : editingId ? 'Save changes' : 'Create'}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && (
        <p className="text-sm text-destructive">
          Couldn't load products — connect Supabase and run the Phase 2 schema to enable this.
        </p>
      )}

      {data && (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label="Products" value={String(totalProductsCount)} />
            <StatCard label="Active Products" value={String(activeProductsCount)} />
            <StatCard label="Low Stock" value={String(lowStockCount)} />
            <StatCard label="Out of Stock" value={String(outOfStockCount)} />
          </div>

          <Card>
            <CardHeader>
              <CardTitle>All products</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[200px] flex-1">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder="Search by name, SKU, variant SKU, or brand"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-8"
                  />
                </div>
                <Select value={categoryFilter} onValueChange={(value) => setCategoryFilter(value ?? 'all')}>
                  <SelectTrigger className="w-[170px]">
                    <SelectValue placeholder="All categories">
                      {(value: string) =>
                        value === 'all'
                          ? 'All categories'
                          : (categoriesData?.categories.find((c) => c.id === value)?.name ?? 'All categories')
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All categories</SelectItem>
                    {categoriesData?.categories.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={statusFilter} onValueChange={(value) => setStatusFilter(value ?? 'all')}>
                  <SelectTrigger className="w-[150px]">
                    <SelectValue placeholder="All statuses">
                      {(value: string) =>
                        ({ all: 'All statuses', draft: 'Draft', active: 'Active', archived: 'Archived' } as Record<string, string>)[
                          value
                        ] ?? 'All statuses'
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All statuses</SelectItem>
                    <SelectItem value="draft">Draft</SelectItem>
                    <SelectItem value="active">Active</SelectItem>
                    <SelectItem value="archived">Archived</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={stockFilter} onValueChange={(value) => setStockFilter(value ?? 'all')}>
                  <SelectTrigger className="w-[160px]">
                    <SelectValue placeholder="All stock levels">
                      {(value: string) =>
                        ({ all: 'All stock levels', in: 'In stock', low: 'Low stock', out: 'Out of stock' } as Record<string, string>)[
                          value
                        ] ?? 'All stock levels'
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All stock levels</SelectItem>
                    <SelectItem value="in">In stock</SelectItem>
                    <SelectItem value="low">Low stock</SelectItem>
                    <SelectItem value="out">Out of stock</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {selectedIds.size > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
                  <span className="font-medium">{selectedIds.size} selected</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bulkRunning}
                    onClick={() => runBulkAction('publish')}
                  >
                    Publish
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bulkRunning}
                    onClick={() => runBulkAction('archive')}
                  >
                    Archive
                  </Button>
                  <div className="flex items-center gap-1">
                    <Select value={bulkCategoryId} onValueChange={(v) => setBulkCategoryId(v ?? '')}>
                      <SelectTrigger className="h-8 w-36 text-xs">
                        <SelectValue placeholder="Category..." />
                      </SelectTrigger>
                      <SelectContent>
                        {categoriesData?.categories.map((c) => (
                          <SelectItem key={c.id} value={c.id}>
                            {c.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={bulkRunning || !bulkCategoryId}
                      onClick={() => runBulkAction('category')}
                    >
                      Set category
                    </Button>
                  </div>
                  <div className="flex items-center gap-1">
                    <Input
                      placeholder="Tag slug..."
                      value={bulkTag}
                      onChange={(e) => setBulkTag(e.target.value)}
                      className="h-8 w-28 text-xs"
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={bulkRunning || !bulkTag.trim()}
                      onClick={() => runBulkAction('add_tag')}
                    >
                      Add tag
                    </Button>
                  </div>
                  <Button variant="outline" size="sm" className="text-destructive" onClick={bulkDelete}>
                    Delete
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      printBarcodeLabels(
                        data.products
                          .filter((p) => selectedIds.has(p.id))
                          .map((p) => ({ id: p.id, name: p.name, sku: p.sku, barcode: p.barcode, base_price: p.base_price }))
                      )
                    }
                  >
                    <BarcodeIcon className="mr-1 h-3.5 w-3.5" />
                    Print labels
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => printLabelSheet(data.products.filter((p) => selectedIds.has(p.id)))}
                  >
                    Label sheet
                  </Button>
                  <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelectedIds(new Set())}>
                    Clear
                  </Button>
                </div>
              )}

              {bulkResults && bulkResults.length > 0 && (
                <div className="flex flex-col gap-2 rounded-lg border p-3 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">Bulk action results</span>
                    <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setBulkResults(null)}>
                      Dismiss
                    </Button>
                  </div>
                  <div className="flex flex-col gap-1">
                    {bulkResults.map((r) => (
                      <div key={r.id} className="flex items-center justify-between gap-2 rounded border px-2 py-1">
                        <span className="font-medium">{r.name}</span>
                        {r.ok ? (
                          <Badge variant="outline" className="border-transparent bg-green-500/10 text-green-600 dark:text-green-400">
                            {r.message || 'Success'}
                          </Badge>
                        ) : (
                          <span className="text-destructive">{r.error || 'Failed'}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8">
                      <Checkbox
                        checked={visibleProducts.length > 0 && selectedIds.size === visibleProducts.length}
                        onCheckedChange={toggleSelectAll}
                        aria-label="Select all"
                      />
                    </TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead>Tags</TableHead>
                    <TableHead>
                      <button type="button" className="flex items-center gap-1" onClick={toggleSort}>
                        Price
                        {sortKey === 'price' ? (
                          sortDir === 'asc' ? (
                            <ArrowUp className="h-3.5 w-3.5" />
                          ) : (
                            <ArrowDown className="h-3.5 w-3.5" />
                          )
                        ) : (
                          <ArrowUpDown className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                      </button>
                    </TableHead>
                    <TableHead>Stock</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-28" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleProducts.map((product) => {
                    const level = stockLevel(product)
                    const stock = stockOf(product)
                    return (
                      <TableRow key={product.id}>
                        <TableCell>
                          <Checkbox
                            checked={selectedIds.has(product.id)}
                            onCheckedChange={() => toggleSelected(product.id)}
                            aria-label={`Select ${product.name}`}
                          />
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-3">
                            <div className="h-9 w-9 shrink-0 overflow-hidden rounded-md border bg-muted">
                              {product.image_url && <img src={product.image_url} alt="" className="h-full w-full object-cover" />}
                            </div>
                            <div>
                              <div className="font-medium">{product.name}</div>
                              <div className="text-xs text-muted-foreground">
                                {product.sku ?? 'No SKU'} · {product.product_variants.length} variant
                                {product.product_variants.length === 1 ? '' : 's'}
                              </div>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{product.category?.name ?? '—'}</TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {(product.tags || []).map((slug) => (
                              <Badge key={slug} variant="outline" className="text-xs">
                                {getTagName(slug)}
                              </Badge>
                            ))}
                            {(!product.tags || product.tags.length === 0) && (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="font-medium">{formatCurrency(product.base_price)}</div>
                          {product.compare_at_price && product.compare_at_price > product.base_price && (
                            <div className="text-xs text-muted-foreground line-through">
                              {formatCurrency(product.compare_at_price)}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          {level === 'out' && <Badge variant="destructive">Out of stock</Badge>}
                          {level === 'low' && <Badge variant="secondary">Low: {stock}</Badge>}
                          {level === 'in' && <Badge variant="outline">In stock: {stock}</Badge>}
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusVariant[product.status]}>{product.status}</Badge>
                        </TableCell>
                        <TableCell className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={!product.barcode}
                            title={product.barcode ?? 'No barcode yet'}
                            onClick={() =>
                              printBarcodeLabels([
                                { id: product.id, name: product.name, sku: product.sku, barcode: product.barcode, base_price: product.base_price },
                              ])
                            }
                          >
                            <BarcodeIcon className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={duplicatingId === product.id}
                            title="Duplicate product as draft"
                            onClick={() => handleDuplicate(product.id, product.name)}
                          >
                            <Copy className="mr-1 h-3.5 w-3.5" />
                            {duplicatingId === product.id ? 'Copying…' : 'Duplicate'}
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => handleEdit(product)}>
                            Edit
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => handleDelete(product.id, product.name)}>
                            Delete
                          </Button>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                  {visibleProducts.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center text-muted-foreground">
                        {data.products.length === 0 ? 'No products yet.' : 'No products match your filters.'}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Duplicate Product & SKU Audit Dialog */}
      <Dialog open={dupOpen} onOpenChange={setDupOpen}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Duplicate Product &amp; SKU Audit</DialogTitle>
            <DialogDescription>
              Review non-archived products sharing a duplicate name or SKU. Archiving marks a duplicate inactive while
              preserving historical order line references.
            </DialogDescription>
          </DialogHeader>
          {dupLoading && <p className="text-sm text-muted-foreground">Scanning catalogue…</p>}
          {!dupLoading && dupGroups.length === 0 && (
            <p className="py-6 text-center text-sm text-muted-foreground">No duplicate products or SKUs detected.</p>
          )}
          <div className="flex flex-col gap-4">
            {dupGroups.map((group, gi) => {
              const canonical = group.products[0]
              return (
                <div key={`${group.reason}-${group.key}-${gi}`} className="rounded-lg border p-3">
                  <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase">
                    <Badge variant="outline">
                      {group.reason === 'duplicate_sku' ? 'Duplicate SKU' : 'Duplicate Name'}
                    </Badge>
                    <span>"{group.key}"</span>
                  </div>
                  <div className="flex flex-col gap-2">
                    {group.products.map((p, idx) => (
                      <div key={p.id} className="flex items-center justify-between gap-3 rounded-md border p-2 text-sm">
                        <div>
                          <p className="font-medium">
                            {p.name} {idx === 0 && <Badge className="ml-1 text-[10px]">Oldest (Canonical)</Badge>}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            SKU: {p.sku ?? '—'} · Variants: {p.variant_count} · Order items: {p.order_item_count} · Status:{' '}
                            {p.status}
                          </p>
                        </div>
                        {idx > 0 && canonical && (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={archivingId === p.id}
                            onClick={() => archiveDuplicate(p.id, canonical.id)}
                          >
                            {archivingId === p.id ? 'Archiving…' : 'Archive duplicate'}
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDupOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manage Tags Dialog */}
      <Dialog open={tagsDialogOpen} onOpenChange={setTagsDialogOpen}>
        <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Manage Tags</DialogTitle>
            <DialogDescription>Rename or delete collection tags across the catalogue.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            {(tagsData?.tags || []).map((tag) => (
              <div key={tag.id} className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm">
                {editingTagId === tag.id ? (
                  <div className="flex flex-1 items-center gap-2">
                    <Input
                      value={editingTagName}
                      onChange={(e) => setEditingTagName(e.target.value)}
                      className="h-8"
                    />
                    <Button size="sm" onClick={() => handleRenameTag(tag.id)}>
                      Save
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEditingTagId(null)
                        setEditingTagName('')
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <>
                    <div>
                      <span className="font-medium">{tag.name}</span>{' '}
                      <span className="text-xs text-muted-foreground">({tag.slug})</span>
                    </div>
                    <div className="flex gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditingTagId(tag.id)
                          setEditingTagName(tag.name)
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => handleDeleteGlobalTag(tag)}>
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ))}
            {(tagsData?.tags || []).length === 0 && (
              <p className="py-4 text-center text-sm text-muted-foreground">No tags created yet.</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setTagsDialogOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* CSV Import with Dry-Run Preview */}
      <Dialog open={csvOpen} onOpenChange={setCsvOpen}>
        <DialogContent className="max-h-[85vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Import Products &amp; Variants from CSV</DialogTitle>
          </DialogHeader>
          <div className="flex flex-col gap-3">
            <p className="text-xs text-muted-foreground">
              Required headers: <code>product_name, slug, category, status, base_price, variant_sku, size, cup_size, color, variant_price, stock_quantity</code>. Run a dry-run preview before anything is saved.
            </p>
            <Input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                const file = e.target.files?.[0]
                if (!file) return
                file.text().then(handleCsvTextChange)
              }}
            />
            <Textarea
              rows={5}
              placeholder="Or paste CSV lines here..."
              value={csvRaw}
              onChange={(e) => handleCsvTextChange(e.target.value)}
              className="font-mono text-xs"
            />
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" size="sm" disabled={csvBusy} onClick={handleCsvDryRun}>
                {csvBusy ? 'Validating…' : `Dry-run preview (${csvParsed.length} rows)`}
              </Button>
              {csvPreview && (
                <span className="text-xs text-muted-foreground">
                  {csvPreview.valid_count} valid · {csvPreview.error_count} with errors
                </span>
              )}
            </div>
            {csvPreview && (
              <div className="max-h-60 overflow-y-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Row</TableHead>
                      <TableHead>Product</TableHead>
                      <TableHead>Variant SKU</TableHead>
                      <TableHead>Category</TableHead>
                      <TableHead>Validation</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {csvPreview.rows.map((r) => (
                      <TableRow key={r.row}>
                        <TableCell className="text-xs">#{r.row}</TableCell>
                        <TableCell className="text-xs">{r.product_name}</TableCell>
                        <TableCell className="font-mono text-xs">{r.variant_sku}</TableCell>
                        <TableCell className="text-xs">{r.category}</TableCell>
                        <TableCell className="text-xs">
                          {r.ok ? (
                            <Badge variant="outline" className="border-transparent bg-green-500/10 text-green-600">
                              Valid
                            </Badge>
                          ) : (
                            <span className="text-destructive">{r.errors.join('; ')}</span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCsvOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={csvBusy || !csvPreview || csvPreview.error_count > 0 || csvPreview.valid_count === 0}
              onClick={handleCsvCommit}
            >
              {csvBusy ? 'Importing…' : 'Confirm & Import'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
