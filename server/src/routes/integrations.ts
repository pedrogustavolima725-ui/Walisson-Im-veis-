import express, { Router, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { config } from '../config.ts';
import { all, get, run, now } from '../db.ts';
import { requireRole } from '../lib/auth.ts';
import { safeEqual } from '../lib/crypto.ts';
import { audit, emitLead } from '../lib/events.ts';
import { emit } from '../lib/bus.ts';
import { badRequest, notFound, parse, zStr } from '../lib/http.ts';
import {
  getIntegration, INTEGRATION_KEYS, logEvent, publicView, receiveExternalLead, recentLogs, regenerateToken,
  removeIntegration, saveIntegration, validMetaSignature, type IntegrationKey,
} from '../lib/integrations.ts';
import { GRAPH } from '../lib/whatsapp.ts';
import { planoraAccount } from '../lib/payments.ts';

const rawOf = (req: Request) => (req as Request & { rawBody?: Buffer }).rawBody;
const hookUrl = (path: string) => `${config.appUrl.replace(/\/$/, '')}/api/hooks${path}`;

/* =====================================================================
 * Endpoints públicos chamados pelos outros serviços (sem login/CSRF)
 * ===================================================================== */
export const hooksRouter = Router();
hooksRouter.use(rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: 'draft-7', legacyHeaders: false }));
hooksRouter.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

/** Verificação do webhook no painel da Meta (WhatsApp e Lead Ads). */
function metaVerify(k: 'whatsapp' | 'meta') {
  return async (req: Request, res: express.Response) => {
    const i = await getIntegration(k);
    const token = String(req.query['hub.verify_token'] ?? '');
    if (req.query['hub.mode'] === 'subscribe' && i.config.verify_token && safeEqual(token, i.config.verify_token)) {
      await logEvent(k, 'entrada', true, 'Webhook verificado pela Meta');
      return res.type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
    }
    await logEvent(k, 'entrada', false, 'Tentativa de verificação com token errado');
    res.sendStatus(403);
  };
}

/* ---------------- WhatsApp Business (Cloud API) ---------------- */
hooksRouter.get('/whatsapp', metaVerify('whatsapp'));
hooksRouter.post('/whatsapp', async (req, res) => {
  const i = await getIntegration('whatsapp');
  if (!i.enabled) return res.sendStatus(404);
  if (!validMetaSignature(rawOf(req), req.get('x-hub-signature-256'), i.config.app_secret)) {
    await logEvent('whatsapp', 'entrada', false, 'Assinatura inválida (confira a Chave secreta do app)');
    return res.sendStatus(401);
  }
  res.sendStatus(200); // a Meta espera resposta rápida
  for (const entry of req.body?.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      const v = ch.value ?? {};
      const names = new Map<string, string>((v.contacts ?? []).map((c: any) => [String(c.wa_id), String(c.profile?.name ?? '')]));
      for (const m of v.messages ?? []) {
        const text =
          m.type === 'text' ? m.text?.body
          : m.type === 'button' ? m.button?.text
          : m.type === 'interactive' ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title)
          : `[${({ image: 'foto', audio: 'áudio', video: 'vídeo', document: 'documento', location: 'localização', sticker: 'figurinha' } as Record<string, string>)[m.type] ?? m.type} recebido]`;
        const r = await receiveExternalLead({ name: names.get(String(m.from)) || null, phone: String(m.from), message: String(text ?? ''), source: 'whatsapp', origin: 'WhatsApp' });
        if ('error' in r) continue;
        await run('UPDATE leads SET wa_last_inbound_at = ? WHERE id = ?', now(), r.id);
        await logEvent('whatsapp', 'entrada', true, `Mensagem de ${m.from}${r.created ? ' (novo lead)' : ''}`);
        emitLead('lead.message_received', r.id, { channel: 'whatsapp', text, created: r.created });
      }
    }
  }
});

/* ---------------- Meta Lead Ads (Facebook e Instagram) ---------------- */
hooksRouter.get('/meta', metaVerify('meta'));
hooksRouter.post('/meta', async (req, res) => {
  const i = await getIntegration('meta');
  if (!i.enabled) return res.sendStatus(404);
  if (!validMetaSignature(rawOf(req), req.get('x-hub-signature-256'), i.config.app_secret)) {
    await logEvent('meta', 'entrada', false, 'Assinatura inválida (confira a Chave secreta do app)');
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  for (const entry of req.body?.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      if (ch.field !== 'leadgen' || !ch.value?.leadgen_id) continue;
      await importMetaLead(String(ch.value.leadgen_id)).catch((e) => logEvent('meta', 'entrada', false, `Lead ${ch.value.leadgen_id}: ${(e as Error).message}`));
    }
  }
});

