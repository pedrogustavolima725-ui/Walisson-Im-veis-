import crypto from 'node:crypto';
import { get, run, now } from '../db.ts';
import { config } from '../config.ts';
import { emitLead, leadActivity, notify } from './events.ts';
import { getIntegration, logEvent } from './integrations.ts';

/*
 * Gateway de pagamento: Mercado Pago Checkout Pro (Pix, cartão em até 12x e boleto).
 * O app cria um link de pagamento; a confirmação chega pelo webhook e é conferida
 * direto na API do Mercado Pago (nunca confiamos só no que o webhook diz).
 */
export const MP_API = 'https://api.mercadopago.com';
export const KIND_LABEL: Record<string, string> = {
  sinal: 'Sinal / arras', entrada: 'Entrada', aluguel: 'Aluguel', caucao: 'Caução', taxa: 'Taxa / serviço', comissao: 'Comissão', outro: 'Outro',
};

export async function paymentsReady() {
  const i = await getIntegration('pagamentos');
  return i.enabled && !!i.config.access_token;
}

const base = () => config.appUrl.replace(/\/$/, '');
export const extRef = (id: number) => `wi-charge-${id}`;

type Charge = { id: number; description: string; amount: number; payer_name: string; payer_email: string | null; due_at: number | null; kind: string };

export async function createCheckout(c: Charge): Promise<{ ok: true; url: string; ref: string } | { ok: false; error: string }> {
  const i = await getIntegration('pagamentos');
  if (!i.enabled || !i.config.access_token) return { ok: false, error: 'Ative o Mercado Pago em Integrações para gerar cobranças.' };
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

const STATUS: Record<string, string> = {
  approved: 'pago', authorized: 'pendente', pending: 'pendente', in_process: 'pendente', in_mediation: 'pendente',
  rejected: 'pendente', cancelled: 'pendente', refunded: 'estornado', charged_back: 'estornado',
};
const METHOD: Record<string, string> = { pix: 'Pix', bank_transfer: 'Pix', credit_card: 'Cartão de crédito', debit_card: 'Cartão de débito', ticket: 'Boleto', account_money: 'Saldo Mercado Pago' };
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Busca o pagamento na API do Mercado Pago e atualiza a cobrança correspondente. */
export async function syncPayment(paymentId: string) {
  const i = await getIntegration('pagamentos');
  if (!i.config.access_token) return null;
  const r = await fetch(`${MP_API}/v1/payments/${encodeURIComponent(paymentId)}`, { headers: { authorization: `Bearer ${i.config.access_token}` }, signal: AbortSignal.timeout(15_000) });
  const p: any = await r.json().catch(() => ({}));
  if (!r.ok) { await logEvent('pagamentos', 'entrada', false, `Pagamento ${paymentId}: ${p.message ?? r.status}`); return null; }
  const m = /^wi-charge-(\d+)$/.exec(String(p.external_reference ?? ''));
  if (!m) return null;
  const charge = await get<any>('SELECT * FROM charges WHERE id = ?', Number(m[1]));
  if (!charge) return null;
  const status = STATUS[p.status] ?? 'pendente';
  const method = METHOD[p.payment_type_id] ?? p.payment_method_id ?? null;
  // Não "volta" uma cobrança paga para pendente por causa de uma tentativa recusada
  if (charge.status === 'pago' && status === 'pendente') return charge;
  if (charge.status === 'cancelado' && status !== 'pago') return charge;
  if (status === 'pago' && Math.abs(Number(p.transaction_amount) - charge.amount) > 0.01) {
    await logEvent('pagamentos', 'entrada', false, `Cobrança #${charge.id}: valor pago (${p.transaction_amount}) diferente do cobrado`);
    return charge;
  }
  const t = now();
  await run('UPDATE charges SET status = ?, provider_payment_id = ?, method = COALESCE(?, method), paid_at = ?, updated_at = ? WHERE id = ?',
    status, String(p.id), method, status === 'pago' ? (p.date_approved ? Date.parse(p.date_approved) : t) : charge.paid_at, t, charge.id);
  if (status !== charge.status) {
    await logEvent('pagamentos', 'entrada', true, `Cobrança #${charge.id}: ${status}${method ? ` (${method})` : ''}`);
    if (status === 'pago') {
      const desc = `${charge.description} — ${brl(charge.amount)}${method ? ` via ${method}` : ''}`;
      if (charge.lead_id) await leadActivity(charge.lead_id, null, 'sistema', `Pagamento confirmado: ${desc}`);
      await notify(charge.agent_id, { type: 'pagamento', title: `Pagamento recebido: ${charge.payer_name}`, body: desc, link: '/crm/cobrancas' });
      await notify(charge.client_id, { type: 'pagamento', title: 'Pagamento confirmado!', body: desc, link: '/pagamentos' });
      if (charge.lead_id) emitLead('payment.paid', charge.lead_id, { charge_id: charge.id, amount: charge.amount, kind: charge.kind, method });
    }
    if (status === 'estornado' && charge.lead_id) await leadActivity(charge.lead_id, null, 'sistema', `Pagamento estornado: ${charge.description}`);
  }
  return get<any>('SELECT * FROM charges WHERE id = ?', charge.id);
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
