import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { all, get, run, now } from '../db.ts';
import { requireAuth, requireRole, type SessionUser } from '../lib/auth.ts';
import { audit, leadActivity, notify } from '../lib/events.ts';
import { badRequest, forbidden, idParam, notFound, parse, validCpfCnpj, zReqStr } from '../lib/http.ts';
import { getIntegration, logEvent } from '../lib/integrations.ts';
import {
  activeProvider, createCheckout, KIND_LABEL, newPayToken, payUrl, planoraPix, syncPayment, syncPlanora,
  validMpSignature, validPlanoraSignature,
} from '../lib/payments.ts';

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const DAY = 86_400_000;
const rawOf = (req: any) => req.rawBody as Buffer | undefined;

/* ---------------- CRM: cobranças ---------------- */
export const chargesRouter = Router();
chargesRouter.use(requireRole('corretor', 'admin'));

const scope = (u: SessionUser) => (u.role === 'admin' ? { sql: '1=1', params: [] as number[] } : { sql: 'c.agent_id = ?', params: [u.id] });
const LIST = `SELECT c.id, c.lead_id, c.client_id, c.property_id, c.proposal_id, c.agent_id, c.payer_name, c.description, c.kind, c.amount, c.status, c.provider,
    c.checkout_url, c.method, c.due_at, c.paid_at, c.created_at, c.updated_at,
    l.name AS lead_name, p.title AS property_title, p.code AS property_code, a.name AS agent_name
  FROM charges c LEFT JOIN leads l ON l.id = c.lead_id LEFT JOIN properties p ON p.id = c.property_id LEFT JOIN users a ON a.id = c.agent_id`;
const withExpiry = <T extends { status: string; due_at: number | null }>(c: T) => ({ ...c, status: c.status === 'pendente' && c.due_at && c.due_at < now() ? 'vencido' : c.status });

chargesRouter.get('/charges', async (req, res) => {
  const s = scope(req.user!);
  const f = parse(z.object({ lead_id: z.coerce.number().int().positive().optional() }), req.query);
  const items = (await all<any>(`${LIST} WHERE ${s.sql} ${f.lead_id ? 'AND c.lead_id = ?' : ''} ORDER BY c.id DESC LIMIT 500`, ...s.params, ...(f.lead_id ? [f.lead_id] : []))).map(withExpiry);
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const provider = await activeProvider();
  res.json({
    items,
    ready: !!provider,
    provider,
    kinds: KIND_LABEL,
    summary: {
      received_month: items.filter((c) => c.status === 'pago' && c.paid_at >= +monthStart).reduce((a, c) => a + c.amount, 0),
      pending: items.filter((c) => c.status === 'pendente').reduce((a, c) => a + c.amount, 0),
      overdue: items.filter((c) => c.status === 'vencido').length,
    },
  });
});

