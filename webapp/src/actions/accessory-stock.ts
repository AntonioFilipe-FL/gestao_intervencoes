'use server'

import { revalidatePath } from 'next/cache'
import { randomUUID } from 'crypto'
import { sql } from '@/lib/db'
import { requireAdmin, requirePerm, requireUser } from '@/lib/auth'

export type AccStockRow = { item_id: string; item: string; warehouse_id: string | null; warehouse: string | null; quantity: number; counted_at: string | null }

/** Stock de acessórios por item e armazém (só itens ativos) */
export async function getAccessoryStock() {
  await requireUser()
  const items = await sql<{ id: string; name: string }[]>`select id, name from accessory_stock_items where active order by lower(name)`
  const rows = await sql<AccStockRow[]>`
    select s.item_id, i.name as item, s.warehouse_id, w.name as warehouse, s.quantity, s.counted_at::text
    from accessory_stock s join accessory_stock_items i on i.id = s.item_id and i.active
    left join warehouses w on w.id = s.warehouse_id`
  return { items, rows }
}

export type AccMove = { id: string | null; date: string; kind: string; warehouse: string | null; quantity: number; origin: string; intervention_id: string | null; group_id: string | null; manual: boolean }

/** Movimentos de um item (manuais + intervenções), mais recentes primeiro */
export async function getAccessoryMovements(itemId: string, warehouseId?: string) {
  await requirePerm('accessories', 'read')
  return sql<AccMove[]>`
    select * from (
      select m.id::text, m.moved_at::text as date, m.kind, w.name as warehouse, m.quantity,
             concat_ws(' · ', m.notes, m.created_by) as origin, null::uuid as intervention_id, m.group_id::text, true as manual, m.created_at
      from accessory_movements m left join warehouses w on w.id = m.warehouse_id
      where m.item_id = ${itemId} ${warehouseId ? sql`and m.warehouse_id = ${warehouseId}` : sql``}
      union all
      select null, a.moved_at::text, case when a.direction = 'gasto' then 'gasto' else 'retomado' end, w.name, a.quantity,
             concat_ws(' · ', c.name, i.license_plate) as origin, a.intervention_id, null, false, a.created_at
      from accessory_intervention_moves a left join warehouses w on w.id = a.warehouse_id
      join interventions i on i.id = a.intervention_id left join clients c on c.id = i.client_id
      where a.item_id = ${itemId} ${warehouseId ? sql`and a.warehouse_id = ${warehouseId}` : sql``}
      union all
      -- kit que acompanha uma transferência de equipamentos
      select null, k.moved_at::text, 'transferencia', w.name, k.quantity,
             concat('Kit de equipamento transferido ', case when k.quantity < 0 then 'para ' else 'de ' end, ow.name) as origin,
             k.intervention_id, null, false, k.created_at
      from accessory_kit_transfer_moves k left join warehouses w on w.id = k.warehouse_id left join warehouses ow on ow.id = k.other_wh
      where k.item_id = ${itemId} ${warehouseId ? sql`and k.warehouse_id = ${warehouseId}` : sql``}
    ) x order by date desc, created_at desc limit 300`
}

/** Receção, transferência, contagem (acerto para a quantidade real) ou ajuste */
export async function registerAccessoryMovement(input: {
  kind: 'rececao' | 'transferencia' | 'contagem' | 'ajuste'; itemId: string; warehouseId: string; toWarehouseId?: string
  quantity: number; date?: string; notes?: string
}) {
  try {
    const user = await requirePerm('accessories', 'write')
    const q = Math.trunc(Number(input.quantity))
    if (!input.itemId || !input.warehouseId) throw new Error('Escolha o acessório e o armazém.')
    if (!Number.isFinite(q) || (input.kind === 'contagem' ? q < 0 : q === 0)) throw new Error('Quantidade inválida.')
    if (input.kind !== 'ajuste' && input.kind !== 'contagem' && q < 0) throw new Error('A quantidade tem de ser positiva.')
    const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date ?? '') ? input.date! : new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Lisbon' })
    const base = { item_id: input.itemId, moved_at: date, notes: input.notes?.trim() || null, created_by: user.email }
    if (input.kind === 'transferencia') {
      if (!input.toWarehouseId || input.toWarehouseId === input.warehouseId) throw new Error('Escolha um armazém de destino diferente.')
      const g = randomUUID()
      await sql`insert into accessory_movements ${sql([
        { ...base, warehouse_id: input.warehouseId, kind: 'transferencia', quantity: -q, group_id: g },
        { ...base, warehouse_id: input.toWarehouseId, kind: 'transferencia', quantity: q, group_id: g },
      ])}`
    } else {
      await sql`insert into accessory_movements ${sql({ ...base, warehouse_id: input.warehouseId, kind: input.kind, quantity: q, group_id: null })}`
    }
    revalidatePath('/accessories')
    return { ok: true as const }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
}

