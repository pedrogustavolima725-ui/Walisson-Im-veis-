import { createClient, type Client, type InStatement, type Transaction } from '@libsql/client';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.ts';

/*
 * Banco de dados: SQLite local (arquivo) em desenvolvimento ou Turso (SQLite na
 * nuvem, plano gratuito) em produção — mesma API e mesmo SQL.
 *   TURSO_DATABASE_URL=libsql://...  TURSO_AUTH_TOKEN=...
 */
type Param = string | number | bigint | null | Uint8Array | ArrayBuffer;

const remoteUrl = process.env.TURSO_DATABASE_URL?.trim();
let url: string;
// libsql://… → https://… (conexão HTTP: funciona atrás de qualquer proxy e não depende de WebSocket)
if (remoteUrl) url = remoteUrl.replace(/^libsql:\/\//, 'https://');
else if (process.env.NODE_TEST) url = `file:${path.join(os.tmpdir(), `wi-test-${process.pid}-${Date.now()}.db`)}`;
else {
  fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
  url = `file:${config.databasePath}`;
}
export const isRemoteDb = !!remoteUrl;
export const client: Client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN?.trim() || undefined });

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'cliente' CHECK (role IN ('cliente','corretor','admin')),
  avatar TEXT,
  creci TEXT,
  bio TEXT,
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  recovery_codes TEXT,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  marketing_opt_in INTEGER NOT NULL DEFAULT 0,
  terms_accepted_at INTEGER,
  last_login_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  mfa_pending INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS properties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL CHECK (purpose IN ('venda','aluguel','temporada')),
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'disponivel' CHECK (status IN ('disponivel','reservado','vendido','alugado','inativo','pendente')),
  price REAL NOT NULL,
  condo_fee REAL NOT NULL DEFAULT 0,
  iptu REAL NOT NULL DEFAULT 0,
  bedrooms INTEGER NOT NULL DEFAULT 0,
  suites INTEGER NOT NULL DEFAULT 0,
  bathrooms INTEGER NOT NULL DEFAULT 0,
  parking INTEGER NOT NULL DEFAULT 0,
  area REAL NOT NULL DEFAULT 0,
  land_area REAL NOT NULL DEFAULT 0,
  address TEXT NOT NULL DEFAULT '',
  neighborhood TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '',
  zip TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  features TEXT NOT NULL DEFAULT '[]',
  featured INTEGER NOT NULL DEFAULT 0,
  accepts_financing INTEGER NOT NULL DEFAULT 1,
  accepts_pets INTEGER NOT NULL DEFAULT 0,
  furnished INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_properties_search ON properties(status, purpose, type, city);

CREATE TABLE IF NOT EXISTS property_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS favorites (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, property_id)
);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  source TEXT NOT NULL DEFAULT 'site',
  stage TEXT NOT NULL DEFAULT 'novo' CHECK (stage IN ('novo','contato','visita','proposta','negociacao','ganho','perdido')),
  temperature TEXT NOT NULL DEFAULT 'morno' CHECK (temperature IN ('quente','morno','frio')),
  interest TEXT NOT NULL DEFAULT 'compra',
  budget REAL,
  message TEXT,
  property_id INTEGER REFERENCES properties(id) ON DELETE SET NULL,
  agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  lost_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_leads_agent ON leads(agent_id, stage);

CREATE TABLE IF NOT EXISTS integrations (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  client_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  property_id INTEGER REFERENCES properties(id) ON DELETE SET NULL,
  proposal_id INTEGER REFERENCES proposals(id) ON DELETE SET NULL,
  agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  payer_name TEXT NOT NULL,
  payer_email TEXT,
  description TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'sinal',
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  provider TEXT NOT NULL DEFAULT 'mercadopago',
  provider_ref TEXT,
  provider_payment_id TEXT,
  checkout_url TEXT,
  method TEXT,
  due_at INTEGER,
  paid_at INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_charges_lead ON charges(lead_id);
CREATE INDEX IF NOT EXISTS idx_charges_client ON charges(client_id);
CREATE TABLE IF NOT EXISTS automations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  trigger TEXT NOT NULL,
  conditions TEXT NOT NULL DEFAULT '{}',
  actions TEXT NOT NULL DEFAULT '[]',
  runs INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS automation_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  automation_id INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  lead_id INTEGER,
  ok INTEGER NOT NULL DEFAULT 1,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_runs ON automation_runs(automation_id, lead_id, created_at);
CREATE TABLE IF NOT EXISTS integration_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  direction TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_integration_logs ON integration_logs(key, id);
CREATE TABLE IF NOT EXISTS message_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  shared INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  channels TEXT NOT NULL,
  audience TEXT NOT NULL,
  filters TEXT,
  property_id INTEGER REFERENCES properties(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS campaign_recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  text TEXT NOT NULL,
  wa_status TEXT NOT NULL DEFAULT 'pendente',
  wa_at INTEGER,
  app_status TEXT NOT NULL DEFAULT 'nao',
  email_status TEXT NOT NULL DEFAULT 'nao'
);
CREATE INDEX IF NOT EXISTS idx_campaign_recipients ON campaign_recipients(campaign_id);
CREATE TABLE IF NOT EXISTS lead_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  type TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  due_at INTEGER,
  done INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'media',
  lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
  assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  client_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  scheduled_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'agendada' CHECK (status IN ('agendada','confirmada','realizada','cancelada')),
  notes TEXT,
  feedback TEXT,
  rating INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  agent_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  value REAL NOT NULL,
  payment TEXT NOT NULL DEFAULT 'financiamento',
  status TEXT NOT NULL DEFAULT 'enviada' CHECK (status IN ('rascunho','enviada','contraproposta','aceita','recusada')),
  notes TEXT,
  valid_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id INTEGER REFERENCES properties(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  read_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);

CREATE TABLE IF NOT EXISTS saved_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  filters TEXT NOT NULL,
  alert INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

-- Celulares que recebem notificações push (Firebase Cloud Messaging)
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL DEFAULT 'android',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id);