chargesRouter.post('/charges', async (req, res) => {
  const u = req.user!;
  const b = parse(z.object({
    lead_id: z.number().int().positive(),
    amount: z.number({ message: 'Informe o valor' }).min(1, 'Valor mínimo R$ 1,00').max(50_000_000),
    description: zReqStr(200, 'Descreva a cobrança'),
    kind: z.enum(Object.keys(KIND_LABEL) as [string, ...string[]]).default('sinal'),
    proposal_id: z.number().int().positive().nullable().optional(),
    due_days: z.number().int().min(1).max(90).default(3),
  }), req.body);
  const lead = await get<any>('SELECT * FROM leads WHERE id = ?', b.lead_id);
  if (!lead) throw notFound('Lead não encontrado.');
  if (u.role !== 'admin' && lead.agent_id !== u.id) throw forbidden('Este lead pertence a outro corretor.');
  const provider = await activeProvider();
  if (!provider) throw badRequest('Ative o PlanoraPay ou o Mercado Pago em Integrações para gerar cobranças.');
  if (provider === 'planorapay' && b.amount > 99_999.99) throw badRequest('O PlanoraPay aceita Pix de até R$ 99.999,99 por cobrança. Divida em partes.', { amount: 'Máximo R$ 99.999,99' });
  const proposal = b.proposal_id ? await get<any>('SELECT * FROM proposals WHERE id = ? AND lead_id = ?', b.proposal_id, lead.id) : null;
  if (b.proposal_id && !proposal) throw badRequest('Proposta não encontrada para este lead.');
  const client = lead.user_id ? await get<{ email: string; name: string; document: string | null; phone: string | null }>('SELECT name, email, document, phone FROM users WHERE id = ?', lead.user_id) : null;
  const t = now();
  // Vence no fim do dia (horário de Brasília)
  const due = Math.floor((t + b.due_days * DAY - 3 * 3_600_000) / DAY) * DAY + DAY + 3 * 3_600_000 - 1000;
  const token = newPayToken();
  const cpf = client?.document && client.document.replace(/\D/g, '').length === 11 ? client.document.replace(/\D/g, '') : null;
  const { id } = await run(
    `INSERT INTO charges (lead_id, client_id, property_id, proposal_id, agent_id, payer_name, payer_email, payer_cpf, payer_phone, description, kind, amount, status, provider, pay_token, due_at, created_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'pendente', ?,?,?,?,?,?)`,
    lead.id, lead.user_id ?? null, proposal?.property_id ?? lead.property_id ?? null, proposal?.id ?? null, lead.agent_id ?? u.id,
    lead.name, client?.email ?? lead.email ?? null, cpf, client?.phone ?? lead.phone ?? null, b.description, b.kind, b.amount, provider, token, due, u.id, t, t,
  );
  if (provider === 'mercadopago') {
    const r = await createCheckout({ id, description: b.description, amount: b.amount, payer_name: lead.name, payer_email: client?.email ?? lead.email ?? null, due_at: due, kind: b.kind });
    if (!r.ok) { await run('DELETE FROM charges WHERE id = ?', id); throw badRequest(r.error); }
    await run('UPDATE charges SET checkout_url = ?, provider_ref = ? WHERE id = ?', r.url, r.ref, id);
  } else {
    // PlanoraPay: o Pix vale 60 min, então o cliente recebe a nossa página e o Pix nasce quando ele abrir
    await run('UPDATE charges SET checkout_url = ? WHERE id = ?', payUrl(token), id);
  }
  await leadActivity(lead.id, u.id, 'sistema', `Cobrança gerada: ${b.description} — ${brl(b.amount)}`);
  await notify(lead.user_id, { type: 'pagamento', title: 'Você tem um pagamento a fazer', body: `${b.description} — ${brl(b.amount)}`, link: '/pagamentos' });
  await audit(req, 'charge.create', { id, amount: b.amount, provider });
  res.status(201).json(withExpiry((await get<any>(`${LIST} WHERE c.id = ?`, id))!));
});

async function loadCharge(id: number, u: SessionUser) {
  const c = await get<any>('SELECT * FROM charges WHERE id = ?', id);
  if (!c) throw notFound('Cobrança não encontrada.');
  if (u.role !== 'admin' && c.agent_id !== u.id) throw forbidden();
  return c;
}

