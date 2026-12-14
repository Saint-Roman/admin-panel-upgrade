import { useMemo, useState, type FormEvent } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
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
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'
import { ImageUpload } from '@/components/shared/ImageUpload'

interface Category {
  id: string
  name: string
  slug: string
  parent_id: string | null
  description: string | null
  image_url: string | null
  sort_order: number
  is_active: boolean
  seo_title: string | null
  seo_description: string | null
}

interface TagItem {
  id: string
  name: string
  slug: string
  created_at: string
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
}

export function CategoriesPage() {
  const [activeTab, setActiveTab] = useState<'categories' | 'tags'>('categories')

  const { data, loading, error, refetch } = useApiResource<{ categories: Category[] }>('/categories')
  const {
    data: tagsData,
    loading: tagsLoading,
    refetch: refetchTags,
  } = useApiResource<{ tags: TagItem[] }>('/tags')

  // Category modal state
  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [parentId, setParentId] = useState<string>('none')
  const [description, setDescription] = useState('')
  const [imageUrl, setImageUrl] = useState('')
  const [sortOrder, setSortOrder] = useState('0')
  const [isActive, setIsActive] = useState(true)
  const [seoTitle, setSeoTitle] = useState('')
  const [seoDescription, setSeoDescription] = useState('')
  const [saving, setSaving] = useState(false)

  // Tags management state
  const [newTagName, setNewTagName] = useState('')
  const [creatingTag, setCreatingTag] = useState(false)
  const [editingTagId, setEditingTagId] = useState<string | null>(null)
  const [editingTagName, setEditingTagName] = useState('')

  const categoryById = useMemo(
    () => new Map((data?.categories || []).map((c) => [c.id, c])),
    [data?.categories]
  )

  function resetForm() {
    setEditingId(null)
    setName('')
    setSlug('')
    setParentId('none')
    setDescription('')
    setImageUrl('')
    setSortOrder('0')
    setIsActive(true)
    setSeoTitle('')
    setSeoDescription('')
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (!nextOpen) resetForm()
  }

  function handleEdit(category: Category) {
    setEditingId(category.id)
    setName(category.name)
    setSlug(category.slug)
    setParentId(category.parent_id ?? 'none')
    setDescription(category.description ?? '')
    setImageUrl(category.image_url ?? '')
    setSortOrder(String(category.sort_order ?? 0))
    setIsActive(category.is_active)
    setSeoTitle(category.seo_title ?? '')
    setSeoDescription(category.seo_description ?? '')
    setOpen(true)
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    try {
      const body = {
        name: name.trim(),
        slug: (slug.trim() || slugify(name)),
        parent_id: parentId === 'none' ? null : parentId,
        description: description || null,
        image_url: imageUrl || null,
        sort_order: Number(sortOrder) || 0,
        is_active: isActive,
        seo_title: seoTitle.trim() || null,
        seo_description: seoDescription.trim() || null,
      }
      if (editingId) {
        await apiFetch(`/categories/${editingId}`, { method: 'PUT', body: JSON.stringify(body) })
        toast.success('Category updated')
      } else {
        await apiFetch('/categories', { method: 'POST', body: JSON.stringify(body) })
        toast.success('Category created')
      }
      setOpen(false)
      resetForm()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save category')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: string, catName: string) {
    if (!window.confirm(`Delete "${catName}"? This can't be undone.`)) return
    try {
      await apiFetch(`/categories/${id}`, { method: 'DELETE' })
      toast.success('Category deleted')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete category')
    }
  }

  async function handleToggleActive(category: Category) {
    try {
      await apiFetch(`/categories/${category.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_active: !category.is_active }),
      })
      toast.success(`"${category.name}" marked ${!category.is_active ? 'active' : 'inactive'}`)
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update status')
    }
  }

  async function handleCreateTag(e: FormEvent) {
    e.preventDefault()
    if (!newTagName.trim()) return
    setCreatingTag(true)
    try {
      await apiFetch('/tags', { method: 'POST', body: JSON.stringify({ name: newTagName.trim() }) })
      toast.success('Tag created')
      setNewTagName('')
      refetchTags()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create tag')
    } finally {
      setCreatingTag(false)
    }
  }

  async function handleRenameTag(tagId: string) {
    if (!editingTagName.trim()) return
    try {
      await apiFetch(`/tags/${tagId}`, {
        method: 'PUT',
        body: JSON.stringify({ name: editingTagName.trim() }),
      })
      toast.success('Tag renamed')
      setEditingTagId(null)
      setEditingTagName('')
      refetchTags()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to rename tag')
    }
  }

  async function handleDeleteTag(tag: TagItem) {
    if (!window.confirm(`Delete tag "${tag.name}"?`)) return
    try {
      await apiFetch(`/tags/${tag.id}`, { method: 'DELETE' })
      toast.success('Tag deleted')
      refetchTags()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete tag')
    }
  }

  const parentChoices = (data?.categories || []).filter((c) => c.id !== editingId)

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Categories &amp; Tags</h1>
          <p className="text-sm text-muted-foreground">
            Manage category hierarchy, display order, SEO metadata, and collection tags.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border p-1">
            <button
              type="button"
              onClick={() => setActiveTab('categories')}
              className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                activeTab === 'categories' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Categories ({data?.categories.length ?? 0})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('tags')}
              className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                activeTab === 'tags' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Tags ({tagsData?.tags.length ?? 0})
            </button>
          </div>

          {activeTab === 'categories' && (
            <Dialog open={open} onOpenChange={handleOpenChange}>
              <DialogTrigger render={<Button>New category</Button>} />
              <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>{editingId ? 'Edit category' : 'New category'}</DialogTitle>
                </DialogHeader>
                <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="cat-name">Name</Label>
                      <Input
                        id="cat-name"
                        value={name}
                        onChange={(e) => {
                          setName(e.target.value)
                          if (!editingId) setSlug(slugify(e.target.value))
                        }}
                        required
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="cat-slug">Slug</Label>
                      <Input id="cat-slug" value={slug} onChange={(e) => setSlug(e.target.value)} required />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-2">
                      <Label>Parent Category</Label>
                      <Select value={parentId} onValueChange={(v) => setParentId(v ?? 'none')}>
                        <SelectTrigger className="w-full">
                          <SelectValue placeholder="None (Top level)">
                            {(val: string) =>
                              val === 'none'
                                ? 'None (Top level)'
                                : (categoryById.get(val)?.name ?? 'None (Top level)')
                            }
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">None (Top level)</SelectItem>
                          {parentChoices.map((c) => (
                            <SelectItem key={c.id} value={c.id}>
                              {c.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex flex-col gap-2">
                      <Label htmlFor="cat-sort">Sort Order</Label>
                      <Input
                        id="cat-sort"
                        type="number"
                        value={sortOrder}
                        onChange={(e) => setSortOrder(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="cat-active"
                      checked={isActive}
                      onCheckedChange={(checked) => setIsActive(Boolean(checked))}
                    />
                    <Label htmlFor="cat-active" className="cursor-pointer">
                      Active (visible on storefront)
                    </Label>
                  </div>

                  <div className="flex flex-col gap-2">
                    <Label htmlFor="description">Description</Label>
                    <Textarea
                      id="description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>

                  <div className="flex flex-col gap-2">
                    <Label>Category Image</Label>
                    <ImageUpload value={imageUrl} onChange={setImageUrl} folder="saint-roman/categories" />
                  </div>

                  <div className="grid grid-cols-1 gap-3 rounded-md border p-3">
                    <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">SEO Metadata</p>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="cat-seo-title">SEO Title</Label>
                      <Input
                        id="cat-seo-title"
                        value={seoTitle}
                        onChange={(e) => setSeoTitle(e.target.value)}
                        placeholder="Optional search engine title"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="cat-seo-desc">SEO Description</Label>
                      <Textarea
                        id="cat-seo-desc"
                        rows={2}
                        value={seoDescription}
                        onChange={(e) => setSeoDescription(e.target.value)}
                        placeholder="Optional meta description"
                      />
                    </div>
                  </div>

                  <DialogFooter>
                    <Button type="submit" disabled={saving}>
                      {saving ? 'Saving…' : editingId ? 'Save changes' : 'Create'}
                    </Button>
                  </DialogFooter>
                </form>
              </DialogContent>
            </Dialog>
          )}
        </div>
      </div>

      {activeTab === 'categories' && (
        <>
          {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
          {error && (
            <p className="text-sm text-destructive">
              Couldn't load categories — connect Supabase and run the Phase 2 schema to enable this.
            </p>
          )}

          {data && (
            <div className="rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-16">Image</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Parent</TableHead>
                    <TableHead>Slug</TableHead>
                    <TableHead>Sort</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-40" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.categories.map((category) => {
                    const parent = category.parent_id ? categoryById.get(category.parent_id) : null
                    return (
                      <TableRow key={category.id}>
                        <TableCell>
                          {category.image_url ? (
                            <img
                              src={category.image_url}
                              alt=""
                              className="h-10 w-10 rounded-full border object-cover"
                            />
                          ) : (
                            <div className="h-10 w-10 rounded-full border bg-muted" />
                          )}
                        </TableCell>
                        <TableCell className="font-medium">{category.name}</TableCell>
                        <TableCell className="text-muted-foreground">{parent ? parent.name : '—'}</TableCell>
                        <TableCell className="text-muted-foreground">{category.slug}</TableCell>
                        <TableCell className="text-muted-foreground">{category.sort_order}</TableCell>
                        <TableCell>
                          <button type="button" onClick={() => handleToggleActive(category)}>
                            <Badge variant={category.is_active ? 'default' : 'secondary'}>
                              {category.is_active ? 'Active' : 'Inactive'}
                            </Badge>
                          </button>
                        </TableCell>
                        <TableCell className="flex justify-end gap-1">
                          <Button variant="ghost" size="sm" onClick={() => handleEdit(category)}>
                            Edit
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => handleDelete(category.id, category.name)}>
                            Delete
                          </Button>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                  {data.categories.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-muted-foreground">
                        No categories yet.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}

      {activeTab === 'tags' && (
        <div className="flex flex-col gap-4">
          <form onSubmit={handleCreateTag} className="flex max-w-md gap-2">
            <Input
              placeholder="New tag name (e.g. New Arrival, Festive)…"
              value={newTagName}
              onChange={(e) => setNewTagName(e.target.value)}
            />
            <Button type="submit" disabled={creatingTag || !newTagName.trim()}>
              <Plus className="mr-1 h-4 w-4" />
              Add tag
            </Button>
          </form>

          {tagsLoading && <p className="text-sm text-muted-foreground">Loading tags…</p>}
          {tagsData && (
            <div className="rounded-xl border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Tag Name</TableHead>
                    <TableHead>Slug</TableHead>
                    <TableHead className="w-40" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tagsData.tags.map((tag) => (
                    <TableRow key={tag.id}>
                      <TableCell className="font-medium">
                        {editingTagId === tag.id ? (
                          <div className="flex items-center gap-2">
                            <Input
                              value={editingTagName}
                              onChange={(e) => setEditingTagName(e.target.value)}
                              className="h-8 max-w-xs"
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
                          tag.name
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{tag.slug}</TableCell>
                      <TableCell className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditingTagId(tag.id)
                            setEditingTagName(tag.name)
                          }}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => handleDeleteTag(tag)}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                  {tagsData.tags.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={3} className="text-center text-muted-foreground">
                        No tags yet.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
