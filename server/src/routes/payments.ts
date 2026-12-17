import { Router } from 'express';
import { z } from 'zod';
import { all, get, run, now } from '../db.ts';
import { requireAuth, requireRole, type SessionUser } from '../lib/auth.ts';
import { audit, leadActivity, notify } from '../lib/events.ts';
import { badRequest, forbidden, idParam, notFound, parse, zReqStr } from '../lib/http.ts';
import { getIntegration, logEvent } from '../lib/integrations.ts';
import { createCheckout, KIND_LABEL, paymentsReady, syncPayment, validMpSignature } from '../lib/payments.ts';

const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const DAY = 86_400_000;

/* ---------------- CRM: cobranças ---------------- */
export const chargesRouter = Router();
chargesRouter.use(requireRole('corretor', 'admin'));

const scope = (u: SessionUser) => (u.role === 'admin' ? { sql: '1=1', params: [] as number[] } : { sql: 'c.agent_id = ?', params: [u.id] });
const LIST = `SELECT c.*, l.name AS lead_name, p.title AS property_title, p.code AS property_code, a.name AS agent_name
  FROM charges c LEFT JOIN leads l ON l.id = c.lead_id LEFT JOIN properties p ON p.id = c.property_id LEFT JOIN users a ON a.id = c.agent_id`;
const withExpiry = <T extends { status: string; due_at: number | null }>(c: T) => ({ ...c, status: c.status === 'pendente' && c.due_at && c.due_at < now() ? 'vencido' : c.status });

chargesRouter.get('/charges', async (req, res) => {
  const s = scope(req.user!);
  const f = parse(z.object({ lead_id: z.coerce.number().int().positive().optional() }), req.query);
  const items = (await all<any>(`${LIST} WHERE ${s.sql} ${f.lead_id ? 'AND c.lead_id = ?' : ''} ORDER BY c.id DESC LIMIT 500`, ...s.params, ...(f.lead_id ? [f.lead_id] : []))).map(withExpiry);
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  res.json({
    items,
    ready: await paymentsReady(),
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
  if (!(await paymentsReady())) throw badRequest('Ative o Mercado Pago em Integrações para gerar cobranças.');
  const proposal = b.proposal_id ? await get<any>('SELECT * FROM proposals WHERE id = ? AND lead_id = ?', b.proposal_id, lead.id) : null;
  if (b.proposal_id && !proposal) throw badRequest('Proposta não encontrada para este lead.');
  const client = lead.user_id ? await get<{ email: string; name: string }>('SELECT name, email FROM users WHERE id = ?', lead.user_id) : null;
  const t = now();
  // Vence no fim do dia (horário de Brasília)
  const due = Math.floor((t + b.due_days * DAY - 3 * 3_600_000) / DAY) * DAY + DAY + 3 * 3_600_000 - 1000;
  const { id } = await run(
    `INSERT INTO charges (lead_id, client_id, property_id, proposal_id, agent_id, payer_name, payer_email, description, kind, amount, status, due_at, created_by, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?, 'pendente', ?,?,?,?)`,
    lead.id, lead.user_id ?? null, proposal?.property_id ?? lead.property_id ?? null, proposal?.id ?? null, lead.agent_id ?? u.id,
    lead.name, client?.email ?? lead.email ?? null, b.description, b.kind, b.amount, due, u.id, t, t,
  );
  const r = await createCheckout({ id, description: b.description, amount: b.amount, payer_name: lead.name, payer_email: client?.email ?? lead.email ?? null, due_at: due, kind: b.kind });
  if (!r.ok) { await run('DELETE FROM charges WHERE id = ?', id); throw badRequest(r.error); }
  await run('UPDATE charges SET checkout_url = ?, provider_ref = ? WHERE id = ?', r.url, r.ref, id);
  await leadActivity(lead.id, u.id, 'sistema', `Cobrança gerada: ${b.description} — ${brl(b.amount)}`);
  await notify(lead.user_id, { type: 'pagamento', title: 'Você tem um pagamento a fazer', body: `${b.description} — ${brl(b.amount)}`, link: '/pagamentos' });
  await audit(req, 'charge.create', { id, amount: b.amount });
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
  if (c.status === 'pago') throw badRequest('Cobrança já paga. Para devolver, faça o estorno no painel do Mercado Pago.');
  await run("UPDATE charges SET status = 'cancelado', updated_at = ? WHERE id = ?", now(), c.id);
  // Fecha o link no Mercado Pago para não aceitar mais pagamentos
  const i = await getIntegration('pagamentos');
  if (c.provider_ref && i.config.access_token) {
    await fetch(`https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(c.provider_ref)}`, {
      method: 'PUT', headers: { authorization: `Bearer ${i.config.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expires: true, expiration_date_to: new Date().toISOString() }), signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  }
  if (c.lead_id) await leadActivity(c.lead_id, req.user!.id, 'sistema', `Cobrança cancelada: ${c.description}`);
  await audit(req, 'charge.cancel', { id: c.id });
  res.json({ ok: true });
});

/** Confere no Mercado Pago se o cliente já pagou (caso o aviso automático atrase). */
chargesRouter.post('/charges/:id/refresh', async (req, res) => {
  const c = await loadCharge(idParam(req.params.id), req.user!);
  const i = await getIntegration('pagamentos');
  if (!i.config.access_token) throw badRequest('Mercado Pago não configurado.');
  const r = await fetch(`https://api.mercadopago.com/v1/payments/search?external_reference=wi-charge-${c.id}&sort=date_created&criteria=desc`, { headers: { authorization: `Bearer ${i.config.access_token}` }, signal: AbortSignal.timeout(15_000) });
  const j: any = await r.json().catch(() => ({}));
  const results: any[] = j.results ?? [];
  const best = results.find((p) => p.status === 'approved') ?? results[0];
  if (best) await syncPayment(String(best.id));
  const now_ = await get<any>('SELECT status FROM charges WHERE id = ?', c.id);
  res.json({ status: now_!.status, found: results.length });
});

/* ---------------- Área do cliente ---------------- */
export const myChargesRouter = Router();
myChargesRouter.use(requireAuth);
myChargesRouter.get('/charges', async (req, res) => {
  const items = await all<any>(
    `SELECT c.id, c.description, c.kind, c.amount, c.status, c.method, c.due_at, c.paid_at, c.created_at, c.checkout_url, p.title AS property_title, a.name AS agent_name
     FROM charges c LEFT JOIN properties p ON p.id = c.property_id LEFT JOIN users a ON a.id = c.agent_id
     WHERE c.client_id = ? AND c.status != 'cancelado' ORDER BY c.id DESC LIMIT 100`,
    req.user!.id,
  );
  res.json(items.map(withExpiry).map((c) => ({ ...c, checkout_url: c.status === 'pendente' ? c.checkout_url : null })));
});

/* ---------------- Webhook do Mercado Pago ---------------- */
export const paymentsHookRouter = Router();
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