chargesRouter.post('/charges/:id/cancel', async (req, res) => {
  const c = await loadCharge(idParam(req.params.id), req.user!);
  if (c.status === 'pago') throw badRequest(`Cobrança já paga. Para devolver, faça o estorno no painel do ${c.provider === 'planorapay' ? 'PlanoraPay' : 'Mercado Pago'}.`);
  await run("UPDATE charges SET status = 'cancelado', pix_code = NULL, pix_qr = NULL, updated_at = ? WHERE id = ?", now(), c.id);
  if (c.provider === 'mercadopago') {
    // Fecha o link no Mercado Pago para não aceitar mais pagamentos
    const i = await getIntegration('pagamentos');
    if (c.provider_ref && i.config.access_token) {
      await fetch(`https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(c.provider_ref)}`, {
        method: 'PUT', headers: { authorization: `Bearer ${i.config.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ expires: true, expiration_date_to: new Date().toISOString() }), signal: AbortSignal.timeout(10_000),
      }).catch(() => {});
    }
  }
  if (c.lead_id) await leadActivity(c.lead_id, req.user!.id, 'sistema', `Cobrança cancelada: ${c.description}`);
  await audit(req, 'charge.cancel', { id: c.id });
  res.json({ ok: true });
});

/** Confere no gateway se o cliente já pagou (caso o aviso automático atrase). */
chargesRouter.post('/charges/:id/refresh', async (req, res) => {
  const c = await loadCharge(idParam(req.params.id), req.user!);
  let found = 0;
  if (c.provider === 'planorapay') {
    if (c.provider_ref) { found = 1; await syncPlanora(c); }
  } else {
    const i = await getIntegration('pagamentos');
    if (!i.config.access_token) throw badRequest('Mercado Pago não configurado.');
    const r = await fetch(`https://api.mercadopago.com/v1/payments/search?external_reference=wi-charge-${c.id}&sort=date_created&criteria=desc`, { headers: { authorization: `Bearer ${i.config.access_token}` }, signal: AbortSignal.timeout(15_000) });
    const j: any = await r.json().catch(() => ({}));
    const results: any[] = j.results ?? [];
    found = results.length;
    const best = results.find((p) => p.status === 'approved') ?? results[0];
    if (best) await syncPayment(String(best.id));
  }
  const after = await get<any>('SELECT status FROM charges WHERE id = ?', c.id);
  res.json({ status: after!.status, found });
});

/* ---------------- Área do cliente ---------------- */
export const myChargesRouter = Router();
myChargesRouter.get('/charges', requireAuth, async (req, res) => {
  const items = await all<any>(
    `SELECT c.id, c.description, c.kind, c.amount, c.status, c.method, c.due_at, c.paid_at, c.created_at, c.checkout_url, c.provider, p.title AS property_title, a.name AS agent_name
     FROM charges c LEFT JOIN properties p ON p.id = c.property_id LEFT JOIN users a ON a.id = c.agent_id
     WHERE c.client_id = ? AND c.status != 'cancelado' ORDER BY c.id DESC LIMIT 100`,
    req.user!.id,
  );
  res.json(items.map(withExpiry).map((c) => ({ ...c, checkout_url: c.status === 'pendente' ? c.checkout_url : null })));
});

/* ---------------- Página pública de pagamento (/pagar/:token) ---------------- */
export const payRouter = Router();
payRouter.use(rateLimit({ windowMs: 60_000, limit: 40, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Muitas tentativas. Aguarde um instante.' } }));
const lastCheck = new Map<number, number>();

async function byToken(token: unknown) {
  const t = String(token ?? '');
  if (!/^[\w-]{16,40}$/.test(t)) throw notFound('Link de pagamento inválido.');
  const c = await get<any>('SELECT * FROM charges WHERE pay_token = ?', t);
  if (!c) throw notFound('Link de pagamento inválido.');
  return c;
}
const maskEmail = (e: string | null) => (e ? e.replace(/^(.{1,2}).*(@.*)$/, '$1•••$2') : null);
async function publicView(c: any) {
  const agent = c.agent_id ? await get<{ name: string }>('SELECT name FROM users WHERE id = ?', c.agent_id) : null;
  const st = withExpiry(c).status;
  const pixValid = st === 'pendente' && c.pix_code && c.pix_expires_at > now();
  return {
    description: c.description, kind: c.kind, amount: c.amount, status: st, provider: c.provider,
    payer_first_name: String(c.payer_name).split(/\s+/)[0], agent_name: agent?.name ?? null, due_at: c.due_at, paid_at: c.paid_at, method: c.method,
    needs: { cpf: !c.payer_cpf, email: !c.payer_email },
    email_hint: maskEmail(c.payer_email),
    pix: pixValid ? { code: c.pix_code, qr_svg: c.pix_qr, expires_at: c.pix_expires_at } : null,
    checkout_url: c.provider === 'mercadopago' && st === 'pendente' ? c.checkout_url : null,
  };
}

payRouter.get('/:token', async (req, res) => {
  let c = await byToken(req.params.token);
  // Enquanto o cliente olha o Pix, conferimos de vez em quando se já caiu (caso o webhook atrase)
  if (c.provider === 'planorapay' && c.status === 'pendente' && c.provider_ref && Date.now() - (lastCheck.get(c.id) ?? 0) > 20_000) {
    lastCheck.set(c.id, Date.now());
    if (lastCheck.size > 2000) lastCheck.clear();
    c = (await syncPlanora(c).catch(() => c)) ?? c;
  }
  res.json(await publicView(c));
});

payRouter.post('/:token/pix', async (req, res) => {
  const c = await byToken(req.params.token);
  if (c.provider !== 'planorapay') throw badRequest('Esta cobrança é paga pelo link do Mercado Pago.');
  const st = withExpiry(c).status;
  if (st !== 'pendente') throw badRequest(st === 'pago' ? 'Esta cobrança já foi paga.' : st === 'vencido' ? 'O prazo desta cobrança acabou. Fale com o corretor para gerar outra.' : 'Esta cobrança não está mais disponível.');
  const b = parse(z.object({
    cpf: z.string().trim().max(20).optional(),
    email: z.string().trim().toLowerCase().max(160).optional(),
  }), req.body ?? {});
  const cpf = (b.cpf || c.payer_cpf || '').replace(/\D/g, '');
  if (cpf.length !== 11 || !validCpfCnpj(cpf)) throw badRequest('Informe um CPF válido.', { cpf: 'CPF inválido' });
  const email = b.email || c.payer_email || '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw badRequest('Informe um e-mail válido.', { email: 'E-mail inválido' });
  const r = await planoraPix(c, { cpf, email, phone: c.payer_phone });
  if (!r.ok) throw badRequest(r.error);
  res.json(await publicView(await get<any>('SELECT * FROM charges WHERE id = ?', c.id)));
});

/* ---------------- Webhooks dos gateways ---------------- */
export const paymentsHookRouter = Router();

/** Mercado Pago: ?type=payment&data.id=123 ou { type, data: { id } } */
paymentsHookRouter.post('/pagamentos/mercadopago', async (req, res) => {
  const i = await getIntegration('pagamentos');
  if (!i.enabled) return res.sendStatus(404);
  const type = String(req.body?.type ?? req.query.type ?? req.query.topic ?? '');
  const dataId = String(req.body?.data?.id ?? req.query['data.id'] ?? req.query.id ?? '');
  if (!/^\d{1,30}$/.test(dataId)) return res.sendStatus(200);
  if (!validMpSignature(req.get('x-signature'), req.get('x-request-id'), dataId, i.config.webhook_secret)) {
    await logEvent('pagamentos', 'entrada', false, 'Aviso com assinatura inválida (confira a chave secreta do webhook)');
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  if (type !== 'payment') return;
  await syncPayment(dataId).catch((e) => logEvent('pagamentos', 'entrada', false, `Pagamento ${dataId}: ${(e as Error).message}`));
});

/** PlanoraPay: { id, type, created_at, livemode, data: { id, status, amount, ... } } assinado em X-Planora-Signature. */
paymentsHookRouter.post('/pagamentos/planorapay', async (req, res) => {
  const i = await getIntegration('planorapay');
  if (!i.enabled) return res.sendStatus(404);
  if (!validPlanoraSignature(rawOf(req), req.get('x-planora-signature'), i.config.webhook_secret)) {
    await logEvent('planorapay', 'entrada', false, 'Aviso com assinatura inválida (confira o segredo whsec_ do webhook)');
    return res.sendStatus(401);
  }
  const ev = req.body ?? {};
  res.sendStatus(200); // o PlanoraPay espera resposta em até 4 segundos
  if (ev.type === 'ping') { await logEvent('planorapay', 'entrada', true, 'Teste do webhook recebido'); return; }
  if (ev.type !== 'charge.paid' && ev.type !== 'charge.refunded') return;
  const live = !String(i.config.api_key ?? '').startsWith('pp_test_');
  if (live && ev.livemode !== true) { await logEvent('planorapay', 'entrada', false, 'Aviso de TESTE ignorado (a chave configurada é de produção)'); return; }
  const ref = String(ev.data?.id ?? '');
  const charge = /^\d{1,30}$/.test(ref) ? await get<any>("SELECT * FROM charges WHERE provider = 'planorapay' AND provider_ref = ?", ref) : null;
  if (!charge) { await logEvent('planorapay', 'entrada', true, `${ev.type} de uma cobrança que não é do app (${ref || '—'})`); return; }
  // Nunca confiamos só no aviso: confere na API antes de marcar
  await syncPlanora(charge).catch((e) => logEvent('planorapay', 'entrada', false, `Cobrança #${charge.id}: ${(e as Error).message}`));
});