/** Anula um movimento manual (numa transferência, anula as duas linhas) */
export async function deleteAccessoryMovement(id: string) {
  try {
    await requirePerm('accessories', 'write')
    const [m] = await sql<{ group_id: string | null }[]>`select group_id from accessory_movements where id = ${id}`
    if (!m) throw new Error('Movimento não encontrado.')
    if (m.group_id) await sql`delete from accessory_movements where group_id = ${m.group_id}`
    else await sql`delete from accessory_movements where id = ${id}`
    revalidatePath('/accessories')
    return { ok: true as const }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
}

// --- Configurações › Stock acessórios -------------------------------------------------

export async function getAccessoryMapping() {
  await requirePerm('accessories', 'write')
  const [items, accessories] = await Promise.all([
    sql<{ id: string; name: string; active: boolean }[]>`select id, name, active from accessory_stock_items order by lower(name)`,
    sql<{ id: string; name: string; active: boolean; item_id: string | null; uses: number }[]>`
      select a.id, a.name, a.active, m.item_id,
             (select coalesce(sum(quantity), 0)::int from intervention_accessories ia where ia.accessory_id = a.id) as uses
      from accessories a left join accessory_stock_map m on m.accessory_id = a.id order by lower(a.name)`,
  ])
  return { items, accessories }
}

export async function setAccessoryMapping(accessoryId: string, itemId: string | null) {
  try {
    await requirePerm('accessories', 'write')
    if (itemId) await sql`insert into accessory_stock_map (accessory_id, item_id) values (${accessoryId}, ${itemId})
                          on conflict (accessory_id) do update set item_id = excluded.item_id`
    else await sql`delete from accessory_stock_map where accessory_id = ${accessoryId}`
    revalidatePath('/settings'); revalidatePath('/accessories')
    return { ok: true as const }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
}

export async function upsertAccessoryItem(input: { id?: string; name: string; active?: boolean }) {
  try {
    await requirePerm('accessories', 'write')
    const name = input.name.trim()
    if (!name) throw new Error('Indique o nome.')
    if (input.id) await sql`update accessory_stock_items set name = ${name}, active = ${input.active ?? true} where id = ${input.id}`
    else await sql`insert into accessory_stock_items (name) values (${name})`
    revalidatePath('/settings'); revalidatePath('/accessories')
    return { ok: true as const }
  } catch (e) {
    const msg = (e as Error).message
    return { ok: false as const, error: /unique|duplicate/i.test(msg) ? 'Já existe um item com esse nome.' : msg }
  }
}

export type AccUsageRow = {
  date: string; item: string; warehouse: string | null; quantity: number; kind: string
  detail: string | null; intervention_id: string | null; technician: string | null
}

/**
 * Onde foram usados os acessórios de cada armazém e as entradas (só admin e super admin).
 * type: 'uso' (saídas) | 'entradas' | '' (ambos). Contagens não entram (são acertos de quantidade).
 */
export async function getAccessoryUsage(f: { warehouseId?: string; from?: string; to?: string; type?: string; itemId?: string }) {
  await requireAdmin()
  const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d)
  const from = isDate(f.from) ? f.from! : new Date(Date.now() - 30 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Lisbon' })
  const to = isDate(f.to) ? f.to! : '9999-12-31'
  const wh = f.warehouseId || null
  const item = f.itemId || null
  return sql<AccUsageRow[]>`
    select * from (
      select a.moved_at::text as date, s.name as item, w.name as warehouse, a.quantity,
             case a.direction when 'gasto' then 'Utilizado (intervenção)' when 'kit' then 'Kit (entrega de material)' else 'Retomado (intervenção)' end as kind,
             concat_ws(' · ', c.name, i.license_plate, it.name) as detail, a.intervention_id::text, t.name as technician, a.created_at
      from accessory_intervention_moves a
      join accessory_stock_items s on s.id = a.item_id
      left join warehouses w on w.id = a.warehouse_id
      join interventions i on i.id = a.intervention_id
      left join clients c on c.id = i.client_id
      left join intervention_types it on it.id = i.intervention_type_id
      left join technicians t on t.id = i.technician_id
      where a.moved_at between ${from}::date and ${to}::date
        and (${wh}::uuid is null or a.warehouse_id = ${wh}::uuid) and (${item}::uuid is null or a.item_id = ${item}::uuid)
      union all
      select m.moved_at::text, s.name, w.name, m.quantity,
             case m.kind when 'rececao' then 'Receção' when 'ajuste' then 'Ajuste'
                         else case when m.quantity > 0 then 'Transferência (entrada)' else 'Transferência (saída)' end end,
             concat_ws(' · ', (select 'de/para ' || w2.name from accessory_movements m2 join warehouses w2 on w2.id = m2.warehouse_id
                               where m.group_id is not null and m2.group_id = m.group_id and m2.id <> m.id limit 1), m.notes, m.created_by),
             null, null, m.created_at
      from accessory_movements m
      join accessory_stock_items s on s.id = m.item_id
      left join warehouses w on w.id = m.warehouse_id
      where m.kind <> 'contagem' and m.moved_at between ${from}::date and ${to}::date
        and (${wh}::uuid is null or m.warehouse_id = ${wh}::uuid) and (${item}::uuid is null or m.item_id = ${item}::uuid)
      union all
      select k.moved_at::text, s.name, w.name, k.quantity,
             case when k.quantity > 0 then 'Kit com equipamento (entrada)' else 'Kit com equipamento (saída)' end,
             concat(case when k.quantity < 0 then 'para ' else 'de ' end, ow.name), k.intervention_id::text, null, k.created_at
      from accessory_kit_transfer_moves k
      join accessory_stock_items s on s.id = k.item_id
      left join warehouses w on w.id = k.warehouse_id
      left join warehouses ow on ow.id = k.other_wh
      where k.moved_at between ${from}::date and ${to}::date
        and (${wh}::uuid is null or k.warehouse_id = ${wh}::uuid) and (${item}::uuid is null or k.item_id = ${item}::uuid)
    ) x
    where (${f.type ?? ''} = '' or (${f.type ?? ''} = 'uso' and x.quantity < 0) or (${f.type ?? ''} = 'entradas' and x.quantity > 0))
    order by date desc, created_at desc
    limit 3000`
}

// ---------------------------------------------------------------------------
// Conferência dos kits no A1/A2 e aviso de kit em falta nas transferências
// ---------------------------------------------------------------------------

export type KitCheckRow = {
  warehouse_id: string; warehouse: string; item_id: string; item: string
  expected: number; current: number; counted_at: string | null; detail: string
}

/**
 * A1/A2: para cada acessório de kit, quantos devia haver pelos equipamentos em stock (nº de equipamentos × quantidade no kit)
 * e quantos a app tem. Só informa — os acessórios soltos (a mais) podem existir.
 */
export async function getKitCheck() {
  await requirePerm('accessories', 'read')
  return sql<KitCheckRow[]>`
    with wh as (select id, name from warehouses where active and (name ilike 'A1 %' or name ilike 'A2 %')),
    eq as (
      select c.warehouse_id, c.equipment_id, count(*)::int as n
      from stock_current c join wh on wh.id = c.warehouse_id
      where c.equipment_id is not null group by 1, 2),
    expected as (
      select eq.warehouse_id, am.item_id, sum(eq.n * k.quantity)::int as expected,
             string_agg(eq.n || '× ' || e.name || case when k.quantity > 1 then ' (×' || k.quantity || ')' else '' end, ', ' order by e.name) as detail
      from eq
      join equipment_kit_items k on k.equipment_id = eq.equipment_id
      join accessory_stock_map am on am.accessory_id = k.accessory_id
      join equipment_list e on e.id = eq.equipment_id
      group by 1, 2)
    select x.warehouse_id, wh.name as warehouse, x.item_id, i.name as item, x.expected,
           coalesce(s.quantity, 0)::int as current, s.counted_at::text, x.detail
    from expected x
    join wh on wh.id = x.warehouse_id
    join accessory_stock_items i on i.id = x.item_id and i.active
    left join accessory_stock s on s.item_id = x.item_id and s.warehouse_id = x.warehouse_id
    order by wh.name, lower(i.name)`
}

/**
 * Acerta vários acessórios de uma vez (conferência dos kits). Para cada linha:
 *   - sem fromWarehouseId → contagem: o armazém fica com a quantidade indicada (a diferença não sai de lado nenhum);
 *   - com fromWarehouseId → transferência da diferença: o que falta vem desse armazém (e o que sobra vai para lá),
 *     para os acessórios não aparecerem do nada nem ficarem a mais no outro armazém.
 */
export async function applyKitCounts(lines: { itemId: string; warehouseId: string; quantity: number; fromWarehouseId?: string }[]) {
  try {
    const user = await requirePerm('accessories', 'write')
    const ok = lines.filter((l) => l.itemId && l.warehouseId && Number.isInteger(l.quantity) && l.quantity >= 0)
    if (!ok.length) throw new Error('Nada para acertar.')
    if (ok.length !== lines.length) throw new Error('Há quantidades inválidas (têm de ser números inteiros ≥ 0).')
    if (ok.some((l) => l.fromWarehouseId && l.fromWarehouseId === l.warehouseId)) throw new Error('O armazém de onde vem a diferença tem de ser outro.')
    const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Lisbon' })
    const notes = 'Conferência de kits (A1/A2)'
    // quantidade atual (para calcular a diferença a transferir)
    const cur = await sql<{ item_id: string; warehouse_id: string; quantity: number }[]>`
      select item_id, warehouse_id, quantity from accessory_stock
      where item_id = any(${ok.map((l) => l.itemId)}) and warehouse_id = any(${ok.map((l) => l.warehouseId)})`
    const rows: Record<string, unknown>[] = []
    let moved = 0
    for (const l of ok) {
      if (!l.fromWarehouseId) {
        rows.push({ item_id: l.itemId, warehouse_id: l.warehouseId, kind: 'contagem', quantity: l.quantity, moved_at: date, notes, created_by: user.email, group_id: null })
        continue
      }
      const now = cur.find((c) => c.item_id === l.itemId && c.warehouse_id === l.warehouseId)?.quantity ?? 0
      const diff = l.quantity - now // > 0: vem do outro armazém; < 0: vai para o outro armazém
      if (!diff) continue
      const g = randomUUID()
      rows.push(
        { item_id: l.itemId, warehouse_id: l.fromWarehouseId, kind: 'transferencia', quantity: -diff, moved_at: date, notes, created_by: user.email, group_id: g },
        { item_id: l.itemId, warehouse_id: l.warehouseId, kind: 'transferencia', quantity: diff, moved_at: date, notes, created_by: user.email, group_id: g },
      )
      moved++
    }
    if (!rows.length) throw new Error('Nada para acertar (já está com essas quantidades).')
    await sql`insert into accessory_movements ${sql(rows)}`
    revalidatePath('/accessories')
    return { ok: true as const, n: ok.length, transfers: moved }
  } catch (e) {
    return { ok: false as const, error: (e as Error).message }
  }
}

export type KitShortage = { warehouse: string; item: string; needed: number; available: number }

/**
 * Antes de uma transferência com "Equipamento e acessórios": o kit só acompanha do A1/A2 para o armazém de um técnico.
 * Devolve os acessórios que a origem não tem em quantidade suficiente (o stock ficaria negativo).
 */
export async function checkKitShortage(input: { imeis: string; fromWarehouseIds: string[]; toWarehouseId: string }): Promise<KitShortage[]> {
  await requirePerm('stock', 'read')
  const imeis = [...new Set((input.imeis.match(/\d{15}/g) ?? []))]
  if (!imeis.length || !input.toWarehouseId || !input.fromWarehouseIds.length) return []
  const [toTech] = await sql<{ ok: boolean }[]>`
    select exists (select 1 from warehouses w join technicians t on lower(btrim(t.name)) = lower(btrim(w.name))
                   where w.id = ${input.toWarehouseId} and w.active) as ok`
  if (!toTech?.ok) return []
  return sql<KitShortage[]>`
    with mv as (
      select c.warehouse_id, c.equipment_id, count(*)::int as n
      from stock_current c join warehouses w on w.id = c.warehouse_id
      where c.imei = any(${imeis}) and c.warehouse_id = any(${input.fromWarehouseIds}) and c.warehouse_id <> ${input.toWarehouseId}
        and (w.name ilike 'A1 %' or w.name ilike 'A2 %') and c.equipment_id is not null
      group by 1, 2),
    need as (
      select mv.warehouse_id, am.item_id, sum(mv.n * k.quantity)::int as needed
      from mv join equipment_kit_items k on k.equipment_id = mv.equipment_id
      join accessory_stock_map am on am.accessory_id = k.accessory_id
      group by 1, 2)
    select w.name as warehouse, i.name as item, n.needed, coalesce(s.quantity, 0)::int as available
    from need n
    join warehouses w on w.id = n.warehouse_id
    join accessory_stock_items i on i.id = n.item_id and i.active
    left join accessory_stock s on s.item_id = n.item_id and s.warehouse_id = n.warehouse_id
    where coalesce(s.quantity, 0) < n.needed
    order by w.name, i.name`
}
