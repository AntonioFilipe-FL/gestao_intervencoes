import Link from 'next/link'
import { redirect } from 'next/navigation'
import { requireUser } from '@/lib/auth'
import { can } from '@/lib/permissions'
import { getKitCheck } from '@/actions/accessory-stock'
import { sql } from '@/lib/db'
import { PageHeader } from '@/components/page-header'
import { KitCheck } from '@/components/accessories/KitCheck'

/** Conferência dos kits no A1/A2: acessórios esperados pelos equipamentos em stock vs stock de acessórios da app */
export default async function KitCheckPage() {
  const user = await requireUser()
  if (!can(user, 'accessories')) redirect('/help')
  const [rows, warehouses] = await Promise.all([
    getKitCheck(),
    // armazéns de onde pode vir a diferença (sem Mobilizado nem os só de leitura)
    sql<{ id: string; name: string }[]>`select id, name from warehouses where active and type <> 'mobilizado' and btrim(name) !~* '^(tr[aâ]nsito?|suspensos)$' order by name`,
  ])
  return (
    <div className="mx-auto max-w-[1920px] space-y-5 px-4 py-6 sm:px-6 lg:px-8">
      <PageHeader
        title="Conferir kits (A1 / A2)"
        subtitle="Quantos acessórios de kit devia haver pelos equipamentos em stock (equipamentos × quantidade no kit) e quantos a app tem"
        actions={<Link href="/accessories" className="fc-small text-fc-light-100 underline">← Stock de acessórios</Link>}
      />
      <KitCheck rows={rows} warehouses={warehouses} canWrite={can(user, 'accessories', 'write')} />
    </div>
  )
}
