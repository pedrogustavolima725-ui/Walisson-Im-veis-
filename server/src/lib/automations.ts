import { all, get, run, now } from '../db.ts';
import { config } from '../config.ts';
import { emitLead, leadActivity, notify } from './events.ts';
import { onEvent, type BusEvent } from './bus.ts';
import { emailLayout, mailEnabled, sendMail } from './mailer.ts';
import { brPhoneDigits } from './integrations.ts';
import { sendWhatsAppText } from './whatsapp.ts';

/*
 * Automações: "quando X acontecer (e o lead for assim), faça Y".
 * Gatilhos vêm do barramento de eventos; "lead sem contato há N dias" é conferido de tempos em tempos.
 */
export const TRIGGERS = ['lead.created', 'lead.stage_changed', 'lead.message_received', 'lead.no_contact', 'visit.scheduled', 'proposal.created', 'proposal.accepted', 'payment.paid'] as const;
export type Trigger = (typeof TRIGGERS)[number];

export type Conditions = { stage_to?: string; sources?: string[]; temperatures?: string[]; interests?: string[]; days?: number };
export type Action =
  | { type: 'notify_agent'; text?: string }
  | { type: 'create_task'; title: string; due_hours: number; priority?: 'alta' | 'media' | 'baixa' }
  | { type: 'schedule_followup'; hours: number; note?: string }
  | { type: 'send_message'; channel: 'app' | 'email' | 'whatsapp_api'; text: string; subject?: string }
  | { type: 'set_stage'; stage: string }
  | { type: 'set_temperature'; temperature: 'quente' | 'morno' | 'frio' };

