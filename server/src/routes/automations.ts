import { Router } from 'express';
import { z } from 'zod';
import { all, get, run, now } from '../db.ts';
import { requireRole } from '../lib/auth.ts';
import { audit } from '../lib/events.ts';
import { badRequest, idParam, notFound, parse, zReqStr, zStr } from '../lib/http.ts';
import { mailEnabled } from '../lib/mailer.ts';
import { whatsappReady } from '../lib/whatsapp.ts';
import { TRIGGERS } from '../lib/automations.ts';

/** Automações (somente administrador). */
export const automationsRouter = Router();
automationsRouter.use(requireRole('admin'));

const STAGES = ['novo', 'contato', 'visita', 'proposta', 'negociacao', 'ganho', 'perdido'] as const;
const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('notify_agent'), text: zStr(300).optional() }),
  z.object({ type: z.literal('create_task'), title: zReqStr(200, 'Descreva a tarefa'), due_hours: z.number().min(0).max(24 * 365), priority: z.enum(['alta', 'media', 'baixa']).optional() }),
  z.object({ type: z.literal('schedule_followup'), hours: z.number().min(0.25).max(24 * 365), note: zStr(300).optional() }),
  z.object({ type: z.literal('send_message'), channel: z.enum(['app', 'email', 'whatsapp_api']), text: zReqStr(2000, 'Escreva a mensagem'), subject: zStr(100).optional() }),
  z.object({ type: z.literal('set_stage'), stage: z.enum(STAGES) }),
  z.object({ type: z.literal('set_temperature'), temperature: z.enum(['quente', 'morno', 'frio']) }),
]);
const ruleSchema = z.object({
  name: zReqStr(80, 'Dê um nome à automação'),
  enabled: z.boolean().default(true),
  trigger: z.enum(TRIGGERS),
  conditions: z.object({
    stage_to: z.enum(STAGES).optional(),
    sources: z.array(zStr(30)).max(20).optional(),
    temperatures: z.array(z.enum(['quente', 'morno', 'frio'])).max(3).optional(),
    interests: z.array(zStr(20)).max(5).optional(),
    days: z.number().int().min(1).max(365).optional(),
  }).default({}),
  actions: z.array(action).min(1, 'Escolha pelo menos uma ação').max(10),
});

const view = (r: any) => ({ ...r, enabled: !!r.enabled, conditions: JSON.parse(r.conditions || '{}'), actions: JSON.parse(r.actions || '[]') });

automationsRouter.get('/', async (_req, res) => {
  const items = (await all<any>('SELECT * FROM automations ORDER BY enabled DESC, id DESC')).map(view);
  res.json({ items, email_enabled: mailEnabled(), whatsapp_api: await whatsappReady() });
});

automationsRouter.get('/:id/runs', async (req, res) => {
  res.json(await all(
    `SELECT r.id, r.lead_id, r.ok, r.detail, r.created_at, l.name AS lead_name FROM automation_runs r LEFT JOIN leads l ON l.id = r.lead_id
     WHERE r.automation_id = ? ORDER BY r.id DESC LIMIT 50`,
    idParam(req.params.id),
  ));
});

function check(b: z.infer<typeof ruleSchema>) {
  if (b.trigger === 'lead.no_contact' && !b.conditions.days) b.conditions.days = 3;
  if (b.trigger !== 'lead.no_contact') delete b.conditions.days;
  if (b.trigger !== 'lead.stage_changed') delete b.conditions.stage_to;
  if (b.trigger === 'lead.stage_changed' && b.conditions.stage_to && b.actions.some((a) => a.type === 'set_stage' && a.stage === b.conditions.stage_to))
    throw badRequest('A ação não pode mudar para a mesma etapa que dispara a automação.');
  return b;
}

automationsRouter.post('/', async (req, res) => {
  const b = check(parse(ruleSchema, req.body));
  const t = now();
  const { id } = await run(
    'INSERT INTO automations (name, enabled, trigger, conditions, actions, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    b.name, b.enabled ? 1 : 0, b.trigger, JSON.stringify(b.conditions), JSON.stringify(b.actions), req.user!.id, t, t,
  );
  await audit(req, 'automation.create', { id });
  res.status(201).json({ id });
});

automationsRouter.put('/:id', async (req, res) => {
  const id = idParam(req.params.id);
  if (!(await get('SELECT id FROM automations WHERE id = ?', id))) throw notFound('Automação não encontrada.');
  const b = check(parse(ruleSchema, req.body));
  await run('UPDATE automations SET name = ?, enabled = ?, trigger = ?, conditions = ?, actions = ?, updated_at = ? WHERE id = ?',
    b.name, b.enabled ? 1 : 0, b.trigger, JSON.stringify(b.conditions), JSON.stringify(b.actions), now(), id);
  await audit(req, 'automation.update', { id });
  res.json({ ok: true });
});

automationsRouter.patch('/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
  const r = await run('UPDATE automations SET enabled = ?, updated_at = ? WHERE id = ?', enabled ? 1 : 0, now(), id);
  if (!r.changes) throw notFound('Automação não encontrada.');
  res.json({ ok: true });
});

automationsRouter.delete('/:id', async (req, res) => {
  const id = idParam(req.params.id);
  await run('DELETE FROM automations WHERE id = ?', id);
  await audit(req, 'automation.delete', { id });
  res.json({ ok: true });
});
