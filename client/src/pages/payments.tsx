import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, Clock, Copy, CreditCard, ExternalLink, MessageCircle, Plus, RefreshCw, ShieldCheck, Wallet, XCircle } from 'lucide-react';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { brl, dateTime, whatsappLink } from '../lib/format';
import { useToast } from '../context/app';
import { Badge, Button, Card, Chip, cx, Empty, ErrorBox, Field, Input, Modal, PageHeader, PageLoader, Select, Stat, type Tone } from '../components/ui';
import { Page } from '../components/layout';

export type Charge = {
  id: number; lead_id: number | null; lead_name?: string | null; payer_name?: string; description: string; kind: string; amount: number;
  status: 'pendente' | 'pago' | 'vencido' | 'cancelado' | 'estornado'; method: string | null; due_at: number | null; paid_at: number | null;
  created_at: number; checkout_url: string | null; property_title?: string | null; agent_name?: string | null;
};
type ListResp = { items: Charge[]; ready: boolean; kinds: Record<string, string>; summary: { received_month: number; pending: number; overdue: number } };

export const CHARGE_STATUS: Record<Charge['status'], { label: string; tone: Tone }> = {
  pendente: { label: 'Aguardando', tone: 'warning' },
  pago: { label: 'Pago', tone: 'success' },
  vencido: { label: 'Vencido', tone: 'danger' },
  cancelado: { label: 'Cancelado', tone: 'neutral' },
  estornado: { label: 'Estornado', tone: 'info' },
};
const KINDS: Record<string, string> = { sinal: 'Sinal / arras', entrada: 'Entrada', aluguel: 'Aluguel', caucao: 'Caução', taxa: 'Taxa / serviço', comissao: 'Comissão', outro: 'Outro' };
const firstName = (n: string) => n.trim().split(/\s+/)[0];

function copy(t: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(t);
  const el = document.createElement('textarea');
  el.value = t; document.body.appendChild(el); el.select(); document.execCommand('copy'); el.remove();
  return Promise.resolve();
}

/** Valor com centavos: digitar 150000 mostra R$ 1.500,00. */
function CentsInput({ cents, onChange, invalid }: { cents: string; onChange: (v: string) => void; invalid?: boolean }) {
  const shown = cents ? (Number(cents) / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '';
  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[15px] text-faint">R$</span>
      <Input inputMode="numeric" autoComplete="off" value={shown} invalid={invalid} placeholder="0,00" className="pl-11 tabular-nums"
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').replace(/^0+/, '').slice(0, 12))} />
    </div>
  );
}

