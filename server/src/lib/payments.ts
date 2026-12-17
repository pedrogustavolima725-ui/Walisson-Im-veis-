import crypto from 'node:crypto';
import { get, run, now } from '../db.ts';
import { config } from '../config.ts';
import { emitLead, leadActivity, notify } from './events.ts';
import { getIntegration, logEvent } from './integrations.ts';

/*
 * Gateways de pagamento.
 *  - PlanoraPay (preferido): Pix. Cada Pix vale 60 minutos, então o app manda ao cliente
 *    a página /pagar/:token e o Pix é gerado na hora em que ele abre.
 *  - Mercado Pago Checkout Pro: Pix, cartão e boleto num link do próprio Mercado Pago.
 * A confirmação chega por webhook e é sempre conferida na API do gateway antes de marcar como pago.
 */
export const MP_API = 'https://api.mercadopago.com';
export const PLANORA_API = 'https://planorapay.com.br/api/v1';
export type Provider = 'planorapay' | 'mercadopago';
export const KIND_LABEL: Record<string, string> = {
  sinal: 'Sinal / arras', entrada: 'Entrada', aluguel: 'Aluguel', caucao: 'Caução', taxa: 'Taxa / serviço', comissao: 'Comissão', outro: 'Outro',
};

export async function planoraReady() {
  const i = await getIntegration('planorapay');
  return i.enabled && !!i.config.api_key;
}
export async function mercadoPagoReady() {
  const i = await getIntegration('pagamentos');
  return i.enabled && !!i.config.access_token;
}
/** Gateway usado nas novas cobranças: PlanoraPay quando ativo; senão Mercado Pago. */
export async function activeProvider(): Promise<Provider | null> {
  if (await planoraReady()) return 'planorapay';
  if (await mercadoPagoReady()) return 'mercadopago';
  return null;
}
export const paymentsReady = async () => !!(await activeProvider());

const base = () => config.appUrl.replace(/\/$/, '');
export const extRef = (id: number) => `wi-charge-${id}`;
export const payUrl = (token: string) => `${base()}/pagar/${token}`;
export const newPayToken = () => crypto.randomBytes(16).toString('base64url');
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

type Charge = { id: number; description: string; amount: number; payer_name: string; payer_email: string | null; due_at: number | null; kind: string };

/* ============================ Atualização comum ============================ */
type Update = { status: 'pendente' | 'pago' | 'estornado'; method?: string | null; paidAt?: number | null; paymentId?: string | null; amount?: number | null };

/** Aplica o que o gateway informou, avisa as pessoas e dispara o evento payment.paid. */
export async function applyStatus(charge: any, u: Update) {
  // Uma tentativa recusada não "desfaz" um pagamento; cancelada só muda se vier pagamento de fato
  if (charge.status === 'pago' && u.status === 'pendente') return charge;
  if (charge.status === 'cancelado' && u.status !== 'pago') return charge;
  if (u.status === 'pago' && u.amount != null && Math.abs(u.amount - charge.amount) > 0.01) {
    await logEvent(charge.provider === 'planorapay' ? 'planorapay' : 'pagamentos', 'entrada', false, `Cobrança #${charge.id}: valor pago (${u.amount}) diferente do cobrado`);
    return charge;
  }
  const t = now();
  await run('UPDATE charges SET status = ?, provider_payment_id = COALESCE(?, provider_payment_id), method = COALESCE(?, method), paid_at = ?, updated_at = ? WHERE id = ?',
    u.status, u.paymentId ?? null, u.method ?? null, u.status === 'pago' ? (charge.paid_at ?? u.paidAt ?? t) : charge.paid_at, t, charge.id);
  if (u.status !== charge.status) {
    await logEvent(charge.provider === 'planorapay' ? 'planorapay' : 'pagamentos', 'entrada', true, `Cobrança #${charge.id}: ${u.status}${u.method ? ` (${u.method})` : ''}`);
    if (u.status === 'pago') {
      const desc = `${charge.description} — ${brl(charge.amount)}${u.method ? ` via ${u.method}` : ''}`;
      if (charge.lead_id) await leadActivity(charge.lead_id, null, 'sistema', `Pagamento confirmado: ${desc}`);
      await notify(charge.agent_id, { type: 'pagamento', title: `Pagamento recebido: ${charge.payer_name}`, body: desc, link: '/crm/cobrancas' });
      await notify(charge.client_id, { type: 'pagamento', title: 'Pagamento confirmado!', body: desc, link: '/pagamentos' });
      if (charge.lead_id) emitLead('payment.paid', charge.lead_id, { charge_id: charge.id, amount: charge.amount, kind: charge.kind, method: u.method ?? null });
    }
    if (u.status === 'estornado' && charge.lead_id) await leadActivity(charge.lead_id, null, 'sistema', `Pagamento estornado: ${charge.description}`);
  }
  return get<any>('SELECT * FROM charges WHERE id = ?', charge.id);
}

