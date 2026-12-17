import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, Bot, CalendarClock, ClipboardCheck, History, MessageCircle, Pencil, Plus, Sparkles, Tag, Thermometer, Trash2, Workflow } from 'lucide-react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { relative, SOURCE_LABEL, STAGE_LABEL, STAGES } from '../../lib/format';
import { useToast } from '../../context/app';
import { Badge, Button, Card, Chip, cx, Empty, ErrorBox, Field, Input, Modal, PageHeader, PageLoader, Select, Textarea, Toggle } from '../../components/ui';
import { VARIABLES } from './engage';

type Trigger = 'lead.created' | 'lead.stage_changed' | 'lead.message_received' | 'lead.no_contact' | 'visit.scheduled' | 'proposal.created' | 'proposal.accepted' | 'payment.paid';
type Conditions = { stage_to?: string; sources?: string[]; temperatures?: string[]; interests?: string[]; days?: number };
type Action =
  | { type: 'notify_agent'; text?: string }
  | { type: 'create_task'; title: string; due_hours: number; priority?: 'alta' | 'media' | 'baixa' }
  | { type: 'schedule_followup'; hours: number; note?: string }
  | { type: 'send_message'; channel: 'app' | 'email' | 'whatsapp_api'; text: string; subject?: string }
  | { type: 'set_stage'; stage: string }
  | { type: 'set_temperature'; temperature: 'quente' | 'morno' | 'frio' };
type Rule = { id?: number; name: string; enabled: boolean; trigger: Trigger; conditions: Conditions; actions: Action[]; runs?: number; last_run_at?: number | null };
type Resp = { items: Rule[]; email_enabled: boolean; whatsapp_api: boolean };
type Run = { id: number; lead_id: number | null; lead_name: string | null; ok: number; detail: string; created_at: number };

const TRIGGER_LABEL: Record<Trigger, string> = {
  'lead.created': 'Chegou um lead novo',
  'lead.stage_changed': 'Lead mudou de etapa no funil',
  'lead.no_contact': 'Lead ficou sem contato',
  'lead.message_received': 'Cliente mandou mensagem no WhatsApp',
  'visit.scheduled': 'Visita foi agendada',
  'proposal.created': 'Proposta foi feita',
  'proposal.accepted': 'Proposta foi aceita (negócio fechado)',
  'payment.paid': 'Pagamento foi confirmado',
};
const ACTION_LABEL: Record<Action['type'], string> = {
  notify_agent: 'Avisar o corretor',
  create_task: 'Criar tarefa',
  schedule_followup: 'Marcar follow-up',
  send_message: 'Enviar mensagem ao cliente',
  set_stage: 'Mudar etapa do funil',
  set_temperature: 'Mudar temperatura',
};
const ACTION_ICON: Record<Action['type'], typeof Bell> = {
  notify_agent: Bell, create_task: ClipboardCheck, schedule_followup: CalendarClock, send_message: MessageCircle, set_stage: Workflow, set_temperature: Thermometer,
};
const CHANNEL_LABEL = { app: 'Chat do app', email: 'E-mail', whatsapp_api: 'WhatsApp automático' };
const TEMP_LABEL = { quente: 'Quente', morno: 'Morno', frio: 'Frio' };
const SOURCES = ['site', 'app', 'whatsapp', 'instagram', 'facebook', 'portal', 'indicacao', 'telefone', 'captacao', 'placa', 'integracao'];

function newAction(type: Action['type']): Action {
  switch (type) {
    case 'notify_agent': return { type, text: '' };
    case 'create_task': return { type, title: 'Ligar para {nome}', due_hours: 2, priority: 'media' };
    case 'schedule_followup': return { type, hours: 24, note: '' };
    case 'send_message': return { type, channel: 'app', text: 'Olá, {nome}! ' };
    case 'set_stage': return { type, stage: 'contato' };
    case 'set_temperature': return { type, temperature: 'quente' };
  }
}

