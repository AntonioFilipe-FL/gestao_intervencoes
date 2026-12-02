'use client'

import { useForm, Controller } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { interventionSchema, type InterventionFormValues, type InterventionFormInput } from '@/lib/schemas/intervention'
import { type ReferenceData } from '@/types/database'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { createIntervention, updateIntervention } from '@/actions/interventions'
import { applyIntranetForTransfer, getIntranetAccounts } from '@/actions/intranet-write'
import { AccessoryPicker } from '@/components/interventions/AccessoryPicker'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { ImeiField } from '@/components/interventions/ImeiField'
import { PlateField } from '@/components/interventions/PlateField'
import type { ClientOption } from '@/lib/intranet'
import { getPlateImeis, getImeiIntranetInfo, getLaterPlateInterventions, type PlateImeis, type LaterIntervention } from '@/actions/intranet'
import { matchEquipment } from '@/lib/hardware'
import { firstUrl } from '@/components/ui/link-text'

import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'

interface Props {
  referenceData: ReferenceData
  /** destinatários do email automático (variável BILLING_EMAIL_TO) */
  billingRecipients: string[]
  /** destinatários do email ao suporte (variável SUPPORT_EMAIL_TO) */
  supportRecipients?: string[]
  /** clientes com o nome da Intranet (ver getClientOptions) */
  clientOptions: ClientOption[]
  /** ao editar: id do registo e valores atuais */
  initial?: { id: string; values: InterventionFormInput; billingNotified: boolean; supportNotified?: boolean }
  /** técnico/validador associado ao email de quem está autenticado */
  validator?: { id: string; name: string } | null
  /** nova intervenção pré-preenchida a partir de um formulário do Creator por confirmar */
  prefill?: { draftId: string; values: Partial<InterventionFormInput>; notes: string[] }
  /** admin: pode atualizar na Intranet o equipamento retomado (matrícula do armazém de entrada e conta) */
  canIntranet?: boolean
}

/** Configuração e DTC: só OK / NOK (um valor antigo diferente, vindo da Sheet, continua visível para não se perder) */
const OK_NOK_SELECT = 'h-[26px] w-full rounded-[2px] border border-fc-dark-40 bg-fc-grey-80 px-2 text-[13px] outline-none focus:border-fc-light-60'
function okNokOptions(current?: string | null) {
  const legacy = current && current !== 'OK' && current !== 'NOK' ? current : ''
  return (
    <>
      <option value="">—</option>
      <option value="OK">OK</option>
      <option value="NOK">NOK</option>
      {legacy && <option value={legacy}>{legacy.length > 40 ? legacy.slice(0, 40) + '…' : legacy} (valor antigo)</option>}
    </>
  )
}

