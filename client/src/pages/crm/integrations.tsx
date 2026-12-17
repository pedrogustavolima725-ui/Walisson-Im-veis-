import { useEffect, useState, type ReactNode } from 'react';
import { Activity, BarChart3, Check, Copy, CreditCard, ExternalLink, QrCode, Globe, Link2, MessageCircle, RefreshCw, Trash2, Webhook, Zap } from 'lucide-react';
import { api } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { relative } from '../../lib/format';
import { useToast } from '../../context/app';
import { Badge, Button, Card, cx, ErrorBox, Field, Input, Modal, PageHeader, PageLoader, Select, Toggle } from '../../components/ui';

type Key = 'whatsapp' | 'meta' | 'planorapay' | 'pagamentos' | 'portais' | 'webhook' | 'tracking';
type Log = { id: number; direction: 'entrada' | 'saida'; ok: number; summary: string; created_at: number };
type Item = { key: Key; enabled: boolean; config: Record<string, any>; updated_at: number | null; broken: boolean; urls: Record<string, string | null>; logs: Log[] };
type Resp = { items: Item[]; app_url: string; secure_key: boolean };

type FieldDef = { name: string; label: string; secret?: boolean; hint?: string; placeholder?: string; options?: { value: string; label: string }[]; number?: boolean; bool?: boolean };
type CopyDef = { label: string; from: 'url' | 'config'; name: string; regen?: boolean; hint?: string };
type Def = { title: string; tagline: string; icon: ReactNode; color: string; steps: ReactNode[]; fields: FieldDef[]; copies: CopyDef[]; note?: ReactNode; docs?: { label: string; href: string } };

export const EVENT_LABEL: Record<string, string> = {
  'lead.created': 'Novo lead',
  'lead.stage_changed': 'Lead mudou de etapa',
  'lead.message_received': 'Mensagem recebida no WhatsApp',
  'visit.scheduled': 'Visita agendada',
  'proposal.created': 'Proposta criada',
  'proposal.accepted': 'Proposta aceita (venda/locação fechada)',
  'payment.paid': 'Pagamento confirmado',
};

