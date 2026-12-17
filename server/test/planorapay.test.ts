// Gateway PlanoraPay (Pix): página de pagamento, Pix gerado na hora, webhook assinado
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
const anon = mk();

// API do PlanoraPay simulada (formato de lib/api-v1.js do PlanoraPay)
const KEY = 'pp_live_abcdef123456';
const SECRET = 'whsec_segredo123456';
const realFetch = globalThis.fetch;
const created: any[] = [];
const remote = new Map<string, any>();
let nextId = 900;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://planorapay.com.br/api/v1/')) {
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${KEY}`) return Response.json({ error: { code: 'unauthorized', message: 'Credencial ausente ou inválida.' } }, { status: 401 });
    const path = url.slice('https://planorapay.com.br/api/v1'.length);
    if (path === '/account') return Response.json({ id: '1', object: 'account', business: 'Walisson Imóveis', status: 'active', can_sell: true });
    if (path === '/charges' && init?.method === 'POST') {
      const b = JSON.parse(init.body);
      if (!/^\d{11}$/.test(b.customer.cpf)) return Response.json({ error: { code: 'invalid_customer', message: 'customer.cpf inválido.' } }, { status: 422 });
      created.push(b);
      const id = String(nextId++);
      const c = { id, object: 'charge', status: 'pending', amount_cents: b.amount_cents, expires_at: new Date(Date.now() + 3_600_000).toISOString(), paid_at: null, environment: 'live' };
      remote.set(id, c);
      return Response.json({ ...c, pix: { copia_e_cola: `00020126PIX${id}`, qr_code_svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' } }, { status: 201 });
    }
    const m = /^\/charges\/(\d+)$/.exec(path);
    if (m) return remote.has(m[1]) ? Response.json(remote.get(m[1])) : Response.json({ error: { code: 'not_found', message: 'Cobrança não encontrada.' } }, { status: 404 });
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
const hook = (event: unknown, secret = SECRET) => {
  const raw = JSON.stringify(event);
  return realFetch(`${base}/api/hooks/pagamentos/planorapay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-planora-signature': crypto.createHmac('sha256', secret).update(raw).digest('hex') },
    body: raw,
  });
};
const wait = (ms = 200) => new Promise((r) => setTimeout(r, ms));
let leadId = 0;
let corId = 0;
let token = '';
let chargeId = 0;