const hoursText = (h: number) => (h < 1 ? `${Math.round(h * 60)} min` : h < 24 ? `${h}h` : `${Math.round(h / 24)} dia(s)`);
function describeAction(a: Action) {
  switch (a.type) {
    case 'notify_agent': return 'avisar o corretor';
    case 'create_task': return `criar tarefa “${a.title}” (prazo ${hoursText(a.due_hours)})`;
    case 'schedule_followup': return `marcar follow-up em ${hoursText(a.hours)}`;
    case 'send_message': return `enviar mensagem (${CHANNEL_LABEL[a.channel]})`;
    case 'set_stage': return `mover para ${STAGE_LABEL[a.stage]}`;
    case 'set_temperature': return `marcar como ${TEMP_LABEL[a.temperature].toLowerCase()}`;
  }
}
function describeTrigger(r: Rule) {
  const c = r.conditions;
  let t = TRIGGER_LABEL[r.trigger];
  if (r.trigger === 'lead.stage_changed' && c.stage_to) t = `Lead foi para “${STAGE_LABEL[c.stage_to]}”`;
  if (r.trigger === 'lead.no_contact') t = `Lead ficou ${c.days ?? 3} dia(s) sem contato`;
  const extra = [
    c.sources?.length ? `origem: ${c.sources.map((s) => SOURCE_LABEL[s] ?? s).join(', ')}` : '',
    c.temperatures?.length ? `temperatura: ${c.temperatures.map((s) => TEMP_LABEL[s as keyof typeof TEMP_LABEL]).join(', ')}` : '',
  ].filter(Boolean).join(' · ');
  return extra ? `${t} (${extra})` : t;
}

/** Regras prontas para ativar com um toque. */
const SUGGESTIONS: (Rule & { why: string })[] = [
  {
    name: 'Lead novo: tarefa de primeiro contato', enabled: true, trigger: 'lead.created', conditions: {},
    actions: [{ type: 'create_task', title: 'Primeiro contato com {nome}', due_hours: 1, priority: 'alta' }],
    why: 'Quem responde em até 1 hora vende muito mais. Cria a tarefa na agenda do corretor.',
  },
  {
    name: 'Boas-vindas no app', enabled: true, trigger: 'lead.created', conditions: { sources: ['app'] },
    actions: [{ type: 'send_message', channel: 'app', text: 'Olá, {nome}! Aqui é {corretor}, da Walisson Imóveis. Vi seu interesse e já estou separando as informações para você. Qual o melhor horário para conversarmos?' }],
    why: 'O cliente que veio pelo app recebe uma mensagem do corretor na hora.',
  },
  {
    name: 'Lead parado há 3 dias', enabled: true, trigger: 'lead.no_contact', conditions: { days: 3 },
    actions: [{ type: 'notify_agent', text: '{nome_completo} está há 3 dias sem contato.' }, { type: 'schedule_followup', hours: 1, note: 'Retomar contato (lead parado)' }],
    why: 'Ninguém fica esquecido: o corretor é avisado e o follow-up é marcado.',
  },
  {
    name: 'Visita agendada: confirmação', enabled: true, trigger: 'visit.scheduled', conditions: {},
    actions: [{ type: 'create_task', title: 'Confirmar visita com {nome} no dia anterior', due_hours: 12 }, { type: 'set_temperature', temperature: 'quente' }],
    why: 'Diminui as faltas nas visitas e marca o lead como quente.',
  },
  {
    name: 'Negócio fechado: próximos passos', enabled: true, trigger: 'proposal.accepted', conditions: {},
    actions: [{ type: 'create_task', title: 'Preparar contrato e cobrança do sinal — {nome}', due_hours: 24, priority: 'alta' }, { type: 'notify_agent', text: 'Proposta aceita! Hora do contrato.' }],
    why: 'Assim que a proposta é aceita, a documentação já entra na agenda.',
  },
  {
    name: 'Pagamento confirmado: agradecer', enabled: true, trigger: 'payment.paid', conditions: {},
    actions: [{ type: 'send_message', channel: 'app', text: 'Recebemos seu pagamento, {nome}! Muito obrigado pela confiança. Qualquer dúvida, é só chamar.' }, { type: 'notify_agent', text: 'Pagamento recebido.' }],
    why: 'O cliente recebe a confirmação e o corretor fica sabendo na hora.',
  },
  {
    name: 'Lead perdido: tentar de novo em 30 dias', enabled: true, trigger: 'lead.stage_changed', conditions: { stage_to: 'perdido' },
    actions: [{ type: 'create_task', title: 'Reativar contato com {nome} (perdido há 30 dias)', due_hours: 720, priority: 'baixa' }],
    why: 'Muita gente volta a procurar depois. Lembra o corretor de tentar de novo.',
  },
];