const DEFS: Record<Key, Def> = {
  whatsapp: {
    title: 'WhatsApp Business',
    tagline: 'Mensagens recebidas viram lead e você responde pelo CRM sem abrir o celular.',
    icon: <MessageCircle className="size-5" />,
    color: 'bg-[#25D366]/15 text-[#25D366]',
    steps: [
      <>Entre em <b>developers.facebook.com</b>, crie um app do tipo <b>Empresa</b> e adicione o produto <b>WhatsApp</b>.</>,
      <>Em <b>WhatsApp › Configuração da API</b>, copie o <b>ID do número de telefone</b> e cole abaixo.</>,
      <>Gere um <b>token permanente</b>: Configurações do negócio › Usuários do sistema › Gerar token, com as permissões <i>whatsapp_business_messaging</i> e <i>whatsapp_business_management</i>.</>,
      <>Em <b>Configurações do app › Básico</b>, copie a <b>Chave secreta do app</b>.</>,
      <>Salve aqui. Depois, em <b>WhatsApp › Configuração › Webhook</b>, cole a <b>URL de retorno</b> e o <b>token de verificação</b> abaixo e assine o campo <b>messages</b>.</>,
    ],
    fields: [
      { name: 'phone_number_id', label: 'ID do número de telefone', placeholder: 'Ex.: 109876543210987' },
      { name: 'waba_id', label: 'ID da conta do WhatsApp Business (opcional)' },
      { name: 'access_token', label: 'Token de acesso permanente', secret: true },
      { name: 'app_secret', label: 'Chave secreta do app', secret: true, hint: 'Usada para conferir que as mensagens vêm mesmo da Meta.' },
    ],
    copies: [
      { label: 'URL de retorno (Callback URL)', from: 'url', name: 'callback_url' },
      { label: 'Token de verificação', from: 'config', name: 'verify_token', regen: true },
    ],
    note: <>Responder um cliente em até <b>24 horas</b> depois que ele mandou mensagem é gratuito. Fora desse prazo a Meta só deixa enviar <b>modelos aprovados</b> (cobrados por ela). Seu número continua funcionando no app WhatsApp Business se você usar o <b>modo coexistência</b>.</>,
    docs: { label: 'Guia oficial da Meta', href: 'https://developers.facebook.com/docs/whatsapp/cloud-api/get-started' },
  },
  meta: {
    title: 'Facebook e Instagram (Lead Ads)',
    tagline: 'Quem preenche o formulário do seu anúncio cai direto no funil, com corretor e lembrete.',
    icon: <Zap className="size-5" />,
    color: 'bg-[#1877F2]/15 text-[#1877F2]',
    steps: [
      <>No mesmo app da Meta (ou um novo), adicione o produto <b>Webhooks</b> e escolha o objeto <b>Page</b>.</>,
      <>Cole a <b>URL de retorno</b> e o <b>token de verificação</b> abaixo e assine o campo <b>leadgen</b>.</>,
      <>Gere um <b>token de acesso da Página</b> com as permissões <i>leads_retrieval</i>, <i>pages_manage_metadata</i>, <i>pages_show_list</i> e <i>pages_read_engagement</i>.</>,
      <>No <b>Explorador da Graph API</b>, envie <code>POST /ID-DA-PÁGINA/subscribed_apps?subscribed_fields=leadgen</code> para ligar a página ao app.</>,
      <>Use a <b>Ferramenta de teste de anúncios de cadastro</b> da Meta para mandar um lead de teste e veja ele chegar no registro abaixo.</>,
    ],
    fields: [
      { name: 'page_id', label: 'ID da página (opcional)' },
      { name: 'page_access_token', label: 'Token de acesso da página', secret: true },
      { name: 'app_secret', label: 'Chave secreta do app', secret: true },
    ],
    copies: [
      { label: 'URL de retorno (Callback URL)', from: 'url', name: 'callback_url' },
      { label: 'Token de verificação', from: 'config', name: 'verify_token', regen: true },
    ],
    note: <>Os anúncios do Instagram usam a mesma integração: o lead chega marcado como <b>Instagram</b> ou <b>Facebook</b> automaticamente.</>,
    docs: { label: 'Guia oficial de Lead Ads', href: 'https://developers.facebook.com/docs/marketing-api/guides/lead-ads/' },
  },
  planorapay: {
    title: 'PlanoraPay (Pix)',
    tagline: 'Gateway principal: cobre sinal, aluguel e taxas por Pix. O cliente abre o link, informa o CPF e paga; a confirmação é automática.',
    icon: <QrCode className="size-5" />,
    color: 'bg-accent-soft text-accent',
    steps: [
      <>Entre no painel do <b>PlanoraPay</b> e abra <b>Integração › Chaves de API</b>. Crie uma chave com as permissões <b>cobrancas:criar</b>, <b>cobrancas:ler</b> e <b>conta:ler</b>.</>,
      <>Cole a chave abaixo. Use <code>pp_live_</code> para cobrar de verdade ou <code>pp_test_</code> para testar com Pix simulado.</>,
      <>Em <b>Integração › Webhooks</b>, cadastre a <b>URL do webhook</b> abaixo e copie o segredo <code>whsec_</code> para o campo “Segredo do webhook”.</>,
      <>Salve e toque em <b>Testar conexão</b>. No PlanoraPay, use <b>Enviar teste</b> no webhook: o aviso aparece no registro abaixo.</>,
    ],
    fields: [
      { name: 'api_key', label: 'Chave de API', secret: true, placeholder: 'pp_live_…' },
      { name: 'webhook_secret', label: 'Segredo do webhook', secret: true, placeholder: 'whsec_…' },
    ],
    copies: [{ label: 'URL do webhook', from: 'url', name: 'webhook_url' }],
    note: <>Cada Pix vale 60 minutos, por isso o cliente recebe um link do app (válido até o vencimento da cobrança) e o Pix é gerado quando ele abre. O PlanoraPay pede o CPF do pagador; o cliente informa na própria página. Quando o PlanoraPay está ativo, ele é usado em todas as novas cobranças.</>,
  },
  pagamentos: {
    title: 'Pagamentos (Mercado Pago)',
    tagline: 'Cobre sinal, entrada, aluguel e taxas por Pix, cartão em até 12x ou boleto, com confirmação automática.',
    icon: <CreditCard className="size-5" />,
    color: 'bg-[#00B1EA]/15 text-[#00B1EA]',
    steps: [
      <>Entre em <b>mercadopago.com.br/developers</b> com a conta da imobiliária e abra <b>Suas integrações › Criar aplicação</b> (tipo <b>Pagamentos on-line</b>, produto <b>Checkout Pro</b>).</>,
      <>Em <b>Credenciais de produção</b>, copie o <b>Access Token</b> (começa com <code>APP_USR-</code>) e cole abaixo. Para testar sem dinheiro real, use as credenciais de teste (<code>TEST-</code>).</>,
      <>Em <b>Webhooks › Configurar notificações</b>, cole a <b>URL de notificação</b> abaixo e marque o evento <b>Pagamentos</b>. Copie a <b>assinatura secreta</b> gerada e cole no campo “Chave secreta do webhook”.</>,
      <>Salve e toque em <b>Testar conexão</b>. Pronto: no detalhe de cada lead aparece o botão <b>Cobrar</b>.</>,
    ],
    fields: [
      { name: 'access_token', label: 'Access Token', secret: true, placeholder: 'APP_USR-…' },
      { name: 'webhook_secret', label: 'Chave secreta do webhook (recomendado)', secret: true },
      { name: 'max_installments', label: 'Parcelas no cartão (máximo)', number: true, options: Array.from({ length: 12 }, (_, n) => ({ value: String(n + 1), label: n ? `Até ${n + 1}x` : 'Só à vista' })) },
      { name: 'boleto', label: 'Aceitar boleto', bool: true, options: [{ value: 'true', label: 'Sim' }, { value: 'false', label: 'Não (só Pix e cartão)' }] },
    ],
    copies: [{ label: 'URL de notificação (Webhook)', from: 'url', name: 'webhook_url' }],
    note: <>O dinheiro cai direto na conta Mercado Pago da imobiliária; as taxas são as do seu plano no Mercado Pago. O app nunca vê nem guarda dados de cartão. A confirmação é sempre conferida na API do Mercado Pago antes de marcar como pago.</>,
    docs: { label: 'Documentação do Checkout Pro', href: 'https://www.mercadopago.com.br/developers/pt/docs/checkout-pro/landing' },
  },
  portais: {
    title: 'Portais imobiliários',
    tagline: 'Publique seus imóveis no ZAP Imóveis, VivaReal e OLX sem cadastrar tudo de novo.',
    icon: <Globe className="size-5" />,
    color: 'bg-[#7C3AED]/15 text-[#8B5CF6]',
    steps: [
      <>No <b>Canal Pro</b> (Grupo ZAP: ZAP Imóveis + VivaReal + OLX), vá em <b>Integração › Integração via XML</b> e escolha <b>XML próprio / outro sistema</b>.</>,
      <>Cole a <b>URL do feed</b> abaixo. O portal lê os imóveis disponíveis algumas vezes por dia, com fotos, preço e endereço.</>,
      <>Para os contatos do portal virarem lead, informe a <b>URL de leads</b> no campo de webhook de leads do Canal Pro (ou peça ao suporte do portal).</>,
      <>Outros portais que aceitam o padrão <b>VRSync</b> funcionam com a mesma URL.</>,
    ],
    fields: [{ name: 'publish', label: 'Quais imóveis publicar', options: [{ value: 'todos', label: 'Todos os disponíveis' }, { value: 'destaques', label: 'Só os marcados como destaque' }] }],
    copies: [
      { label: 'URL do feed (XML VRSync)', from: 'url', name: 'feed_url', regen: true, hint: 'feed_token' },
      { label: 'URL para receber leads', from: 'url', name: 'lead_url', regen: true, hint: 'lead_token' },
    ],
    note: <>O endereço exato não é publicado: o portal mostra só bairro e cidade. Imóveis vendidos ou alugados saem do feed sozinhos.</>,
  },
  webhook: {
    title: 'Outros sistemas (Zapier, Make, n8n, RD Station…)',
    tagline: 'Conecte qualquer ferramenta: site, landing page, planilha, e-mail marketing, ERP.',
    icon: <Webhook className="size-5" />,
    color: 'bg-accent-soft text-accent',
    steps: [
      <><b>Para receber leads:</b> na ferramenta, crie um passo <b>Webhook / HTTP POST</b> para a <b>URL de entrada</b>, com o cabeçalho <code>Authorization: Bearer TOKEN</code> e um JSON com <code>nome</code>, <code>email</code>, <code>telefone</code>, <code>mensagem</code>, <code>origem</code> e, se tiver, <code>imovel</code> (código).</>,
      <><b>Para avisar outros sistemas:</b> crie um gatilho “Catch Hook / Webhook” na ferramenta, cole o endereço dela em <b>URL de saída</b> e escolha os eventos. Cada evento chega em JSON.</>,
      <>Para conferir que o aviso veio do app, compare o cabeçalho <code>x-walisson-signature</code> com o HMAC SHA-256 do corpo usando a <b>chave de assinatura</b>.</>,
    ],
    fields: [{ name: 'outbound_url', label: 'URL de saída (opcional)', placeholder: 'https://hooks.zapier.com/…' }],
    copies: [
      { label: 'URL de entrada de leads', from: 'url', name: 'inbound_url' },
      { label: 'Token de entrada (Bearer)', from: 'config', name: 'inbound_token', regen: true },
      { label: 'Chave de assinatura dos avisos', from: 'config', name: 'outbound_secret', regen: true },
    ],
  },
  tracking: {
    title: 'Pixel da Meta e Google Analytics',
    tagline: 'Meça visitas e cadastros do site para otimizar seus anúncios.',
    icon: <BarChart3 className="size-5" />,
    color: 'bg-[#F59E0B]/15 text-[#F59E0B]',
    steps: [
      <><b>Pixel:</b> no Gerenciador de Eventos da Meta, crie um Pixel (conjunto de dados) e copie o <b>ID</b> (só números).</>,
      <><b>Google Analytics 4:</b> em Administrador › Fluxos de dados › Web, copie o <b>ID de medição</b> (começa com G-).</>,
      <>O app registra <b>visualização de página</b> e <b>Lead</b> (contato, cadastro, visita e proposta) automaticamente.</>,
    ],
    fields: [
      { name: 'meta_pixel_id', label: 'ID do Pixel da Meta', placeholder: 'Ex.: 1234567890123456' },
      { name: 'ga4_id', label: 'ID de medição do Google Analytics', placeholder: 'Ex.: G-ABC123XYZ' },
    ],
    copies: [],
    note: <>A medição só é ativada para quem aceitar os cookies de estatística, conforme a LGPD.</>,
  },
};