/* ============================ PlanoraPay ============================ */
async function planora(path: string, init: { method?: string; body?: unknown } = {}) {
  const i = await getIntegration('planorapay');
  const r = await fetch(`${PLANORA_API}${path}`, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: { authorization: `Bearer ${i.config.api_key ?? ''}`, 'content-type': 'application/json', accept: 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const j: any = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, j };
}
export const planoraTestMode = async () => String((await getIntegration('planorapay')).config.api_key ?? '').startsWith('pp_test_');
export const planoraAccount = () => planora('/account');

/** Gera (ou reaproveita) o Pix da cobrança. Exige CPF e e-mail do pagador (regra do PlanoraPay). */
export async function planoraPix(charge: any, payer: { cpf: string; email: string; phone?: string | null }) {
  const t = now();
  if (charge.provider_ref && charge.pix_code && charge.pix_expires_at && charge.pix_expires_at > t + 60_000) {
    return { ok: true as const, code: charge.pix_code as string, qr: charge.pix_qr as string | null, expires_at: charge.pix_expires_at as number };
  }
  const r = await planora('/charges', {
    body: {
      amount_cents: Math.round(charge.amount * 100),
      description: String(charge.description).slice(0, 120),
      customer: { name: charge.payer_name, email: payer.email, cpf: payer.cpf, ...(payer.phone ? { phone: payer.phone } : {}) },
    },
  });
  if (!r.ok || !r.j?.id || !r.j?.pix?.copia_e_cola) {
    const msg = r.j?.error?.message ?? `erro ${r.status}`;
    await logEvent('planorapay', 'saida', false, `Cobrança #${charge.id}: ${msg}`);
    return { ok: false as const, error: r.status === 401 ? 'A chave do PlanoraPay foi recusada. Avise a imobiliária.' : r.status === 422 ? msg : `Não foi possível gerar o Pix agora: ${msg}` };
  }
  const expires = r.j.expires_at ? Date.parse(r.j.expires_at) : t + 3_600_000;
  await run('UPDATE charges SET provider_ref = ?, pix_code = ?, pix_qr = ?, pix_expires_at = ?, payer_cpf = ?, payer_email = ?, payer_phone = COALESCE(?, payer_phone), updated_at = ? WHERE id = ?',
    String(r.j.id), String(r.j.pix.copia_e_cola), r.j.pix.qr_code_svg ? String(r.j.pix.qr_code_svg) : null, expires, payer.cpf, payer.email, payer.phone ?? null, t, charge.id);
  await logEvent('planorapay', 'saida', true, `Pix gerado para a cobrança #${charge.id}${r.j.environment === 'test' ? ' (teste)' : ''}`);
  return { ok: true as const, code: String(r.j.pix.copia_e_cola), qr: r.j.pix.qr_code_svg ? String(r.j.pix.qr_code_svg) : null, expires_at: expires };
}

const PLANORA_STATUS: Record<string, Update['status']> = { paid: 'pago', refunded: 'estornado', chargeback: 'estornado', pending: 'pendente', refused: 'pendente', expired: 'pendente' };

/** Confere a cobrança direto na API do PlanoraPay e atualiza a nossa. */
export async function syncPlanora(charge: any) {
  if (!charge.provider_ref) return charge;
  const r = await planora(`/charges/${encodeURIComponent(charge.provider_ref)}`);
  if (!r.ok) { await logEvent('planorapay', 'entrada', false, `Cobrança #${charge.id}: consulta falhou (${r.j?.error?.message ?? r.status})`); return charge; }
  const status = PLANORA_STATUS[r.j.status] ?? 'pendente';
  if (r.j.status === 'expired' && charge.status === 'pendente') await run('UPDATE charges SET pix_code = NULL, pix_qr = NULL, pix_expires_at = NULL WHERE id = ?', charge.id);
  return applyStatus(charge, {
    status, method: 'Pix', paymentId: String(r.j.id),
    paidAt: r.j.paid_at ? Date.parse(r.j.paid_at) : null,
    amount: typeof r.j.amount_cents === 'number' ? r.j.amount_cents / 100 : null,
  });
}

/** X-Planora-Signature = HMAC-SHA256 (hexadecimal) do corpo, com o segredo whsec_ do painel. */
export function validPlanoraSignature(raw: Buffer | undefined, header: string | undefined, secret: string | undefined) {
  if (!raw || !header || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(header.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ============================ Mercado Pago ============================ */
export async function createCheckout(c: Charge): Promise<{ ok: true; url: string; ref: string } | { ok: false; error: string }> {
  const i = await getIntegration('pagamentos');
  if (!i.enabled || !i.config.access_token) return { ok: false, error: 'Ative um gateway de pagamento em Integrações para gerar cobranças.' };
  const maxInst = Math.max(1, Math.min(12, Number(i.config.max_installments) || 12));
  const excluded = [...(i.config.boleto === false ? [{ id: 'ticket' }] : [])];
  const [first, ...rest] = c.payer_name.trim().split(/\s+/);
  const body = {
    items: [{ id: `charge-${c.id}`, title: c.description.slice(0, 250), category_id: 'services', quantity: 1, unit_price: Math.round(c.amount * 100) / 100, currency_id: 'BRL' }],
    payer: { name: first, surname: rest.join(' ') || undefined, ...(c.payer_email ? { email: c.payer_email } : {}) },
    external_reference: extRef(c.id),
    statement_descriptor: 'WALISSONIMOVEIS',
    notification_url: `${base()}/api/hooks/pagamentos/mercadopago`,
    back_urls: { success: `${base()}/pagamentos?status=pago`, pending: `${base()}/pagamentos?status=pendente`, failure: `${base()}/pagamentos?status=falhou` },
    auto_return: 'approved',
    payment_methods: { installments: maxInst, excluded_payment_types: excluded },
    ...(c.due_at ? { expires: true, expiration_date_to: new Date(c.due_at).toISOString() } : {}),
    metadata: { charge_id: c.id, kind: c.kind },
  };
  try {
    const r = await fetch(`${MP_API}/checkout/preferences`, {
      method: 'POST',
      headers: { authorization: `Bearer ${i.config.access_token}`, 'content-type': 'application/json', 'x-idempotency-key': `wi-pref-${c.id}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.init_point) {
      await logEvent('pagamentos', 'saida', false, `Cobrança #${c.id}: ${j.message ?? r.status}`);
      return { ok: false, error: r.status === 401 ? 'O Mercado Pago recusou o token de acesso. Confira em Integrações.' : `O Mercado Pago recusou: ${j.message ?? 'erro desconhecido'}` };
    }
    await logEvent('pagamentos', 'saida', true, `Link criado para a cobrança #${c.id}`);
    return { ok: true, url: String(j.init_point), ref: String(j.id) };
  } catch (e) {
    return { ok: false, error: `Não foi possível falar com o Mercado Pago: ${(e as Error).message}` };
  }
}

const MP_STATUS: Record<string, Update['status']> = {
  approved: 'pago', authorized: 'pendente', pending: 'pendente', in_process: 'pendente', in_mediation: 'pendente',
  rejected: 'pendente', cancelled: 'pendente', refunded: 'estornado', charged_back: 'estornado',
};
const MP_METHOD: Record<string, string> = { pix: 'Pix', bank_transfer: 'Pix', credit_card: 'Cartão de crédito', debit_card: 'Cartão de débito', ticket: 'Boleto', account_money: 'Saldo Mercado Pago' };

/** Busca o pagamento na API do Mercado Pago e atualiza a cobrança correspondente. */
export async function syncPayment(paymentId: string) {
  const i = await getIntegration('pagamentos');
  if (!i.config.access_token) return null;
  const r = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(paymentId)}`, { headers: { authorization: `Bearer ${i.config.access_token}` }, signal: AbortSignal.timeout(15_000) });
  const p: any = await r.json().catch(() => ({}));
  if (!r.ok) { await logEvent('pagamentos', 'entrada', false, `Pagamento ${paymentId}: ${p.message ?? r.status}`); return null; }
  const m = /^wi-charge-(\d+)$/.exec(String(p.external_reference ?? ''));
  if (!m) return null;
  const charge = await get<any>("SELECT * FROM charges WHERE id = ? AND provider = 'mercadopago'", Number(m[1]));
  if (!charge) return null;
  return applyStatus(charge, {
    status: MP_STATUS[p.status] ?? 'pendente',
    method: MP_METHOD[p.payment_type_id] ?? p.payment_method_id ?? null,
    paymentId: String(p.id),
    paidAt: p.date_approved ? Date.parse(p.date_approved) : null,
    amount: p.status === 'approved' ? Number(p.transaction_amount) : null,
  });
}

/** Confere a assinatura x-signature do Mercado Pago (quando a chave secreta do webhook foi informada). */
export function validMpSignature(header: string | undefined, requestId: string | undefined, dataId: string, secret: string | undefined) {
  if (!secret) return true; // opcional: o pagamento é sempre conferido na API
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  if (!parts.ts || !parts.v1) return false;
  const manifest = `id:${dataId.toLowerCase()};${requestId ? `request-id:${requestId};` : ''}ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const a = Buffer.from(parts.v1);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
