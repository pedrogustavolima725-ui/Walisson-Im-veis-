import crypto from 'node:crypto';
import { all, get, run, now } from '../db.ts';
import { emitLead, leadActivity, nextAgentId, notify } from './events.ts';
import { scheduleFirstContact } from './followup.ts';
import { onEvent, type BusEvent } from './bus.ts';

/*
 * Integrações externas (WhatsApp Business, Meta Lead Ads, portais, webhooks, Pixel/Analytics).
 * As credenciais ficam no banco criptografadas (AES-256-GCM) com a chave APP_SECRET do servidor.
 */
export type IntegrationKey = 'whatsapp' | 'meta' | 'planorapay' | 'pagamentos' | 'portais' | 'webhook' | 'tracking';
export const INTEGRATION_KEYS: IntegrationKey[] = ['whatsapp', 'meta', 'planorapay', 'pagamentos', 'portais', 'webhook', 'tracking'];

/** Campos secretos: nunca voltam para a tela (só os 4 últimos caracteres). */
export const SECRET_FIELDS: Record<IntegrationKey, string[]> = {
  whatsapp: ['access_token', 'app_secret'],
  meta: ['page_access_token', 'app_secret'],
  planorapay: ['api_key', 'webhook_secret'],
  pagamentos: ['access_token', 'webhook_secret'],
  portais: [],
  webhook: ['outbound_secret'],
  tracking: [],
};
/** Tokens gerados pelo próprio app (para colar no painel do outro serviço). */
const GENERATED: Record<IntegrationKey, string[]> = {
  whatsapp: ['verify_token'],
  meta: ['verify_token'],
  planorapay: [],
  pagamentos: [],
  portais: ['feed_token', 'lead_token'],
  webhook: ['inbound_token', 'outbound_secret'],
  tracking: [],
};

