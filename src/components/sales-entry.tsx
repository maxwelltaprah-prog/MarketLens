'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { enqueue, getItem, dropLocalSale, type ReceiptBlob, type SaleTxLocal } from '@/lib/offline-db'
import { flushOutbox, requestBackgroundSync, type SyncOutcome } from '@/lib/sync-client'
import { getLastFix } from '@/lib/geo-client'
import { updateSaleAction, deleteSaleAction } from '@/actions/capture'
import type { CompanyCatalog, DaySale } from '@/lib/sales-core'
import { compressImage } from './receipt-capture'
import { Icon } from './icons'
import { cx } from './ui'
import { toast } from './toast'

type Sync = 'saved' | 'saving' | 'dirty' | 'offline' | 'error'
const emit = (state: Sync) => { window.dispatchEvent(new CustomEvent('ml-sync', { detail: state })) }
const buzz = (ms = 8) => { try { navigator.vibrate?.(ms) } catch {} }
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

type Row = { key: string; id: string | null; clientId: string | null; skuId: string; brandId: string; quantity: number; unitPrice: string | null; capturedAt: string; receiptSrc: string | null; pending: boolean }
type ServerSale = Omit<DaySale, 'capturedAt'> & { capturedAt: string | null }

export function SalesEntry({ userId, date, catalog, initial, symbol, editable, requireReceipt }: { userId: string; date: string; catalog: CompanyCatalog; initial: ServerSale[]; symbol: string; editable: boolean; requireReceipt: boolean }) {
  const router = useRouter()
  const [server, setServer] = useState(initial)
  const [local, setLocal] = useState<SaleTxLocal[]>([])
  const [brandId, setBrandId] = useState(catalog.brands[0]?.id ?? '')
  const brand = catalog.brands.find((b) => b.id === brandId)
  const [skuId, setSkuId] = useState(brand?.skus[0]?.id ?? '')
  const [qty, setQty] = useState('')
  const [price, setPrice] = useState('')
  const [receipt, setReceipt] = useState<ReceiptBlob | null>(null)
  type Line = { skuId: string; brandId: string; quantity: number; unitPrice: string | null }
  const [basket, setBasket] = useState<Line[]>([])
  const [busy, setBusy] = useState(false)
  const [sync, setSyncState] = useState<Sync>('saved')
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<string | null>(null)
  const qtyRef = useRef<HTMLInputElement>(null), cam = useRef<HTMLInputElement>(null), gal = useRef<HTMLInputElement>(null)
  const setSync = useCallback((s: Sync) => { setSyncState(s); emit(s) }, [])

  useEffect(() => { setServer(initial) }, [initial])
  useEffect(() => { if (brand && !brand.skus.some((k) => k.id === skuId)) setSkuId(brand.skus[0]?.id ?? '') }, [brand, skuId])

  const reloadLocal = useCallback(async () => { const q = await getItem(userId, date); setLocal(q?.sales ?? []); return q?.sales ?? [] }, [userId, date])
  useEffect(() => {
    let alive = true
    reloadLocal().then((l) => { if (alive && l.length) setSync(navigator.onLine ? 'dirty' : 'offline') })
    if (!navigator.onLine) setSync('offline')
    const synced = () => { router.refresh(); setTimeout(() => { if (alive) void reloadLocal().then((l) => setSync(l.length ? 'dirty' : 'saved')) }, 1200) }
    window.addEventListener('ml-synced', synced)
    return () => { alive = false; window.removeEventListener('ml-synced', synced); emit('saved') }
  }, [reloadLocal, router, setSync])

  const flush = useCallback(async () => {
    const q = await getItem(userId, date)
    if (!q?.sales?.length) { setSync('saved'); return }
    if (!navigator.onLine) { setSync('offline'); void requestBackgroundSync(); return }
    setSync('saving')
    const r = await flushOutbox()
    if (!r.reached) { setSync('offline'); void requestBackgroundSync(); return }
    const mine = r.outcomes.find((o: SyncOutcome) => o.date === date)
    if (mine && !mine.ok) { setError(mine.error ?? 'Sync failed'); setSync('error'); if (mine.permanent) void reloadLocal(); return }
    setError(null)
  }, [userId, date, setSync, reloadLocal])

  const onPhoto = async (files: FileList | null) => {
    const f = files?.[0]; if (!f) return
    if (!f.type.startsWith('image/')) { toast('Only photos can be attached', { tone: 'warn' }); return }
    setBusy(true)
    try { setReceipt(await compressImage(f)); setError(null); buzz(10) } catch { toast('That image could not be read', { tone: 'warn' }) }
    setBusy(false)
    if (cam.current) cam.current.value = ''; if (gal.current) gal.current.value = ''
  }

  const name = (r: Row) => { const b = catalog.brands.find((x) => x.id === r.brandId); const k = b?.skus.find((x) => x.id === r.skuId); return { brand: b?.name ?? 'Brand', sku: k?.label ?? '', code: k?.code ?? '' } }

  /** Current fields → a basket line (merges with an identical brand/pack line). */
  const addLine = () => {
    const n = Math.floor(Number(qty))
    if (!brand || !skuId || !(n > 0)) { setError('Choose a brand and pack size, then enter the units sold.'); return false }
    setError(null)
    const p = price.trim() ? Number(price).toFixed(2) : null
    setBasket((b) => { const i = b.findIndex((l) => l.skuId === skuId && l.brandId === brandId); if (i >= 0) { const c = [...b]; c[i] = { ...c[i], quantity: c[i].quantity + n, unitPrice: p ?? c[i].unitPrice }; return c } return [...b, { skuId, brandId, quantity: n, unitPrice: p }] })
    setQty(''); buzz(6); qtyRef.current?.focus()
    return true
  }

  /** Everything in the basket (plus whatever is still typed in the fields) becomes sales sharing one receipt. */
  const submitAll = async (e: React.FormEvent) => {
    e.preventDefault()
    let lines = basket
    if (qty.trim()) { if (!addLine()) return; const n = Math.floor(Number(qty)); const p = price.trim() ? Number(price).toFixed(2) : null
      const i = lines.findIndex((l) => l.skuId === skuId && l.brandId === brandId)
      lines = i >= 0 ? lines.map((l, j) => (j === i ? { ...l, quantity: l.quantity + n, unitPrice: p ?? l.unitPrice } : l)) : [...lines, { skuId, brandId, quantity: n, unitPrice: p }] }
    if (!lines.length) { setError('Add at least one line: choose a brand and pack size and enter the units sold.'); return }
    if (requireReceipt && !receipt) { setError(`Take a photo of the receipt or invoice for ${lines.length === 1 ? 'this sale' : 'these sales'}.`); return }
    setError(null)
    const at = new Date().toISOString()
    const txs: SaleTxLocal[] = lines.map((l, i) => ({ clientId: newId(), ...l, capturedAt: at, receipt: i === 0 ? receipt : null, receiptRef: i === 0 ? undefined : receipt?.clientId }))
    const f = getLastFix()
    await enqueue(userId, date, {}, undefined, f ? [{ ...f, kind: 'save', capturedAt: at }] : [], txs)
    setLocal((l) => [...l, ...txs]); setSync(navigator.onLine ? 'dirty' : 'offline')
    const units = lines.reduce((n, l) => n + l.quantity, 0)
    toast(lines.length === 1 ? `${units} × ${name({ brandId: lines[0].brandId, skuId: lines[0].skuId } as Row).brand} recorded` : `${lines.length} sales (${units} units) recorded`, { body: navigator.onLine ? 'Uploading with the receipt…' : 'Saved on this phone. Uploads when you have signal.', ttl: 2500 })
    setBasket([]); setQty(''); setReceipt(null); buzz(12)
    void flush()
  }

  const rows = useMemo<Row[]>(() => {
    const s = server.map((r) => ({ key: r.id, id: r.id, clientId: r.clientId, skuId: r.skuId, brandId: r.brandId, quantity: r.quantity, unitPrice: r.unitPrice, capturedAt: r.capturedAt ?? '', receiptSrc: r.receiptId ? `/api/receipts/${r.receiptId}` : null, pending: false }))
    const blobs = new Map(local.filter((t) => t.receipt).map((t) => [t.receipt!.clientId, `data:${t.receipt!.mime};base64,${t.receipt!.data}`]))
    const l = local.filter((t) => !server.some((r) => r.clientId === t.clientId)).map((t) => ({ key: t.clientId, id: null, clientId: t.clientId, skuId: t.skuId, brandId: t.brandId, quantity: t.quantity, unitPrice: t.unitPrice, capturedAt: t.capturedAt, receiptSrc: t.receipt ? blobs.get(t.receipt.clientId)! : t.receiptRef ? blobs.get(t.receiptRef) ?? null : null, pending: true }))
    return [...s, ...l].sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : -1))
  }, [server, local])

  /** Lines sharing a receipt are shown together (a bulk sale); lines without a receipt stand alone. */
  const groups = useMemo(() => {
    const out: { key: string; receiptSrc: string | null; pending: boolean; at: string; rows: Row[] }[] = []
    for (const r of rows) {
      const k = r.receiptSrc ?? `single:${r.key}`
      let g = out.find((x) => x.key === k)
      if (!g) out.push((g = { key: k, receiptSrc: r.receiptSrc, pending: r.pending, at: r.capturedAt, rows: [] }))
      g.rows.push(r); g.pending = g.pending || r.pending
    }
    return out
  }, [rows])

  useEffect(() => {
    const byBrand: Record<string, number> = {}
    for (const r of rows) byBrand[r.brandId] = (byBrand[r.brandId] ?? 0) + r.quantity
    window.dispatchEvent(new CustomEvent('ml-sales-today', { detail: byBrand }))
  }, [rows])

  const units = rows.reduce((n, r) => n + r.quantity, 0)
  const value = rows.reduce((n, r) => n + (r.unitPrice ? r.quantity * Number(r.unitPrice) : 0), 0)
  const priced = rows.length > 0 && rows.every((r) => r.unitPrice)

  const changeQty = async (r: Row, q: number) => {
    if (!(q > 0)) return
    if (r.pending) { toast('Wait for this sale to upload before changing it', { tone: 'info' }); return }
    const res = await updateSaleAction({ id: r.id!, quantity: q })
    if (res.ok) { setServer((s) => s.map((x) => (x.id === r.id ? { ...x, quantity: q } : x))); buzz(5) } else toast('Could not update', { body: res.error, tone: 'error' })
  }
  const remove = async (r: Row) => {
    const { brand: b, sku } = name(r)
    if (!confirm(`Remove ${r.quantity} × ${b} ${sku}?`)) return
    if (r.pending) { await dropLocalSale(userId, date, r.clientId!); setLocal((l) => l.filter((t) => t.clientId !== r.clientId)); toast('Sale removed'); return }
    const res = await deleteSaleAction({ id: r.id! })
    if (res.ok) { setServer((s) => s.filter((x) => x.id !== r.id)); toast('Sale removed') } else toast('Could not remove', { body: res.error, tone: 'error' })
  }

  if (!catalog.brands.length) return <div className="card p-8 text-center"><h2 className="text-xl font-medium">No company brands set up yet</h2><p className="text-muted text-sm mt-2">Ask your administrator to mark your brands as “Company” under SKUs &amp; Brands.</p></div>

  return (
    <div>
      <div className="relative overflow-hidden rounded-2xl bg-forest text-white p-5 grid grid-cols-2 sm:grid-cols-3 gap-3 shadow-pop mb-6" role="status" aria-live="polite">
        <div className="absolute -right-10 -top-10 size-40 rounded-full bg-brand/30 blur-2xl" aria-hidden />
        <div className="relative"><div className="text-[0.65rem] tracking-[0.14em] uppercase text-white/60">Units today</div><div className="text-3xl font-semibold tabular-nums mt-1">{units}</div></div>
        <div className="relative"><div className="text-[0.65rem] tracking-[0.14em] uppercase text-white/60">Sales</div><div className="text-3xl font-semibold tabular-nums mt-1">{rows.length}</div></div>
        <div className="relative col-span-2 sm:col-span-1 border-t border-white/10 pt-3 sm:border-0 sm:pt-0"><div className="text-[0.65rem] tracking-[0.14em] uppercase text-white/60">Value</div><div className="text-2xl sm:text-xl font-semibold tabular-nums mt-1 sm:mt-2">{priced ? `${symbol} ${value.toLocaleString('en-GH', { minimumFractionDigits: 2 })}` : value ? `${symbol} ${value.toLocaleString('en-GH', { minimumFractionDigits: 2 })}+` : '—'}</div></div>
      </div>

      {editable && (
        <form onSubmit={submitAll} className="card p-4 sm:p-5 mb-6 space-y-4">
          <div className="flex items-center justify-between"><h2 className="font-semibold">Record sales</h2><span className="text-xs text-muted">Company brands only</span></div>
          <p className="text-xs text-muted -mt-2">Add one line per brand and pack size. Several lines can share one receipt or invoice.</p>
          <div>
            <span className="block text-sm font-semibold mb-2">Brand</span>
            <div className="flex flex-wrap gap-2">
              {catalog.brands.map((b) => <button type="button" key={b.id} aria-pressed={brandId === b.id} onClick={() => { setBrandId(b.id); buzz(5) }} className={cx('rounded-full border px-3.5 py-2 text-sm font-semibold transition-colors', brandId === b.id ? 'bg-brand text-white border-brand' : 'bg-white border-line text-ink hover:border-brand-soft')}>{b.name}</button>)}
            </div>
          </div>
          <div>
            <span className="block text-sm font-semibold mb-2">Pack size</span>
            <div className="flex flex-wrap gap-2">
              {brand?.skus.map((k) => <button type="button" key={k.id} aria-pressed={skuId === k.id} onClick={() => { setSkuId(k.id); buzz(5); qtyRef.current?.focus() }} className={cx('rounded-xl border px-3 py-2 text-sm font-semibold transition-colors min-w-16', skuId === k.id ? 'bg-ink text-white border-ink' : 'bg-white border-line text-ink hover:border-brand-soft')}>{k.label}</button>)}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className="block text-sm font-semibold mb-1.5">Units sold</span><input ref={qtyRef} className="input text-lg tabular-nums" inputMode="numeric" pattern="[0-9]*" placeholder="0" value={qty} onChange={(e) => setQty(e.target.value.replace(/\D/g, '').slice(0, 7))} enterKeyHint="done" /></label>
            <label className="block"><span className="block text-sm font-semibold mb-1.5">Unit price <span className="text-muted font-normal">(optional)</span></span>
              <div className="flex rounded-xl border border-line overflow-hidden focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand/20"><span className="grid place-items-center px-2.5 text-xs font-semibold text-muted bg-surface-2 border-r border-line">{symbol}</span><input className="w-full min-w-0 px-3 py-2.5 text-lg tabular-nums outline-none" inputMode="decimal" placeholder="0.00" value={price} onChange={(e) => { let v = e.target.value.replace(/[^\d.]/g, ''); const [a, ...r] = v.split('.'); v = r.length ? `${a.slice(0, 9)}.${r.join('').slice(0, 2)}` : a.slice(0, 9); setPrice(v) }} /></div></label>
          </div>
          <button type="button" className="btn btn-outline w-full" onClick={addLine}><Icon name="plus" size={15} /> Add line{qty.trim() ? ` (${qty} × ${brand?.name ?? ''} ${brand?.skus.find((k) => k.id === skuId)?.label ?? ''})` : ''}</button>

          {basket.length > 0 && (
            <ul className="rounded-xl border border-line divide-y divide-line bg-canvas" aria-label="Lines in this sale">
              {basket.map((l, i) => { const { brand: b, sku, code } = name(l as Row); return (
                <li key={`${l.skuId}:${l.brandId}`} className="flex items-center gap-3 px-3 py-2">
                  <span className="grid place-items-center size-8 rounded-lg bg-mint text-brand-ink text-[0.6rem] font-bold shrink-0">{code}</span>
                  <span className="min-w-0 flex-1 text-sm"><span className="font-semibold">{b}</span> <span className="text-muted">· {sku}</span>{l.unitPrice && <span className="block text-xs text-muted">{symbol} {l.unitPrice} each</span>}</span>
                  <span className="text-lg font-semibold tabular-nums">{l.quantity}</span>
                  <button type="button" className="icon-btn !size-8 text-danger" aria-label={`Remove ${b} ${sku} line`} onClick={() => setBasket((bk) => bk.filter((_, j) => j !== i))}><Icon name="x" size={13} /></button>
                </li>) })}
              <li className="flex items-center justify-between px-3 py-2 text-xs text-muted"><span>{basket.length} line{basket.length === 1 ? '' : 's'}</span><span className="font-semibold text-ink">{basket.reduce((n, l) => n + l.quantity, 0)} units</span></li>
            </ul>
          )}

          <div className={cx('rounded-xl border p-3', receipt ? 'border-success bg-success-soft/40' : requireReceipt ? 'border-brand-soft bg-mint/40' : 'border-line')}>
            <input ref={cam} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => onPhoto(e.target.files)} />
            <input ref={gal} type="file" accept="image/*" className="hidden" onChange={(e) => onPhoto(e.target.files)} />
            <div className="flex items-center gap-3">
              {receipt
                // eslint-disable-next-line @next/next/no-img-element
                ? <button type="button" onClick={() => setView(`data:${receipt.mime};base64,${receipt.data}`)} className="size-16 rounded-lg overflow-hidden border border-line shrink-0"><img src={`data:${receipt.mime};base64,${receipt.data}`} alt="Receipt preview" className="w-full h-full object-cover" /></button>
                : <span className="grid place-items-center size-16 rounded-lg bg-white border border-dashed border-line text-muted shrink-0"><Icon name="receipt" size={22} /></span>}
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold">{receipt ? 'Receipt attached' : `Receipt / invoice${requireReceipt ? ' (required)' : ''}`}</div>
                <div className="text-xs text-muted">{receipt ? `${Math.round(receipt.bytes / 1024)} KB · tap to view` : basket.length > 1 ? `One photo covers all ${basket.length} lines.` : 'Photograph the receipt for this sale.'}</div>
              </div>
              <div className="flex flex-col gap-1.5">
                <button type="button" className="btn btn-dark btn-sm" disabled={busy} onClick={() => cam.current?.click()}><Icon name="camera" size={14} /> {busy ? '…' : receipt ? 'Retake' : 'Photo'}</button>
                <button type="button" className="btn btn-outline btn-sm" disabled={busy} onClick={() => gal.current?.click()}><Icon name="upload" size={14} /> Gallery</button>
              </div>
            </div>
          </div>

          {error && <div role="alert" className="text-sm text-danger bg-danger-soft rounded-xl p-3">{error}</div>}
          <button className="btn btn-primary w-full" type="submit" disabled={busy}><Icon name="check" size={16} /> {basket.length + (qty.trim() ? 1 : 0) > 1 ? `Save ${basket.length + (qty.trim() ? 1 : 0)} sales` : 'Save sale'}{receipt ? ' with receipt' : ''}</button>
        </form>
      )}

      <div className="flex items-end justify-between mb-3"><h2 className="text-2xl font-medium">Today’s sales</h2><span className="text-xs text-muted"><SyncText state={sync} editable={editable} /></span></div>
      {rows.length === 0 && <div className="card py-12 text-center text-sm text-muted">Nothing recorded yet. Record your first sale above.</div>}
      <div className="space-y-3">
        {groups.map((g) => (
          <section key={g.key} className="card overflow-hidden">
            <div className="flex items-center gap-3 px-3 sm:px-4 py-2.5 bg-[#fbfaf7] border-b border-line">
              {g.receiptSrc
                // eslint-disable-next-line @next/next/no-img-element
                ? <button type="button" onClick={() => setView(g.receiptSrc)} className="relative size-12 rounded-lg overflow-hidden border border-line shrink-0" aria-label="View receipt"><img src={g.receiptSrc} alt="" className="w-full h-full object-cover" loading="lazy" />{g.pending && <span className="absolute inset-x-0 bottom-0 bg-amber text-white text-[0.55rem] text-center font-semibold">uploading</span>}</button>
                : <span className="grid place-items-center size-12 rounded-lg bg-surface-2 text-muted shrink-0"><Icon name="receipt" size={18} /></span>}
              <div className="min-w-0 flex-1 text-xs text-muted">
                <div className="text-sm font-semibold text-ink">{g.rows.length === 1 ? 'Sale' : `${g.rows.length} sales on one receipt`}{g.at ? ` · ${new Date(g.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}</div>
                {g.receiptSrc ? 'Tap the photo to view the receipt' : 'No receipt attached'}
              </div>
              <div className="text-right"><div className="text-lg font-semibold tabular-nums">{g.rows.reduce((n, r) => n + r.quantity, 0)}</div><div className="text-[0.6rem] uppercase tracking-wider text-muted">units</div></div>
            </div>
            <ul className="divide-y divide-line">
              {g.rows.map((r) => { const { brand: b, sku, code } = name(r); return (
                <li key={r.key} className="flex items-center gap-3 px-3 sm:px-4 py-2.5">
                  <span className="grid place-items-center size-9 rounded-lg bg-mint text-brand-ink text-[0.6rem] font-bold shrink-0">{code}</span>
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold leading-tight text-sm">{b} <span className="text-muted font-normal whitespace-nowrap">· {sku}</span></div>
                    {r.unitPrice && <div className="text-xs text-muted">{symbol} {r.unitPrice} each · {symbol} {(r.quantity * Number(r.unitPrice)).toFixed(2)}</div>}
                  </div>
                  {editable ? (
                    <div className="flex items-center gap-0.5">
                      <button type="button" className="icon-btn !size-8" aria-label="Remove one" onClick={() => changeQty(r, r.quantity - 1)}><Icon name="chevronD" size={13} /></button>
                      <span className="w-10 text-center text-lg font-semibold tabular-nums">{r.quantity}</span>
                      <button type="button" className="icon-btn !size-8" aria-label="Add one" onClick={() => changeQty(r, r.quantity + 1)}><Icon name="chevronU" size={13} /></button>
                      <button type="button" className="icon-btn !size-8 text-danger ml-1" aria-label={`Delete ${b} ${sku}`} onClick={() => remove(r)}><Icon name="x" size={13} /></button>
                    </div>
                  ) : <span className="text-lg font-semibold tabular-nums">{r.quantity}</span>}
                </li>) })}
            </ul>
          </section>
        ))}
      </div>

      {view && (
        <div className="fixed inset-0 z-[80] bg-black/90 grid place-items-center p-4" role="dialog" aria-modal="true" aria-label="Receipt" onClick={() => setView(null)}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={view} alt="Receipt" className="max-h-full max-w-full rounded-lg shadow-pop" />
          <button className="absolute top-4 right-4 icon-btn" aria-label="Close" onClick={() => setView(null)}><Icon name="x" /></button>
        </div>
      )}
    </div>
  )
}

function SyncText({ state, editable }: { state: Sync; editable: boolean }) {
  if (!editable) return <>Read-only</>
  if (state === 'offline') return <>Offline. Saved on this phone, uploads automatically.</>
  if (state === 'saving') return <>Uploading…</>
  if (state === 'error') return <>Couldn’t sync. We’ll keep retrying.</>
  if (state === 'dirty') return <>Saved on this phone. Uploading…</>
  return <>All sales uploaded.</>
}
