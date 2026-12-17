// Gateway de pagamento (Mercado Pago Checkout Pro)
process.env.NODE_TEST = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const { ready, get, run, now } = await import('../src/db.ts');
const { createApp } = await import('../src/app.ts');
const { hashPassword } = await import('../src/lib/crypto.ts');

let server: Server;
let base = '';
type Sess = { cookie: string; csrf: string };
const mk = (): Sess => ({ cookie: '', csrf: '' });
const adm = mk();
const cor = mk();
const beto = mk();
const cli = mk();

// API do Mercado Pago simulada
const realFetch = globalThis.fetch;
const prefs: any[] = [];
const payments = new Map<string, any>();
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://api.mercadopago.com/')) {
    const auth = new Headers(init?.headers).get('authorization');
    if (auth !== 'Bearer APP_USR-123-token') return Response.json({ message: 'invalid_token' }, { status: 401 });
    if (url.endsWith('/users/me')) return Response.json({ id: 99, nickname: 'WALISSONIMOVEIS' });
    if (url.endsWith('/checkout/preferences') && init?.method === 'POST') {
      const b = JSON.parse(init.body);
      prefs.push(b);
      return Response.json({ id: `pref-${prefs.length}`, init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=pref-${prefs.length}` }, { status: 201 });
    }
    const m = /\/v1\/payments\/(\d+)$/.exec(url);
    if (m) return payments.has(m[1]) ? Response.json(payments.get(m[1])) : Response.json({ message: 'not found' }, { status: 404 });
    if (url.includes('/v1/payments/search')) {
      const ref = new URL(url).searchParams.get('external_reference');
      return Response.json({ results: [...payments.values()].filter((p) => p.external_reference === ref) });
    }
    if (url.includes('/checkout/preferences/')) return Response.json({ ok: true });
  }
  return realFetch(input, init);
}) as typeof fetch;

const req = async (s: Sess, path: string, body?: unknown, method?: string) => {
  const r = await realFetch(`${base}/api${path}`, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: { cookie: s.cookie, 'content-type': 'application/json', 'x-csrf-token': s.csrf },
    body: body ? JSON.stringify(body) : undefined,
  });
  const c = r.headers.getSetCookie().map((x) => x.split(';')[0]).find((x) => x.startsWith('wi_session=') && x.length > 12);
  if (c) s.cookie = c;
  const j: any = await r.json().catch(() => ({}));
  if (j.csrfToken) s.csrf = j.csrfToken;
  return { status: r.status, body: j };
};
const hook = (body: unknown, headers: Record<string, string> = {}) =>
  realFetch(`${base}/api/hooks/pagamentos/mercadopago`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
let leadId = 0;
let clientId = 0;
let corId = 0;
let chargeId = 0;

before(async () => {
  await ready;
  const t = now();
  const h = await hashPassword('SenhaForte2026');
  await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Admin Teste','admin@exemplo.com',?, 'admin', ?, ?)", h, t, t);
  corId = (await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Ana Corretora','ana@exemplo.com',?, 'corretor', ?, ?)", h, t, t)).id;
  await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Beto Corretor','beto@exemplo.com',?, 'corretor', ?, ?)", h, t, t);
  clientId = (await run("INSERT INTO users (name, email, phone, password_hash, role, created_at, updated_at) VALUES ('Carla Cliente','carla@exemplo.com','(11) 98888-7777',?, 'cliente', ?, ?)", h, t, t)).id;
  leadId = (await run("INSERT INTO leads (name, email, phone, source, stage, user_id, agent_id, created_at, updated_at) VALUES ('Carla Cliente','carla@exemplo.com','(11) 98888-7777','app','proposta',?,?,?,?)", clientId, corId, t, t)).id;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await req(adm, '/auth/login', { email: 'admin@exemplo.com', password: 'SenhaForte2026' });
  await req(cor, '/auth/login', { email: 'ana@exemplo.com', password: 'SenhaForte2026' });
  await req(beto, '/auth/login', { email: 'beto@exemplo.com', password: 'SenhaForte2026' });
  await req(cli, '/auth/login', { email: 'carla@exemplo.com', password: 'SenhaForte2026' });
});
after(() => { server.close(); globalThis.fetch = realFetch; });

test('sem Mercado Pago ativo não gera cobrança; token errado é recusado no teste', async () => {
  const r = await req(cor, '/crm/charges', { lead_id: leadId, amount: 5000, description: 'Sinal do apartamento' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Integrações/);
  assert.equal((await req(adm, '/crm/integrations/pagamentos', { enabled: true, config: { access_token: 'chave-errada' } }, 'PUT')).status, 400, 'formato do token');
  await req(adm, '/crm/integrations/pagamentos', { enabled: true, config: { access_token: 'APP_USR-999-outro' } }, 'PUT');
  assert.equal((await req(adm, '/crm/integrations/pagamentos/test', {})).status, 400);
  await req(adm, '/crm/integrations/pagamentos', { enabled: true, config: { access_token: 'APP_USR-123-token', max_installments: 10 } }, 'PUT');
  const ok = await req(adm, '/crm/integrations/pagamentos/test', {});
  assert.equal(ok.status, 200);
  assert.match(ok.body.message, /WALISSONIMOVEIS/);
});

test('corretor gera cobrança: link do Mercado Pago, cliente avisado e outro corretor bloqueado', async () => {
  assert.equal((await req(beto, '/crm/charges', { lead_id: leadId, amount: 5000, description: 'Sinal' })).status, 403);
  const r = await req(cor, '/crm/charges', { lead_id: leadId, amount: 5000, description: 'Sinal do apartamento', kind: 'sinal', due_days: 3 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  chargeId = r.body.id;
  assert.match(r.body.checkout_url, /^https:\/\/www\.mercadopago\.com\.br\//);
  const pref = prefs.at(-1);
  assert.equal(pref.items[0].unit_price, 5000);
  assert.equal(pref.external_reference, `wi-charge-${chargeId}`);
  assert.equal(pref.payment_methods.installments, 10);
  assert.match(pref.notification_url, /\/api\/hooks\/pagamentos\/mercadopago$/);
  assert.equal(pref.payer.email, 'carla@exemplo.com');
  assert.ok(await get("SELECT id FROM notifications WHERE user_id = ? AND type = 'pagamento'", clientId));
  const mine = await req(cli, '/me/charges');
  assert.equal(mine.body.length, 1);
  assert.equal(mine.body[0].status, 'pendente');
  assert.ok(mine.body[0].checkout_url);
  assert.equal((await req(beto, '/crm/charges')).body.items.length, 0, 'corretor só vê as próprias');
});

test('webhook confirma o pagamento conferindo na API; valor diferente não é aceito', async () => {
  // Aviso falso: pagamento que não existe no Mercado Pago
  await hook({ type: 'payment', data: { id: '111' } });
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', chargeId)).status, 'pendente');

  payments.set('222', { id: 222, status: 'approved', external_reference: `wi-charge-${chargeId}`, transaction_amount: 1, payment_type_id: 'bank_transfer', date_approved: new Date().toISOString() });
  await hook({ type: 'payment', data: { id: '222' } });
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', chargeId)).status, 'pendente', 'valor errado não confirma');

  payments.set('333', { id: 333, status: 'approved', external_reference: `wi-charge-${chargeId}`, transaction_amount: 5000, payment_type_id: 'bank_transfer', date_approved: new Date().toISOString() });
  const res = await hook({ type: 'payment', data: { id: '333' } });
  assert.equal(res.status, 200);
  await wait();
  const c = await get<any>('SELECT * FROM charges WHERE id = ?', chargeId);
  assert.equal(c.status, 'pago');
  assert.equal(c.method, 'Pix');
  assert.ok(c.paid_at);
  assert.ok(await get("SELECT id FROM notifications WHERE user_id = ? AND title LIKE 'Pagamento recebido%'", corId));
  assert.ok(await get("SELECT id FROM lead_activities WHERE lead_id = ? AND content LIKE 'Pagamento confirmado%'", leadId));

  // Tentativa recusada depois não desfaz o pagamento
  payments.set('444', { id: 444, status: 'rejected', external_reference: `wi-charge-${chargeId}`, transaction_amount: 5000, payment_type_id: 'credit_card' });
  await hook({ type: 'payment', data: { id: '444' } });
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', chargeId)).status, 'pago');
  assert.equal((await req(cor, `/crm/charges/${chargeId}/cancel`, {})).status, 400, 'não cancela cobrança paga');
  assert.equal((await req(cli, '/me/charges')).body[0].checkout_url, null, 'link some depois de pago');
});

test('pagamento confirmado dispara automação "payment.paid"', async () => {
  await req(adm, '/crm/automations', { name: 'Agradecer', trigger: 'payment.paid', actions: [{ type: 'create_task', title: 'Enviar recibo para {nome}', due_hours: 1 }] });
  const r = await req(cor, '/crm/charges', { lead_id: leadId, amount: 1200.5, description: 'Taxa de contrato', kind: 'taxa' });
  payments.set('555', { id: 555, status: 'approved', external_reference: `wi-charge-${r.body.id}`, transaction_amount: 1200.5, payment_type_id: 'credit_card' });
  await realFetch(`${base}/api/hooks/pagamentos/mercadopago?type=payment&data.id=555`, { method: 'POST' });
  await wait(300);
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', r.body.id)).status, 'pago');
  assert.ok(await get("SELECT id FROM tasks WHERE lead_id = ? AND title = 'Enviar recibo para Carla'", leadId));
});

test('assinatura do webhook é exigida quando a chave secreta foi informada; conferir manualmente funciona', async () => {
  await req(adm, '/crm/integrations/pagamentos', { enabled: true, config: { webhook_secret: 'segredo-mp' } }, 'PUT');
  const r = await req(cor, '/crm/charges', { lead_id: leadId, amount: 300, description: 'Caução', kind: 'caucao' });
  payments.set('666', { id: 666, status: 'approved', external_reference: `wi-charge-${r.body.id}`, transaction_amount: 300, payment_type_id: 'ticket' });
  assert.equal((await hook({ type: 'payment', data: { id: '666' } })).status, 401);
  const ts = String(Date.now());
  const v1 = crypto.createHmac('sha256', 'segredo-mp').update(`id:666;request-id:req-1;ts:${ts};`).digest('hex');
  assert.equal((await hook({ type: 'payment', data: { id: '666' } }, { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': 'req-1' })).status, 200);
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', r.body.id)).status, 'pago');

  // Sem aviso: corretor confere manualmente
  const r2 = await req(cor, '/crm/charges', { lead_id: leadId, amount: 800, description: 'Aluguel de janeiro', kind: 'aluguel' });
  payments.set('777', { id: 777, status: 'approved', external_reference: `wi-charge-${r2.body.id}`, transaction_amount: 800, payment_type_id: 'debit_card' });
  const chk = await req(cor, `/crm/charges/${r2.body.id}/refresh`, {});
  assert.equal(chk.body.status, 'pago');
  const list = await req(cor, '/crm/charges');
  assert.ok(list.body.summary.received_month >= 5000 + 1200.5 + 300 + 800);
});