/* ============================ Editor ============================ */
function MultiChips({ options, value, onChange, label }: { options: { value: string; label: string }[]; value: string[] | undefined; onChange: (v: string[]) => void; label: string }) {
  const v = value ?? [];
  return (
    <div>
      <span className="mb-1.5 block text-[13px] font-medium text-muted">{label} <span className="text-faint">(vazio = qualquer)</span></span>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <Chip key={o.value} className="h-8 text-[12px]" active={v.includes(o.value)} onClick={() => onChange(v.includes(o.value) ? v.filter((x) => x !== o.value) : [...v, o.value])}>{o.label}</Chip>
        ))}
      </div>
    </div>
  );
}

function ActionEditor({ a, onChange, onRemove, meta }: { a: Action; onChange: (a: Action) => void; onRemove: () => void; meta: Resp }) {
  const Icon = ACTION_ICON[a.type];
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-center gap-2">
        <span className="grid size-8 place-items-center rounded-xl bg-accent-soft text-accent"><Icon className="size-4" /></span>
        <span className="flex-1 text-[14px] font-semibold">{ACTION_LABEL[a.type]}</span>
        <button type="button" onClick={onRemove} className="grid size-8 place-items-center rounded-full text-muted hover:bg-surface-2 hover:text-danger" aria-label="Remover ação"><Trash2 className="size-4" /></button>
      </div>
      {a.type === 'notify_agent' && <Input value={a.text ?? ''} maxLength={300} onChange={(e) => onChange({ ...a, text: e.target.value })} placeholder="Texto do aviso (opcional)" />}
      {a.type === 'create_task' && (
        <div className="grid gap-3 sm:grid-cols-[1fr_140px_130px]">
          <Input value={a.title} maxLength={200} onChange={(e) => onChange({ ...a, title: e.target.value })} placeholder="Ex.: Ligar para {nome}" />
          <Select value={a.due_hours} onChange={(e) => onChange({ ...a, due_hours: Number(e.target.value) })}>
            {[0, 1, 2, 4, 12, 24, 48, 72, 168, 720].map((h) => <option key={h} value={h}>{h === 0 ? 'Agora' : `Em ${hoursText(h)}`}</option>)}
          </Select>
          <Select value={a.priority ?? 'media'} onChange={(e) => onChange({ ...a, priority: e.target.value as 'alta' })}>
            <option value="alta">Prioridade alta</option><option value="media">Média</option><option value="baixa">Baixa</option>
          </Select>
        </div>
      )}
      {a.type === 'schedule_followup' && (
        <div className="grid gap-3 sm:grid-cols-[160px_1fr]">
          <Select value={a.hours} onChange={(e) => onChange({ ...a, hours: Number(e.target.value) })}>
            {[0.25, 1, 2, 4, 24, 48, 72, 168, 720].map((h) => <option key={h} value={h}>Em {hoursText(h)}</option>)}
          </Select>
          <Input value={a.note ?? ''} maxLength={300} onChange={(e) => onChange({ ...a, note: e.target.value })} placeholder="Anotação (opcional)" />
        </div>
      )}
      {a.type === 'send_message' && (
        <>
          <div className="flex flex-wrap gap-1.5">
            {(['app', 'email', 'whatsapp_api'] as const).map((c) => {
              const off = (c === 'email' && !meta.email_enabled) || (c === 'whatsapp_api' && !meta.whatsapp_api);
              return <Chip key={c} className="h-8 text-[12px]" active={a.channel === c} onClick={() => onChange({ ...a, channel: c })}>{CHANNEL_LABEL[c]}{off ? ' (inativo)' : ''}</Chip>;
            })}
          </div>
          {a.channel === 'email' && <Input value={a.subject ?? ''} maxLength={100} onChange={(e) => onChange({ ...a, subject: e.target.value })} placeholder="Assunto do e-mail" />}
          <Textarea value={a.text} maxLength={2000} onChange={(e) => onChange({ ...a, text: e.target.value })} className="min-h-24" />
          <div className="flex flex-wrap gap-1.5 text-xs text-muted">
            Inserir:
            {VARIABLES.map((v) => <button key={v.key} type="button" title={v.label} onClick={() => onChange({ ...a, text: `${a.text}${/\s$/.test(a.text) || !a.text ? '' : ' '}${v.key}` })} className="rounded-full bg-surface-2 px-2.5 py-1 font-mono text-[11px] text-text hover:bg-surface-3">{v.key}</button>)}
          </div>
          <p className="text-[11px] text-faint">
            {a.channel === 'app' && 'Chega no chat do app e como notificação no celular (só para quem tem conta).'}
            {a.channel === 'email' && (meta.email_enabled ? 'Enviado para o e-mail do lead.' : 'E-mail ainda não está ativado no servidor.')}
            {a.channel === 'whatsapp_api' && (meta.whatsapp_api ? 'Sai do número da imobiliária. A Meta só entrega até 24h depois da última mensagem do cliente.' : 'Ative o WhatsApp Business em Integrações.')}
            {' '}Quem pediu para não receber mensagens é pulado.
          </p>
        </>
      )}
      {a.type === 'set_stage' && (
        <Select value={a.stage} onChange={(e) => onChange({ ...a, stage: e.target.value })}>
          {STAGES.map((s) => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}
        </Select>
      )}
      {a.type === 'set_temperature' && (
        <div className="flex gap-1.5">
          {(['quente', 'morno', 'frio'] as const).map((t) => <Chip key={t} className="h-8 text-[12px]" active={a.temperature === t} onClick={() => onChange({ ...a, temperature: t })}>{TEMP_LABEL[t]}</Chip>)}
        </div>
      )}
    </Card>
  );
}