export function InterventionForm({ referenceData, billingRecipients, supportRecipients = [], clientOptions, initial, validator, prefill, canIntranet = false }: Props) {
  const editing = !!initial
  const router = useRouter()
  const [loading, setLoading] = useState(false)

  const {
    register,
    handleSubmit,
    setValue,
    getValues,
    watch,
    control,
    formState: { errors },
  } = useForm<InterventionFormInput, unknown, InterventionFormValues>({
    resolver: zodResolver(interventionSchema),
    defaultValues: initial?.values ?? {
      intervention_date: new Date().toISOString().split('T')[0],
      technician_id: '',
      client_id: '',
      intervention_type_id: '',
      motive_id: '',
      equipment_id: '',
      stock_exit_warehouse_id: '',
      stock_entry_warehouse_id: '',
      billing: '',
      bundle_id: '',
      platform_id: '',
      validated_by: validator?.id ?? '',
      validation_date: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Lisbon' }),
      spent_equipment_id: '',
      return_equipment_id: '',
      return_equipment_imei: '',
      return_modality: '',
      accessories_spent: [],
      accessories_returned: [],
      ...(prefill?.values ?? {}),
    },
  })

  // Kits: ao escolher um equipamento gasto/retomado, acrescenta os acessórios que o acompanham.
  // Ao trocar de equipamento, retira as linhas do kit anterior que não foram alteradas.
  const [kitNote, setKitNote] = useState<{ spent?: string; returned?: string }>({})
  const activeAccessories = new Set((referenceData.accessories ?? []).map((a) => a.id))
  const kitOf = (equipmentId: string) =>
    (referenceData.equipmentKits ?? []).filter((k) => k.equipment_id === equipmentId && activeAccessories.has(k.accessory_id))
  const applyKit = (field: 'accessories_spent' | 'accessories_returned', prevEquipment: string, nextEquipment: string) => {
    // Assistência (inclui troca de equipamento): os acessórios ficam na viatura — não se acrescenta o kit
    const tName = referenceData.interventionTypes?.find((t) => t.id === getValues('intervention_type_id'))?.name ?? ''
    if (/assist/i.test(tName)) {
      setKitNote((n) => ({ ...n, [field === 'accessories_spent' ? 'spent' : 'returned']: undefined }))
      return
    }
    const prevKit = prevEquipment ? kitOf(prevEquipment) : []
    const nextKit = nextEquipment ? kitOf(nextEquipment) : []
    let lines = (getValues(field) ?? []).filter(
      (l) => !prevKit.some((k) => k.accessory_id === l.accessory_id && k.quantity === l.quantity)
    )
    const added: string[] = []
    for (const k of nextKit) {
      if (lines.some((l) => l.accessory_id === k.accessory_id)) continue
      lines = [...lines, { accessory_id: k.accessory_id, quantity: k.quantity }]
      added.push(referenceData.accessories?.find((a) => a.id === k.accessory_id)?.name ?? '')
    }
    setValue(field, lines, { shouldDirty: true })
    const eqName = referenceData.equipmentList?.find((e) => e.id === nextEquipment)?.name
    setKitNote((n) => ({ ...n, [field === 'accessories_spent' ? 'spent' : 'returned']: added.length ? `Kit ${eqName}: acrescentado ${added.join(', ')} (pode retirar).` : undefined }))
  }

  // Hardware da Intranet → equipamento da lista (manual em Configurações, ou automático pelo nome)
  const matchEq = (hardware: string | null | undefined) =>
    matchEquipment(hardware, referenceData.equipmentList ?? [], referenceData.hardwareMap ?? [])?.item
  /** Preenche o equipamento gasto/retomado (se vazio) e acrescenta o kit */
  const [hwNote, setHwNote] = useState<Record<string, string | undefined>>({})
  const fillMaterialEquipment = (field: 'spent_equipment_id' | 'return_equipment_id', hardware: string | null | undefined) => {
    if (getValues(field)) return
    const eq = matchEq(hardware)
    setHwNote((n) => ({ ...n, [field]: hardware ? (eq ? `Hardware na Intranet: ${hardware} → ${eq.name}` : `Hardware na Intranet: ${hardware} (sem correspondência na lista — escolha o equipamento; pode definir a correspondência em Configurações › Equipamentos)`) : undefined }))
    if (!eq) return
    applyKit(field === 'spent_equipment_id' ? 'accessories_spent' : 'accessories_returned', '', eq.id)
    setValue(field, eq.id, { shouldDirty: true })
  }

  const selectedClientId = watch('client_id')
  // Conta / Matrícula Intranet: preenchidas pela Intranet ao escolher o IMEI (editáveis; não apaga o que já foi escrito)
  const fillIntranet = async (imei: string) => {
    const r = await getImeiIntranetInfo(imei).catch(() => null)
    if (!r) return
    if (r.account && !getValues('intranet_account')) setValue('intranet_account', r.account, { shouldDirty: true })
    if (r.plate && !getValues('intranet_license_plate')) setValue('intranet_license_plate', r.plate, { shouldDirty: true })
  }
  /** link "Abrir" por baixo de campos que guardam links */
  const OpenLink = ({ name }: { name: 'report_projeto' | 'crm_vehicle' | 'contract_addendum' | 'zoho_form' }) => {
    const url = firstUrl(watch(name))
    return url ? (
      <a href={url} target="_blank" rel="noopener noreferrer" className="fc-small inline-block text-fc-light-100 underline hover:text-fc-light-60">
        Abrir link ↗
      </a>
    ) : null
  }
  const plate = watch('license_plate')
  const interventionDate = watch('intervention_date')
  const [plateImeis, setPlateImeis] = useState<PlateImeis | null>(null)
  // intervenções desta viatura com data posterior (registo de uma intervenção antiga em falta)
  // tipos de logística: permitem vários IMEIs no mesmo registo
  const typeName = referenceData.interventionTypes?.find((t) => t.id === watch('intervention_type_id'))?.name ?? ''
  const isLogisticType = /entrega de material|entrada de material|envio de material|envio rma|entrada de rma|recolha de material/i.test(typeName)
  const extraCount = new Set(String(watch('extra_imeis') ?? '').split(/[\s,;]+/).filter(Boolean)).size
  const [laterInfo, setLaterInfo] = useState<{ later: LaterIntervention[]; imeiAtDate: string | null } | null>(null)
  useEffect(() => {
    const p = (plate ?? '').replace(/[^A-Za-z0-9]/g, '')
    if (p.length < 6 || !interventionDate) { setLaterInfo(null); return }
    let cancel = false
    const t = setTimeout(async () => {
      const r = await getLaterPlateInterventions(p, String(interventionDate), initial?.id).catch(() => null)
      if (!cancel) setLaterInfo(r && r.later.length ? r : null)
    }, 400)
    return () => { cancel = true; clearTimeout(t) }
  }, [plate, interventionDate, initial?.id])
  // ao editar, a matrícula já gravada não volta a preencher os IMEIs (só se for alterada)
  // ao editar, ou num formulário do Creator por confirmar, a matrícula que já vem preenchida não sugere material:
  // o gasto/retomado é o que está no registo/formulário (só volta a sugerir se a matrícula for alterada)
  const initialPlate = useRef(initial ? (initial.values.license_plate ?? '') : prefill ? (prefill.values.license_plate ?? '') : null)

  // Matrícula → IMEI atual (Intranet) para o material gasto e IMEI anterior para o material retomado.
  // Só preenche campos vazios, para não apagar o que o utilizador escreveu.
  useEffect(() => {
    const p = (plate ?? '').replace(/[^A-Za-z0-9]/g, '')
    if (p.length < 6) { setPlateImeis(null); return }
    let cancel = false
    const t = setTimeout(async () => {
      const r = await getPlateImeis(p)
      if (cancel) return
      setPlateImeis(r)
      if (initialPlate.current !== null && initialPlate.current === plate) return
      initialPlate.current = null
      // se já há intervenções posteriores desta viatura, o IMEI atual da Intranet NÃO é o desta data
      const lt = await getLaterPlateInterventions(p, String(getValues('intervention_date') ?? ''), initial?.id).catch(() => null)
      if (cancel) return
      if (lt?.later.length) return
      if (r.current && !getValues('spent_equipment_imei')) {
        setValue('spent_equipment_imei', r.current.imei)
        fillMaterialEquipment('spent_equipment_id', r.current.model)
      }
      if (r.previous && !getValues('return_equipment_imei')) {
        setValue('return_equipment_imei', r.previous.imei)
        fillMaterialEquipment('return_equipment_id', r.previous.model)
      }
    }, 400)
    return () => { cancel = true; clearTimeout(t) }
  }, [plate, getValues, setValue])

  const clientHint = clientOptions.find((c) => c.value === selectedClientId)?.hint


  // List of valid names for validators
  const VALID_VALIDATORS = ['TC', 'SP', 'MA', 'HV', 'MS', 'AF']

  // Auto-fill client data
  const handleClientChange = (clientId: string, onChange: (val: string) => void) => {
    onChange(clientId)
    const client = referenceData.clients?.find((c) => c.id === clientId)
    if (client) {
      setValue('venda_aluguer', client.venda_aluguer || '')
      const mod = /alug/i.test(client.venda_aluguer ?? '') ? 'Aluguer' : /vend/i.test(client.venda_aluguer ?? '') ? 'Venda' : ''
      if (mod && !getValues('return_modality')) setValue('return_modality', mod)
      setValue('nos_vdf', client.nos_vdf || '')
      setValue('report_projeto', client.report_projeto_contrato || '')
    }
  }

  // Formulário do Creator por confirmar: completa o que o formulário normal preenche ao escolher cliente / IMEI
  // (Venda/Aluguer, NOS/VDF, conta e matrícula da Intranet, equipamento principal, gasto e retomado)
  const prefilled = useRef(false)
  useEffect(() => {
    if (!prefill || prefilled.current) return
    prefilled.current = true
    const v = prefill.values
    if (v.client_id) handleClientChange(v.client_id, () => {})
    void (async () => {
      if (v.imei) {
        const r = await getImeiIntranetInfo(v.imei).catch(() => null)
        if (r?.account && !getValues('intranet_account')) setValue('intranet_account', r.account, { shouldDirty: true })
        if (r?.plate && !getValues('intranet_license_plate')) setValue('intranet_license_plate', r.plate, { shouldDirty: true })
        const eq = matchEq(r?.model)
        if (eq && !getValues('equipment_id')) setValue('equipment_id', eq.id, { shouldDirty: true })
      }
      for (const [imeiKey, field] of [['spent_equipment_imei', 'spent_equipment_id'], ['return_equipment_imei', 'return_equipment_id']] as const) {
        const imei = v[imeiKey]
        if (!imei) continue
        const r = await getImeiIntranetInfo(imei).catch(() => null)
        fillMaterialEquipment(field, r?.model)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // equipamento retomado: atualizar na Intranet (matrícula XX_Ay_ZZZ_12345 do armazém de entrada e, opcionalmente, a conta),
  // como na Transferência do Stock — feito depois de gravar, quando o IMEI já está no armazém de entrada
  const [retIntra, setRetIntra] = useState(false)
  const [retIntraAcc, setRetIntraAcc] = useState('')
  const [intraAccounts, setIntraAccounts] = useState<{ id: string; name: string }[] | null>(null)
  useEffect(() => {
    if (retIntra && intraAccounts === null) getIntranetAccounts(true).then(setIntraAccounts).catch(() => setIntraAccounts([]))
  }, [retIntra, intraAccounts])
  const retImei = String(watch('return_equipment_imei') ?? '').trim()
  const retWh = watch('stock_entry_warehouse_id')
  const canRetIntra = canIntranet && /^\d{15}$/.test(retImei) && !!retWh

  const onSubmit = async (values: InterventionFormValues) => {
    setLoading(true)
    try {
      const result = initial ? await updateIntervention(initial.id, values) : await createIntervention(values, prefill?.draftId)
      if (!result.success) throw new Error(result.error)
      if (result.emailWarning) alert(result.emailWarning)
      if (canRetIntra && retIntra) {
        const ir = await applyIntranetForTransfer({ imeis: [retImei], accountId: retIntraAcc || undefined })
        if (!ir.ok) alert(`Intervenção gravada, mas a Intranet NÃO foi atualizada: ${ir.error}`)
        else if (ir.failed.length) alert(`Intervenção gravada, mas a Intranet NÃO foi atualizada para ${retImei}: ${ir.failed[0].error}`)
        else alert(`Intervenção gravada. Intranet: ${retImei} atualizado${retIntraAcc ? ' (matrícula e conta)' : ' (matrícula)'}.`)
      }
      // formulário do Creator por confirmar: volta à lista dos que ainda faltam confirmar
      router.push(prefill ? '/interventions/drafts' : `/interventions/${result.id}`)
      router.refresh()
    } catch (error) {
      alert('Erro ao guardar intervenção: ' + (error as Error).message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="mx-auto max-w-[1920px] space-y-5 px-4 pt-6 pb-20 sm:px-6 lg:px-8">
      <div className="space-y-1">
        <h1>{editing ? 'Editar intervenção' : 'Nova intervenção'}</h1>
        <p className="fc-small text-fc-dark-60">Os campos assinalados com * são obrigatórios.</p>
      </div>
      {prefill && (
        <div className="border border-[#c98a00] bg-[#f2b600]/10 px-4 py-3">
          <p className="font-bold">Intervenção por confirmar — formulário do Zoho Creator</p>
          <p className="fc-small text-fc-dark-60">Reveja os campos preenchidos, escolha os acessórios e o que faltar, e grave. Só ao gravar é que a intervenção é registada e o stock é movimentado.</p>
          <ul className="mt-2 grid grid-cols-1 gap-x-6 fc-small md:grid-cols-2">
            {prefill.notes.map((n, i) => <li key={i} className={n.startsWith('⚠') ? 'font-semibold text-[#b31d25]' : ''}>{n}</li>)}
          </ul>
        </div>
      )}

      {/* Seção 1: Informações Básicas */}
      <Card>
        <CardHeader>
          <CardTitle>Informações Gerais</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="intervention_date">Data da Intervenção <span className="text-fc-red">*</span></Label>
            <Input
              id="intervention_date"
              type="date"
              {...register('intervention_date')}
            />
            {errors.intervention_date && (
              <p className="fc-small text-fc-danger">{errors.intervention_date.message}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>Técnico <span className="text-fc-red">*</span></Label>
            <Controller
              name="technician_id"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="technician_id"
                  invalid={!!errors.technician_id}
                  options={(referenceData.technicians ?? []).map((t) => ({ value: t.id, label: t.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o técnico"
                />
              )}
            />
            {errors.technician_id && (
              <p className="fc-small text-fc-danger">{errors.technician_id.message}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>Cliente <span className="text-fc-red">*</span></Label>
            <Controller
              name="client_id"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="client_id"
                  invalid={!!errors.client_id}
                  options={clientOptions}
                  value={field.value ?? ''}
                  onChange={(v) => handleClientChange(v, field.onChange)}
                  placeholder="Selecione o cliente (nome na Intranet)"
                />
              )}
            />
            {clientHint && <p className="fc-small text-fc-dark-60">{clientHint}</p>}
            {errors.client_id && (
              <p className="fc-small text-fc-danger">{errors.client_id.message}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label>Tipo de Intervenção <span className="text-fc-red">*</span></Label>
            <Controller
              name="intervention_type_id"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="intervention_type_id"
                  invalid={!!errors.intervention_type_id}
                  options={(referenceData.interventionTypes ?? []).map((t) => ({ value: t.id, label: t.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o tipo"
                />
              )}
            />
            {errors.intervention_type_id && (
              <p className="fc-small text-fc-danger">{errors.intervention_type_id.message}</p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Seção 2: Detalhes do Cliente (Auto-preenchidos) */}
      <Card>
        <CardHeader>
          <CardTitle>Detalhes do Cliente</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-x-5 gap-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="venda_aluguer">Venda / Aluguer</Label>
            <Input id="venda_aluguer" {...register('venda_aluguer')} readOnly className="bg-fc-grey-100 text-fc-dark-60" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="nos_vdf">NOS / VDF</Label>
            <Input id="nos_vdf" {...register('nos_vdf')} readOnly className="bg-fc-grey-100 text-fc-dark-60" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="report_projeto">Report / Projeto</Label>
            <Input id="report_projeto" {...register('report_projeto')} readOnly className="bg-fc-grey-100 text-fc-dark-60" />
              <OpenLink name="report_projeto" />
          </div>
        </CardContent>
      </Card>

      {/* Seção 3: Veículo e Equipamento */}
      <Card>
        <CardHeader>
          <CardTitle>Identificação e Equipamento</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-4">
          {laterInfo && (
            <div className="md:col-span-2 space-y-1.5 border border-fc-warning bg-fc-warning/15 px-4 py-3">
              <p className="font-bold">Atenção: esta viatura já tem intervenções registadas com data posterior</p>
              <ul className="fc-small list-disc pl-5">
                {laterInfo.later.map((l) => (
                  <li key={l.id}>
                    {l.date.split('-').reverse().join('/')} · {l.type ?? 'sem tipo'}
                    {l.return_imei ? ` · retirado ${l.return_imei}` : ''}
                    {l.spent_imei ? ` · instalado ${l.spent_imei}` : !l.return_imei && l.imei ? ` · IMEI ${l.imei}` : ''}
                  </li>
                ))}
              </ul>
              <p className="fc-small">
                O stock é calculado por ordem de data: esta intervenção conta <b>antes</b> dessas. O IMEI atual da Intranet é o da
                intervenção mais recente, por isso não foi preenchido automaticamente.
                {laterInfo.imeiAtDate && <> Segundo os registos, nesta data a viatura tinha o IMEI <b className="font-mono">{laterInfo.imeiAtDate}</b>.</>}
              </p>
              {laterInfo.imeiAtDate && (watch('imei') !== laterInfo.imeiAtDate || watch('spent_equipment_imei') !== laterInfo.imeiAtDate) && (
                <Button type="button" size="sm" onClick={() => {
                  setValue('imei', laterInfo.imeiAtDate!, { shouldDirty: true })
                  if (!/desinstala/i.test(referenceData.interventionTypes?.find((t) => t.id === getValues('intervention_type_id'))?.name ?? ''))
                    setValue('spent_equipment_imei', laterInfo.imeiAtDate!, { shouldDirty: true })
                  void fillIntranet(laterInfo.imeiAtDate!)
                }}>
                  Usar IMEI {laterInfo.imeiAtDate}
                </Button>
              )}
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="license_plate">Matrícula</Label>
            <Controller
              name="license_plate"
              control={control}
              render={({ field }) => (
                <PlateField
                  id="license_plate"
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  clientId={selectedClientId || undefined}
                  onPick={(d) => {
                    if (laterInfo) return // há intervenções posteriores: o IMEI atual da Intranet não é o desta data
                    if (!getValues('imei')) setValue('imei', d.imei)
                    void fillIntranet(d.imei)
                    const eq = matchEq(d.model)
                    if (eq && !getValues('equipment_id')) setValue('equipment_id', eq.id)
                  }}
                />
              )}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="imei">IMEI</Label>
            <Controller
              name="imei"
              control={control}
              render={({ field }) => (
                <ImeiField
                  id="imei"
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  clientId={selectedClientId || undefined}
                  clientName={clientOptions.find((c) => c.value === selectedClientId)?.label}
                  onPick={(d) => {
                    if (d.license_plate && !getValues('license_plate')) setValue('license_plate', d.license_plate)
                    void fillIntranet(d.imei)
                    const eq = matchEq(d.model)
                    if (eq && !getValues('equipment_id')) setValue('equipment_id', eq.id)
                  }}
                />
              )}
            />
          </div>
          {isLogisticType && (
            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="extra_imeis">
                IMEIs adicionais {extraCount > 0 && <span className="normal-case text-fc-dark-60">({extraCount} + o IMEI acima)</span>}
              </Label>
              <Textarea id="extra_imeis" rows={4} {...register('extra_imeis')} className="font-mono text-[12px]"
                placeholder="Outros IMEIs entregues/movimentados neste registo — um por linha (pode colar uma coluna do Excel). Movimentam o stock tal como o IMEI acima." />
              {errors.extra_imeis && <p className="fc-small text-fc-danger">{errors.extra_imeis.message}</p>}
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="intranet_account">Conta Intranet</Label>
            <Input id="intranet_account" list="intranet-accounts" {...register('intranet_account')} placeholder="Automático ao escolher o IMEI (ex.: Conta do cliente)" />
            <datalist id="intranet-accounts">
              {['Conta do cliente', ...(referenceData.intranetAccounts ?? []).map((a) => a.name).filter((n) => n !== 'Conta do cliente')].map((n) => <option key={n} value={n} />)}
            </datalist>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="intranet_license_plate">Matrícula Intranet</Label>
            <Input id="intranet_license_plate" {...register('intranet_license_plate')} placeholder="Automático ao escolher o IMEI" />
          </div>
          <div className="space-y-1.5">
            <Label>Equipamento Principal</Label>
            <Controller
              name="equipment_id"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="equipment_id"
                  invalid={!!errors.equipment_id}
                  options={(referenceData.equipmentList ?? []).map((e) => ({ value: e.id, label: e.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o equipamento"
                />
              )}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="warranty_rental">Garantia / Aluguer</Label>
            <Input id="warranty_rental" {...register('warranty_rental')} placeholder="Ex: Garantia (1 ano)" />
          </div>
        </CardContent>
      </Card>

      {/* Seção 4: Motivo e Descrição */}
      <Card>
        <CardHeader>
          <CardTitle>Motivo e Descrição</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-4">
            <div className="space-y-1.5">
              <Label>Motivo</Label>
              <Controller
                name="motive_id"
                control={control}
                render={({ field }) => (
                  <SearchableSelect
                  id="motive_id"
                  invalid={!!errors.motive_id}
                  options={(referenceData.motives ?? []).map((m) => ({ value: m.id, label: m.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o motivo"
                />
                )}
              />
              {errors.motive_id && (
                <p className="fc-small text-fc-danger">{errors.motive_id.message}</p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="assisted_material">Material Assistido</Label>
              <Input id="assisted_material" {...register('assisted_material')} placeholder="Ex: Antena, Cabo..." />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="action_description">Ação Efetuada / Descrição Intervenção</Label>
            <Textarea id="action_description" {...register('action_description')} rows={4} />
          </div>
        </CardContent>
      </Card>

      {/* Seção 5: Material Gasto */}
      <Card>
        <CardHeader>
          <CardTitle>Material Gasto (Saída)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="spent_equipment_id">Equipamento gasto</Label>
              <Controller
                name="spent_equipment_id"
                control={control}
                render={({ field }) => (
                  <SearchableSelect
                  id="spent_equipment_id"
                  invalid={!!errors.spent_equipment_id}
                  options={(referenceData.equipmentList ?? []).map((e) => ({ value: e.id, label: e.name }))}
                  value={field.value ?? ''}
                  onChange={(v) => { applyKit('accessories_spent', field.value ?? '', v); field.onChange(v) }}
                  placeholder="Selecione o equipamento"
                />
                )}
              />
              {hwNote.spent_equipment_id && <p className="fc-small text-fc-dark-60">{hwNote.spent_equipment_id}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="spent_equipment_imei">IMEI equipamento gasto</Label>
              <Controller
                name="spent_equipment_imei"
                control={control}
                render={({ field }) => (
                  <ImeiField
                    id="spent_equipment_imei"
                    scope="global"
                    value={field.value ?? ''}
                    onChange={field.onChange}
                    onPick={(d) => {
                      fillMaterialEquipment('spent_equipment_id', d.model)
                    }}
                  />
                )}
              />
              {plateImeis?.current && (
                <p className="fc-small text-fc-dark-60">
                  IMEI atual na Intranet para {plate}: <span className="font-mono">{plateImeis.current.imei}</span>
                  {plateImeis.current.model ? ` · ${plateImeis.current.model}` : ''}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="accessories_spent">Acessórios gastos</Label>
            <Controller
              name="accessories_spent"
              control={control}
              render={({ field }) => (
                <AccessoryPicker id="accessories_spent" options={referenceData.accessories ?? []} value={field.value ?? []} onChange={field.onChange} />
              )}
            />
            {kitNote.spent && <p className="fc-small text-fc-dark-60">{kitNote.spent}</p>}
          </div>

          <div className="space-y-1.5">
            <Label>Armazém de Saída</Label>
            <Controller
              name="stock_exit_warehouse_id"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="stock_exit_warehouse_id"
                  invalid={!!errors.stock_exit_warehouse_id}
                  options={(referenceData.warehouses ?? []).filter((w) => w.type !== 'entrada' && (w.type as string) !== 'mobilizado').map((w) => ({ value: w.id, label: w.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o armazém"
                />
              )}
            />
          </div>
        </CardContent>
      </Card>

      {/* Seção 6: Material a Dar Entrada */}
      <Card>
        <CardHeader>
          <CardTitle>Material Retomado (Entrada)</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="return_equipment_id">Equipamento retomado</Label>
            <Controller
                name="return_equipment_id"
                control={control}
                render={({ field }) => (
                  <SearchableSelect
                  id="return_equipment_id"
                  invalid={!!errors.return_equipment_id}
                  options={(referenceData.equipmentList ?? []).map((e) => ({ value: e.id, label: e.name }))}
                  value={field.value ?? ''}
                  onChange={(v) => { applyKit('accessories_returned', field.value ?? '', v); field.onChange(v) }}
                  placeholder="Selecione o equipamento"
                />
                )}
              />
              {hwNote.return_equipment_id && <p className="fc-small text-fc-dark-60">{hwNote.return_equipment_id}</p>}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="return_equipment_imei">IMEI equipamento retomado</Label>
            <Controller
              name="return_equipment_imei"
              control={control}
              render={({ field }) => (
                <ImeiField
                  id="return_equipment_imei"
                  scope="global"
                  retired
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  onPick={(d) => {
                    fillMaterialEquipment('return_equipment_id', d.model)
                  }}
                />
              )}
            />
            {plateImeis?.previous ? (
              <p className="fc-small text-fc-dark-60">
                IMEI anterior da matrícula {plate}: <span className="font-mono">{plateImeis.previous.imei}</span> ·{' '}
                {plateImeis.previous.source === 'intranet'
                  ? `substituído na Intranet em ${plateImeis.previous.date?.split('-').reverse().join('/')}`
                  : `registado numa intervenção de ${plateImeis.previous.date?.split('-').reverse().join('/')}`}
              </p>
            ) : plateImeis ? (
              <p className="fc-small text-fc-dark-60">Sem IMEI anterior conhecido para esta matrícula.</p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="accessories_returned">Acessórios retomados</Label>
            <Controller
              name="accessories_returned"
              control={control}
              render={({ field }) => (
                <AccessoryPicker id="accessories_returned" options={referenceData.accessories ?? []} value={field.value ?? []} onChange={field.onChange} />
              )}
            />
            {kitNote.returned && <p className="fc-small text-fc-dark-60">{kitNote.returned}</p>}
          </div>

          <div className="space-y-1.5">
            <Label>Entra em stock como</Label>
            <Controller
              name="return_modality"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="return_modality"
                  options={[{ value: 'Venda', label: 'Venda' }, { value: 'Aluguer', label: 'Aluguer' }]}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Venda / Aluguer"
                />
              )}
            />
            <p className="fc-small text-fc-dark-60">
              Com IMEI e armazém de entrada preenchidos, o equipamento retomado entra no stock desse armazém.
              O IMEI gasto sai do stock do armazém de saída.
            </p>
          </div>

          <div className="space-y-1.5">
            <Label>Armazém de Entrada</Label>
            <Controller
              name="stock_entry_warehouse_id"
              control={control}
              render={({ field }) => (
                <SearchableSelect
                  id="stock_entry_warehouse_id"
                  invalid={!!errors.stock_entry_warehouse_id}
                  options={(referenceData.warehouses ?? []).filter((w) => w.type !== 'saida' && (w.type as string) !== 'mobilizado').map((w) => ({ value: w.id, label: w.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o armazém"
                />
              )}
            />
            {canRetIntra && (
              <div className="mt-2 space-y-2 border border-fc-dark-20 px-3 py-2">
                <label className="flex items-center gap-2 fc-small font-semibold">
                  <input type="checkbox" checked={retIntra} onChange={(e) => setRetIntra(e.target.checked)} />
                  Atualizar o equipamento retomado na Intranet (matrícula XX_Ay_ZZZ_12345 do armazém de entrada)
                </label>
                {retIntra && (
                  <div className="space-y-1.5">
                    <Label>Transferir para a conta Intranet (opcional)</Label>
                    <SearchableSelect options={(intraAccounts ?? []).map((a) => ({ value: a.id, label: a.name }))} value={retIntraAcc} onChange={setRetIntraAcc} placeholder="Manter a conta atual" />
                    <p className="fc-small text-fc-dark-60">É feito logo a seguir a gravar a intervenção, para o IMEI {retImei}. A1/A2 → FL; y = 1 Venda / 2 Aluguer; ZZZ = NOS/VDF conforme o operador do cartão na Intranet. Os dados do equipamento (PIN, MSISDN, operador) não mudam.</p>
                  </div>
                )}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Seção 7: Faturação e Configuração */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <Card>
          <CardHeader>
            <CardTitle>Faturação</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label>Faturar?</Label>
              <Controller
                name="billing"
                control={control}
                render={({ field }) => (
                  <SearchableSelect
                  id="billing"
                  invalid={!!errors.billing}
                  options={(referenceData.billingOptions ?? []).map((o) => ({ value: o.name, label: o.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Sim / Não..."
                />
                )}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="billing_recipients">Email à financeira</Label>
              <Input id="billing_recipients" value={billingRecipients.join(', ')} readOnly tabIndex={-1} className="bg-fc-grey-100 text-fc-dark-60" />
              <p className="fc-small text-fc-dark-60">
                {initial?.billingNotified
                  ? 'O email à financeira já foi enviado para este registo (não é reenviado ao gravar).'
                  : 'Enviado automaticamente ao gravar com Faturar = Sim.'}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="billing_observations">Observações Faturação</Label>
              <Textarea id="billing_observations" {...register('billing_observations')} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Configuração / Bundle</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-1.5">
              <Label>Bundle</Label>
              <Controller
                name="bundle_id"
                control={control}
                render={({ field }) => (
                  <SearchableSelect
                  id="bundle_id"
                  invalid={!!errors.bundle_id}
                  options={(referenceData.bundles ?? []).map((b) => ({ value: b.id, label: b.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione o bundle"
                />
                )}
              />
            </div>
            <div className="space-y-1.5">
              <Label>Plataforma</Label>
              <Controller
                name="platform_id"
                control={control}
                render={({ field }) => (
                  <SearchableSelect
                  id="platform_id"
                  invalid={!!errors.platform_id}
                  options={(referenceData.platforms ?? []).map((p) => ({ value: p.id, label: p.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione a plataforma"
                />
                )}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="configuration">Configuração</Label>
              <select id="configuration" {...register('configuration')} className={OK_NOK_SELECT}>
                {okNokOptions(initial?.values?.configuration)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="dtc_active_realtime">DTC Ativo Real time</Label>
              <select id="dtc_active_realtime" {...register('dtc_active_realtime')} className={OK_NOK_SELECT}>
                {okNokOptions(initial?.values?.dtc_active_realtime)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="config_notes">Notas</Label>
              <Textarea id="config_notes" rows={2} placeholder="Ex.: porque a configuração não ficou OK" {...register('config_notes')} />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Seção 8: Outros e Validação */}
      <Card>
        <CardHeader>
          <CardTitle>Dados Finais e Validação</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-x-5 gap-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="validation_date">Data de Validação</Label>
              <Input id="validation_date" type="date" {...register('validation_date')} readOnly tabIndex={-1} className="bg-fc-grey-100 text-fc-dark-60" />
              <p className="fc-small text-fc-dark-60">É sempre a data de criação do registo.</p>
            </div>
            <div className="space-y-1.5">
              <Label>Validado Por</Label>
              <Controller
                name="validated_by"
                control={control}
                render={({ field }) => !initial && validator ? (
                  <Input id="validated_by" value={validator.name} readOnly tabIndex={-1} className="bg-fc-grey-100 text-fc-dark-60" />
                ) : (
                  <SearchableSelect
                  id="validated_by"
                  invalid={!!errors.validated_by}
                  options={(referenceData.technicians ?? []).filter((t) => VALID_VALIDATORS.includes(t.name) || t.id === validator?.id || t.id === initial?.values.validated_by).map((t) => ({ value: t.id, label: t.name }))}
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  placeholder="Selecione..."
                />
                )}
              />
              {!initial && (
                <p className="fc-small text-fc-dark-60">
                  {validator ? 'Atribuído pelo seu email de login.' : 'O seu email não está associado a nenhum técnico (Configurações › Técnicos).'}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wow">WOW</Label>
              <Input id="wow" {...register('wow')} />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-5 gap-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="observations">Observações Gerais</Label>
              <Textarea id="observations" {...register('observations')} />
              <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-[10rem_1fr]">
                <div className="space-y-1.5">
                  <Label>Enviar ao suporte?</Label>
                  <Controller
                    name="support_email"
                    control={control}
                    render={({ field }) => (
                      <SearchableSelect id="support_email" options={[{ value: 'Sim', label: 'Sim' }, { value: 'Não', label: 'Não' }]}
                        value={field.value ?? ''} onChange={field.onChange} placeholder="Sim / Não..." />
                    )}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="support_recipients">Email ao suporte</Label>
                  <Input id="support_recipients" value={supportRecipients.join(', ')} readOnly tabIndex={-1} className="bg-fc-grey-100 text-fc-dark-60" />
                </div>
              </div>
              <p className="fc-small text-fc-dark-60">
                {initial?.supportNotified
                  ? 'Já foi enviado ao suporte; ao gravar só é enviado de novo se as Observações Gerais mudarem.'
                  : 'Com "Sim", as Observações Gerais (e o resumo do registo) são enviadas ao suporte ao gravar.'}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="services_status">Serviços Ativo/Desativo</Label>
              <Textarea id="services_status" {...register('services_status')} />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="account_services">Serviços da conta — Driving Behavior / sensor de porta</Label>
            <Input id="account_services" {...register('account_services')} />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t pt-4">
            <div className="space-y-1.5">
              <Label htmlFor="crm_vehicle">Viatura CRM</Label>
              <Input id="crm_vehicle" {...register('crm_vehicle')} />
              <OpenLink name="crm_vehicle" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="contract_addendum">Contrato / Adenda</Label>
              <Input id="contract_addendum" {...register('contract_addendum')} />
              <OpenLink name="contract_addendum" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="zoho_form">Formulário Zoho</Label>
              <Input id="zoho_form" {...register('zoho_form')} />
              <OpenLink name="zoho_form" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ticket">Ticket</Label>
              <Input id="ticket" {...register('ticket')} placeholder="N.º do ticket" />
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="sticky bottom-0 -mx-4 flex justify-end gap-2 border-t border-fc-dark-20 bg-white/95 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
        <Button type="button" variant="inverse" size="lg" onClick={() => router.back()}>
          Cancelar
        </Button>
        <Button type="submit" size="lg" disabled={loading}>
          {loading ? 'A guardar…' : editing ? 'Guardar alterações' : 'Guardar intervenção'}
        </Button>
      </div>
    </form>
  )
}
