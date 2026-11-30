/**
 * Desfaz os acertos feitos em "Conferir kits (A1/A2)" — apaga os movimentos de acessórios com a nota
 * "Conferência de kits (A1/A2)" (contagens e transferências), de um dia (por omissão, hoje).
 *
 *   npx tsx scripts/undo-kit-check.ts                     → mostra o que seria desfeito hoje (não altera nada)
 *   npx tsx scripts/undo-kit-check.ts 2026-11-30          → idem, para esse dia
 *   npx tsx scripts/undo-kit-check.ts 2026-11-30 --confirm → desfaz
 */
import dotenv from 'dotenv'
import postgres from 'postgres'
dotenv.config({ path: '.env.local' })
const DAY = process.argv.slice(2).find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) ?? new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Lisbon' })
const CONFIRM = process.argv.includes('--confirm')
const sql = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {}, connection: { search_path: 'gestao_interv' } })

async function main() {
  const rows = await sql<{ id: string; item: string; warehouse: string | null; kind: string; quantity: number; created_by: string | null; at: string }[]>`
    select m.id, i.name as item, w.name as warehouse, m.kind, m.quantity, m.created_by,
           to_char(m.created_at at time zone 'Europe/Lisbon', 'HH24:MI') as at
    from accessory_movements m
    join accessory_stock_items i on i.id = m.item_id
    left join warehouses w on w.id = m.warehouse_id
    where m.notes = 'Conferência de kits (A1/A2)'
      and (m.created_at at time zone 'Europe/Lisbon')::date = ${DAY}::date
    order by m.created_at, i.name, w.name`
  console.log(`Acertos da "Conferir kits" em ${DAY.split('-').reverse().join('/')}: ${rows.length} movimento(s)`)
  for (const r of rows) console.log(`  ${r.at}  ${(r.warehouse ?? '—').padEnd(24)} ${r.item.padEnd(28)} ${r.kind === 'contagem' ? `contagem = ${r.quantity}` : `transferência ${r.quantity > 0 ? '+' : ''}${r.quantity}`}  · ${r.created_by ?? ''}`)
  if (!rows.length) return
  if (!CONFIRM) { console.log('\nNada foi alterado. Para desfazer: --confirm'); return }
  await sql`delete from accessory_movements where id = any(${rows.map((r) => r.id)})`
  console.log(`\nDesfeito: ${rows.length} movimento(s) apagados. O stock volta ao que era antes destes acertos.`)
}
main().then(() => sql.end(), async (e) => { console.error('FALHOU:', e.message); await sql.end(); process.exit(1) })