function RuleEditor({ initial, meta, onClose, onSaved }: { initial: Rule; meta: Resp; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [r, setR] = useState<Rule>(() => JSON.parse(JSON.stringify(initial)));
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const setC = (c: Partial<Conditions>) => setR({ ...r, conditions: { ...r.conditions, ...c } });
  const leadTrigger = r.trigger !== 'payment.paid';

  const save = async () => {
    setBusy(true);
    try {
      const body = { name: r.name, enabled: r.enabled, trigger: r.trigger, conditions: r.conditions, actions: r.actions };
      if (r.id) await api(`/crm/automations/${r.id}`, { method: 'PUT', body });
      else await api('/crm/automations', { body });
      toast(r.enabled ? 'Automação ativada.' : 'Automação salva (desligada).');
      onSaved();
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} wide title={r.id ? 'Editar automação' : 'Nova automação'}>
      <div className="space-y-5">
        <Field label="Nome"><Input value={r.name} maxLength={80} onChange={(e) => setR({ ...r, name: e.target.value })} placeholder="Ex.: Boas-vindas ao lead do Instagram" /></Field>

        <section className="space-y-3 rounded-3xl border border-line bg-surface p-4">
          <p className="text-sm font-semibold uppercase tracking-wide text-accent">Quando</p>
          <Select value={r.trigger} onChange={(e) => setR({ ...r, trigger: e.target.value as Trigger })}>
            {(Object.keys(TRIGGER_LABEL) as Trigger[]).map((t) => <option key={t} value={t}>{TRIGGER_LABEL[t]}</option>)}
          </Select>
          {r.trigger === 'lead.stage_changed' && (
            <Field label="Para qual etapa">
              <Select value={r.conditions.stage_to ?? ''} onChange={(e) => setC({ stage_to: e.target.value || undefined })}>
                <option value="">Qualquer etapa</option>
                {STAGES.map((s) => <option key={s} value={s}>{STAGE_LABEL[s]}</option>)}
              </Select>
            </Field>
          )}
          {r.trigger === 'lead.no_contact' && (
            <Field label="Dias sem contato" hint="Conta ligações, WhatsApp, e-mails, reuniões e visitas registradas. Cada lead entra uma vez por período.">
              <Select value={r.conditions.days ?? 3} onChange={(e) => setC({ days: Number(e.target.value) })}>
                {[1, 2, 3, 5, 7, 10, 15, 30, 60, 90].map((d) => <option key={d} value={d}>{d} dia(s)</option>)}
              </Select>
            </Field>
          )}
          {r.trigger === 'lead.message_received' && !meta.whatsapp_api && <p className="text-[12px] text-warning">Precisa do WhatsApp Business ativado em Integrações.</p>}
        </section>

        {leadTrigger && (
          <section className="space-y-4 rounded-3xl border border-line bg-surface p-4">
            <p className="text-sm font-semibold uppercase tracking-wide text-accent">Só se o lead (opcional)</p>
            <MultiChips label="Veio de" options={SOURCES.map((s) => ({ value: s, label: SOURCE_LABEL[s] ?? s }))} value={r.conditions.sources} onChange={(v) => setC({ sources: v.length ? v : undefined })} />
            <MultiChips label="Temperatura" options={(['quente', 'morno', 'frio'] as const).map((t) => ({ value: t, label: TEMP_LABEL[t] }))} value={r.conditions.temperatures} onChange={(v) => setC({ temperatures: v.length ? v : undefined })} />
            <MultiChips label="Interesse" options={[{ value: 'compra', label: 'Compra' }, { value: 'aluguel', label: 'Aluguel' }, { value: 'venda', label: 'Vender imóvel' }, { value: 'temporada', label: 'Temporada' }]} value={r.conditions.interests} onChange={(v) => setC({ interests: v.length ? v : undefined })} />
          </section>
        )}

        <section className="space-y-3">
          <p className="text-sm font-semibold uppercase tracking-wide text-accent">Então</p>
          {r.actions.map((a, i) => (
            <ActionEditor key={i} a={a} meta={meta}
              onChange={(na) => setR({ ...r, actions: r.actions.map((x, j) => (j === i ? na : x)) })}
              onRemove={() => setR({ ...r, actions: r.actions.filter((_, j) => j !== i) })} />
          ))}
          {adding ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {(Object.keys(ACTION_LABEL) as Action['type'][]).map((t) => {
                const Icon = ACTION_ICON[t];
                return (
                  <button key={t} type="button" onClick={() => { setR({ ...r, actions: [...r.actions, newAction(t)] }); setAdding(false); }}
                    className="flex items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-3 text-left text-[14px] hover:border-accent">
                    <Icon className="size-4 text-accent" />{ACTION_LABEL[t]}
                  </button>
                );
              })}
            </div>
          ) : (
            <Button variant="outline" className="w-full" icon={<Plus className="size-4" />} onClick={() => setAdding(true)} disabled={r.actions.length >= 10}>Adicionar ação</Button>
          )}
        </section>

        <Card className="p-4"><Toggle checked={r.enabled} onChange={(v) => setR({ ...r, enabled: v })} label="Automação ligada" /></Card>
        <Button className="w-full" size="lg" loading={busy} disabled={!r.name.trim() || !r.actions.length} onClick={save}>Salvar automação</Button>
      </div>
    </Modal>
  );
}

