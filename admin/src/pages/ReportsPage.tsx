import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { Download, X } from 'lucide-react'

const REPORT_TYPES = [
  { value: 'sales', label: 'Sales Report' },
  { value: 'customers', label: 'Customer Report (Net LTV)' },
  { value: 'inventory', label: 'Inventory Report' },
  { value: 'products', label: 'Product Performance Report' },
  { value: 'returns', label: 'Return Report' },
  { value: 'profit', label: 'Profit Report' },
]

const STATUS_OPTIONS_BY_REPORT: Record<string, { value: string; label: string }[]> = {
  inventory: [
    { value: 'all', label: 'All stock states' },
    { value: 'in_stock', label: 'In stock' },
    { value: 'low_stock', label: 'Low stock' },
    { value: 'out_of_stock', label: 'Out of stock' },
  ],
  returns: [
    { value: 'all', label: 'All return statuses' },
    { value: 'requested', label: 'Requested' },
    { value: 'approved', label: 'Approved' },
    { value: 'received', label: 'Received' },
    { value: 'inspecting', label: 'Inspecting' },
    { value: 'refunded', label: 'Refunded' },
    { value: 'exchanged', label: 'Exchanged' },
    { value: 'rejected', label: 'Rejected' },
  ],
  default: [
    { value: 'all', label: 'All statuses' },
    { value: 'pending', label: 'Pending' },
    { value: 'confirmed', label: 'Confirmed' },
    { value: 'processing', label: 'Processing' },
    { value: 'packed', label: 'Packed' },
    { value: 'ready_to_ship', label: 'Ready to Ship' },
    { value: 'shipped', label: 'Shipped' },
    { value: 'delivered', label: 'Delivered' },
    { value: 'cancelled', label: 'Cancelled' },
    { value: 'returned', label: 'Returned' },
    { value: 'refund_completed', label: 'Refund Completed' },
  ],
}

interface ReportColumn {
  key: string
  label: string
}

interface ReportData {
  title: string
  columns: ReportColumn[]
  rows: Record<string, unknown>[]
  generatedAt?: string
}

function toCsv(data: ReportData) {
  const header = data.columns.map((c) => `"${c.label}"`).join(',')
  const rows = data.rows.map((row) =>
    data.columns.map((c) => `"${String(row[c.key] ?? '').replace(/"/g, '""')}"`).join(','),
  )
  return [header, ...rows].join('\n')
}

function downloadCsv(data: ReportData) {
  const csv = toCsv(data)
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  const stamp = new Date().toISOString().slice(0, 10)
  link.download = `${data.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${stamp}.csv`
  link.click()
  URL.revokeObjectURL(url)
}

export function ReportsPage() {
  const [reportType, setReportType] = useState('sales')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [status, setStatus] = useState('all')

  const queryPath = useMemo(() => {
    const usp = new URLSearchParams()
    if (dateFrom) usp.set('date_from', dateFrom)
    if (dateTo) usp.set('date_to', dateTo)
    if (status && status !== 'all') usp.set('status', status)
    const qs = usp.toString()
    return `/reports/${reportType}${qs ? `?${qs}` : ''}`
  }, [reportType, dateFrom, dateTo, status])

  const { data, loading, error } = useApiResource<ReportData>(queryPath)
  const statusOptions = STATUS_OPTIONS_BY_REPORT[reportType] || STATUS_OPTIONS_BY_REPORT.default

  function handleReportChange(next: string | null) {
    setReportType(next ?? 'sales')
    setStatus('all')
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Reports</h1>
          {data && (
            <p className="text-xs text-muted-foreground">
              {data.title} · {data.rows.length} row{data.rows.length === 1 ? '' : 's'}
              {data.generatedAt ? ` · Generated ${new Date(data.generatedAt).toLocaleString('en-IN')}` : ''}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={reportType} onValueChange={handleReportChange}>
            <SelectTrigger className="w-60">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {REPORT_TYPES.map((r) => (
                <SelectItem key={r.value} value={r.value}>
                  {r.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="w-36" />
          <span className="text-xs text-muted-foreground">to</span>
          <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="w-36" />

          <Select value={status} onValueChange={(v) => setStatus(v ?? 'all')}>
            <SelectTrigger className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {statusOptions.map((opt) => (
                <SelectItem key={opt.value} value={opt.value}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {(dateFrom || dateTo || status !== 'all') && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setDateFrom('')
                setDateTo('')
                setStatus('all')
              }}
            >
              <X className="mr-1 size-3.5" />
              Clear
            </Button>
          )}

          <Button variant="outline" disabled={!data} onClick={() => data && downloadCsv(data)}>
            <Download className="mr-1.5 size-4" />
            Export CSV
          </Button>
        </div>
      </div>

      {loading && <p className="text-sm text-muted-foreground">Loading…</p>}
      {error && <p className="text-sm text-destructive">Couldn&apos;t load this report.</p>}

      {data && (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                {data.columns.map((c) => (
                  <TableHead key={c.key}>{c.label}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.rows.map((row, index) => (
                <TableRow key={index}>
                  {data.columns.map((c) => (
                    <TableCell key={c.key}>{String(row[c.key] ?? '—')}</TableCell>
                  ))}
                </TableRow>
              ))}
              {data.rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={data.columns.length} className="text-center text-muted-foreground">
                    No data matches these filters.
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