-- Fotos enviadas (guardadas no banco para sobreviver a reinícios do servidor)
CREATE TABLE IF NOT EXISTS files (
  name TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

/** Cria/atualiza as tabelas. Chamado uma vez na inicialização. */
export const ready = (async () => {
  if (!isRemoteDb) await client.executeMultiple('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  await client.executeMultiple(SCHEMA);
  // Migrações de colunas novas em bancos já existentes (ignora se a coluna já existe)
  for (const sql of [
    'ALTER TABLE users ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE users ADD COLUMN notify_push INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE users ADD COLUMN document TEXT', // CPF ou CNPJ (só dígitos), visível apenas para a equipe
    'ALTER TABLE properties ADD COLUMN review_note TEXT', // motivo da reprovação de imóvel enviado por proprietário
    'ALTER TABLE properties ADD COLUMN reviewed_at INTEGER',
    // Follow-up: próximo contato agendado com o lead e lembrete ao corretor
    'ALTER TABLE leads ADD COLUMN next_followup_at INTEGER',
    'ALTER TABLE leads ADD COLUMN followup_note TEXT',
    'ALTER TABLE leads ADD COLUMN followup_notified_at INTEGER',
    'ALTER TABLE leads ADD COLUMN opt_out INTEGER NOT NULL DEFAULT 0', // não quer receber disparos
    'ALTER TABLE leads ADD COLUMN wa_last_inbound_at INTEGER', // última mensagem recebida pela API do WhatsApp (janela de 24h)
    // Cobranças: página de pagamento própria (/pagar/:token) e Pix gerado na hora (PlanoraPay)
    'ALTER TABLE charges ADD COLUMN pay_token TEXT',
    'ALTER TABLE charges ADD COLUMN payer_cpf TEXT',
    'ALTER TABLE charges ADD COLUMN payer_phone TEXT',
    'ALTER TABLE charges ADD COLUMN pix_code TEXT',
    'ALTER TABLE charges ADD COLUMN pix_qr TEXT',
    'ALTER TABLE charges ADD COLUMN pix_expires_at INTEGER',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_charges_token ON charges(pay_token)',
  ]) {
    try { await client.execute(sql); } catch (e) { if (!/duplicate column/i.test(String((e as Error).message))) throw e; }
  }
})();

// Dentro de tx(), as consultas usam a transação ativa (sem precisar passá-la adiante)
const txStore = new AsyncLocalStorage<Transaction>();
const exec = (stmt: InStatement) => (txStore.getStore() ?? client).execute(stmt);
const toPlain = (rs: { columns: string[]; rows: ArrayLike<unknown>[] }) =>
  rs.rows.map((row) => Object.fromEntries(rs.columns.map((c, i) => [c, (row as unknown as unknown[])[i]])));

export async function all<T = any>(sql: string, ...params: Param[]): Promise<T[]> {
  return toPlain(await exec({ sql, args: params as never })) as T[];
}
export async function get<T = any>(sql: string, ...params: Param[]): Promise<T | undefined> {
  return (await all<T>(sql, ...params))[0];
}
export async function run(sql: string, ...params: Param[]) {
  const r = await exec({ sql, args: params as never });
  return { id: Number(r.lastInsertRowid ?? 0), changes: r.rowsAffected };
}
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  if (txStore.getStore()) return fn();
  const t = await client.transaction('write');
  try {
    const out = await txStore.run(t, fn);
    await t.commit();
    return out;
  } catch (e) {
    await t.rollback().catch(() => {});
    throw e;
  } finally {
    t.close();
  }
}
export const now = () => Date.now();