function RunsModal({ rule, onClose }: { rule: Rule; onClose: () => void }) {
  const { data, loading } = useApi<Run[]>(`/crm/automations/${rule.id}/runs`);
  return (
    <Modal open onClose={onClose} title={`Histórico — ${rule.name}`} wide>
      {loading ? <PageLoader /> : !data?.length ? (
        <p className="text-[14px] text-muted">Ainda não rodou. Quando o gatilho acontecer, cada execução aparece aqui.</p>
      ) : (
        <ul className="divide-y divide-line rounded-2xl border border-line bg-surface">
          {data.map((r) => (
            <li key={r.id} className="flex items-start gap-3 px-4 py-3 text-[13px]">
              <span className={cx('mt-1.5 size-2 shrink-0 rounded-full', r.ok ? 'bg-success' : 'bg-danger')} />
              <div className="min-w-0 flex-1">
                {r.lead_id ? <Link to={`/crm/leads/${r.lead_id}`} onClick={onClose} className="font-semibold hover:text-accent">{r.lead_name ?? `Lead #${r.lead_id}`}</Link> : <b>—</b>}
                <p className="break-words text-muted">{r.detail}</p>
              </div>
              <span className="shrink-0 text-faint">{relative(r.created_at)}</span>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/* ============================ Página ============================ */
export function Automations() {
  const toast = useToast();
  const { data, error, loading, reload } = useApi<Resp>('/crm/automations');
  const [editing, setEditing] = useState<Rule | null>(null);
  const [history, setHistory] = useState<Rule | null>(null);

  if (loading && !data) return <PageLoader />;
  if (error || !data) return <ErrorBox message={error ?? 'Erro'} onRetry={reload} />;
  const used = new Set(data.items.map((r) => r.name));
  const suggestions = SUGGESTIONS.filter((s) => !used.has(s.name));

  const toggle = async (r: Rule, enabled: boolean) => {
    try { await api(`/crm/automations/${r.id}`, { method: 'PATCH', body: { enabled } }); reload(true); } catch (e: any) { toast(e.message, 'error'); }
  };
  const remove = async (r: Rule) => {
    if (!confirm(`Excluir a automação “${r.name}”?`)) return;
    try { await api(`/crm/automations/${r.id}`, { method: 'DELETE' }); toast('Automação excluída.'); reload(true); } catch (e: any) { toast(e.message, 'error'); }
  };
  const adopt = async (s: Rule) => {
    try { await api('/crm/automations', { body: { name: s.name, enabled: true, trigger: s.trigger, conditions: s.conditions, actions: s.actions } }); toast(`“${s.name}” ativada.`); reload(true); } catch (e: any) { toast(e.message, 'error'); }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Automações"
        subtitle="Quando algo acontecer, o app faz o trabalho repetitivo sozinho."
        actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing({ name: '', enabled: true, trigger: 'lead.created', conditions: {}, actions: [newAction('create_task')] })}>Nova</Button>}
      />

      {data.items.length === 0 ? (
        <Empty icon={<Bot className="size-6" />} title="Nenhuma automação ainda" text="Comece por uma sugestão abaixo ou crie a sua." />
      ) : (
        <div className="space-y-3">
          {data.items.map((r) => (
            <Card key={r.id} className={cx('p-4 sm:p-5', !r.enabled && 'opacity-70')}>
              <div className="flex items-start gap-3">
                <span className={cx('grid size-10 shrink-0 place-items-center rounded-2xl', r.enabled ? 'bg-accent-soft text-accent' : 'bg-surface-3 text-muted')}><Workflow className="size-5" /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold">{r.name}</h3>
                    {!r.enabled && <Badge>Desligada</Badge>}
                  </div>
                  <p className="mt-1 text-[13px] text-muted"><b className="text-text">Quando:</b> {describeTrigger(r)}</p>
                  <p className="text-[13px] text-muted"><b className="text-text">Então:</b> {r.actions.map(describeAction).join(', ')}</p>
                  <p className="mt-1.5 text-[12px] text-faint">{r.runs ? `Rodou ${r.runs} vez(es) · última ${relative(r.last_run_at!)}` : 'Ainda não rodou'}</p>
                </div>
                <Toggle checked={r.enabled} onChange={(v) => toggle(r, v)} />
              </div>
              <div className="mt-3 flex flex-wrap gap-1 border-t border-line pt-3">
                <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={() => setEditing(r)}>Editar</Button>
                <Button size="sm" variant="ghost" icon={<History className="size-3.5" />} onClick={() => setHistory(r)}>Histórico</Button>
                <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} className="text-danger" onClick={() => remove(r)}>Excluir</Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      {suggestions.length > 0 && (
        <section>
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-accent"><Sparkles className="size-4" />Sugestões prontas</h2>
          <div className="grid gap-3 md:grid-cols-2">
            {suggestions.map((s) => (
              <Card key={s.name} className="flex flex-col gap-3 p-4">
                <div>
                  <h3 className="font-semibold">{s.name}</h3>
                  <p className="mt-1 text-[13px] leading-relaxed text-muted">{s.why}</p>
                  <p className="mt-2 flex flex-wrap items-center gap-1 text-[12px] text-faint"><Tag className="size-3" />{describeTrigger(s)} → {s.actions.map(describeAction).join(', ')}</p>
                </div>
                <div className="mt-auto flex gap-2">
                  <Button size="sm" onClick={() => adopt(s)}>Ativar</Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing({ ...s })}>Ajustar antes</Button>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}

      {editing && <RuleEditor initial={editing} meta={data} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(true); }} />}
      {history && <RunsModal rule={history} onClose={() => setHistory(null)} />}
    </div>
  );
}
