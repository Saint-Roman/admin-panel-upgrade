import { useEffect, useMemo, useRef, useState } from 'react'
import { Search, AlertTriangle, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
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
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif'])
const MAX_FILE_BYTES = 10 * 1024 * 1024 // 10 MB
const PAGE_SIZE = 24

interface MediaAsset {
  id: string
  url: string
  original_filename: string | null
  folder: string | null
  format: string | null
  bytes: number | null
  width: number | null
  height: number | null
  uploaded_by: string | null
  created_at: string
}

interface MediaReference {
  type: 'product' | 'category' | 'banner'
  id: string
  label: string
  status: string
}

function formatBytes(bytes: number | null) {
  if (!bytes) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function MediaPage() {
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [folderFilter, setFolderFilter] = useState('all')
  const [page, setPage] = useState(1)

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchInput)
      setPage(1)
    }, 250)
    return () => clearTimeout(t)
  }, [searchInput])

  const queryPath = useMemo(() => {
    const usp = new URLSearchParams()
    usp.set('page', String(page))
    usp.set('limit', String(PAGE_SIZE))
    if (debouncedSearch.trim()) usp.set('search', debouncedSearch.trim())
    if (folderFilter !== 'all') usp.set('folder', folderFilter)
    return `/media?${usp.toString()}`
  }, [page, debouncedSearch, folderFilter])

  const { data, loading, error, refetch } = useApiResource<{
    media: MediaAsset[]
    total: number
    page: number
    limit: number
  }>(queryPath)
  const { data: status } = useApiResource<{ configured: boolean }>('/upload/status')

  const [uploading, setUploading] = useState(false)
  const [checkingDeleteId, setCheckingDeleteId] = useState<string | null>(null)
  const [blockedAsset, setBlockedAsset] = useState<{
    asset: MediaAsset
    references: MediaReference[]
  } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  async function handleFiles(files: FileList) {
    setUploading(true)
    let uploadedCount = 0
    try {
      for (const file of Array.from(files)) {
        if (!ALLOWED_MIME_TYPES.has(file.type)) {
          toast.error(`Skipped "${file.name}": only JPEG, PNG, WebP, and AVIF images are allowed`)
          continue
        }
        if (file.size > MAX_FILE_BYTES) {
          toast.error(`Skipped "${file.name}": file exceeds 10 MB limit`)
          continue
        }

        const dataUri = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(reader.result as string)
          reader.onerror = () => reject(new Error(`Could not read "${file.name}"`))
          reader.readAsDataURL(file)
        })

        await apiFetch('/upload/image', {
          method: 'POST',
          body: JSON.stringify({ image: dataUri, folder: 'saint-roman/library', filename: file.name }),
        })
        uploadedCount += 1
      }
      if (uploadedCount > 0) {
        toast.success(`Uploaded ${uploadedCount} image${uploadedCount === 1 ? '' : 's'} to library`)
        refetch()
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Upload failed')
    } finally {
      setUploading(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  async function handleDelete(asset: MediaAsset) {
    setCheckingDeleteId(asset.id)
    try {
      const refCheck = await apiFetch(`/media/${asset.id}/references`)
      const references: MediaReference[] = refCheck?.references || []
      if (references.length > 0) {
        setBlockedAsset({ asset, references })
        return
      }

      if (!window.confirm(`Delete "${asset.original_filename ?? 'image'}"? It will be removed from storage too.`)) {
        return
      }

      await apiFetch(`/media/${asset.id}`, { method: 'DELETE' })
      toast.success('Image deleted')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete')
    } finally {
      setCheckingDeleteId(null)
    }
  }

  function copyUrl(url: string) {
    navigator.clipboard.writeText(url)
    toast.success('URL copied')
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Media Library</h1>
          <p className="text-sm text-muted-foreground">
            JPEG, PNG, WebP, or AVIF up to 10 MB. Active storefront assets are protected from accidental deletion.
          </p>
        </div>
        <div>
          <input
            ref={inputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/avif"
            multiple
            className="hidden"
            onChange={(e) => e.target.files && e.target.files.length > 0 && handleFiles(e.target.files)}
          />
          <Button disabled={uploading} onClick={() => inputRef.current?.click()}>
            {uploading ? 'Uploading…' : 'Upload images'}
          </Button>
        </div>
      </div>

      {status && !status.configured && (
        <p className="rounded-md border border-destructive/40 p-3 text-sm text-muted-foreground">
          Image storage isn't configured yet — add <code className="rounded bg-muted px-1">AWS_REGION</code>,{' '}
          <code className="rounded bg-muted px-1">AWS_S3_BUCKET</code>,{' '}
          <code className="rounded bg-muted px-1">AWS_ACCESS_KEY_ID</code>, and{' '}
          <code className="rounded bg-muted px-1">AWS_SECRET_ACCESS_KEY</code> to{' '}
          <code className="rounded bg-muted px-1">server/.env</code> and restart the API server to enable uploads.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search by filename, folder, or uploader…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-8"
          />
        </div>
        <Select
          value={folderFilter}
          onValueChange={(v) => {
            setFolderFilter(v ?? 'all')
            setPage(1)
          }}
        >
          <SelectTrigger className="w-52">
            <SelectValue placeholder="All folders" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All folders</SelectItem>
            <SelectItem value="saint-roman/products">Products</SelectItem>
            <SelectItem value="saint-roman/categories">Categories</SelectItem>
            <SelectItem value="saint-roman/banners">Banners</SelectItem>
            <SelectItem value="saint-roman/library">Library</SelectItem>
            <SelectItem value="saint-roman">General</SelectItem>
          </SelectContent>
        </Select>
        {data && (
          <span className="text-xs text-muted-foreground">
            {data.total} asset{data.total === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && <p className="text-sm text-destructive">Couldn't load media library.</p>}

      {data && data.media.length === 0 && (
        <p className="text-sm text-muted-foreground">
          {debouncedSearch || folderFilter !== 'all'
            ? 'No media assets match your filters.'
            : 'No images yet. Every image you upload here — or through a product or banner — appears in this library.'}
        </p>
      )}

      {data && data.media.length > 0 && (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {data.media.map((asset) => (
              <div key={asset.id} className="flex flex-col overflow-hidden rounded-lg border">
                <div className="aspect-square bg-muted">
                  <img src={asset.url} alt={asset.original_filename ?? ''} className="h-full w-full object-cover" />
                </div>
                <div className="flex flex-col gap-1 p-2">
                  <p className="truncate text-xs font-medium" title={asset.original_filename ?? undefined}>
                    {asset.original_filename ?? 'image'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {asset.width && asset.height ? `${asset.width}×${asset.height} · ` : ''}
                    {formatBytes(asset.bytes)}
                    {asset.format ? ` · ${asset.format.toUpperCase()}` : ''}
                  </p>
                  <div className="mt-1 flex gap-1">
                    <Button variant="outline" size="sm" className="h-7 flex-1 text-xs" onClick={() => copyUrl(asset.url)}>
                      Copy URL
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs"
                      disabled={checkingDeleteId === asset.id}
                      onClick={() => handleDelete(asset)}
                    >
                      {checkingDeleteId === asset.id ? 'Checking…' : 'Delete'}
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t pt-4">
              <p className="text-xs text-muted-foreground">
                Page {page} of {totalPages}
              </p>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  <ChevronLeft className="mr-1 h-4 w-4" />
                  Previous
                </Button>
                <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                  Next
                  <ChevronRight className="ml-1 h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {/* Referenced Asset Deletion Block Dialog */}
      <Dialog open={blockedAsset !== null} onOpenChange={(next) => !next && setBlockedAsset(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-amber-500" />
              Image is currently in use
            </DialogTitle>
            <DialogDescription>
              "{blockedAsset?.asset.original_filename ?? 'This image'}" cannot be deleted because it is still
              referenced by the records below. Remove or replace it on those items first.
            </DialogDescription>
          </DialogHeader>
          <div className="flex max-h-60 flex-col gap-2 overflow-y-auto">
            {blockedAsset?.references.map((ref, idx) => (
              <div key={`${ref.type}-${ref.id}-${idx}`} className="flex items-center justify-between rounded-md border p-2 text-sm">
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="capitalize">
                    {ref.type}
                  </Badge>
                  <span className="font-medium">{ref.label}</span>
                </div>
                <Badge variant={ref.status === 'active' ? 'default' : 'secondary'}>{ref.status}</Badge>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBlockedAsset(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
