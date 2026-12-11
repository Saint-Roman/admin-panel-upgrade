import { formatCurrency } from '@/lib/currency'

export interface PrintableOrderItem {
  product_name: string
  variant_label: string | null
  sku?: string | null
  hsn_code?: string | null
  gst_percent?: number
  gst_amount?: number
  quantity: number
  unit_price: number
  line_total: number
}

export interface PrintableOrder {
  order_number: string
  customer_name: string
  customer_email: string | null
  customer_phone: string | null
  shipping_address: {
    address?: string
    landmark?: string
    city?: string
    state?: string
    district?: string
    pincode?: string
    country?: string
  } | null
  subtotal: number
  shipping_fee: number
  tax_amount?: number
  discount_amount: number
  coupon_code?: string | null
  total: number
  payment_method: string | null
  payment_status?: string | null
  courier: string | null
  tracking_number: string | null
  notes?: string | null
  created_at: string
  order_items: PrintableOrderItem[]
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function formatAddress(addr: PrintableOrder['shipping_address']) {
  if (!addr) return 'No address on file'
  return [addr.address, addr.landmark, addr.city, addr.state || addr.district, addr.pincode, addr.country]
    .filter((v): v is string => Boolean(v))
    .map(escapeHtml)
    .join(', ')
}

function openPrintWindow(title: string, bodyHtml: string) {
  const win = window.open('', '_blank', 'width=840,height=920')
  if (!win) {
    window.alert('Pop-up blocked — allow pop-ups for this site to print.')
    return
  }

  win.document.write(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #111; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: #555; margin: 20px 0 6px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 6px 6px; border-bottom: 1px solid #e5e5e5; }
  th { color: #555; font-weight: 600; background: #fafafa; }
  .num { text-align: right; }
  .meta { font-size: 12.5px; color: #444; margin-bottom: 2px; }
  .header-row { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 12px; margin-bottom: 16px; }
  .brand { font-size: 20px; font-weight: 700; letter-spacing: 0.12em; }
  .totals td { border-bottom: none; padding-top: 3px; }
  .totals .label { color: #555; text-align: right; }
  .totals .grand td { font-weight: 700; border-top: 1px solid #bbb; padding-top: 8px; font-size: 14px; }
  .label-box { border: 2px solid #111; border-radius: 8px; padding: 16px; margin-bottom: 24px; page-break-after: always; }
  .label-box:last-child { page-break-after: auto; }
  .note-box { margin-top: 14px; padding: 10px 12px; border: 1px dashed #999; border-radius: 6px; font-size: 12.5px; background: #fcfcfc; }
  .check-box { display: inline-block; width: 14px; height: 14px; border: 1.5px solid #333; vertical-align: middle; }
  .no-print { margin-bottom: 16px; padding: 6px 14px; cursor: pointer; }
  @media print { .no-print { display: none; } }
</style>
</head>
<body>
  <button class="no-print" onclick="window.print()">Print / Save PDF</button>
  ${bodyHtml}
</body>
</html>`)
  win.document.close()
}

export function printOrderInvoice(order: PrintableOrder) {
  let totalTaxable = 0
  let totalGst = 0

  const itemRows = order.order_items
    .map((item) => {
      const gstRate = Number(item.gst_percent || 0)
      const gstAmt =
        item.gst_amount != null
          ? Number(item.gst_amount)
          : gstRate > 0
            ? Math.round((item.line_total * gstRate) / (100 + gstRate) * 100) / 100
            : 0
      const taxable = Math.max(0, Math.round((item.line_total - gstAmt) * 100) / 100)
      totalTaxable += taxable
      totalGst += gstAmt

      return `
      <tr>
        <td>
          <strong>${escapeHtml(item.product_name)}</strong>${item.variant_label ? ` (${escapeHtml(item.variant_label)})` : ''}
          ${item.sku ? `<div style="font-size:11px;color:#666;">SKU: ${escapeHtml(item.sku)}</div>` : ''}
        </td>
        <td>${escapeHtml(item.hsn_code || '—')}</td>
        <td class="num">${item.quantity}</td>
        <td class="num">${formatCurrency(item.unit_price)}</td>
        <td class="num">${formatCurrency(taxable)}</td>
        <td class="num">${gstRate > 0 ? `${gstRate}%` : '—'}</td>
        <td class="num">${gstAmt > 0 ? formatCurrency(gstAmt) : '—'}</td>
        <td class="num">${formatCurrency(item.line_total)}</td>
      </tr>`
    })
    .join('')

  const displayGst = order.tax_amount != null && order.tax_amount > 0 ? order.tax_amount : Math.round(totalGst * 100) / 100
  const halfGst = Math.round((displayGst / 2) * 100) / 100

  const body = `
    <div class="header-row">
      <div>
        <div class="brand">SAINT ROMAN</div>
        <div class="meta">Tax Invoice &middot; Saint Roman Private Limited</div>
      </div>
      <div style="text-align:right;">
        <h1>Invoice ${escapeHtml(order.order_number)}</h1>
        <div class="meta">Date: ${escapeHtml(new Date(order.created_at).toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' }))}</div>
        <div class="meta">Payment: ${escapeHtml((order.payment_method ?? 'cod').toUpperCase())} (${escapeHtml(order.payment_status ?? 'unpaid')})</div>
      </div>
    </div>

    <h2>Bill To / Ship To</h2>
    <div class="meta"><strong>${escapeHtml(order.customer_name)}</strong></div>
    <div class="meta">${formatAddress(order.shipping_address)}</div>
    <div class="meta">${order.customer_phone ? escapeHtml(order.customer_phone) : ''}${order.customer_email ? ' &middot; ' + escapeHtml(order.customer_email) : ''}</div>

    <h2>Line Items &amp; GST / HSN Breakdown</h2>
    <table>
      <thead>
        <tr>
          <th>Product / SKU</th>
          <th>HSN</th>
          <th class="num">Qty</th>
          <th class="num">Unit Price</th>
          <th class="num">Taxable</th>
          <th class="num">GST %</th>
          <th class="num">GST Amt</th>
          <th class="num">Total</th>
        </tr>
      </thead>
      <tbody>${itemRows}</tbody>
      <tfoot class="totals">
        <tr><td colspan="7" class="label">Taxable Value</td><td class="num">${formatCurrency(Math.round(totalTaxable * 100) / 100)}</td></tr>
        ${displayGst > 0 ? `<tr><td colspan="7" class="label">CGST + SGST (Incl. GST)</td><td class="num">${formatCurrency(displayGst)} (${formatCurrency(halfGst)} + ${formatCurrency(halfGst)})</td></tr>` : ''}
        <tr><td colspan="7" class="label">Subtotal</td><td class="num">${formatCurrency(order.subtotal)}</td></tr>
        <tr><td colspan="7" class="label">Shipping</td><td class="num">${order.shipping_fee > 0 ? formatCurrency(order.shipping_fee) : 'Free'}</td></tr>
        ${order.discount_amount > 0 ? `<tr><td colspan="7" class="label">Discount${order.coupon_code ? ` (${escapeHtml(order.coupon_code)})` : ''}</td><td class="num">-${formatCurrency(order.discount_amount)}</td></tr>` : ''}
        <tr class="grand"><td colspan="7" class="label">Grand Total</td><td class="num">${formatCurrency(order.total)}</td></tr>
      </tfoot>
    </table>
    <p class="meta" style="margin-top:20px;">This is a computer-generated GST tax invoice and does not require a physical signature.</p>
  `

  openPrintWindow(`Invoice ${order.order_number}`, body)
}

export function printPackingSlip(order: PrintableOrder) {
  const totalUnits = order.order_items.reduce((sum, i) => sum + i.quantity, 0)
  const rows = order.order_items
    .map(
      (item) => `
      <tr>
        <td style="width:32px;"><span class="check-box"></span></td>
        <td><code>${escapeHtml(item.sku || '—')}</code></td>
        <td><strong>${escapeHtml(item.product_name)}</strong></td>
        <td>${escapeHtml(item.variant_label || 'Default')}</td>
        <td class="num"><strong>${item.quantity}</strong></td>
      </tr>`
    )
    .join('')

  const body = `
    <div class="header-row">
      <div>
        <div class="brand">SAINT ROMAN</div>
        <div class="meta">Warehouse Packing Slip (No Prices Shown)</div>
      </div>
      <div style="text-align:right;">
        <h1>${escapeHtml(order.order_number)}</h1>
        <div class="meta">Order Date: ${escapeHtml(new Date(order.created_at).toLocaleDateString('en-IN', { year: 'numeric', month: 'short', day: 'numeric' }))}</div>
        <div class="meta">Total Units: <strong>${totalUnits}</strong></div>
      </div>
    </div>

    <h2>Deliver To</h2>
    <div class="meta"><strong>${escapeHtml(order.customer_name)}</strong></div>
    <div class="meta">${formatAddress(order.shipping_address)}</div>
    <div class="meta">${order.customer_phone ? 'Phone: ' + escapeHtml(order.customer_phone) : ''}</div>
    ${order.courier || order.tracking_number ? `<div class="meta">Courier: ${escapeHtml(order.courier || '—')} &middot; AWB: ${escapeHtml(order.tracking_number || '—')}</div>` : ''}

    <h2>Pick &amp; Pack Checklist</h2>
    <table>
      <thead>
        <tr>
          <th>Chk</th>
          <th>SKU</th>
          <th>Product</th>
          <th>Variant (Size / Colour)</th>
          <th class="num">Qty</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>

    <div class="note-box">
      <strong>Luxury Packaging &amp; QC Checklist:</strong> Verify hygiene seal intact, discreet outer box, tissue wrap, and thank-you card included.
      ${order.notes ? `<div style="margin-top:6px;"><strong>Customer / Order Note:</strong> ${escapeHtml(order.notes)}</div>` : ''}
    </div>

    <div style="margin-top:28px; display:flex; justify-content:space-between; font-size:12px; color:#555;">
      <span>Picked by: _______________________</span>
      <span>Packed &amp; QC by: _______________________</span>
      <span>Date/Time: _______________</span>
    </div>
  `

  openPrintWindow(`Packing Slip ${order.order_number}`, body)
}

function shippingLabelHtml(order: PrintableOrder) {
  return `
    <div class="label-box">
      <div style="font-size:11px;color:#666;">SHIP TO</div>
      <h1>${escapeHtml(order.customer_name)}</h1>
      <div class="meta">${formatAddress(order.shipping_address)}</div>
      <div class="meta">${order.customer_phone ? escapeHtml(order.customer_phone) : ''}</div>
      <div style="margin-top:16px;font-size:13px;">
        <div><strong>Order:</strong> ${escapeHtml(order.order_number)}</div>
        <div><strong>Courier:</strong> ${escapeHtml(order.courier ?? 'Not assigned')}</div>
        <div><strong>AWB / Tracking:</strong> ${escapeHtml(order.tracking_number ?? 'Not assigned')}</div>
        <div><strong>Items:</strong> ${order.order_items.reduce((n, i) => n + i.quantity, 0)}</div>
        <div><strong>COD amount:</strong> ${order.payment_method === 'cod' && order.payment_status !== 'paid' ? formatCurrency(order.total) : 'Prepaid / Paid'}</div>
      </div>
    </div>
  `
}

export function printShippingLabel(order: PrintableOrder) {
  openPrintWindow(`Shipping label ${order.order_number}`, shippingLabelHtml(order))
}

export function printShippingLabels(orders: PrintableOrder[]) {
  if (orders.length === 0) return
  const body = orders.map(shippingLabelHtml).join('')
  openPrintWindow(`Shipping labels (${orders.length})`, body)
}