function copyText(t: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(t);
  const el = document.createElement('textarea');
  el.value = t;
  document.body.appendChild(el);
  el.select();
  document.execCommand('copy');
  el.remove();
  return Promise.resolve();
}

function CopyRow({ label, value, onRegen }: { label: string; value: string | null | undefined; onRegen?: () => void }) {
  const [done, setDone] = useState(false);
  return (
    <div>
      <span className="mb-1.5 block text-[13px] font-medium text-muted">{label}</span>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-2xl border border-line bg-surface-2 px-4 py-3 text-[13px]">{value || 'Salve para gerar'}</code>
        <button
          type="button"
          disabled={!value}
          onClick={() => value && copyText(value).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}
          className="grid size-11 shrink-0 place-items-center rounded-2xl border border-line bg-surface text-muted hover:text-text disabled:opacity-40"
          aria-label={`Copiar ${label}`}
        >
          {done ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
        </button>
        {onRegen && value && (
          <button type="button" onClick={onRegen} className="grid size-11 shrink-0 place-items-center rounded-2xl border border-line bg-surface text-muted hover:text-text" aria-label={`Gerar novo ${label}`} title="Gerar novo (o anterior para de funcionar)">
            <RefreshCw className="size-4" />
          </button>
        )}
      </div>
    </div>
  );
}

function statusOf(i: Item) {
  if (i.broken) return { tone: 'danger' as const, label: 'Reconfigurar' };
  if (i.enabled) return { tone: 'success' as const, label: 'Ativa' };
  if (i.updated_at) return { tone: 'warning' as const, label: 'Pausada' };
  return { tone: 'neutral' as const, label: 'Não configurada' };
}

function Editor({ item, onClose, onSaved }: { item: Item; onClose: () => void; onSaved: () => void }) {
  const def = DEFS[item.key];
  const toast = useToast();
  const [enabled, setEnabled] = useState(item.enabled || !item.updated_at);
  const [form, setForm] = useState<Record<string, string>>(() =>
    Object.fromEntries(def.fields.map((f) => [f.name, f.secret ? '' : String(item.config[f.name] ?? (f.bool ? 'true' : f.number && f.options ? f.options.at(-1)!.value : f.options ? f.options[0].value : ''))])),
  );
  const [events, setEvents] = useState<string[]>(Array.isArray(item.config.events) ? item.config.events : ['lead.created']);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'' | 'save' | 'test' | 'remove'>('');

  const save = async () => {
    setBusy('save');
    setErrors({});
    try {
      const config: Record<string, unknown> = { ...form };
      for (const f of def.fields) {
        if (f.number) config[f.name] = Number(form[f.name]);
        if (f.bool) config[f.name] = form[f.name] === 'true';
      }
      if (item.key === 'webhook') config.events = events;
      await api(`/crm/integrations/${item.key}`, { method: 'PUT', body: { enabled, config } });
      toast(enabled ? `${def.title}: integração ativada.` : 'Configuração salva (desativada).');
      onSaved();
    } catch (e: any) {
      setErrors(e.fields ?? {});
      toast(e.message, 'error');
    } finally { setBusy(''); }
  };
  const test = async () => {
    setBusy('test');
    try {
      const r = await api<{ message: string }>(`/crm/integrations/${item.key}/test`, { body: {} });
      toast(r.message);
      setTimeout(onSaved, 1500);
    } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(''); }
  };
  const regen = async (field: string) => {
    if (!confirm('Gerar um novo código? O anterior para de funcionar e você precisará colar o novo no outro sistema.')) return;
    try { await api(`/crm/integrations/${item.key}/regenerate`, { body: { field } }); toast('Novo código gerado.'); onSaved(); } catch (e: any) { toast(e.message, 'error'); }
  };
  const remove = async () => {
    if (!confirm('Remover esta integração e apagar as credenciais salvas?')) return;
    setBusy('remove');
    try { await api(`/crm/integrations/${item.key}`, { method: 'DELETE' }); toast('Integração removida.'); onSaved(); onClose(); } catch (e: any) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  return (
    <Modal open onClose={onClose} wide title={<span className="flex items-center gap-3"><span className={cx('grid size-9 place-items-center rounded-xl', def.color)}>{def.icon}</span>{def.title}</span>}>
      <div className="space-y-6">
        {item.broken && <ErrorBox message="A chave de segurança do servidor mudou. Informe as credenciais novamente." />}
        <section>
          <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-accent">Passo a passo</h3>
          <ol className="space-y-2.5 text-[14px] leading-relaxed text-muted">
            {def.steps.map((s, n) => (
              <li key={n} className="flex gap-3">
                <span className="grid size-6 shrink-0 place-items-center rounded-full bg-surface-3 text-xs font-semibold text-text">{n + 1}</span>
                <span className="min-w-0 [&_code]:break-all [&_code]:rounded [&_code]:bg-surface-3 [&_code]:px-1 [&_code]:text-[12px] [&_b]:text-text">{s}</span>
              </li>
            ))}
          </ol>
          {def.docs && (
            <a href={def.docs.href} target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1.5 text-[13px] font-medium text-accent">
              {def.docs.label} <ExternalLink className="size-3.5" />
            </a>
          )}
        </section>

        {def.fields.length > 0 && (
          <section className="grid gap-4 sm:grid-cols-2">
            {def.fields.map((f) => (
              <Field key={f.name} label={f.label} error={errors[f.name]} hint={f.secret && item.config[f.name] ? `Salvo: ${item.config[f.name]} — deixe em branco para manter` : f.hint} className={f.name === 'outbound_url' ? 'sm:col-span-2' : ''}>
                {f.options ? (
                  <Select value={form[f.name]} onChange={(e) => setForm({ ...form, [f.name]: e.target.value })}>
                    {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </Select>
                ) : (
                  <Input
                    type={f.secret ? 'password' : 'text'}
                    autoComplete="off"
                    invalid={!!errors[f.name]}
                    placeholder={f.secret && item.config[f.name] ? '••••••••' : f.placeholder}
                    value={form[f.name]}
                    onChange={(e) => setForm({ ...form, [f.name]: e.target.value })}
                  />
                )}
              </Field>
            ))}
          </section>
        )}

        {item.key === 'webhook' && (
          <section>
            <span className="mb-2 block text-[13px] font-medium text-muted">Eventos enviados para a URL de saída</span>
            <div className="grid gap-2 sm:grid-cols-2">
              {Object.entries(EVENT_LABEL).map(([k, label]) => (
                <label key={k} className="flex cursor-pointer items-center gap-3 rounded-2xl border border-line bg-surface px-3 py-2.5 text-[14px]">
                  <input type="checkbox" className="size-4 accent-[var(--color-accent)]" checked={events.includes(k)} onChange={(e) => setEvents(e.target.checked ? [...events, k] : events.filter((x) => x !== k))} />
                  {label}
                </label>
              ))}
            </div>
          </section>
        )}

        {def.copies.length > 0 && (
          <section className="space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-accent">Cole no outro sistema</h3>
            {def.copies.map((c) => (
              <CopyRow
                key={c.name}
                label={c.label}
                value={c.from === 'url' ? item.urls[c.name] : item.config[c.name]}
                onRegen={c.regen ? () => regen(c.hint ?? c.name) : undefined}
              />
            ))}
          </section>
        )}

        {def.note && <p className="rounded-2xl border border-line bg-surface p-4 text-[13px] leading-relaxed text-muted [&_b]:text-text">{def.note}</p>}

        <Card className="p-4"><Toggle checked={enabled} onChange={setEnabled} label="Integração ativada" description={enabled ? 'Recebendo e enviando dados.' : 'Nada é recebido nem enviado.'} /></Card>

        <div className="flex flex-wrap gap-2">
          <Button onClick={save} loading={busy === 'save'} className="flex-1 sm:flex-none">Salvar</Button>
          {item.updated_at && <Button variant="secondary" onClick={test} loading={busy === 'test'} icon={<Activity className="size-4" />}>Testar conexão</Button>}
          {item.updated_at && <Button variant="ghost" onClick={remove} loading={busy === 'remove'} icon={<Trash2 className="size-4" />} className="text-danger">Remover</Button>}
        </div>

        <section>
          <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-accent">Registro recente</h3>
          {item.logs.length === 0 ? (
            <p className="text-[13px] text-faint">Nada recebido ainda. Depois de configurar, os eventos aparecem aqui.</p>
          ) : (
            <ul className="divide-y divide-line rounded-2xl border border-line bg-surface">
              {item.logs.map((l) => (
                <li key={l.id} className="flex items-start gap-3 px-4 py-2.5 text-[13px]">
                  <span className={cx('mt-1.5 size-2 shrink-0 rounded-full', l.ok ? 'bg-success' : 'bg-danger')} />
                  <span className="min-w-0 flex-1 break-words">{l.direction === 'entrada' ? '↓ ' : '↑ '}{l.summary}</span>
                  <span className="shrink-0 text-faint">{relative(l.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Modal>
  );
}

export function Integrations() {
  const { data, error, loading, reload } = useApi<Resp>('/crm/integrations');
  const [open, setOpen] = useState<Key | null>(null);
  useEffect(() => { if (!open) return; const t = setInterval(() => reload(true), 15_000); return () => clearInterval(t); }, [open, reload]);

  if (loading && !data) return <PageLoader />;
  if (error || !data) return <ErrorBox message={error ?? 'Erro'} onRetry={reload} />;
  const current = data.items.find((i) => i.key === open);
  const active = data.items.filter((i) => i.enabled).length;

  return (
    <div className="space-y-6">
      <PageHeader title="Integrações" subtitle={`Conecte o app ao WhatsApp, Meta, portais e outros sistemas · ${active} ativa(s)`} />
      <div className="grid gap-4 md:grid-cols-2">
        {data.items.map((i) => {
          const def = DEFS[i.key];
          const st = statusOf(i);
          const last = i.logs[0];
          return (
            <Card key={i.key} className="flex flex-col gap-4 p-5">
              <div className="flex items-start gap-3">
                <span className={cx('grid size-11 shrink-0 place-items-center rounded-2xl', def.color)}>{def.icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold">{def.title}</h3>
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </div>
                  <p className="mt-1 text-[13px] leading-relaxed text-muted">{def.tagline}</p>
                </div>
              </div>
              {last && (
                <p className="flex items-center gap-2 text-[12px] text-faint">
                  <span className={cx('size-1.5 rounded-full', last.ok ? 'bg-success' : 'bg-danger')} />
                  <span className="truncate">{last.summary}</span> · {relative(last.created_at)}
                </p>
              )}
              <Button variant={i.enabled ? 'secondary' : 'primary'} className="mt-auto" icon={<Link2 className="size-4" />} onClick={() => setOpen(i.key)}>
                {i.updated_at ? 'Configurar' : 'Conectar'}
              </Button>
            </Card>
          );
        })}
      </div>
      <p className="text-[13px] leading-relaxed text-faint">
        Usa outro sistema que não está na lista? Ele quase sempre conecta pelo cartão <b className="text-muted">Outros sistemas</b>, direto ou pelo Zapier/Make. As credenciais ficam guardadas criptografadas e nunca aparecem completas na tela.
      </p>
      {current && <Editor key={current.key + (current.updated_at ?? 0)} item={current} onClose={() => setOpen(null)} onSaved={() => reload(true)} />}
    </div>
  );
}
