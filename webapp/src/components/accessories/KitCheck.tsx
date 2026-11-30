'use client'

import { useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { applyKitCounts, type KitCheckRow } from '@/actions/accessory-stock'

const key = (r: KitCheckRow) => `${r.item_id}|${r.warehouse_id}`
const fmt = (d: string | null) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '—')

/**
 * Lista por armazém (A1/A2). Diferença negativa (a app tem MENOS do que os kits pedem) vem marcada para acertar;
 * a mais pode ser acessório solto, por isso não vem marcada. "Acertar" regista uma contagem com o valor da coluna "Acertar para".
 */
export function KitCheck({ rows, warehouses, canWrite }: { rows: KitCheckRow[]; warehouses: { id: string; name: string }[]; canWrite: boolean }) {
  const router = useRouter()
  const [busy, start] = useTransition()
  const [onlyDiff, setOnlyDiff] = useState(true)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [sel, setSel] = useState<Set<string>>(() => new Set(rows.filter((r) => r.current < r.expected).map(key)))
  const [val, setVal] = useState<Record<string, string>>(() => Object.fromEntries(rows.map((r) => [key(r), String(r.expected)])))
  // de onde vem / para onde vai a diferença ('' = contagem: só acerta este armazém)
  const [src, setSrc] = useState<Record<string, string>>({})

  const shown = rows.filter((r) => !onlyDiff || r.current !== r.expected)
  const groups = useMemo(() => {
    const m = new Map<string, KitCheckRow[]>()
    for (const r of shown) m.set(r.warehouse, [...(m.get(r.warehouse) ?? []), r])
    return [...m.entries()]
  }, [shown])
  const picked = rows.filter((r) => sel.has(key(r)))

  const toggle = (k: string) => setSel((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n })
  const apply = () => {
    const lines = picked.map((r) => ({ itemId: r.item_id, warehouseId: r.warehouse_id, quantity: Number(val[key(r)]), fromWarehouseId: src[key(r)] || undefined }))
    const whName = (id: string) => warehouses.find((w) => w.id === id)?.name ?? '?'
    const desc = (r: KitCheckRow) => {
      const q = Number(val[key(r)]); const d = q - r.current; const from = src[key(r)]
      if (!from) return `${r.warehouse} · ${r.item}: ${r.current} → ${q} (contagem)`
      // como fica o outro armazém (se for A1/A2, sabe-se o stock e os kits)
      const o = rows.find((x) => x.item_id === r.item_id && x.warehouse_id === from)
      const after = o ? ` (${whName(from)} fica com ${o.current - d}${o.current - d < o.expected ? ` — ATENÇÃO: os kits de lá pedem ${o.expected}` : ''})` : ''
      return `${r.warehouse} · ${r.item}: ${r.current} → ${q} — ${d >= 0 ? `${d} vêm de ${whName(from)}` : `${-d} vão para ${whName(from)}`}${after}`
    }
    if (!confirm(`Acertar ${lines.length} acessório(s)?\n\n${picked.slice(0, 12).map(desc).join('\n')}${picked.length > 12 ? '\n…' : ''}`)) return
    start(async () => {
      const r = await applyKitCounts(lines)
      setMsg(r.ok ? { ok: true, text: `${r.n} acessório(s) acertado(s)${r.transfers ? ` (${r.transfers} por transferência)` : ''}.` } : { ok: false, text: r.error })
      if (r.ok) { setSel(new Set()); router.refresh() }
    })
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center gap-3">
        <CardTitle className="flex-1">Acessórios de kit</CardTitle>
        <label className="flex items-center gap-2 fc-small">
          <input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} /> Só com diferença
        </label>
        {canWrite && (
          <select value="" onChange={(e) => { const v = e.target.value; if (v === '') return; setSrc((s) => ({ ...s, ...Object.fromEntries(picked.map((r) => [key(r), v === '-' || v === r.warehouse_id ? '' : v])) })) }}
            className="h-[26px] rounded-[2px] border border-fc-dark-40 bg-fc-grey-80 px-2 text-[13px]" title="Escolher a Diferença de todas as linhas marcadas">
            <option value="">Diferença dos marcados…</option>
            <option value="-">Contagem (só o próprio armazém)</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>De / para {w.name}</option>)}
          </select>
        )}
        {canWrite && <Button disabled={busy || !picked.length} onClick={apply}>{busy ? 'A acertar…' : `Acertar ${picked.length || ''}`}</Button>}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="fc-small text-fc-dark-60">
          <b>A menos</b> (vermelho): a app tem menos acessórios do que os kits dos equipamentos em stock pedem — vêm marcados para acertar.
          <b> A mais</b>: podem ser acessórios soltos (substituições, vendas à parte) — só acerte se tiver a certeza.
          Em <b>Diferença</b> escolha de onde vêm os que faltam (ou para onde vão os que sobram): é registada uma <b>transferência</b> e o outro armazém também fica certo.
          Sem armazém, é uma <b>contagem</b>: só este armazém muda.
        </p>
        {msg && <p className={msg.ok ? 'bg-fc-success/20 px-3 py-2 text-[#4b850d]' : 'bg-fc-danger/20 px-3 py-2 text-[#b31d25]'}>{msg.text}</p>}
        {!shown.length && <p className="py-4 text-center text-fc-dark-60">{onlyDiff ? 'Tudo bate certo com os kits dos equipamentos em stock.' : 'Sem acessórios de kit no A1/A2.'}</p>}
        {groups.map(([wh, list]) => (
          <div key={wh} className="space-y-1">
            <h3 className="pt-2">{wh}</h3>
            <Table>
              <TableHeader>
                <TableRow>
                  {canWrite && <TableHead className="w-8" />}
                  <TableHead>Acessório</TableHead>
                  <TableHead className="text-right">Pelos kits</TableHead>
                  <TableHead className="text-right">Na app</TableHead>
                  <TableHead className="text-right">Diferença</TableHead>
                  <TableHead>Última contagem</TableHead>
                  {canWrite && <TableHead className="w-28">Acertar para</TableHead>}
                  {canWrite && <TableHead className="w-52">Diferença</TableHead>}
                  <TableHead>Equipamentos em stock</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((r) => {
                  const d = r.current - r.expected
                  const k = key(r)
                  return (
                    <TableRow key={k}>
                      {canWrite && <TableCell><input type="checkbox" checked={sel.has(k)} onChange={() => toggle(k)} /></TableCell>}
                      <TableCell>{r.item}</TableCell>
                      <TableCell className="text-right tabular-nums">{r.expected}</TableCell>
                      <TableCell className={`text-right tabular-nums ${r.current < 0 ? 'font-bold text-[#b31d25]' : ''}`}>{r.current}</TableCell>
                      <TableCell className={`text-right tabular-nums font-bold ${d < 0 ? 'text-[#b31d25]' : d > 0 ? 'text-[#8a5a00]' : 'text-fc-dark-40'}`}>{d > 0 ? `+${d}` : d}</TableCell>
                      <TableCell className="fc-small">{fmt(r.counted_at)}</TableCell>
                      {canWrite && (
                        <TableCell>
                          <input type="number" min={0} value={val[k] ?? ''} onChange={(e) => { setVal((v) => ({ ...v, [k]: e.target.value })); setSel((s) => new Set(s).add(k)) }}
                            className="h-[26px] w-24 rounded-[2px] border border-fc-dark-40 bg-fc-grey-80 px-2 text-right text-[13px]" />
                        </TableCell>
                      )}
                      {canWrite && (
                        <TableCell>
                          <select value={src[k] ?? ''} onChange={(e) => { setSrc((v) => ({ ...v, [k]: e.target.value })); setSel((s) => new Set(s).add(k)) }}
                            className="h-[26px] w-48 rounded-[2px] border border-fc-dark-40 bg-fc-grey-80 px-2 text-[13px]">
                            <option value="">Contagem (só este armazém)</option>
                            {warehouses.filter((w) => w.id !== r.warehouse_id).map((w) => (
                              <option key={w.id} value={w.id}>{(Number(val[k]) - r.current) >= 0 ? 'Vem de' : 'Vai para'} {w.name}</option>
                            ))}
                          </select>
                        </TableCell>
                      )}
                      <TableCell className="fc-small text-fc-dark-60">{r.detail}</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