type Rule = { id: number; name: string; trigger: Trigger; conditions: Conditions; actions: Action[] };
type Lead = {
  id: number; name: string; email: string | null; phone: string | null; source: string; stage: string; temperature: string; interest: string;
  property_id: number | null; agent_id: number | null; user_id: number | null; property_title?: string | null; agent_name?: string | null; opt_out?: number;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CONTACT_TYPES = "('ligacao','whatsapp','email','reuniao','visita')";
const STAGE_LABEL: Record<string, string> = { novo: 'Novo', contato: 'Em contato', visita: 'Visita', proposta: 'Proposta', negociacao: 'Negociação', ganho: 'Ganho', perdido: 'Perdido' };

const firstName = (n: string | null | undefined) => (n ?? '').trim().split(/\s+/)[0] ?? '';
export function renderText(text: string, lead: Lead) {
  const base = config.appUrl.replace(/\/$/, '');
  return text
    .replaceAll('{nome}', firstName(lead.name))
    .replaceAll('{nome_completo}', lead.name)
    .replaceAll('{corretor}', firstName(lead.agent_name) || 'nossa equipe')
    .replaceAll('{imovel}', lead.property_title ?? 'o imóvel')
    .replaceAll('{link}', lead.property_id ? `${base}/imovel/${lead.property_id}` : base)
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

async function loadLead(id: number) {
  return get<Lead>(
    `SELECT l.*, p.title AS property_title, a.name AS agent_name FROM leads l
     LEFT JOIN properties p ON p.id = l.property_id LEFT JOIN users a ON a.id = l.agent_id WHERE l.id = ?`,
    id,
  );
}

export function matches(rule: Rule, lead: Lead, data: Record<string, any>) {
  const c = rule.conditions ?? {};
  if (rule.trigger === 'lead.stage_changed' && c.stage_to && data.to !== c.stage_to) return false;
  if (c.sources?.length && !c.sources.includes(lead.source)) return false;
  if (c.temperatures?.length && !c.temperatures.includes(lead.temperature)) return false;
  if (c.interests?.length && !c.interests.includes(lead.interest)) return false;
  return true;
}

/** Executa as ações de uma regra para um lead; devolve o resumo do que foi feito. */
async function execute(rule: Rule, lead: Lead) {
  const done: string[] = [];
  const t = now();
  const agent = lead.agent_id ?? (await get<{ id: number }>("SELECT id FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1"))?.id ?? null;
  for (const a of rule.actions) {
    try {
      if (a.type === 'notify_agent') {
        if (!agent) continue;
        await notify(agent, { type: 'automacao', title: `${rule.name}: ${lead.name}`, body: a.text ? renderText(a.text, lead) : 'Veja o lead no CRM.', link: `/crm/leads/${lead.id}` });
        done.push('corretor avisado');
      } else if (a.type === 'create_task') {
        await run('INSERT INTO tasks (title, due_at, priority, lead_id, assigned_to, created_by, created_at) VALUES (?,?,?,?,?,?,?)',
          renderText(a.title, lead), t + a.due_hours * HOUR, a.priority ?? 'media', lead.id, agent, null, t);
        done.push(`tarefa "${renderText(a.title, lead)}"`);
      } else if (a.type === 'schedule_followup') {
        await run('UPDATE leads SET next_followup_at = ?, followup_note = ?, followup_notified_at = NULL WHERE id = ?', t + a.hours * HOUR, a.note ? renderText(a.note, lead) : rule.name, lead.id);
        done.push('follow-up marcado');
      } else if (a.type === 'set_stage') {
        if (lead.stage === a.stage) continue;
        await run('UPDATE leads SET stage = ?, updated_at = ? WHERE id = ?', a.stage, t, lead.id);
        await leadActivity(lead.id, null, 'etapa', `Etapa alterada: ${STAGE_LABEL[lead.stage] ?? lead.stage} → ${STAGE_LABEL[a.stage] ?? a.stage} (automação)`);
        emitLead('lead.stage_changed', lead.id, { from: lead.stage, to: a.stage, via: 'automacao' });
        lead = { ...lead, stage: a.stage };
        done.push(`etapa → ${STAGE_LABEL[a.stage] ?? a.stage}`);
      } else if (a.type === 'set_temperature') {
        await run('UPDATE leads SET temperature = ?, updated_at = ? WHERE id = ?', a.temperature, t, lead.id);
        lead = { ...lead, temperature: a.temperature };
        done.push(`temperatura → ${a.temperature}`);
      } else if (a.type === 'send_message') {
        if (lead.opt_out) { done.push('mensagem não enviada (cliente pediu para não receber)'); continue; }
        const text = renderText(a.text, lead);
        if (a.channel === 'app') {
          if (!lead.user_id || !agent) { done.push('sem conta no app: mensagem pulada'); continue; }
          let conv = await get<{ id: number }>('SELECT id FROM conversations WHERE client_id = ? AND agent_id = ? ORDER BY last_message_at DESC LIMIT 1', lead.user_id, agent);
          if (!conv) conv = { id: (await run('INSERT INTO conversations (client_id, agent_id, property_id, created_at, last_message_at) VALUES (?,?,?,?,?)', lead.user_id, agent, lead.property_id ?? null, t, t)).id };
          await run('INSERT INTO messages (conversation_id, sender_id, body, created_at) VALUES (?,?,?,?)', conv.id, agent, text, t);
          await run('UPDATE conversations SET last_message_at = ? WHERE id = ?', t, conv.id);
          await notify(lead.user_id, { type: 'mensagem', title: `Nova mensagem de ${lead.agent_name ?? 'Walisson Imóveis'}`, body: text.slice(0, 120), link: `/mensagens/${conv.id}` });
          await leadActivity(lead.id, null, 'nota', `Mensagem automática no chat do app: "${text.slice(0, 300)}"`);
          done.push('mensagem no app');
        } else if (a.channel === 'email') {
          if (!lead.email || !mailEnabled()) { done.push('e-mail pulado (sem e-mail ou e-mail desativado)'); continue; }
          const subject = a.subject ? renderText(a.subject, lead) : 'Walisson Imóveis';
          const html = emailLayout({ title: subject, body: text.replace(/[<>&]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[ch]!).replace(/\n/g, '<br>') });
          await sendMail({ email: lead.email, name: lead.name }, subject, html, text);
          await leadActivity(lead.id, null, 'email', `E-mail automático: "${subject}"`);
          done.push('e-mail enviado');
        } else {
          const digits = brPhoneDigits(lead.phone);
          if (digits.length < 10) { done.push('sem celular: WhatsApp pulado'); continue; }
          const r = await sendWhatsAppText(digits, text);
          if (!r.ok) { done.push(`WhatsApp não enviado: ${r.error}`); continue; }
          await leadActivity(lead.id, null, 'whatsapp', `WhatsApp automático: "${text.slice(0, 300)}"`);
          done.push('WhatsApp enviado');
        }
      }
    } catch (e) {
      done.push(`falha: ${(e as Error).message}`);
    }
  }
  return done;
}

async function record(rule: Rule, leadId: number | null, ok: boolean, detail: string) {
  const t = now();
  await run('INSERT INTO automation_runs (automation_id, lead_id, ok, detail, created_at) VALUES (?,?,?,?,?)', rule.id, leadId, ok ? 1 : 0, detail.slice(0, 500), t);
  await run('UPDATE automations SET runs = runs + 1, last_run_at = ? WHERE id = ?', t, rule.id);
  await run('DELETE FROM automation_runs WHERE automation_id = ? AND id <= (SELECT id FROM automation_runs WHERE automation_id = ? ORDER BY id DESC LIMIT 1 OFFSET 200)', rule.id, rule.id);
}

const parseRule = (r: any): Rule => ({ ...r, conditions: JSON.parse(r.conditions || '{}'), actions: JSON.parse(r.actions || '[]') });
export const activeRules = async (trigger: Trigger) =>
  (await all<any>('SELECT * FROM automations WHERE enabled = 1 AND trigger = ? ORDER BY id', trigger)).map(parseRule);

export async function runRule(rule: Rule, leadId: number, data: Record<string, any> = {}) {
  const lead = await loadLead(leadId);
  if (!lead || !matches(rule, lead, data)) return null;
  // Evita repetir a mesma regra no mesmo lead em sequência (ex.: várias mensagens seguidas)
  const recent = await get('SELECT id FROM automation_runs WHERE automation_id = ? AND lead_id = ? AND created_at > ?', rule.id, leadId, now() - (rule.trigger === 'lead.message_received' ? 6 * HOUR : 60_000));
  if (recent) return null;
  const done = await execute(rule, lead);
  const ok = !done.some((d) => d.startsWith('falha'));
  await record(rule, leadId, ok, done.join(' · ') || 'nada a fazer');
  await leadActivity(leadId, null, 'sistema', `Automação "${rule.name}": ${done.join(', ') || 'nada a fazer'}`);
  return done;
}

async function onBusEvent(event: BusEvent, data: Record<string, any>) {
  if (!data.lead_id || data.test) return;
  // Mudanças feitas por automação não disparam outras automações de etapa (evita loop)
  if (event === 'lead.stage_changed' && data.via === 'automacao') return;
  for (const rule of await activeRules(event as Trigger)) await runRule(rule, data.lead_id, data);
}
onEvent(onBusEvent);

/** Gatilho "sem contato há N dias": cada lead entra no máximo uma vez por período. */
export async function runNoContactRules() {
  let n = 0;
  for (const rule of await activeRules('lead.no_contact')) {
    const days = Math.max(1, Math.min(365, rule.conditions.days ?? 3));
    const since = now() - days * DAY;
    const leads = await all<{ id: number }>(
      `SELECT l.id FROM leads l
       WHERE l.stage NOT IN ('ganho','perdido') AND l.created_at < ?
         AND COALESCE((SELECT MAX(created_at) FROM lead_activities la WHERE la.lead_id = l.id AND la.type IN ${CONTACT_TYPES}), l.created_at) < ?
         AND NOT EXISTS (SELECT 1 FROM automation_runs r WHERE r.automation_id = ? AND r.lead_id = l.id AND r.created_at > ?)
       LIMIT 100`,
      since, since, rule.id, since,
    );
    for (const l of leads) if (await runRule(rule, l.id)) n++;
  }
  return n;
}

export function startAutomations() {
  if (process.env.NODE_TEST) return;
  const tick = () => runNoContactRules().catch((e) => console.error('[automações]', (e as Error).message));
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 30 * 60_000).unref();
}