before(async () => {
  await ready;
  const t = now();
  const h = await hashPassword('SenhaForte2026');
  await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Admin Teste','admin@exemplo.com',?, 'admin', ?, ?)", h, t, t);
  corId = (await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Ana Corretora','ana@exemplo.com',?, 'corretor', ?, ?)", h, t, t)).id;
  leadId = (await run("INSERT INTO leads (name, phone, source, stage, agent_id, created_at, updated_at) VALUES ('Rafael Souza','(34) 99111-2222','whatsapp','proposta',?,?,?)", corId, t, t)).id;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await req(adm, '/auth/login', { email: 'admin@exemplo.com', password: 'SenhaForte2026' });
  await req(cor, '/auth/login', { email: 'ana@exemplo.com', password: 'SenhaForte2026' });
});
after(() => { server.close(); globalThis.fetch = realFetch; });

test('configuração: exige chave pp_ e segredo whsec_, e o teste de conexão lê a conta', async () => {
  assert.equal((await req(adm, '/crm/integrations/planorapay', { enabled: true, config: { api_key: 'sk_errada' } }, 'PUT')).status, 400);
  assert.equal((await req(adm, '/crm/integrations/planorapay', { enabled: true, config: { api_key: KEY } }, 'PUT')).status, 400, 'sem segredo do webhook não ativa');
  const ok = await req(adm, '/crm/integrations/planorapay', { enabled: true, config: { api_key: KEY, webhook_secret: SECRET } }, 'PUT');
  assert.equal(ok.status, 200);
  assert.match(ok.body.urls.webhook_url, /\/api\/hooks\/pagamentos\/planorapay$/);
  const t = await req(adm, '/crm/integrations/planorapay/test', {});
  assert.equal(t.status, 200);
  assert.match(t.body.message, /Walisson Imóveis/);
});

test('cobrança usa o PlanoraPay e gera a página /pagar (o Pix só nasce quando o cliente abre)', async () => {
  const r = await req(cor, '/crm/charges', { lead_id: leadId, amount: 2500.75, description: 'Sinal da casa no Jardim Karaíba', kind: 'sinal' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.provider, 'planorapay');
  assert.match(r.body.checkout_url, /\/pagar\/[\w-]{16,}$/);
  chargeId = r.body.id;
  token = r.body.checkout_url.split('/pagar/')[1];
  assert.equal(created.length, 0, 'nenhum Pix criado ainda');
  assert.equal((await req(cor, '/crm/charges')).body.provider, 'planorapay');

  const page = await req(anon, `/pay/${token}`);
  assert.equal(page.status, 200);
  assert.equal(page.body.amount, 2500.75);
  assert.equal(page.body.payer_first_name, 'Rafael');
  assert.deepEqual(page.body.needs, { cpf: true, email: true });
  assert.equal(page.body.pix, null);
  assert.equal((await req(anon, '/pay/token-que-nao-existe-123')).status, 404);
});

test('cliente informa CPF e e-mail e recebe o Pix; reabrir reaproveita o mesmo Pix', async () => {
  const bad = await req(anon, `/pay/${token}/pix`, { cpf: '111.111.111-11', email: 'rafael@exemplo.com' });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields?.cpf);
  const r = await req(anon, `/pay/${token}/pix`, { cpf: '529.982.247-25', email: 'rafael@exemplo.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.pix.code, /^00020126PIX/);
  assert.ok(r.body.pix.qr_svg.startsWith('<svg'));
  const sent = created.at(-1);
  assert.equal(sent.amount_cents, 250075);
  assert.equal(sent.customer.cpf, '52998224725');
  assert.equal(sent.customer.name, 'Rafael Souza');
  assert.equal(sent.description, 'Sinal da casa no Jardim Karaíba');
  const again = await req(anon, `/pay/${token}/pix`, {});
  assert.equal(again.body.pix.code, r.body.pix.code);
  assert.equal(created.length, 1, 'não gerou outro Pix');
  const page = await req(anon, `/pay/${token}`);
  assert.deepEqual(page.body.needs, { cpf: false, email: false });
  assert.equal(page.body.email_hint, 'ra•••@exemplo.com');
});

test('webhook: assinatura obrigatória, aviso de teste ignorado e pagamento conferido na API', async () => {
  const c = await get<any>('SELECT provider_ref FROM charges WHERE id = ?', chargeId);
  const ev = { id: 'evt_1', type: 'charge.paid', created_at: new Date().toISOString(), livemode: true, data: { id: c.provider_ref, status: 'paid', amount: 250075 } };
  assert.equal((await hook(ev, 'whsec_outro_segredo')).status, 401);
  // Aviso diz "pago", mas na API ainda está pendente: não marca
  assert.equal((await hook(ev)).status, 200);
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', chargeId)).status, 'pendente');
  // Aviso do modo de teste com chave de produção: ignorado
  remote.get(c.provider_ref).status = 'paid';
  remote.get(c.provider_ref).paid_at = new Date().toISOString();
  await hook({ ...ev, livemode: false });
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', chargeId)).status, 'pendente');
  // Agora sim
  await hook(ev);
  await wait();
  const paid = await get<any>('SELECT * FROM charges WHERE id = ?', chargeId);
  assert.equal(paid.status, 'pago');
  assert.equal(paid.method, 'Pix');
  assert.ok(await get("SELECT id FROM notifications WHERE user_id = ? AND title LIKE 'Pagamento recebido%'", corId));
  assert.equal((await req(anon, `/pay/${token}`)).body.status, 'pago');
  assert.equal((await req(anon, `/pay/${token}/pix`, {})).status, 400, 'não gera Pix de cobrança paga');
});

test('valor diferente não confirma; estorno é registrado; conferir manualmente funciona', async () => {
  const r = await req(cor, '/crm/charges', { lead_id: leadId, amount: 100, description: 'Taxa de cadastro', kind: 'taxa' });
  const tk = r.body.checkout_url.split('/pagar/')[1];
  await req(anon, `/pay/${tk}/pix`, { cpf: '52998224725', email: 'rafael@exemplo.com' });
  const ref = (await get<any>('SELECT provider_ref FROM charges WHERE id = ?', r.body.id)).provider_ref;
  Object.assign(remote.get(ref), { status: 'paid', amount_cents: 100 }); // pagou R$ 1,00 em vez de R$ 100
  await hook({ id: 'evt_2', type: 'charge.paid', livemode: true, data: { id: ref } });
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', r.body.id)).status, 'pendente');
  remote.get(ref).amount_cents = 10000;
  const chk = await req(cor, `/crm/charges/${r.body.id}/refresh`, {});
  assert.equal(chk.body.status, 'pago');
  remote.get(ref).status = 'refunded';
  await hook({ id: 'evt_3', type: 'charge.refunded', livemode: true, data: { id: ref } });
  await wait();
  assert.equal((await get<any>('SELECT status FROM charges WHERE id = ?', r.body.id)).status, 'estornado');
});