const key = () => {
  const s = process.env.APP_SECRET?.trim() || process.env.TURSO_AUTH_TOKEN?.trim() || 'walisson-dev-secret';
  return crypto.createHash('sha256').update(`walisson-integrations:${s}`).digest();
};
function encrypt(plain: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${data.toString('base64url')}`;
}
function decrypt(enc: string): string | null {
  try {
    const [v, iv, tag, data] = enc.split('.');
    if (v !== 'v1') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch { return null; }
}

export type Integration = { key: IntegrationKey; enabled: boolean; config: Record<string, any>; updated_at: number | null; broken?: boolean };
const cache = new Map<IntegrationKey, { at: number; v: Integration }>();

export async function getIntegration(k: IntegrationKey): Promise<Integration> {
  const c = cache.get(k);
  if (c && Date.now() - c.at < 15_000) return c.v;
  const row = await get<{ enabled: number; config: string; updated_at: number }>('SELECT enabled, config, updated_at FROM integrations WHERE key = ?', k);
  let v: Integration = { key: k, enabled: false, config: {}, updated_at: null };
  if (row) {
    const plain = decrypt(row.config);
    // Chave do servidor mudou: credenciais precisam ser informadas de novo
    v = plain ? { key: k, enabled: !!row.enabled, config: JSON.parse(plain), updated_at: row.updated_at } : { key: k, enabled: false, config: {}, updated_at: row.updated_at, broken: true };
  }
  cache.set(k, { at: Date.now(), v });
  return v;
}

/** Salva a configuração; campos secretos em branco mantêm o valor anterior; tokens gerados são criados uma vez. */
export async function saveIntegration(k: IntegrationKey, enabled: boolean, input: Record<string, unknown>) {
  const cur = await getIntegration(k);
  const cfg: Record<string, any> = { ...cur.config };
  for (const [f, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if (SECRET_FIELDS[k].includes(f) && (v === '' || v === null)) continue;
    cfg[f] = typeof v === 'string' ? v.trim() : v;
  }
  for (const g of GENERATED[k]) if (!cfg[g]) cfg[g] = crypto.randomBytes(18).toString('base64url');
  await run(
    `INSERT INTO integrations (key, enabled, config, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET enabled = excluded.enabled, config = excluded.config, updated_at = excluded.updated_at`,
    k, enabled ? 1 : 0, encrypt(JSON.stringify(cfg)), now(),
  );
  cache.delete(k);
  return getIntegration(k);
}

export async function regenerateToken(k: IntegrationKey, field: string) {
  if (!GENERATED[k].includes(field)) return null;
  const cur = await getIntegration(k);
  return saveIntegration(k, cur.enabled, { [field]: crypto.randomBytes(18).toString('base64url') });
}

export async function removeIntegration(k: IntegrationKey) {
  await run('DELETE FROM integrations WHERE key = ?', k);
  cache.delete(k);
}

/** Versão para a tela: segredos mascarados. */
export function publicView(i: Integration) {
  const config: Record<string, unknown> = {};
  for (const [f, v] of Object.entries(i.config)) {
    if (SECRET_FIELDS[i.key].includes(f) && !GENERATED[i.key].includes(f)) config[f] = v ? `••••${String(v).slice(-4)}` : '';
    else config[f] = v;
  }
  return { key: i.key, enabled: i.enabled, config, updated_at: i.updated_at, broken: !!i.broken };
}

/* ---------------- Registro de eventos (para conferir se está chegando) ---------------- */
export async function logEvent(k: IntegrationKey, direction: 'entrada' | 'saida', ok: boolean, summary: string) {
  await run('INSERT INTO integration_logs (key, direction, ok, summary, created_at) VALUES (?,?,?,?,?)', k, direction, ok ? 1 : 0, summary.slice(0, 300), now());
  // Mantém só os 300 mais recentes
  await run('DELETE FROM integration_logs WHERE id <= (SELECT id FROM integration_logs ORDER BY id DESC LIMIT 1 OFFSET 300)');
}
export const recentLogs = (k: IntegrationKey, limit = 15) =>
  all('SELECT id, direction, ok, summary, created_at FROM integration_logs WHERE key = ? ORDER BY id DESC LIMIT ?', k, limit);

/* ---------------- Assinatura dos webhooks da Meta (X-Hub-Signature-256) ---------------- */
export function validMetaSignature(raw: Buffer | undefined, header: string | undefined, appSecret: string | undefined) {
  if (!raw || !header || !appSecret) return false;
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(raw).digest('hex')}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------------- Telefones ---------------- */
/** Normaliza para DDD + número (sem 55). */
export function brPhoneDigits(v: unknown) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  if (d.length === 10 && /^[1-9]{2}[6-9]/.test(d)) d = `${d.slice(0, 2)}9${d.slice(2)}`; // celular antigo sem o 9
  return d;
}
export function formatPhone(d: string) {
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return d || null;
}

/* ---------------- Lead vindo de fora ---------------- */
export type ExternalLead = {
  name?: string | null; email?: string | null; phone?: string | null; message?: string | null;
  source: string; origin: string; propertyCode?: string | null; propertyId?: number | null; interest?: string | null;
};

/** Cria o lead (ou junta com um lead aberto do mesmo telefone/e-mail), distribui ao corretor e avisa. */
export async function receiveExternalLead(x: ExternalLead) {
  const digits = brPhoneDigits(x.phone);
  const phone = digits.length >= 10 ? formatPhone(digits) : null;
  const email = x.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.email.trim()) ? x.email.trim().toLowerCase().slice(0, 254) : null;
  const name = (x.name?.trim() || (phone ? `Contato ${phone}` : email) || 'Contato sem nome').slice(0, 100);
  if (!phone && !email) return { error: 'Informe pelo menos telefone ou e-mail.' as const };

  const prop = x.propertyId
    ? await get<{ id: number; title: string; agent_id: number | null; purpose: string; price: number }>('SELECT id, title, agent_id, purpose, price FROM properties WHERE id = ?', x.propertyId)
    : x.propertyCode
      ? await get<{ id: number; title: string; agent_id: number | null; purpose: string; price: number }>('SELECT id, title, agent_id, purpose, price FROM properties WHERE code = ? COLLATE NOCASE', x.propertyCode.trim())
      : undefined;

  const last8 = digits.slice(-8);
  const existing = await get<{ id: number; agent_id: number | null; name: string }>(
    `SELECT id, agent_id, name FROM leads WHERE stage NOT IN ('ganho','perdido') AND (
       (? IS NOT NULL AND email = ?) OR
       (? != '' AND REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(phone,''),'(',''),')',''),'-',''),' ','') LIKE '%' || ?)
     ) ORDER BY updated_at DESC LIMIT 1`,
    email, email, last8.length === 8 ? last8 : '', last8,
  );
  const msg = x.message?.trim().slice(0, 2000) || null;
  const t = now();
  if (existing) {
    await run(
      'UPDATE leads SET phone = COALESCE(phone, ?), email = COALESCE(email, ?), property_id = COALESCE(property_id, ?), updated_at = ? WHERE id = ?',
      phone, email, prop?.id ?? null, t, existing.id,
    );
    await leadActivity(existing.id, null, x.source === 'whatsapp' ? 'whatsapp' : 'sistema', `${x.origin}${msg ? `: "${msg.slice(0, 500)}"` : ''}`);
    await notify(existing.agent_id, { type: 'lead', title: `${existing.name} voltou a entrar em contato`, body: `${x.origin}${msg ? ` — ${msg.slice(0, 100)}` : ''}`, link: `/crm/leads/${existing.id}` });
    return { id: existing.id, created: false };
  }
  const agentId = prop?.agent_id ?? (await nextAgentId());
  const interest = x.interest ?? (prop ? (prop.purpose === 'venda' ? 'compra' : 'aluguel') : 'compra');
  const { id } = await run(
    `INSERT INTO leads (name, email, phone, source, stage, temperature, interest, budget, message, property_id, agent_id, created_at, updated_at)
     VALUES (?,?,?,?, 'novo', 'quente', ?, ?, ?, ?, ?, ?, ?)`,
    name, email, phone, x.source, interest, prop?.price ?? null, msg, prop?.id ?? null, agentId, t, t,
  );
  await leadActivity(id, null, 'sistema', `Lead recebido automaticamente — ${x.origin}`);
  if (msg) await leadActivity(id, null, x.source === 'whatsapp' ? 'whatsapp' : 'nota', `Mensagem do cliente: "${msg.slice(0, 500)}"`);
  await scheduleFirstContact(id);
  await notify(agentId, { type: 'lead', title: `Novo lead — ${x.origin}`, body: `${name}${prop ? ` · ${prop.title}` : ''}`, link: `/crm/leads/${id}` });
  emitLead('lead.created', id, { origin: x.origin, message: msg });
  return { id, created: true };
}

/* ---------------- Webhook de saída (Zapier, Make, n8n, planilhas...) ---------------- */
async function sendWebhook(event: BusEvent, data: Record<string, unknown>) {
  try {
    const i = await getIntegration('webhook');
    if (!i.enabled || !i.config.outbound_url) return;
    const events: string[] = Array.isArray(i.config.events) ? i.config.events : [];
    if (events.length && !events.includes(event)) return;
    const body = JSON.stringify({ event, sent_at: new Date().toISOString(), data });
    const sig = crypto.createHmac('sha256', String(i.config.outbound_secret ?? '')).update(body).digest('hex');
    const r = await fetch(String(i.config.outbound_url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'WalissonImoveis-Webhook/1.0', 'x-walisson-event': event, 'x-walisson-signature': `sha256=${sig}` },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    await logEvent('webhook', 'saida', r.ok, `${event} → ${r.status}`);
  } catch (e) {
    await logEvent('webhook', 'saida', false, `${event} → falhou: ${(e as Error).message}`).catch(() => {});
  }
}
onEvent(sendWebhook);
