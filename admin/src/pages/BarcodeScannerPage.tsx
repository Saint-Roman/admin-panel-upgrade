import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import { Camera, CameraOff, Search, PackagePlus, Pencil, Printer, ArrowUpDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'
import { BarcodeSvg } from '@/components/shared/BarcodeSvg'
import { printBarcodeLabels } from '@/lib/barcodePrint'

interface Variant {
  id: string
  sku: string | null
  barcode: string | null
  size: string | null
  cup_size: string | null
  color: string | null
  price: number
  stock_quantity: number
  reserved_quantity?: number
}

interface ScannedProduct {
  id: string
  name: string
  slug: string
  image_url: string | null
  sku: string | null
  barcode: string | null
  brand: string | null
  hsn_code: string | null
  gst_percent: number | null
  cost_price: number | null
  base_price: number
  status: 'draft' | 'active' | 'archived'
  category: { id: string; name: string } | null
  product_variants: Variant[]
}

function variantDisplay(v: Variant) {
  const sizePart = v.cup_size ? `${v.size ?? ''}${v.cup_size}` : v.size
  return [sizePart, v.color].filter(Boolean).join(' / ') || v.sku || 'Default'
}

export function BarcodeScannerPage() {
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const [product, setProduct] = useState<ScannedProduct | null>(null)
  const [matchedVariant, setMatchedVariant] = useState<Variant | null>(null)
  const [selectedVariantId, setSelectedVariantId] = useState<string>('')
  const [customDelta, setCustomDelta] = useState('')
  const [adjusting, setAdjusting] = useState(false)
  const [notFound, setNotFound] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [cameraOn, setCameraOn] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const scannerRef = useRef<import('html5-qrcode').Html5Qrcode | null>(null)

  useEffect(() => {
    if (!cameraOn) inputRef.current?.focus()
  }, [cameraOn, product, notFound])

  async function lookup(rawCode: string) {
    const trimmed = rawCode.trim()
    if (!trimmed) return
    setLoading(true)
    setNotFound(null)
    try {
      const res = await apiFetch(`/products/barcode/${encodeURIComponent(trimmed)}`)
      const loadedProduct: ScannedProduct = res.product
      const matched: Variant | null = res.matched_variant ?? null
      setProduct(loadedProduct)
      setMatchedVariant(matched)
      setSelectedVariantId(matched?.id || loadedProduct.product_variants?.[0]?.id || '')
    } catch {
      setProduct(null)
      setMatchedVariant(null)
      setSelectedVariantId('')
      setNotFound(trimmed)
      toast.error('No product or variant matches that barcode')
    } finally {
      setLoading(false)
      setCode('')
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault()
      lookup(code)
    }
  }

  async function toggleCamera() {
    if (cameraOn) {
      await scannerRef.current?.stop().catch(() => {})
      scannerRef.current = null
      setCameraOn(false)
      return
    }

    setCameraOn(true)
    const { Html5Qrcode } = await import('html5-qrcode')
    const instance = new Html5Qrcode('barcode-camera-region')
    scannerRef.current = instance
    try {
      await instance.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 280, height: 120 } },
        (decodedText) => {
          lookup(decodedText)
        },
        undefined
      )
    } catch {
      toast.error('Could not access the camera — check browser permissions')
      setCameraOn(false)
      scannerRef.current = null
    }
  }

  useEffect(() => {
    return () => {
      scannerRef.current?.stop().catch(() => {})
    }
  }, [])

  const activeVariant =
    product?.product_variants.find((v) => v.id === selectedVariantId) ?? matchedVariant ?? null

  async function quickAdjust(delta: number) {
    if (!product || !activeVariant) {
      toast.error('Select a variant first')
      return
    }
    if (!delta) return
    setAdjusting(true)
    try {
      const res = await apiFetch('/inventory/adjust', {
        method: 'POST',
        body: JSON.stringify({
          variant_id: activeVariant.id,
          change_quantity: delta,
          reason: 'manual_adjustment',
          note: 'Quick scan adjustment',
        }),
      })
      toast.success(`Stock updated (${delta > 0 ? `+${delta}` : delta}) → ${res.stock_quantity} on hand`)
      setProduct((prev) =>
        prev
          ? {
              ...prev,
              product_variants: prev.product_variants.map((v) =>
                v.id === activeVariant.id ? { ...v, stock_quantity: res.stock_quantity } : v
              ),
            }
          : prev
      )
      setCustomDelta('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Stock adjustment failed')
    } finally {
      setAdjusting(false)
    }
  }

  const totalStock = product
    ? product.product_variants.reduce((sum, v) => sum + (v.stock_quantity || 0), 0)
    : 0

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Barcode Scanner</h1>
        <p className="text-sm text-muted-foreground">
          Scan a product or variant barcode with a USB/Bluetooth scanner or camera for instant lookup and warehouse actions.
        </p>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4 pt-6">
          <div className="flex flex-wrap gap-2">
            <div className="relative min-w-56 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={inputRef}
                autoFocus
                placeholder="Scan or type a product/variant barcode, then press Enter"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={handleKeyDown}
                className="pl-8"
              />
            </div>
            <Button variant="outline" onClick={() => lookup(code)} disabled={loading || !code}>
              Look up
            </Button>
            <Button variant="outline" onClick={toggleCamera}>
              {cameraOn ? <CameraOff className="mr-1 h-4 w-4" /> : <Camera className="mr-1 h-4 w-4" />}
              {cameraOn ? 'Stop camera' : 'Scan with camera'}
            </Button>
          </div>
          {cameraOn && <div id="barcode-camera-region" className="mx-auto w-full max-w-sm" />}
        </CardContent>
      </Card>

      {notFound && <p className="text-sm text-destructive">No product or variant found for barcode "{notFound}".</p>}

      {product && (
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CardTitle>{product.name}</CardTitle>
                {matchedVariant && (
                  <Badge variant="outline" className="border-primary/40 text-primary">
                    Variant Match: {variantDisplay(matchedVariant)}
                  </Badge>
                )}
              </div>
              <Badge variant={product.status === 'active' ? 'default' : 'secondary'}>{product.status}</Badge>
            </div>
          </CardHeader>

          <CardContent className="flex flex-col gap-4 sm:flex-row">
            <div className="h-32 w-32 shrink-0 overflow-hidden rounded-md bg-muted">
              {product.image_url && <img src={product.image_url} alt="" className="h-full w-full object-cover" />}
            </div>
            <div className="grid flex-1 grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
              <div>
                <div className="text-muted-foreground">Product SKU</div>
                <div className="font-mono text-xs">{product.sku ?? '—'}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Category</div>
                <div>{product.category?.name ?? '—'}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Brand</div>
                <div>{product.brand ?? '—'}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Base Price</div>
                <div>₹{product.base_price}</div>
              </div>
              <div>
                <div className="text-muted-foreground">Total Stock (all variants)</div>
                <div className="font-medium">{totalStock}</div>
              </div>
              <div>
                <div className="text-muted-foreground">HSN / GST</div>
                <div>
                  {product.hsn_code ?? '—'} {product.gst_percent ? `· ${product.gst_percent}%` : ''}
                </div>
              </div>
              <div className="col-span-2 sm:col-span-3">
                <div className="mb-1 text-muted-foreground">
                  {activeVariant?.barcode ? `Variant Barcode (${variantDisplay(activeVariant)})` : 'Product Barcode'}
                </div>
                <BarcodeSvg value={activeVariant?.barcode || product.barcode || ''} height={40} fontSize={11} />
              </div>
            </div>
          </CardContent>

          {/* Actionable Warehouse Strip */}
          <CardContent className="flex flex-col gap-4 border-t pt-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex min-w-56 flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Target Variant</span>
                <Select value={selectedVariantId} onValueChange={(v) => setSelectedVariantId(v ?? '')}>
                  <SelectTrigger>
                    <SelectValue placeholder="Choose variant">
                      {(val: string) => {
                        const found = product.product_variants.find((x) => x.id === val)
                        return found
                          ? `${variantDisplay(found)} (${found.stock_quantity} on hand)`
                          : 'Choose variant'
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {product.product_variants.map((v) => (
                      <SelectItem key={v.id} value={v.id}>
                        {variantDisplay(v)} · SKU {v.sku || '—'} · {v.stock_quantity} on hand
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {activeVariant && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                    <ArrowUpDown className="h-3.5 w-3.5" />
                    Quick Adjust:
                  </span>
                  <Button variant="outline" size="sm" disabled={adjusting} onClick={() => quickAdjust(-1)}>
                    -1
                  </Button>
                  <Button variant="outline" size="sm" disabled={adjusting} onClick={() => quickAdjust(1)}>
                    +1
                  </Button>
                  <Button variant="outline" size="sm" disabled={adjusting} onClick={() => quickAdjust(5)}>
                    +5
                  </Button>
                  <Input
                    type="number"
                    placeholder="±qty"
                    value={customDelta}
                    onChange={(e) => setCustomDelta(e.target.value)}
                    className="h-8 w-20"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={adjusting || !customDelta || Number(customDelta) === 0}
                    onClick={() => quickAdjust(Number(customDelta))}
                  >
                    Apply
                  </Button>
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  printBarcodeLabels([
                    activeVariant?.barcode
                      ? {
                          id: activeVariant.id,
                          name: `${product.name} (${variantDisplay(activeVariant)})`,
                          sku: activeVariant.sku || product.sku,
                          barcode: activeVariant.barcode,
                          base_price: activeVariant.price || product.base_price,
                        }
                      : {
                          id: product.id,
                          name: product.name,
                          sku: product.sku,
                          barcode: product.barcode,
                          base_price: product.base_price,
                        },
                  ])
                }
              >
                <Printer className="mr-1.5 h-3.5 w-3.5" />
                Print label
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  navigate(
                    activeVariant
                      ? `/warehouse?tab=grn&variant_id=${encodeURIComponent(activeVariant.id)}`
                      : '/warehouse?tab=grn'
                  )
                }
              >
                <PackagePlus className="mr-1.5 h-3.5 w-3.5" />
                Receive on GRN
              </Button>
              <Button variant="outline" size="sm" onClick={() => navigate(`/products?edit=${encodeURIComponent(product.id)}`)}>
                <Pencil className="mr-1.5 h-3.5 w-3.5" />
                Edit Product
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