export async function importMetaLead(leadgenId: string) {
  const i = await getIntegration('meta');
  const r = await fetch(`${GRAPH}/${encodeURIComponent(leadgenId)}?fields=field_data,platform,ad_name,form_id,campaign_name&access_token=${encodeURIComponent(i.config.page_access_token ?? '')}`, { signal: AbortSignal.timeout(15_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    await logEvent('meta', 'entrada', false, `Não foi possível ler o lead ${leadgenId}: ${j.error?.message ?? r.status}`);
    return;
  }
  const f = new Map<string, string>((j.field_data ?? []).map((d: any) => [String(d.name).toLowerCase(), String(d.values?.[0] ?? '')]));
  const pick = (...keys: string[]) => keys.map((k) => f.get(k)).find(Boolean) ?? null;
  const name = pick('full_name', 'nome_completo', 'nome', 'name') ?? [pick('first_name'), pick('last_name')].filter(Boolean).join(' ');
  const known = new Set(['full_name', 'nome_completo', 'nome', 'name', 'first_name', 'last_name', 'email', 'e-mail', 'phone_number', 'telefone', 'whatsapp', 'celular']);
  const extra = [...f.entries()].filter(([k]) => !known.has(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join('\n');
  const ig = j.platform === 'ig';
  const result = await receiveExternalLead({
    name, email: pick('email', 'e-mail'), phone: pick('phone_number', 'telefone', 'whatsapp', 'celular'),
    message: [j.campaign_name || j.ad_name ? `Anúncio: ${j.campaign_name ?? j.ad_name}` : '', extra].filter(Boolean).join('\n') || null,
    source: ig ? 'instagram' : 'facebook', origin: ig ? 'Anúncio no Instagram' : 'Anúncio no Facebook',
  });
  await logEvent('meta', 'entrada', !('error' in result), 'error' in result ? `Lead ${leadgenId} sem telefone/e-mail` : `Lead ${leadgenId} importado (${ig ? 'Instagram' : 'Facebook'})`);
}

/* ---------------- Portais (Grupo ZAP: ZAP Imóveis, VivaReal, OLX) ---------------- */
const TYPE_VRSYNC: Record<string, string> = {
  casa: 'Residential / Home', apartamento: 'Residential / Apartment', cobertura: 'Residential / Penthouse', sobrado: 'Residential / Sobrado',
  studio: 'Residential / Flat', terreno: 'Residential / Land Lot', comercial: 'Commercial / Business', chacara: 'Residential / Farm Ranch',
};
const x = (v: unknown) => String(v ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
const cdata = (v: unknown) => `<![CDATA[${String(v ?? '').replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;

/** Feed de imóveis no padrão VRSync (aceito por ZAP Imóveis, VivaReal e OLX). */
hooksRouter.get('/portais/:token/vrsync.xml', async (req, res) => {
  const i = await getIntegration('portais');
  if (!i.enabled || !i.config.feed_token || !safeEqual(String(req.params.token), String(i.config.feed_token))) return res.sendStatus(404);
  const onlyFeatured = i.config.publish === 'destaques';
  const props = await all<any>(
    `SELECT p.*, u.name AS agent_name, u.email AS agent_email, u.phone AS agent_phone FROM properties p LEFT JOIN users u ON u.id = p.agent_id
     WHERE p.status = 'disponivel' ${onlyFeatured ? 'AND p.featured = 1' : ''} ORDER BY p.id DESC LIMIT 2000`,
  );
  const imgs = await all<{ property_id: number; url: string }>(`SELECT property_id, url FROM property_images WHERE property_id IN (SELECT id FROM properties WHERE status = 'disponivel') ORDER BY property_id, position`);
  const byProp = new Map<number, string[]>();
  for (const im of imgs) byProp.set(im.property_id, [...(byProp.get(im.property_id) ?? []), im.url]);
  const base = config.appUrl.replace(/\/$/, '');
  const abs = (u: string) => (/^https?:\/\//.test(u) ? u : `${base}${u}`);
  const admin = await get<{ name: string; email: string }>("SELECT name, email FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1");
  const listings = props.map((p) => {
    const tx = p.purpose === 'venda' ? 'For Sale' : 'For Rent';
    const price = p.purpose === 'venda'
      ? `<ListPrice currency="BRL">${Math.round(p.price)}</ListPrice>`
      : `<RentalPrice currency="BRL" period="${p.purpose === 'temporada' ? 'Daily' : 'Monthly'}">${Math.round(p.price)}</RentalPrice>`;
    const features = (JSON.parse(p.features || '[]') as string[]).map((f) => `<Feature>${x(f)}</Feature>`).join('');
    const media = (byProp.get(p.id) ?? []).slice(0, 50).map((u, n) => `<Item medium="image"${n === 0 ? ' primary="true"' : ''}>${x(abs(u))}</Item>`).join('');
    return `<Listing>
<ListingID>${x(p.code)}</ListingID>
<Title>${cdata(p.title)}</Title>
<TransactionType>${tx}</TransactionType>
<PublicationType>${p.featured ? 'PREMIUM' : 'STANDARD'}</PublicationType>
<DetailViewUrl>${x(`${base}/imovel/${p.id}`)}</DetailViewUrl>
<Media>${media}</Media>
<Details>
<PropertyType>${TYPE_VRSYNC[p.type] ?? 'Residential / Home'}</PropertyType>
<Description>${cdata(p.description || p.title)}</Description>
${price}
${p.condo_fee ? `<PropertyAdministrationFee currency="BRL">${Math.round(p.condo_fee)}</PropertyAdministrationFee>` : ''}
${p.iptu ? `<YearlyTax currency="BRL">${Math.round(p.iptu)}</YearlyTax>` : ''}
${p.area ? `<LivingArea unit="square metres">${Math.round(p.area)}</LivingArea>` : ''}
${p.land_area ? `<LotArea unit="square metres">${Math.round(p.land_area)}</LotArea>` : ''}
<Bedrooms>${p.bedrooms}</Bedrooms><Bathrooms>${p.bathrooms}</Bathrooms><Suites>${p.suites}</Suites><Garage type="Parking Space">${p.parking}</Garage>
<Features>${features}</Features>
</Details>
<Location displayAddress="Neighborhood">
<Country abbreviation="BR">Brasil</Country>
<State abbreviation="${x(String(p.state).slice(0, 2).toUpperCase())}">${x(p.state)}</State>
<City>${x(p.city)}</City><Neighborhood>${x(p.neighborhood)}</Neighborhood><Address>${x(p.address)}</Address><PostalCode>${x(String(p.zip).replace(/\D/g, ''))}</PostalCode>
${p.lat != null && p.lng != null ? `<Latitude>${p.lat}</Latitude><Longitude>${p.lng}</Longitude>` : ''}
</Location>
<ContactInfo><Name>${x(p.agent_name ?? 'Walisson Imóveis')}</Name><Email>${x(p.agent_email ?? admin?.email ?? '')}</Email><Telephone>${x(p.agent_phone ?? '')}</Telephone></ContactInfo>
</Listing>`;
  });
  await logEvent('portais', 'saida', true, `Feed lido pelo portal: ${props.length} imóveis`);
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<ListingDataFeed xmlns="http://www.vivareal.com/schemas/1.0/VRSync" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.vivareal.com/schemas/1.0/VRSync http://xml.vivareal.com/vrsync.xsd">
<Header><Provider>Walisson Imóveis</Provider><Email>${x(admin?.email ?? '')}</Email><ContactName>${x(admin?.name ?? 'Walisson Imóveis')}</ContactName><PublishDate>${new Date().toISOString()}</PublishDate></Header>
<Listings>
${listings.join('\n')}
</Listings>
</ListingDataFeed>`);
});

/** Leads enviados pelos portais (formato do Grupo ZAP e similares). */
hooksRouter.post('/portais/lead', async (req, res) => {
  const i = await getIntegration('portais');
  const token = String(req.query.token ?? req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '');
  if (!i.enabled || !i.config.lead_token || !safeEqual(token, String(i.config.lead_token))) return res.status(401).json({ error: 'Token inválido.' });
  const b = req.body ?? {};
  const portal = String(b.leadOrigin ?? b.origin ?? b.portal ?? 'Portal').slice(0, 40);
  const phone = b.phoneNumber ?? b.phone_number ?? (b.ddd && b.phone ? `${b.ddd}${b.phone}` : b.phone ?? b.telefone);
  const r = await receiveExternalLead({
    name: b.name ?? b.nome, email: b.email, phone, message: b.message ?? b.mensagem,
    propertyCode: b.clientListingId ?? b.listingId ?? b.codigo ?? b.code ?? null,
    source: 'portal', origin: `Portal ${portal}`,
  });
  if ('error' in r) { await logEvent('portais', 'entrada', false, `Lead de ${portal} sem contato`); return res.status(400).json({ error: r.error }); }
  await logEvent('portais', 'entrada', true, `Lead de ${portal}${r.created ? ' (novo)' : ' (já existia)'}`);
  res.json({ ok: true, lead_id: r.id });
});

/* ---------------- Webhook de entrada (Zapier, Make, n8n, RD Station, qualquer sistema) ---------------- */
hooksRouter.post('/lead', async (req, res) => {
  const i = await getIntegration('webhook');
  const token = String(req.get('authorization')?.replace(/^Bearer\s+/i, '') || req.query.token || '');
  if (!i.enabled || !i.config.inbound_token || !safeEqual(token, String(i.config.inbound_token))) return res.status(401).json({ error: 'Token inválido.' });
  const b = req.body ?? {};
  const origin = String(b.origem ?? b.source ?? b.utm_source ?? 'Integração').slice(0, 40);
  const r = await receiveExternalLead({
    name: b.nome ?? b.name ?? b.full_name, email: b.email ?? b['e-mail'],
    phone: b.telefone ?? b.phone ?? b.whatsapp ?? b.celular ?? b.phone_number,
    message: b.mensagem ?? b.message ?? b.observacao ?? null,
    propertyCode: b.imovel ?? b.codigo_imovel ?? b.property_code ?? null,
    interest: ['compra', 'aluguel', 'venda', 'temporada'].includes(b.interesse) ? b.interesse : null,
    source: ['site', 'instagram', 'facebook', 'whatsapp', 'portal', 'indicacao', 'telefone'].includes(String(b.origem ?? b.source)) ? String(b.origem ?? b.source) : 'integracao',
    origin,
  });
  if ('error' in r) { await logEvent('webhook', 'entrada', false, `Lead de ${origin} sem telefone/e-mail`); return res.status(400).json({ error: r.error }); }
  await logEvent('webhook', 'entrada', true, `Lead de ${origin}${r.created ? ' (novo)' : ' (já existia)'}`);
  res.json({ ok: true, lead_id: r.id, created: r.created });
});

/* =====================================================================
 * Configuração pelo administrador (/api/crm/integrations)
 * ===================================================================== */
export const integrationsRouter = Router();
integrationsRouter.use(requireRole('admin'));

const keyParam = (v: unknown) => {
  const k = String(v) as IntegrationKey;
  if (!INTEGRATION_KEYS.includes(k)) throw notFound('Integração não encontrada.');
  return k;
};
const https = z.string().trim().max(500).refine((v) => v === '' || /^https:\/\/[^\s]+$/i.test(v), 'Use um endereço https://');
const SCHEMAS: Record<IntegrationKey, z.ZodTypeAny> = {
  whatsapp: z.object({
    phone_number_id: z.string().trim().regex(/^\d{5,30}$/, 'Use só os números do ID do telefone').optional(),
    waba_id: z.string().trim().regex(/^\d{0,30}$/, 'Só números').optional(),
    access_token: zStr(1000).optional(), app_secret: zStr(200).optional(),
  }),
  meta: z.object({ page_id: z.string().trim().regex(/^\d{0,30}$/, 'Só números').optional(), page_access_token: zStr(1000).optional(), app_secret: zStr(200).optional() }),
  planorapay: z.object({
    api_key: z.string().trim().max(200).refine((v) => v === '' || /^pp_(live|test)_[\w-]{8,}$/.test(v), 'A chave começa com pp_live_ (produção) ou pp_test_ (testes)').optional(),
    webhook_secret: z.string().trim().max(200).refine((v) => v === '' || /^whsec_[\w-]{8,}$/.test(v), 'O segredo do webhook começa com whsec_').optional(),
  }),
  pagamentos: z.object({
    access_token: z.string().trim().max(300).refine((v) => v === '' || /^(APP_USR|TEST)-[\w-]+$/.test(v), 'O token começa com APP_USR- (produção) ou TEST- (testes)').optional(),
    webhook_secret: zStr(200).optional(),
    max_installments: z.number().int().min(1).max(12).optional(),
    boleto: z.boolean().optional(),
  }),
  portais: z.object({ publish: z.enum(['todos', 'destaques']).optional() }),
  webhook: z.object({ outbound_url: https.optional(), events: z.array(z.string().max(40)).max(20).optional() }),
  tracking: z.object({
    meta_pixel_id: z.string().trim().regex(/^\d{0,20}$/, 'O ID do Pixel tem só números').optional(),
    ga4_id: z.string().trim().toUpperCase().regex(/^(G-[A-Z0-9]{4,15})?$/, 'Use o ID de medição, ex.: G-ABC123XYZ').optional(),
  }),
};

function urlsFor(k: IntegrationKey, cfg: Record<string, any>) {
  if (k === 'whatsapp') return { callback_url: hookUrl('/whatsapp') };
  if (k === 'meta') return { callback_url: hookUrl('/meta') };
  if (k === 'portais') return { feed_url: cfg.feed_token ? hookUrl(`/portais/${cfg.feed_token}/vrsync.xml`) : null, lead_url: cfg.lead_token ? hookUrl(`/portais/lead?token=${cfg.lead_token}`) : null };
  if (k === 'webhook') return { inbound_url: hookUrl('/lead') };
  if (k === 'pagamentos') return { webhook_url: hookUrl('/pagamentos/mercadopago') };
  if (k === 'planorapay') return { webhook_url: hookUrl('/pagamentos/planorapay') };
  return {};
}

integrationsRouter.get('/', async (_req, res) => {
  const items = await Promise.all(INTEGRATION_KEYS.map(async (k) => {
    const i = await getIntegration(k);
    return { ...publicView(i), urls: urlsFor(k, i.config), logs: await recentLogs(k) };
  }));
  res.json({ items, app_url: config.appUrl, secure_key: !!process.env.APP_SECRET });
});

integrationsRouter.put('/:key', async (req, res) => {
  const k = keyParam(req.params.key);
  const b = parse(z.object({ enabled: z.boolean(), config: z.record(z.string(), z.unknown()).default({}) }), req.body);
  const cfg = parse(SCHEMAS[k], b.config) as Record<string, unknown>;
  const saved = await saveIntegration(k, b.enabled, cfg);
  if (b.enabled) {
    const c = saved.config;
    const missing =
      k === 'whatsapp' ? ['phone_number_id', 'access_token', 'app_secret'].filter((f) => !c[f])
      : k === 'meta' ? ['page_access_token', 'app_secret'].filter((f) => !c[f])
      : k === 'pagamentos' ? ['access_token'].filter((f) => !c[f])
      : k === 'planorapay' ? ['api_key', 'webhook_secret'].filter((f) => !c[f])
      : k === 'webhook' ? [] : k === 'tracking' ? (!c.meta_pixel_id && !c.ga4_id ? ['meta_pixel_id'] : []) : [];
    if (missing.length) {
      await saveIntegration(k, false, {});
      throw badRequest('Preencha os campos obrigatórios para ativar.', Object.fromEntries(missing.map((f) => [f, 'Obrigatório para ativar'])));
    }
  }
  await audit(req, 'integration.update', { key: k, enabled: b.enabled });
  res.json({ ...publicView(await getIntegration(k)), urls: urlsFor(k, (await getIntegration(k)).config) });
});

integrationsRouter.post('/:key/regenerate', async (req, res) => {
  const k = keyParam(req.params.key);
  const { field } = parse(z.object({ field: zStr(40) }), req.body);
  const r = await regenerateToken(k, field);
  if (!r) throw badRequest('Este campo não pode ser gerado.');
  await audit(req, 'integration.regenerate', { key: k, field });
  res.json({ ok: true });
});

integrationsRouter.delete('/:key', async (req, res) => {
  const k = keyParam(req.params.key);
  await removeIntegration(k);
  await audit(req, 'integration.remove', { key: k });
  res.json({ ok: true });
});

/** Confere se as credenciais funcionam (sem mexer em nada do outro lado). */
integrationsRouter.post('/:key/test', async (req, res) => {
  const k = keyParam(req.params.key);
  const i = await getIntegration(k);
  const c = i.config;
  const graph = async (path: string, token: string) => {
    const r = await fetch(`${GRAPH}/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(15_000) });
    return { ok: r.ok, j: (await r.json().catch(() => ({}))) as any };
  };
  try {
    if (k === 'whatsapp') {
      if (!c.phone_number_id || !c.access_token) throw badRequest('Informe o ID do número e o token de acesso.');
      const r = await graph(`${encodeURIComponent(c.phone_number_id)}?fields=display_phone_number,verified_name,quality_rating`, c.access_token);
      if (!r.ok) throw badRequest(`A Meta recusou: ${r.j.error?.message ?? 'credenciais inválidas'}`);
      await logEvent(k, 'saida', true, `Conexão OK: ${r.j.verified_name} ${r.j.display_phone_number}`);
      return res.json({ ok: true, message: `Conectado ao número ${r.j.display_phone_number} (${r.j.verified_name}).` });
    }
    if (k === 'meta') {
      if (!c.page_access_token) throw badRequest('Informe o token da página.');
      const r = await graph('me?fields=id,name', c.page_access_token);
      if (!r.ok) throw badRequest(`A Meta recusou: ${r.j.error?.message ?? 'token inválido'}`);
      await logEvent(k, 'saida', true, `Conexão OK: página ${r.j.name}`);
      return res.json({ ok: true, message: `Conectado à página "${r.j.name}". Os leads dos formulários dela vão cair no CRM.` });
    }
    if (k === 'planorapay') {
      if (!c.api_key) throw badRequest('Informe a chave de API do PlanoraPay.');
      const r = await planoraAccount();
      if (!r.ok) throw badRequest(`O PlanoraPay recusou: ${r.j?.error?.message ?? 'chave inválida'}`);
      const test = String(c.api_key).startsWith('pp_test_');
      await logEvent(k, 'saida', true, `Conexão OK: conta ${r.j.business}`);
      return res.json({ ok: true, message: `Conectado à conta "${r.j.business}" do PlanoraPay${test ? ' (modo de TESTE: Pix simulado, nenhum dinheiro real)' : r.j.can_sell ? '' : ' — atenção: a conta ainda não está liberada para vender'}.` });
    }
    if (k === 'pagamentos') {
      if (!c.access_token) throw badRequest('Informe o token de acesso do Mercado Pago.');
      const r = await fetch('https://api.mercadopago.com/users/me', { headers: { authorization: `Bearer ${c.access_token}` }, signal: AbortSignal.timeout(15_000) });
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) throw badRequest(`O Mercado Pago recusou: ${j.message ?? 'token inválido'}`);
      const test = String(c.access_token).startsWith('TEST-');
      await logEvent(k, 'saida', true, `Conexão OK: conta ${j.nickname ?? j.id}`);
      return res.json({ ok: true, message: `Conectado à conta ${j.nickname ?? j.id} do Mercado Pago${test ? ' (modo de TESTE: nenhum dinheiro real é cobrado)' : ''}.` });
    }
    if (k === 'webhook') {
      if (!c.outbound_url) throw badRequest('Informe o endereço do webhook de saída.');
      emit('lead.created', { lead_id: 0, lead: { id: 0, name: 'Teste de integração', email: 'teste@exemplo.com', phone: '(34) 99999-0000', source: 'teste', stage: 'novo' }, test: true });
      return res.json({ ok: true, message: 'Evento de teste enviado. Veja o resultado no registro abaixo em alguns segundos.' });
    }
    if (k === 'portais') {
      const n = await get<{ n: number }>("SELECT COUNT(*) AS n FROM properties WHERE status = 'disponivel'" + (c.publish === 'destaques' ? ' AND featured = 1' : ''));
      return res.json({ ok: true, message: `O feed tem ${n!.n} imóvel(is) disponível(is) para os portais.` });
    }
    return res.json({ ok: true, message: c.meta_pixel_id || c.ga4_id ? 'Códigos salvos. Os acessos começam a aparecer no painel da Meta/Google em alguns minutos.' : 'Informe pelo menos um código.' });
  } catch (e) {
    if (e instanceof Error && 'status' in e) throw e;
    throw badRequest(`Não foi possível conectar: ${(e as Error).message}`);
  }
});

/** Códigos públicos de medição (Pixel da Meta e Google Analytics). */
export async function publicTracking() {
  const i = await getIntegration('tracking');
  if (!i.enabled) return {};
  return { meta_pixel_id: i.config.meta_pixel_id || null, ga4_id: i.config.ga4_id || null };
}