/* ============================ Gerar cobrança (CRM) ============================ */
export function ChargeModal({ open, onClose, lead, proposals = [], onDone }: {
  open: boolean; onClose: () => void; onDone: () => void;
  lead: { id: number; name: string; phone: string | null; user_id: number | null };
  proposals?: { id: number; value: number; status: string; property_title: string }[];
}) {
  const toast = useToast();
  const accepted = proposals.find((p) => p.status === 'aceita');
  const [f, setF] = useState({ kind: 'sinal', description: '', cents: '', due_days: '3', proposal_id: '' });
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Charge | null>(null);
  useEffect(() => {
    if (!open) return;
    setCreated(null);
    setF({ kind: 'sinal', description: accepted ? `Sinal — ${accepted.property_title}` : '', cents: '', due_days: '3', proposal_id: accepted ? String(accepted.id) : '' });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    setBusy(true);
    try {
      const c = await api<Charge>('/crm/charges', { body: { lead_id: lead.id, amount: Number(f.cents) / 100, description: f.description, kind: f.kind, due_days: Number(f.due_days), proposal_id: f.proposal_id ? Number(f.proposal_id) : null } });
      setCreated(c);
      onDone();
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const msg = created ? `Olá, ${firstName(lead.name)}! Segue o link para pagamento de ${created.description} (${brl(created.amount)}). Você pode pagar por Pix, cartão ou boleto, com total segurança pelo Mercado Pago:\n${created.checkout_url}` : '';

  return (
    <Modal open={open} onClose={onClose} title={created ? 'Cobrança criada' : `Cobrar ${firstName(lead.name)}`}>
      {created ? (
        <div className="space-y-4">
          <div className="flex items-center gap-3 rounded-2xl bg-success-soft p-4 text-success">
            <CheckCircle2 className="size-6 shrink-0" />
            <p className="text-sm font-medium">Link de {brl(created.amount)} pronto. {lead.user_id ? `${firstName(lead.name)} também recebeu o aviso no app.` : 'Envie para o cliente:'}</p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <a href={lead.phone ? whatsappLink(lead.phone, msg) : undefined} target="_blank" rel="noopener noreferrer"
              className={cx('inline-flex h-11 items-center justify-center gap-2 rounded-full bg-success text-sm font-semibold text-white', !lead.phone && 'pointer-events-none opacity-40')}>
              <MessageCircle className="size-4" />Enviar no WhatsApp
            </a>
            <Button variant="secondary" icon={<Copy className="size-4" />} onClick={() => copy(created.checkout_url!).then(() => toast('Link copiado.'))}>Copiar link</Button>
          </div>
          <Button variant="ghost" className="w-full" onClick={onClose}>Fechar</Button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(KINDS).map(([k, label]) => <Chip key={k} className="h-8 text-[12px]" active={f.kind === k} onClick={() => setF({ ...f, kind: k })}>{label}</Chip>)}
          </div>
          <Field label="Descrição (aparece para o cliente)">
            <Input value={f.description} maxLength={200} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Ex.: Sinal do apartamento no Jardim Europa" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Valor"><CentsInput cents={f.cents} onChange={(v) => setF({ ...f, cents: v })} /></Field>
            <Field label="Vence em">
              <Select value={f.due_days} onChange={(e) => setF({ ...f, due_days: e.target.value })}>
                {[1, 2, 3, 5, 7, 10, 15, 30].map((d) => <option key={d} value={d}>{d} dia(s)</option>)}
              </Select>
            </Field>
          </div>
          {proposals.length > 0 && (
            <Field label="Vincular à proposta (opcional)">
              <Select value={f.proposal_id} onChange={(e) => setF({ ...f, proposal_id: e.target.value })}>
                <option value="">Nenhuma</option>
                {proposals.map((p) => <option key={p.id} value={p.id}>{brl(p.value)} · {p.property_title}</option>)}
              </Select>
            </Field>
          )}
          {accepted && !f.cents && (
            <div className="flex flex-wrap gap-1.5 text-xs text-muted">
              Sugestões de sinal:
              {[5, 10, 20].map((pct) => (
                <button key={pct} type="button" onClick={() => setF({ ...f, cents: String(Math.round(accepted.value * pct)) })} className="rounded-full bg-surface-2 px-2.5 py-1 font-semibold text-text hover:bg-surface-3">
                  {pct}% = {brl(accepted.value * pct / 100)}
                </button>
              ))}
            </div>
          )}
          <p className="flex items-start gap-2 text-[12px] text-faint"><ShieldCheck className="mt-0.5 size-4 shrink-0" />O cliente paga no ambiente seguro do Mercado Pago (Pix, cartão em até 12x ou boleto). A confirmação chega sozinha aqui no CRM.</p>
          <Button className="w-full" size="lg" loading={busy} disabled={!f.description.trim() || Number(f.cents) < 100} onClick={submit} icon={<CreditCard className="size-4" />}>Gerar link de pagamento</Button>
        </div>
      )}
    </Modal>
  );
}

function ChargeRow({ c, onChange, showLead }: { c: Charge; onChange: () => void; showLead?: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const st = CHARGE_STATUS[c.status];
  const refresh = async () => {
    setBusy('r');
    try { const r = await api<{ status: string; found: number }>(`/crm/charges/${c.id}/refresh`, { body: {} }); toast(r.status === 'pago' ? 'Pagamento confirmado!' : r.found ? 'Ainda não aprovado.' : 'Nenhum pagamento feito ainda.', r.status === 'pago' ? 'success' : 'info'); onChange(); }
    catch (e: any) { toast(e.message, 'error'); } finally { setBusy(''); }
  };
  const cancel = async () => {
    if (!confirm('Cancelar esta cobrança? O link para de aceitar pagamentos.')) return;
    setBusy('c');
    try { await api(`/crm/charges/${c.id}/cancel`, { body: {} }); toast('Cobrança cancelada.', 'info'); onChange(); } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(''); }
  };
  return (
    <div className="rounded-2xl bg-surface-2 px-3 py-3 text-sm">
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0">
          <span className="block font-semibold tabular-nums">{brl(c.amount)}</span>
          <span className="block truncate text-xs text-muted">{c.description}</span>
          {showLead && c.lead_id && <Link to={`/crm/leads/${c.lead_id}`} className="text-xs font-medium text-accent">{c.lead_name ?? c.payer_name}</Link>}
          <span className="block text-[11px] text-faint">
            {c.status === 'pago' && c.paid_at ? `Pago ${dateTime(c.paid_at)}${c.method ? ` · ${c.method}` : ''}` : c.due_at ? `Vence ${dateTime(c.due_at)}` : ''}
          </span>
        </span>
        <Badge tone={st.tone}>{st.label}</Badge>
      </div>
      {(c.status === 'pendente' || c.status === 'vencido') && (
        <div className="mt-2 flex flex-wrap gap-1">
          {c.checkout_url && <Button size="sm" variant="ghost" icon={<Copy className="size-3.5" />} onClick={() => copy(c.checkout_url!).then(() => toast('Link copiado.'))}>Link</Button>}
          <Button size="sm" variant="ghost" loading={busy === 'r'} icon={<RefreshCw className="size-3.5" />} onClick={refresh}>Conferir</Button>
          <Button size="sm" variant="ghost" loading={busy === 'c'} icon={<XCircle className="size-3.5" />} className="text-danger" onClick={cancel}>Cancelar</Button>
        </div>
      )}
    </div>
  );
}

/** Cartão de cobranças no detalhe do lead. */
export function LeadCharges({ lead, proposals }: { lead: { id: number; name: string; phone: string | null; user_id: number | null }; proposals: { id: number; value: number; status: string; property_title: string }[] }) {
  const { data, reload } = useApi<ListResp>(`/crm/charges?lead_id=${lead.id}`);
  const [open, setOpen] = useState(false);
  if (!data) return null;
  return (
    <Card className="p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="font-semibold">Cobranças</h3>
        <Button size="sm" variant="secondary" icon={<Wallet className="size-4" />} onClick={() => setOpen(true)} disabled={!data.ready}>Cobrar</Button>
      </div>
      <div className="space-y-2">
        {data.items.map((c) => <ChargeRow key={c.id} c={c} onChange={() => reload(true)} />)}
        {!data.items.length && (
          <p className="py-3 text-center text-sm text-muted">
            {data.ready ? 'Gere um link de pagamento de sinal, aluguel ou taxa.' : 'Ative o Mercado Pago em Integrações para cobrar pelo app.'}
          </p>
        )}
      </div>
      <ChargeModal open={open} onClose={() => setOpen(false)} lead={lead} proposals={proposals} onDone={() => reload(true)} />
    </Card>
  );
}

/* ============================ Página de cobranças (CRM) ============================ */
type LeadOpt = { id: number; name: string; phone: string | null; user_id: number | null };
export function Charges() {
  const { data, error, loading, reload } = useApi<ListResp>('/crm/charges');
  const [filter, setFilter] = useState<'todas' | Charge['status']>('todas');
  const [pick, setPick] = useState(false);
  const [q, setQ] = useState('');
  const leads = useApi<LeadOpt[]>(pick ? `/crm/leads?q=${encodeURIComponent(q)}` : null, [q]);
  const [lead, setLead] = useState<LeadOpt | null>(null);

  if (loading && !data) return <PageLoader />;
  if (error || !data) return <ErrorBox message={error ?? 'Erro'} onRetry={reload} />;
  const items = data.items.filter((c) => filter === 'todas' || c.status === filter);

  return (
    <div className="space-y-6">
      <PageHeader title="Cobranças" subtitle="Sinal, entrada, aluguel e taxas pelo Mercado Pago (Pix, cartão e boleto)"
        actions={<Button icon={<Plus className="size-4" />} disabled={!data.ready} onClick={() => { setLead(null); setPick(true); }}>Nova</Button>} />
      {!data.ready && (
        <Card className="flex flex-wrap items-center gap-3 p-4">
          <CreditCard className="size-5 text-accent" />
          <p className="flex-1 text-sm text-muted">Para cobrar pelo app, conecte sua conta do Mercado Pago.</p>
          <Link to="/crm/integracoes" className="text-sm font-semibold text-accent">Abrir Integrações</Link>
        </Card>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
        <Stat label="Recebido no mês" value={brl(data.summary.received_month)} icon={<CheckCircle2 className="size-4" />} tone="success" />
        <Stat label="A receber" value={brl(data.summary.pending)} icon={<Clock className="size-4" />} tone="warning" />
        <Stat label="Vencidas" value={data.summary.overdue} icon={<XCircle className="size-4" />} tone="danger" />
      </div>
      <div className="no-scrollbar flex gap-1.5 overflow-x-auto">
        {(['todas', 'pendente', 'pago', 'vencido', 'cancelado', 'estornado'] as const).map((s) => (
          <Chip key={s} active={filter === s} onClick={() => setFilter(s)}>{s === 'todas' ? 'Todas' : CHARGE_STATUS[s].label}</Chip>
        ))}
      </div>
      {items.length === 0 ? (
        <Empty icon={<Wallet className="size-6" />} title="Nenhuma cobrança" text="Gere cobranças pelo detalhe do lead ou pelo botão Nova." />
      ) : (
        <div className="grid gap-2 md:grid-cols-2">{items.map((c) => <ChargeRow key={c.id} c={c} showLead onChange={() => reload(true)} />)}</div>
      )}

      <Modal open={pick && !lead} onClose={() => setPick(false)} title="Cobrar qual cliente?">
        <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar lead por nome, telefone ou e-mail" />
        <div className="mt-3 max-h-80 space-y-1 overflow-y-auto">
          {(leads.data ?? []).slice(0, 30).map((l) => (
            <button key={l.id} onClick={() => setLead(l)} className="block w-full rounded-2xl px-3 py-2.5 text-left text-sm hover:bg-surface-2">
              <span className="font-medium">{l.name}</span> <span className="text-xs text-muted">{l.phone}</span>
            </button>
          ))}
        </div>
      </Modal>
      {lead && <ChargeModal open onClose={() => { setLead(null); setPick(false); }} lead={lead} onDone={() => reload(true)} />}
    </div>
  );
}

/* ============================ Área do cliente ============================ */
export function MyPayments() {
  const { data, error, loading, reload } = useApi<Charge[]>('/me/charges');
  const [params, setParams] = useSearchParams();
  const back = params.get('status');
  useEffect(() => {
    if (!back) return;
    const t = setTimeout(() => reload(true), 3000);
    return () => clearTimeout(t);
  }, [back, reload]);

  return (
    <Page>
      <PageHeader title="Pagamentos" subtitle="Sinal, aluguel e taxas com segurança pelo Mercado Pago" back />
      {back && (
        <Card className={cx('mb-4 flex items-center gap-3 p-4', back === 'pago' ? 'text-success' : back === 'falhou' ? 'text-danger' : 'text-warning')}>
          {back === 'pago' ? <CheckCircle2 className="size-5" /> : back === 'falhou' ? <XCircle className="size-5" /> : <Clock className="size-5" />}
          <p className="flex-1 text-sm font-medium">
            {back === 'pago' ? 'Pagamento aprovado! Obrigado.' : back === 'falhou' ? 'O pagamento não foi concluído. Você pode tentar de novo.' : 'Pagamento em processamento. Avisaremos quando for confirmado (boleto pode levar até 2 dias úteis).'}
          </p>
          <button onClick={() => setParams({})} className="text-xs text-muted">Fechar</button>
        </Card>
      )}
      {loading && !data ? <PageLoader /> : error || !data ? <ErrorBox message={error ?? 'Erro'} onRetry={reload} /> : data.length === 0 ? (
        <Empty icon={<Wallet className="size-6" />} title="Nenhum pagamento" text="Quando seu corretor gerar uma cobrança, ela aparece aqui." />
      ) : (
        <div className="space-y-3">
          {data.map((c) => {
            const st = CHARGE_STATUS[c.status];
            return (
              <Card key={c.id} className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xl font-semibold tabular-nums">{brl(c.amount)}</p>
                    <p className="text-sm">{c.description}</p>
                    <p className="text-xs text-muted">{KINDS[c.kind] ?? c.kind}{c.agent_name ? ` · ${c.agent_name}` : ''}</p>
                    <p className="mt-1 text-[11px] text-faint">{c.status === 'pago' && c.paid_at ? `Pago em ${dateTime(c.paid_at)}${c.method ? ` · ${c.method}` : ''}` : c.due_at ? `Vence ${dateTime(c.due_at)}` : ''}</p>
                  </div>
                  <Badge tone={st.tone}>{st.label}</Badge>
                </div>
                {c.status === 'pendente' && c.checkout_url && (
                  <a href={c.checkout_url} target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary text-[15px] font-semibold text-primary-ink">
                    Pagar agora <ExternalLink className="size-4" />
                  </a>
                )}
                {c.status === 'vencido' && <p className="mt-3 text-[13px] text-danger">Prazo encerrado. Fale com seu corretor para gerar um novo link.</p>}
              </Card>
            );
          })}
          <p className="flex items-center justify-center gap-2 pt-2 text-[12px] text-faint"><ShieldCheck className="size-4" />Pagamento processado pelo Mercado Pago. Não guardamos dados do seu cartão.</p>
        </div>
      )}
    </Page>
  );
}
