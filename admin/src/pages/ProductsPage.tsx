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
  category: Category | null
  product_variants: Variant[]
  product_images: ProductImage[]
  tags: string[]
  specifications: Record<string, string> | null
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

  async function bulkSetStatus(newStatus: Product['status']) {
    try {
      await Promise.all(
        Array.from(selectedIds).map((id) =>
          apiFetch(`/products/${id}`, { method: 'PUT', body: JSON.stringify({ status: newStatus }) })
        )
      )
      toast.success(`${selectedIds.size} product${selectedIds.size === 1 ? '' : 's'} set to ${newStatus}`)
      setSelectedIds(new Set())
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk update failed')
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
        color: img.color ?? null,
        position: img.position === 'main' ? 'main' : 'side',
        sort_order: img.sort_order,
        url: img.url,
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
      const submittedImages = keptImages.map(({ color, url, position, sort_order, alt_text }) => ({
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
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Products</h1>
        <div className="flex items-center gap-2">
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
                      <div className="grid grid-cols-4 gap-2">
                        {[0, 1, 2, 3].map((slot) => (
                          <div key={slot} className="flex flex-col gap-1">
                            <ImageUpload
                              variant="tile"
                              value={slot === 0 ? getImageSlot(color, 'main', 0) : getImageSlot(color, 'side', slot)}
                              onChange={(url) =>
                                slot === 0 ? setImageSlot(color, 'main', 0, url) : setImageSlot(color, 'side', slot, url)
                              }
                              folder="saint-roman/products"
                            />
                            <span className="text-center text-xs text-muted-foreground">
                              {slot === 0 ? 'Main' : `Side ${slot}`}
                            </span>
                          </div>
                        ))}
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
                  <Button variant="outline" size="sm" onClick={() => bulkSetStatus('active')}>
                    Set active
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => bulkSetStatus('archived')}>
                    Archive
                  </Button>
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
                  <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelectedIds(new Set())}>
                    Clear
                  </Button>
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
    </div>
  )
}
