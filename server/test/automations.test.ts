// Automações: gatilhos, condições, ações e proteção contra loop
process.env.NODE_TEST = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const { ready, get, all, run, now } = await import('../src/db.ts');
const { createApp } = await import('../src/app.ts');
const { hashPassword } = await import('../src/lib/crypto.ts');
const { runNoContactRules } = await import('../src/lib/automations.ts');

let server: Server;
let base = '';
type Sess = { cookie: string; csrf: string };
const mk = (): Sess => ({ cookie: '', csrf: '' });
const adm = mk();
const cor = mk();
const req = async (s: Sess, path: string, body?: unknown, method?: string) => {
  const r = await fetch(`${base}/api${path}`, {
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
const wait = (ms = 150) => new Promise((r) => setTimeout(r, ms));
let corId = 0;
let clientId = 0;

before(async () => {
  await ready;
  const t = now();
  const h = await hashPassword('SenhaForte2026');
  await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Admin Teste','admin@exemplo.com',?, 'admin', ?, ?)", h, t, t);
  corId = (await run("INSERT INTO users (name, email, password_hash, role, created_at, updated_at) VALUES ('Ana Corretora','ana@exemplo.com',?, 'corretor', ?, ?)", h, t, t)).id;
  clientId = (await run("INSERT INTO users (name, email, phone, password_hash, role, created_at, updated_at) VALUES ('Carla Cliente','carla@exemplo.com','(11) 98888-7777',?, 'cliente', ?, ?)", h, t, t)).id;
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await req(adm, '/auth/login', { email: 'admin@exemplo.com', password: 'SenhaForte2026' });
  await req(cor, '/auth/login', { email: 'ana@exemplo.com', password: 'SenhaForte2026' });
});
after(() => server.close());

test('só o administrador cria automações e a validação explica o erro', async () => {
  assert.equal((await req(cor, '/crm/automations')).status, 403);
  const bad = await req(adm, '/crm/automations', { name: 'Sem ação', trigger: 'lead.created', actions: [] });
  assert.equal(bad.status, 400);
  const loop = await req(adm, '/crm/automations', { name: 'Loop', trigger: 'lead.stage_changed', conditions: { stage_to: 'visita' }, actions: [{ type: 'set_stage', stage: 'visita' }] });
  assert.equal(loop.status, 400);
});

test('novo lead do Instagram: cria tarefa, marca quente e avisa o corretor (condição de origem respeitada)', async () => {
  const r = await req(adm, '/crm/automations', {
    name: 'Lead do Instagram', trigger: 'lead.created', conditions: { sources: ['instagram'] },
    actions: [{ type: 'create_task', title: 'Ligar para {nome}', due_hours: 2, priority: 'alta' }, { type: 'set_temperature', temperature: 'quente' }, { type: 'notify_agent', text: '{nome_completo} veio do Instagram' }],
  });
  assert.equal(r.status, 201);
  const ig = await req(cor, '/crm/leads', { name: 'Bruno Costa', phone: '(11) 97777-1111', source: 'instagram', temperature: 'frio' });
  const site = await req(cor, '/crm/leads', { name: 'Diego Site', phone: '(11) 97777-2222', source: 'site', temperature: 'frio' });
  await wait();
  const task = await get<any>('SELECT * FROM tasks WHERE lead_id = ?', ig.body.id);
  assert.equal(task.title, 'Ligar para Bruno');
  assert.equal(task.priority, 'alta');
  assert.equal(task.assigned_to, corId);
  assert.equal((await get<any>('SELECT temperature FROM leads WHERE id = ?', ig.body.id)).temperature, 'quente');
  const n = await get<any>("SELECT * FROM notifications WHERE user_id = ? AND type = 'automacao'", corId);
  assert.match(n.body, /Bruno Costa veio do Instagram/);
  assert.equal(await get('SELECT id FROM tasks WHERE lead_id = ?', site.body.id), undefined, 'lead do site não entra');
  const runs = (await req(adm, `/crm/automations/${r.body.id}/runs`)).body;
  assert.equal(runs.length, 1);
  assert.match(runs[0].detail, /tarefa/);
});

test('etapa "Visita": manda mensagem no chat do app; mudança feita pela automação não gera loop', async () => {
  const lead = (await run("INSERT INTO leads (name, email, phone, source, stage, user_id, agent_id, created_at, updated_at) VALUES ('Carla Cliente','carla@exemplo.com','(11) 98888-7777','app','contato',?,?,?,?)", clientId, corId, now(), now())).id;
  await req(adm, '/crm/automations', { name: 'Confirma visita', trigger: 'lead.stage_changed', conditions: { stage_to: 'visita' }, actions: [{ type: 'send_message', channel: 'app', text: 'Oi {nome}, sua visita está marcada! {corretor} vai te acompanhar.' }] });
  await req(adm, '/crm/automations', { name: 'Negociação vira proposta', trigger: 'lead.stage_changed', conditions: { stage_to: 'negociacao' }, actions: [{ type: 'set_stage', stage: 'proposta' }] });
  await req(adm, '/crm/automations', { name: 'Proposta vira negociação', trigger: 'lead.stage_changed', conditions: { stage_to: 'proposta' }, actions: [{ type: 'set_stage', stage: 'negociacao' }] });

  await req(cor, `/crm/leads/${lead}`, { stage: 'visita' }, 'PATCH');
  await wait();
  const msg = await get<any>('SELECT m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.client_id = ?', clientId);
  assert.equal(msg.body, 'Oi Carla, sua visita está marcada! Ana vai te acompanhar.');
  assert.ok(await get("SELECT id FROM notifications WHERE user_id = ? AND type = 'mensagem'", clientId), 'cliente recebe aviso');

  await req(cor, `/crm/leads/${lead}`, { stage: 'negociacao' }, 'PATCH');
  await wait(300);
  assert.equal((await get<any>('SELECT stage FROM leads WHERE id = ?', lead)).stage, 'proposta', 'ação rodou uma vez e parou');
});

test('cliente que pediu para não receber mensagens é respeitado', async () => {
  const lead = (await run("INSERT INTO leads (name, phone, source, stage, user_id, agent_id, opt_out, created_at, updated_at) VALUES ('Sem Msg','(11) 91111-0000','app','contato',?,?,1,?,?)", clientId, corId, now(), now())).id;
  const before = (await all('SELECT id FROM messages')).length;
  await req(cor, `/crm/leads/${lead}`, { stage: 'visita' }, 'PATCH');
  await wait();
  assert.equal((await all('SELECT id FROM messages')).length, before);
});

test('lead sem contato há N dias: entra uma vez só e regra desativada não roda', async () => {
  const old = now() - 5 * 86_400_000;
  const lead = (await run("INSERT INTO leads (name, phone, source, stage, agent_id, created_at, updated_at) VALUES ('Lead Parado','(11) 92222-0000','site','contato',?,?,?)", corId, old, old)).id;
  const r = await req(adm, '/crm/automations', { name: 'Reativar parado', trigger: 'lead.no_contact', conditions: { days: 3 }, actions: [{ type: 'schedule_followup', hours: 1, note: 'Retomar contato com {nome}' }] });
  await req(adm, `/crm/automations/${r.body.id}`, { enabled: false }, 'PATCH');
  await runNoContactRules();
  assert.equal((await get<any>('SELECT followup_note FROM leads WHERE id = ?', lead)).followup_note, null);
  await req(adm, `/crm/automations/${r.body.id}`, { enabled: true }, 'PATCH');
  await runNoContactRules();
  assert.equal((await get<any>('SELECT followup_note FROM leads WHERE id = ?', lead)).followup_note, 'Retomar contato com Lead');
  await runNoContactRules();
  assert.equal((await all('SELECT id FROM automation_runs WHERE automation_id = ? AND lead_id = ?', r.body.id, lead)).length, 1);
  // Lead com contato recente não entra
  const fresh = (await run("INSERT INTO leads (name, phone, source, stage, agent_id, created_at, updated_at) VALUES ('Lead Ativo','(11) 93333-0000','site','contato',?,?,?)", corId, old, old)).id;
  await run("INSERT INTO lead_activities (lead_id, user_id, type, content, created_at) VALUES (?, ?, 'ligacao', 'Liguei', ?)", fresh, corId, now());
  await runNoContactRules();
  assert.equal((await get<any>('SELECT followup_note FROM leads WHERE id = ?', fresh)).followup_note, null);
});
