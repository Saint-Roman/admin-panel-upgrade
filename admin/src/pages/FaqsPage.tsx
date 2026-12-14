import { useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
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

interface Faq {
  id: string
  question: string
  answer: string
  category?: string | null
  sort_order: number
  is_active?: boolean
}

export function FaqsPage() {
  const { data, loading, error, refetch } = useApiResource<{ faqs: Faq[] }>('/cms/faqs')

  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [category, setCategory] = useState('General')
  const [sortOrder, setSortOrder] = useState('0')
  const [isActive, setIsActive] = useState(true)
  const [showPreview, setShowPreview] = useState(false)
  const [saving, setSaving] = useState(false)

  function resetForm() {
    setEditingId(null)
    setQuestion('')
    setAnswer('')
    setCategory('General')
    setSortOrder('0')
    setIsActive(true)
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (!nextOpen) resetForm()
  }

  function handleEdit(faq: Faq) {
    setEditingId(faq.id)
    setQuestion(faq.question)
    setAnswer(faq.answer)
    setCategory(faq.category || 'General')
    setSortOrder(String(faq.sort_order ?? 0))
    setIsActive(faq.is_active !== false)
    setOpen(true)
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    if (!question.trim() || !answer.trim()) {
      toast.error('Both a question and a non-empty answer are required')
      return
    }
    setSaving(true)
    try {
      const body = {
        question: question.trim(),
        answer: answer.trim(),
        category: category.trim() || 'General',
        sort_order: Math.max(0, Number(sortOrder) || 0),
        is_active: isActive,
      }
      if (editingId) {
        await apiFetch(`/cms/faqs/${editingId}`, { method: 'PUT', body: JSON.stringify(body) })
        toast.success('FAQ updated')
      } else {
        await apiFetch('/cms/faqs', { method: 'POST', body: JSON.stringify(body) })
        toast.success('FAQ created')
      }
      setOpen(false)
      resetForm()
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save FAQ')
    } finally {
      setSaving(false)
    }
  }

  async function handleToggleActive(faq: Faq) {
    try {
      await apiFetch(`/cms/faqs/${faq.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_active: faq.is_active === false }),
      })
      toast.success(faq.is_active === false ? 'FAQ activated' : 'FAQ deactivated')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update FAQ')
    }
  }

  async function handleDelete(id: string, q: string) {
    if (!window.confirm(`Delete "${q}"? This cannot be undone.`)) return
    try {
      await apiFetch(`/cms/faqs/${id}`, { method: 'DELETE' })
      toast.success('FAQ deleted')
      refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete FAQ')
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-semibold">FAQs</h1>
          {data && <Badge variant="outline">{data.faqs.length} total</Badge>}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setShowPreview((p) => !p)}>
            {showPreview ? 'Hide preview' : 'Preview accordion'}
          </Button>
          <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogTrigger render={<Button>New FAQ</Button>} />
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{editingId ? 'Edit FAQ' : 'New FAQ'}</DialogTitle>
              </DialogHeader>
              <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="f-question">Question</Label>
                  <Input id="f-question" value={question} onChange={(e) => setQuestion(e.target.value)} required />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="f-answer">Answer</Label>
                  <Textarea id="f-answer" value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} required />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="f-cat">Category</Label>
                    <Input id="f-cat" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="General / Shipping / Returns" />
                  </div>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="f-sort">Display order</Label>
                    <Input id="f-sort" type="number" min={0} value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <input id="f-active" type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
                  <Label htmlFor="f-active">Active (visible on storefront)</Label>
                </div>
                <DialogFooter>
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
          Couldn&apos;t load FAQs: {error}
        </p>
      )}

      {showPreview && data && (
        <div className="flex flex-col gap-2 rounded-md border bg-muted/20 p-4">
          <p className="text-sm font-semibold">Storefront Accordion Preview (Active FAQs Only)</p>
          {data.faqs.filter((f) => f.is_active !== false).map((faq) => (
            <details key={faq.id} className="rounded border bg-background p-3">
              <summary className="cursor-pointer font-medium">{faq.question}</summary>
              <p className="mt-2 text-sm text-muted-foreground">{faq.answer}</p>
            </details>
          ))}
        </div>
      )}

      {data && (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Question</TableHead>
                <TableHead>Category</TableHead>
                <TableHead>Order</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-48 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.faqs.map((faq) => (
                <TableRow key={faq.id}>
                  <TableCell className="font-medium">{faq.question}</TableCell>
                  <TableCell className="text-muted-foreground">{faq.category || 'General'}</TableCell>
                  <TableCell className="text-muted-foreground">{faq.sort_order}</TableCell>
                  <TableCell>
                    <Badge variant={faq.is_active !== false ? 'default' : 'secondary'}>
                      {faq.is_active !== false ? 'Active' : 'Inactive'}
                    </Badge>
                  </TableCell>
                  <TableCell className="flex justify-end gap-1">
                    <Button variant="ghost" size="sm" onClick={() => handleEdit(faq)}>
                      Edit
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => handleToggleActive(faq)}>
                      {faq.is_active !== false ? 'Deactivate' : 'Activate'}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => handleDelete(faq.id, faq.question)}>
                      Delete
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {data.faqs.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-muted-foreground">
                    No FAQs yet.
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
