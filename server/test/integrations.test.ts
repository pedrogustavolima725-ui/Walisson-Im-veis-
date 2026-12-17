// Integrações: WhatsApp, Meta Lead Ads, portais, webhooks e Pixel
process.env.NODE_TEST = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const { ready, get, all, run, now } = await import('../src/db.ts');
const { createApp } = await import('../src/app.ts');
const { hashPassword } = await import('../src/lib/crypto.ts');

let server: Server;
let base = '';
type Sess = { cookie: string; csrf: string };
const mk = (): Sess => ({ cookie: '', csrf: '' });
const adm = mk();
const cor = mk();

// Respostas falsas da API da Meta (Graph); o resto passa direto
const realFetch = globalThis.fetch;
const graphCalls: { url: string; body?: string }[] = [];
const outbound: { url: string; headers: Record<string, string>; body: string }[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://graph.facebook.com/')) {
    graphCalls.push({ url, body: init?.body });
    if (url.includes('/LG123?')) return Response.json({ platform: 'ig', campaign_name: 'Lançamento Jardins', field_data: [{ name: 'full_name', values: ['Paula Souza'] }, { name: 'email', values: ['paula@exemplo.com'] }, { name: 'phone_number', values: ['+5534999887766'] }, { name: 'quantos_quartos?', values: ['3'] }] });
    if (url.includes('/messages')) return Response.json({ messages: [{ id: 'wamid.X' }] });
    return Response.json({ error: { message: 'not mocked' } }, { status: 400 });
  }
  if (url.startsWith('https://hooks.exemplo.com/')) {
    outbound.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body) });
    return new Response('ok');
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
const hook = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  realFetch(`${base}/api/hooks${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const sign = (raw: string, secret: string) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  await ready;
  const t = now();
  const h = await hashPassword('SenhaForte2026');
  await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Admin Teste','admin@exemplo.com',?, 'admin', ?, ?)", h, t, t);
  await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Ana Corretora','ana@exemplo.com',?, 'corretor', ?, ?)", h, t, t);
  await run(
    `INSERT INTO properties (code, title, description, type, purpose, price, bedrooms, bathrooms, suites, parking, area, address, neighborhood, city, state, zip, features, status, featured, created_at, updated_at)
     VALUES ('WI-100','Casa com piscina & jardim','Linda casa','casa','venda',850000,3,2,1,2,180,'Rua A, 10','Centro','Uberlândia','MG','38400-000','["Piscina"]','disponivel',1,?,?)`,
    t, t,
  );
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await req(adm, '/auth/login', { email: 'admin@exemplo.com', password: 'SenhaForte2026' });
  await req(cor, '/auth/login', { email: 'ana@exemplo.com', password: 'SenhaForte2026' });
});
after(() => { server.close(); globalThis.fetch = realFetch; });

test('só o administrador configura integrações e os segredos nunca voltam para a tela', async () => {
  assert.equal((await req(cor, '/crm/integrations')).status, 403);
  const bad = await req(adm, '/crm/integrations/whatsapp', { enabled: true, config: { phone_number_id: '123456789' } }, 'PUT');
  assert.equal(bad.status, 400, 'não ativa sem token e chave secreta');
  assert.ok(bad.body.fields?.access_token);

  const ok = await req(adm, '/crm/integrations/whatsapp', { enabled: true, config: { phone_number_id: '123456789', access_token: 'EAAGsegredoMuitoLongo9876', app_secret: 'appsecret-wa' } }, 'PUT');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.enabled, true);
  const list = await req(adm, '/crm/integrations');
  const wa = list.body.items.find((i: any) => i.key === 'whatsapp');
  assert.ok(!JSON.stringify(list.body).includes('EAAGsegredoMuitoLongo9876'), 'token não aparece');
  assert.match(wa.config.access_token, /9876$/);
  assert.ok(wa.config.verify_token, 'token de verificação gerado');
  assert.match(wa.urls.callback_url, /\/api\/hooks\/whatsapp$/);

  // Salvar de novo com o segredo em branco mantém o anterior
  await req(adm, '/crm/integrations/whatsapp', { enabled: true, config: { phone_number_id: '123456789', access_token: '' } }, 'PUT');
  const raw = await get<{ config: string }>("SELECT config FROM integrations WHERE key = 'whatsapp'");
  assert.ok(!raw!.config.includes('EAAG'), 'guardado criptografado no banco');
});

test('WhatsApp: verificação da Meta, assinatura obrigatória e mensagem recebida vira lead', async () => {
  const list = await req(adm, '/crm/integrations');
  const verify = list.body.items.find((i: any) => i.key === 'whatsapp').config.verify_token;
  const v = await realFetch(`${base}/api/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=${verify}&hub.challenge=4321`);
  assert.equal(await v.text(), '4321');
  assert.equal((await realFetch(`${base}/api/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=1`)).status, 403);

  const payload = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [{ wa_id: '5534988776655', profile: { name: 'Marcos Lima' } }], messages: [{ from: '5534988776655', type: 'text', text: { body: 'Oi, a casa WI-100 ainda está disponível?' } }] } }] }] });
  assert.equal((await hook('/whatsapp', payload, { 'x-hub-signature-256': sign(payload, 'errada') })).status, 401);
  assert.equal((await hook('/whatsapp', payload, { 'x-hub-signature-256': sign(payload, 'appsecret-wa') })).status, 200);
  await wait(150);
  const lead = await get<any>("SELECT * FROM leads WHERE name = 'Marcos Lima'");
  assert.ok(lead, 'lead criado');
  assert.equal(lead.source, 'whatsapp');
  assert.equal(lead.phone, '(34) 98877-6655');
  assert.ok(lead.wa_last_inbound_at);
  assert.ok(lead.next_followup_at, 'lembrete de primeiro contato');

  // Segunda mensagem do mesmo número não duplica o lead
  const p2 = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: '5534988776655', type: 'text', text: { body: 'Pode me ligar?' } }] } }] }] });
  await hook('/whatsapp', p2, { 'x-hub-signature-256': sign(p2, 'appsecret-wa') });
  await wait(150);
  assert.equal((await all("SELECT id FROM leads WHERE phone = '(34) 98877-6655'")).length, 1);
  const acts = await all<{ content: string }>('SELECT content FROM lead_activities WHERE lead_id = ?', lead.id);
  assert.ok(acts.some((a) => a.content.includes('Pode me ligar?')));
});

test('WhatsApp automático: corretor envia mensagem pela API para o lead', async () => {
  const lead = await get<any>("SELECT id FROM leads WHERE name = 'Marcos Lima'");
  await run('UPDATE leads SET agent_id = (SELECT id FROM users WHERE email = ?) WHERE id = ?', 'ana@exemplo.com', lead.id);
  assert.equal((await req(cor, '/crm/templates')).body.whatsapp_api, true);
  const r = await req(cor, `/crm/leads/${lead.id}/message`, { channel: 'whatsapp_api', text: 'Olá Marcos! Está disponível sim.' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const call = graphCalls.find((c) => c.url.includes('/123456789/messages'));
  assert.ok(call);
  const sent = JSON.parse(call!.body!);
  assert.equal(sent.to, '5534988776655');
  assert.equal(sent.text.body, 'Olá Marcos! Está disponível sim.');
  const l2 = await get<any>('SELECT stage FROM leads WHERE id = ?', lead.id);
  assert.equal(l2.stage, 'contato', 'saiu de Novo');
});

test('Meta Lead Ads: lead do formulário do Instagram cai no CRM', async () => {
  await req(adm, '/crm/integrations/meta', { enabled: true, config: { page_access_token: 'PAGE-TOKEN-1234', app_secret: 'meta-secret' } }, 'PUT');
  const payload = JSON.stringify({ entry: [{ changes: [{ field: 'leadgen', value: { leadgen_id: 'LG123' } }] }] });
  assert.equal((await hook('/meta', payload, { 'x-hub-signature-256': sign(payload, 'meta-secret') })).status, 200);
  await wait(200);
  const lead = await get<any>("SELECT * FROM leads WHERE email = 'paula@exemplo.com'");
  assert.ok(lead);
  assert.equal(lead.name, 'Paula Souza');
  assert.equal(lead.source, 'instagram');
  assert.equal(lead.phone, '(34) 99988-7766');
  assert.match(lead.message, /Lançamento Jardins/);
  assert.match(lead.message, /quartos/);
});

test('Portais: feed VRSync com os imóveis e lead recebido pelo token', async () => {
  const r = await req(adm, '/crm/integrations/portais', { enabled: true, config: { publish: 'todos' } }, 'PUT');
  const feedUrl: string = r.body.urls.feed_url;
  const leadUrl: string = r.body.urls.lead_url;
  const path = feedUrl.slice(feedUrl.indexOf('/api/hooks'));
  const xml = await (await realFetch(`${base}${path}`)).text();
  assert.match(xml, /<ListingID>WI-100<\/ListingID>/);
  assert.match(xml, /<ListPrice currency="BRL">850000<\/ListPrice>/);
  assert.match(xml, /Casa com piscina & jardim/, 'título em CDATA');
  assert.equal((await realFetch(`${base}/api/hooks/portais/errado/vrsync.xml`)).status, 404);

  const leadPath = leadUrl.slice(leadUrl.indexOf('/api/hooks') + '/api/hooks'.length);
  const l = await hook(leadPath, { leadOrigin: 'ZAP', name: 'Rita Alves', email: 'rita@exemplo.com', ddd: '34', phone: '991112222', message: 'Quero visitar', clientListingId: 'WI-100' });
  assert.equal(l.status, 200);
  const lead = await get<any>("SELECT * FROM leads WHERE email = 'rita@exemplo.com'");
  assert.equal(lead.source, 'portal');
  assert.ok(lead.property_id, 'vinculado ao imóvel pelo código');
  assert.equal((await hook('/portais/lead?token=errado', { name: 'X', email: 'x@x.com' })).status, 401);
});

test('Webhooks: entrada genérica (Zapier/Make) e saída assinada a cada novo lead', async () => {
  const r = await req(adm, '/crm/integrations/webhook', { enabled: true, config: { outbound_url: 'https://hooks.exemplo.com/novo-lead', events: ['lead.created'] } }, 'PUT');
  assert.equal(r.status, 200);
  const list = await req(adm, '/crm/integrations');
  const wh = list.body.items.find((i: any) => i.key === 'webhook');
  const token = wh.config.inbound_token;
  assert.equal((await hook('/lead', { nome: 'Sem token', email: 'a@a.com' })).status, 401);
  const res = await hook('/lead', { nome: 'Lucas Prado', email: 'lucas@exemplo.com', telefone: '34 99100-2000', origem: 'Site parceiro' }, { authorization: `Bearer ${token}` });
  assert.equal(res.status, 200);
  const j: any = await res.json();
  assert.equal(j.created, true);
  assert.equal((await hook('/lead', { nome: 'Sem contato' }, { authorization: `Bearer ${token}` })).status, 400);
  await wait(200);
  const out = outbound.find((o) => o.body.includes('Lucas Prado'));
  assert.ok(out, 'webhook de saída disparado');
  assert.equal(out!.headers['x-walisson-event'], 'lead.created');
  const secret = (await (async () => {
    const { getIntegration } = await import('../src/lib/integrations.ts');
    return (await getIntegration('webhook')).config.outbound_secret as string;
  })());
  assert.equal(out!.headers['x-walisson-signature'], sign(out!.body, secret));
});

test('Pixel e Analytics: códigos públicos só quando ativado', async () => {
  const anon = mk();
  assert.deepEqual((await req(anon, '/public-config')).body.tracking, {});
  assert.equal((await req(adm, '/crm/integrations/tracking', { enabled: true, config: { meta_pixel_id: 'abc' } }, 'PUT')).status, 400);
  await req(adm, '/crm/integrations/tracking', { enabled: true, config: { meta_pixel_id: '1234567890', ga4_id: 'g-abc123xyz' } }, 'PUT');
  await wait(0);
  const t = (await req(anon, '/public-config')).body.tracking;
  assert.equal(t.meta_pixel_id, '1234567890');
  assert.equal(t.ga4_id, 'G-ABC123XYZ');
});
