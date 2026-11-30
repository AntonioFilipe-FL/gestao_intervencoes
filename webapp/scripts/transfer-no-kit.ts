/**
 * Passa transferências já feitas para "Só o equipamento" (no_kit): os acessórios do kit deixam de sair da origem
 * e de entrar no destino. Para quando os acessórios não acompanharam o equipamento.
 *
 *   npx tsx scripts/transfer-no-kit.ts A2 RL 2026-11-26            → mostra o que muda (não altera nada)
 *   npx tsx scripts/transfer-no-kit.ts A2 RL 2026-11-26 --confirm  → aplica
 * (armazém pelo código do início do nome — "A2" = "A2 - Stock FL Aluguer" — ou pelo nome completo; data AAAA-MM-DD)
 */
import dotenv from 'dotenv'
import postgres from 'postgres'
dotenv.config({ path: '.env.local' })
const [FROM, TO, DATE] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const CONFIRM = process.argv.includes('--confirm')
const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {}, connection: { search_path: 'gestao_interv' } })

async function wh(code: string) {
  const rows = await sql<{ id: string; name: string }[]>`
    select id, name from warehouses where lower(btrim(name)) = lower(${code}) or name ilike ${code + ' %'} order by name`
  if (rows.length !== 1) throw new Error(`Armazém "${code}": ${rows.length ? 'ambíguo (' + rows.map((r) => r.name).join(', ') + ')' : 'não encontrado'}`)
  return rows[0]
}

async function main() {
  if (!FROM || !TO || !/^\d{4}-\d{2}-\d{2}$/.test(DATE ?? '')) throw new Error('Uso: npx tsx scripts/transfer-no-kit.ts <origem> <destino> <AAAA-MM-DD> [--confirm]')
  const [f, t] = [await wh(FROM), await wh(TO)]
  const rows = await sql<{ id: string; imei: string; equipment: string | null; created_by: string | null; notes: string | null }[]>`
    select m.id, m.imei, e.name as equipment, m.created_by, m.notes
    from stock_movements m
    left join equipment_list e on e.id = coalesce(m.equipment_id, (select m2.equipment_id from stock_movements m2
                                   where m2.imei = m.imei and m2.equipment_id is not null and m2.moved_at <= m.moved_at
                                   order by m2.moved_at desc, m2.seq desc limit 1))
    where m.kind = 'transferencia' and m.superseded_at is null and not m.no_kit
      and m.from_warehouse_id = ${f.id} and m.to_warehouse_id = ${t.id} and m.moved_at = ${DATE}::date
    order by e.name, m.imei`
  console.log(`Transferências ${f.name} → ${t.name} em ${DATE.split('-').reverse().join('/')} com "Equipamento e acessórios": ${rows.length}`)
  for (const r of rows) console.log(`  ${r.imei}  ${r.equipment ?? '(sem equipamento)'}  · ${r.created_by ?? ''}${r.notes ? ' · ' + r.notes : ''}`)
  if (!rows.length) return
  const kit = await sql<{ name: string; q: number }[]>`
    select si.name, sum(k.quantity)::int as q
    from stock_movements m
    join lateral (select coalesce(m.equipment_id, (select m2.equipment_id from stock_movements m2
                    where m2.imei = m.imei and m2.equipment_id is not null and m2.moved_at <= m.moved_at
                    order by m2.moved_at desc, m2.seq desc limit 1)) as eq) x on true
    join equipment_kit_items k on k.equipment_id = x.eq
    join accessory_stock_map am on am.accessory_id = k.accessory_id
    join accessory_stock_items si on si.id = am.item_id
    where m.id = any(${rows.map((r) => r.id)})
    group by si.name order by si.name`
  console.log(`\nAcessórios do kit que deixam de sair de ${f.name} e de entrar em ${t.name}:`)
  for (const k of kit) console.log(`  ${String(k.q).padStart(4)}× ${k.name}`)
  if (!CONFIRM) { console.log('\nNada foi alterado. Para aplicar: --confirm'); return }
  await sql`update stock_movements set no_kit = true, notes = concat_ws(' · ', nullif(notes, ''), 'só equipamento (acertado à mão)') where id = any(${rows.map((r) => r.id)})`
  console.log(`\nAplicado: ${rows.length} transferência(s) passaram a "Só o equipamento".`)
}
main().then(() => sql.end(), async (e) => { console.error('FALHOU:', e.message); await sql.end(); process.exit(1) })
