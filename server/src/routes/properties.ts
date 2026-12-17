import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { z } from 'zod';
import { all, get, run, now, tx } from '../db.ts';
import { isStaff, requireAuth, requireRole } from '../lib/auth.ts';
import { audit, leadActivity, notify, notifyStaff, upsertLeadForClient } from '../lib/events.ts';
import { badRequest, forbidden, idParam, notFound, parse, zBool, zReqStr, zStr } from '../lib/http.ts';

export const propertiesRouter = Router();

export const PURPOSES = ['venda', 'aluguel', 'temporada'] as const;
export const TYPES = ['casa', 'apartamento', 'cobertura', 'sobrado', 'studio', 'terreno', 'comercial', 'chacara'] as const;
export const STATUSES = ['disponivel', 'reservado', 'vendido', 'alugado', 'inativo', 'pendente'] as const;

const PUBLIC_COLS = `p.id, p.code, p.title, p.purpose, p.type, p.status, p.price, p.condo_fee, p.iptu, p.bedrooms, p.suites,
  p.bathrooms, p.parking, p.area, p.land_area, p.neighborhood, p.city, p.state, p.lat, p.lng, p.featured, p.views, p.created_at,
  p.accepts_financing, p.accepts_pets, p.furnished`;


export async function withExtras<T extends { id: number }>(rows: T[], userId?: number) {
  if (!rows.length) return [];
  const favs = userId ? new Set((await all<{ property_id: number }>('SELECT property_id FROM favorites WHERE user_id = ?', userId)).map((f) => f.property_id)) : new Set<number>();
  // Uma consulta só para todas as capas (evita uma ida ao banco por imóvel)
  const ids = rows.map((r) => r.id);
  const covers = new Map<number, string>();
  for (const img of await all<{ property_id: number; url: string }>(
    `SELECT property_id, url FROM property_images WHERE property_id IN (${ids.map(() => '?').join(',')}) ORDER BY position DESC, id DESC`, ...ids,
  )) covers.set(img.property_id, img.url);
  return rows.map((r) => ({ ...r, cover: covers.get(r.id) ?? null, favorite: favs.has(r.id) }));
}

/* ---------------- Busca pública ---------------- */
const searchSchema = z.object({
  q: zStr(100).optional(),
  purpose: z.enum(PURPOSES).optional(),
  type: z.string().max(200).optional(), // lista separada por vírgula
  city: zStr(80).optional(),
  neighborhood: zStr(80).optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  bedrooms: z.coerce.number().int().min(0).max(20).optional(),
  bathrooms: z.coerce.number().int().min(0).max(20).optional(),
  parking: z.coerce.number().int().min(0).max(20).optional(),
  minArea: z.coerce.number().min(0).optional(),
  maxArea: z.coerce.number().min(0).optional(),
  pets: zBool.optional(),
  furnished: zBool.optional(),
  financing: zBool.optional(),
  featured: zBool.optional(),
  sort: z.enum(['recentes', 'menor_preco', 'maior_preco', 'maior_area', 'populares']).optional(),
  page: z.coerce.number().int().min(1).max(500).optional(),
  limit: z.coerce.number().int().min(1).max(60).optional(),
  ids: z.string().max(200).optional(),
});

propertiesRouter.get('/', async (req, res) => {
  const f = parse(searchSchema, req.query);
  const where: string[] = ["p.status IN ('disponivel','reservado')"];
  const params: (string | number)[] = [];
  if (f.q) {
    where.push('(p.title LIKE ? OR p.neighborhood LIKE ? OR p.city LIKE ? OR p.code LIKE ? OR p.description LIKE ?)');
    const like = `%${f.q.replace(/[%_]/g, '')}%`;
    params.push(like, like, like, like, like);
  }
  if (f.purpose) { where.push('p.purpose = ?'); params.push(f.purpose); }
  if (f.type) {
    const types = f.type.split(',').filter((t) => (TYPES as readonly string[]).includes(t));
    if (types.length) { where.push(`p.type IN (${types.map(() => '?').join(',')})`); params.push(...types); }
  }
  if (f.city) { where.push('p.city = ?'); params.push(f.city); }
  if (f.neighborhood) { where.push('p.neighborhood LIKE ?'); params.push(`%${f.neighborhood}%`); }
  if (f.minPrice !== undefined) { where.push('p.price >= ?'); params.push(f.minPrice); }
  if (f.maxPrice !== undefined) { where.push('p.price <= ?'); params.push(f.maxPrice); }
  if (f.bedrooms) { where.push('p.bedrooms >= ?'); params.push(f.bedrooms); }
  if (f.bathrooms) { where.push('p.bathrooms >= ?'); params.push(f.bathrooms); }
  if (f.parking) { where.push('p.parking >= ?'); params.push(f.parking); }
  if (f.minArea !== undefined) { where.push('p.area >= ?'); params.push(f.minArea); }
  if (f.maxArea !== undefined) { where.push('p.area <= ?'); params.push(f.maxArea); }
  if (f.pets) where.push('p.accepts_pets = 1');
  if (f.furnished) where.push('p.furnished = 1');
  if (f.financing) where.push('p.accepts_financing = 1');
  if (f.featured) where.push('p.featured = 1');
  if (f.ids) {
    const ids = f.ids.split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 10);
    if (ids.length) { where.push(`p.id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
  }
  const order = {
    recentes: 'p.created_at DESC',
    menor_preco: 'p.price ASC',
    maior_preco: 'p.price DESC',
    maior_area: 'p.area DESC',
    populares: 'p.views DESC',
  }[f.sort ?? 'recentes'];
  const limit = f.limit ?? 12;
  const page = f.page ?? 1;
  const w = where.join(' AND ');
  const total = (await get<{ n: number }>(`SELECT COUNT(*) AS n FROM properties p WHERE ${w}`, ...params))!.n;
  const rows = await all(`SELECT ${PUBLIC_COLS} FROM properties p WHERE ${w} ORDER BY p.featured DESC, ${order} LIMIT ? OFFSET ?`, ...params, limit, (page - 1) * limit);
  res.json({ items: await withExtras(rows as { id: number }[], req.user?.id), total, page, pages: Math.max(1, Math.ceil(total / limit)) });
});

/* Metadados para filtros (cidades, bairros, faixas) */
propertiesRouter.get('/meta', async (_req, res) => {
  const cities = await all<{ city: string; state: string; n: number; cover: string | null }>(
    `SELECT p.city, p.state, COUNT(*) AS n,
       (SELECT url FROM property_images pi JOIN properties p2 ON p2.id = pi.property_id WHERE p2.city = p.city ORDER BY p2.featured DESC, pi.position LIMIT 1) AS cover
     FROM properties p WHERE p.status IN ('disponivel','reservado') GROUP BY p.city ORDER BY n DESC`,
  );
  const neighborhoods = await all<{ neighborhood: string; city: string; n: number }>(
    "SELECT neighborhood, city, COUNT(*) AS n FROM properties WHERE status IN ('disponivel','reservado') AND neighborhood != '' GROUP BY neighborhood, city ORDER BY n DESC LIMIT 30",
  );
  const types = await all("SELECT type, COUNT(*) AS n FROM properties WHERE status IN ('disponivel','reservado') GROUP BY type ORDER BY n DESC");
  res.json({ cities, neighborhoods, types });
});

/* ---------------- Detalhe ---------------- */
propertiesRouter.get('/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const p = await get<any>(`SELECT ${PUBLIC_COLS}, p.description, p.address, p.zip, p.features, p.agent_id, p.owner_id FROM properties p WHERE p.id = ?`, id);
  const staff = isStaff(req.user);
  if (!p) throw notFound('Imóvel não encontrado.');
  const visible = ['disponivel', 'reservado'].includes(p.status) || staff || (req.user && p.owner_id === req.user.id);
  if (!visible) throw notFound('Imóvel não encontrado.');
  if (!staff) await run('UPDATE properties SET views = views + 1 WHERE id = ?', id);
  const images = await all<{ id: number; url: string }>('SELECT id, url FROM property_images WHERE property_id = ? ORDER BY position, id', id);
  const agent = p.agent_id
    ? await get('SELECT id, name, email, phone, avatar, bio FROM users WHERE id = ? AND active = 1', p.agent_id)
    : null;
  const similar = await withExtras(
    await all<{ id: number }>(
      `SELECT ${PUBLIC_COLS} FROM properties p WHERE p.id != ? AND p.status = 'disponivel' AND p.purpose = ? AND (p.city = ? OR p.type = ?)
       ORDER BY ABS(p.price - ?) LIMIT 6`,
      id, p.purpose, p.city, p.type, p.price,
    ),
    req.user?.id,
  );
  const favorite = req.user ? !!await get('SELECT 1 FROM favorites WHERE user_id = ? AND property_id = ?', req.user.id, id) : false;
  // Endereço completo só é exibido para a equipe; o público vê bairro/cidade (privacidade do proprietário)
  if (!staff) delete p.address;
  delete p.owner_id;
  res.json({ ...p, features: JSON.parse(p.features), images, agent, similar, favorite });
});

/* ---------------- Favoritos ---------------- */
propertiesRouter.post('/:id/favorite', requireAuth, async (req, res) => {
  const id = idParam(req.params.id);
  if (!await get('SELECT 1 FROM properties WHERE id = ?', id)) throw notFound();
  const exists = await get('SELECT 1 FROM favorites WHERE user_id = ? AND property_id = ?', req.user!.id, id);
  if (exists) await run('DELETE FROM favorites WHERE user_id = ? AND property_id = ?', req.user!.id, id);
  else await run('INSERT INTO favorites (user_id, property_id, created_at) VALUES (?,?,?)', req.user!.id, id, now());
  res.json({ favorite: !exists });
});

/* ---------------- Tenho interesse (gera lead) ---------------- */
propertiesRouter.post('/:id/interest', async (req, res) => {
  const id = idParam(req.params.id);
  const prop = await get<{ id: number; title: string; code: string }>('SELECT id, title, code FROM properties WHERE id = ?', id);
  if (!prop) throw notFound();
  const body = parse(
    z.object({
      name: zReqStr(100, 'Informe seu nome'),
      email: z.string().trim().toLowerCase().email('E-mail inválido').max(254),
      phone: zStr(20).optional(),
      message: zStr(1000).optional(),
      // honeypot anti-spam: humanos não preenchem este campo invisível
      website: z.string().max(0, 'spam').optional(),
    }),
    req.user ? { name: req.user.name, email: req.user.email, phone: req.user.phone ?? '', ...req.body } : req.body,
  );
  const lead = await upsertLeadForClient({
    userId: req.user?.id, name: body.name, email: body.email, phone: body.phone, propertyId: id,
    source: req.user ? 'app' : 'site', message: body.message, activity: `Demonstrou interesse no imóvel ${prop.code} — ${prop.title}${body.message ? `: "${body.message}"` : ''}`,
  });
  res.status(201).json({ ok: true, leadId: lead.id });
});

/* ====================================================================== */
/* Gestão (CRM)                                                            */
/* ====================================================================== */
const propertySchema = z.object({
  title: zReqStr(140, 'Informe o título'),
  description: zStr(5000).default(''),
  purpose: z.enum(PURPOSES),
  type: z.enum(TYPES),
  status: z.enum(STATUSES).default('disponivel'),
  price: z.coerce.number().positive('Informe o valor'),
  condo_fee: z.coerce.number().min(0).default(0),
  iptu: z.coerce.number().min(0).default(0),
  bedrooms: z.coerce.number().int().min(0).max(50).default(0),
  suites: z.coerce.number().int().min(0).max(50).default(0),
  bathrooms: z.coerce.number().int().min(0).max(50).default(0),
  parking: z.coerce.number().int().min(0).max(50).default(0),
  area: z.coerce.number().min(0).default(0),
  land_area: z.coerce.number().min(0).default(0),
  address: zStr(200).default(''),
  neighborhood: zStr(80).default(''),
  city: zReqStr(80, 'Informe a cidade'),
  state: zStr(2).default(''),
  zip: zStr(10).default(''),
  lat: z.coerce.number().min(-90).max(90).nullable().optional(),
  lng: z.coerce.number().min(-180).max(180).nullable().optional(),
  features: z.array(zStr(60)).max(40).default([]),
  featured: z.boolean().default(false),
  accepts_financing: z.boolean().default(true),
  accepts_pets: z.boolean().default(false),
  furnished: z.boolean().default(false),
  agent_id: z.coerce.number().int().positive().nullable().optional(),
  images: z.array(z.string().max(500).regex(/^(\/uploads\/[\w.-]+|https:\/\/[\w.-]+\/[\w./%?=&-]*)$/, 'URL de imagem inválida')).max(30).optional(),
});

async function nextCode() {
  const last = (await get<{ n: number }>("SELECT COALESCE(MAX(CAST(SUBSTR(code, 4) AS INTEGER)), 1000) AS n FROM properties WHERE code LIKE 'WI-%'"))!.n;
  return `WI-${last + 1}`;
}

/** Apaga do banco as fotos enviadas que deixaram de ser usadas. */
async function dropFiles(urls: string[]) {
  for (const u of urls) {
    const name = u.match(/^\/uploads\/([\w-]+\.(?:jpg|png|webp))$/)?.[1];
    if (!name) continue;
    const used = await get("SELECT 1 FROM property_images WHERE url = ? UNION SELECT 1 FROM users WHERE avatar = ?", u, u);
    if (!used) await run('DELETE FROM files WHERE name = ?', name);
  }
}

async function saveImages(propertyId: number, images?: string[]) {
  if (!images) return;
  const old = (await all<{ url: string }>('SELECT url FROM property_images WHERE property_id = ?', propertyId)).map((r) => r.url);
  await run('DELETE FROM property_images WHERE property_id = ?', propertyId);
  for (const [i, url] of images.entries()) await run('INSERT INTO property_images (property_id, url, position) VALUES (?,?,?)', propertyId, url, i);
  await dropFiles(old.filter((u) => !images.includes(u)));
}

propertiesRouter.get('/manage/list', requireRole('corretor', 'admin'), async (req, res) => {
  const f = parse(z.object({ q: zStr(100).optional(), status: z.enum(STATUSES).optional(), mine: zBool.optional() }), req.query);
  const where = ['1=1'];
  const params: (string | number)[] = [];
  if (f.q) { where.push('(p.title LIKE ? OR p.code LIKE ? OR p.neighborhood LIKE ? OR p.city LIKE ?)'); const l = `%${f.q}%`; params.push(l, l, l, l); }
  if (f.status) { where.push('p.status = ?'); params.push(f.status); }
  if (f.mine) { where.push('p.agent_id = ?'); params.push(req.user!.id); }
  const rows = await all<{ id: number }>(
    `SELECT ${PUBLIC_COLS}, p.agent_id, p.review_note, a.name AS agent_name, o.name AS owner_name,
      (SELECT COUNT(*) FROM leads l WHERE l.property_id = p.id) AS leads_count,
      (SELECT COUNT(*) FROM favorites f WHERE f.property_id = p.id) AS favorites_count
     FROM properties p LEFT JOIN users a ON a.id = p.agent_id LEFT JOIN users o ON o.id = p.owner_id
     WHERE ${where.join(' AND ')} ORDER BY CASE p.status WHEN 'pendente' THEN 0 ELSE 1 END, p.updated_at DESC`,
    ...params,
  );
  res.json(await withExtras(rows));
});

propertiesRouter.get('/manage/:id', requireRole('corretor', 'admin'), async (req, res) => {
  const p = await get<any>('SELECT * FROM properties WHERE id = ?', idParam(req.params.id));
  if (!p) throw notFound();
  const images = (await all<{ url: string }>('SELECT url FROM property_images WHERE property_id = ? ORDER BY position, id', p.id)).map((i) => i.url);
  // Quem enviou o imóvel (anúncio feito por proprietário pelo app)
  const owner = p.owner_id ? await get('SELECT id, name, email, phone FROM users WHERE id = ?', p.owner_id) : null;
  res.json({ ...p, owner, features: JSON.parse(p.features), images, featured: !!p.featured, accepts_financing: !!p.accepts_financing, accepts_pets: !!p.accepts_pets, furnished: !!p.furnished });
});

/* ---------------- Aprovar / reprovar imóvel enviado por proprietário ---------------- */
propertiesRouter.post('/:id/review', requireRole('corretor', 'admin'), async (req, res) => {
  const id = idParam(req.params.id);
  const b = parse(z.object({ decision: z.enum(['aprovar', 'reprovar']), reason: zStr(500).optional() }), req.body);
  const p = await get<{ id: number; title: string; status: string; price: number; city: string; agent_id: number | null; owner_id: number | null; review_note: string | null }>(
    'SELECT id, title, status, price, city, agent_id, owner_id, review_note FROM properties WHERE id = ?', id,
  );
  if (!p) throw notFound('Imóvel não encontrado.');
  if (req.user!.role !== 'admin' && p.agent_id !== req.user!.id) throw forbidden('Apenas o corretor responsável ou um administrador pode avaliar este imóvel.');
  const reviewable = p.status === 'pendente' || (p.status === 'inativo' && p.review_note);
  if (!reviewable) throw badRequest('Este imóvel não está aguardando avaliação.');
  const t = now();
  // lead de captação do proprietário (criado quando ele enviou o imóvel)
  const lead = p.owner_id ? await get<{ id: number }>("SELECT id FROM leads WHERE user_id = ? AND source = 'captacao' ORDER BY id DESC LIMIT 1", p.owner_id) : undefined;
  if (b.decision === 'aprovar') {
    if (!(p.price > 0) || !p.city) throw badRequest('Complete o valor e a cidade antes de aprovar.');
    await run("UPDATE properties SET status = 'disponivel', review_note = NULL, reviewed_at = ?, agent_id = COALESCE(agent_id, ?), updated_at = ? WHERE id = ?", t, req.user!.id, t, id);
    await notify(p.owner_id, { type: 'imovel', title: 'Seu imóvel foi aprovado e publicado!', body: p.title, link: `/imovel/${id}` });
    if (lead) await leadActivity(lead.id, req.user!.id, 'sistema', `Imóvel aprovado e publicado: ${p.title}`);
    await audit(req, 'property.approve', { id });
    await matchSavedSearches(id);
  } else {
    const reason = b.reason?.trim();
    if (!reason || reason.length < 5) throw badRequest('Informe o motivo da reprovação.', { reason: 'Explique o motivo (mín. 5 caracteres)' });
    await run("UPDATE properties SET status = 'inativo', review_note = ?, reviewed_at = ?, updated_at = ? WHERE id = ?", reason, t, t, id);
    await notify(p.owner_id, { type: 'imovel', title: 'Seu imóvel não foi aprovado', body: `${p.title} — ${reason}`, link: '/notificacoes' });
    if (lead) await leadActivity(lead.id, req.user!.id, 'sistema', `Imóvel reprovado: ${p.title}. Motivo: ${reason}`);
    await audit(req, 'property.reject', { id, reason });
  }
  res.json({ ok: true });
});

propertiesRouter.post('/', requireRole('corretor', 'admin'), async (req, res) => {
  const b = parse(propertySchema, req.body);
  const t = now();
  const agentId = req.user!.role === 'admin' ? (b.agent_id ?? req.user!.id) : req.user!.id;
  const id = await tx(async () => {
    const r = await run(
      `INSERT INTO properties (code, title, description, purpose, type, status, price, condo_fee, iptu, bedrooms, suites, bathrooms, parking, area, land_area,
        address, neighborhood, city, state, zip, lat, lng, features, featured, accepts_financing, accepts_pets, furnished, agent_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      await nextCode(), b.title, b.description, b.purpose, b.type, b.status, b.price, b.condo_fee, b.iptu, b.bedrooms, b.suites, b.bathrooms, b.parking,
      b.area, b.land_area, b.address, b.neighborhood, b.city, b.state.toUpperCase(), b.zip, b.lat ?? null, b.lng ?? null, JSON.stringify(b.features),
      b.featured ? 1 : 0, b.accepts_financing ? 1 : 0, b.accepts_pets ? 1 : 0, b.furnished ? 1 : 0, agentId, t, t,
    );
    await saveImages(r.id, b.images);
    return r.id;
  });
  await audit(req, 'property.create', { id, title: b.title });
  await matchSavedSearches(id);
  res.status(201).json({ id });
});

propertiesRouter.put('/:id', requireRole('corretor', 'admin'), async (req, res) => {
  const id = idParam(req.params.id);
  const cur = await get<{ agent_id: number | null; status: string; owner_id: number | null; title: string; price: number }>('SELECT agent_id, status, owner_id, title, price FROM properties WHERE id = ?', id);
  if (!cur) throw notFound();
  if (req.user!.role !== 'admin' && cur.agent_id !== req.user!.id) throw forbidden('Apenas o corretor responsável ou um administrador pode editar este imóvel.');
  const b = parse(propertySchema, req.body);
  const agentId = req.user!.role === 'admin' ? (b.agent_id ?? cur.agent_id) : cur.agent_id;
  await tx(async () => {
    await run(
      `UPDATE properties SET title=?, description=?, purpose=?, type=?, status=?, price=?, condo_fee=?, iptu=?, bedrooms=?, suites=?, bathrooms=?, parking=?,
        area=?, land_area=?, address=?, neighborhood=?, city=?, state=?, zip=?, lat=?, lng=?, features=?, featured=?, accepts_financing=?, accepts_pets=?,
        furnished=?, agent_id=?, updated_at=? WHERE id=?`,
      b.title, b.description, b.purpose, b.type, b.status, b.price, b.condo_fee, b.iptu, b.bedrooms, b.suites, b.bathrooms, b.parking, b.area, b.land_area,
      b.address, b.neighborhood, b.city, b.state.toUpperCase(), b.zip, b.lat ?? null, b.lng ?? null, JSON.stringify(b.features), b.featured ? 1 : 0,
      b.accepts_financing ? 1 : 0, b.accepts_pets ? 1 : 0, b.furnished ? 1 : 0, agentId, now(), id,
    );
    await saveImages(id, b.images);
  });
  if (cur.status === 'pendente' && b.status === 'disponivel') {
    await notify(cur.owner_id, { type: 'imovel', title: 'Seu imóvel foi aprovado e publicado!', body: b.title, link: `/imovel/${id}` });
    await matchSavedSearches(id);
  }
  if (b.price < cur.price) {
    // avisa quem favoritou sobre redução de preço
    for (const f of await all<{ user_id: number }>('SELECT user_id FROM favorites WHERE property_id = ?', id)) {
      await notify(f.user_id, { type: 'preco', title: 'Preço reduzido em um favorito!', body: `${b.title} agora por ${b.price.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`, link: `/imovel/${id}` });
    }
  }
  await audit(req, 'property.update', { id, status: b.status });
  res.json({ ok: true });
});

propertiesRouter.delete('/:id', requireRole('admin'), async (req, res) => {
  const id = idParam(req.params.id);
  // Remove dependências explicitamente (independe de o banco aplicar ON DELETE CASCADE)
  const photos = (await all<{ url: string }>('SELECT url FROM property_images WHERE property_id = ?', id)).map((r) => r.url);
  await tx(async () => {
    for (const t of ['property_images', 'favorites', 'visits', 'proposals']) await run(`DELETE FROM ${t} WHERE property_id = ?`, id);
    await run('UPDATE leads SET property_id = NULL WHERE property_id = ?', id);
    await run('UPDATE conversations SET property_id = NULL WHERE property_id = ?', id);
    await run('DELETE FROM properties WHERE id = ?', id);
  });
  await dropFiles(photos);
  await audit(req, 'property.delete', { id });
  res.json({ ok: true });
});

/* ---------------- Anunciar imóvel: só o administrador cadastra imóveis ---------------- */
propertiesRouter.post('/submit', requireRole('admin'), async (req, res) => {
  const b = parse(
    propertySchema.pick({ title: true, description: true, purpose: true, type: true, price: true, bedrooms: true, bathrooms: true, parking: true, area: true, address: true, neighborhood: true, city: true, state: true, images: true }),
    req.body,
  );
  const t = now();
  const agentId = null;
  const { id } = await run(
    `INSERT INTO properties (code, title, description, purpose, type, status, price, bedrooms, bathrooms, parking, area, address, neighborhood, city, state, owner_id, agent_id, created_at, updated_at)
     VALUES (?,?,?,?,?, 'pendente', ?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    await nextCode(), b.title, b.description, b.purpose, b.type, b.price, b.bedrooms, b.bathrooms, b.parking, b.area, b.address, b.neighborhood, b.city, b.state.toUpperCase(), req.user!.id, agentId, t, t,
  );
  await saveImages(id, b.images);
  const lead = await upsertLeadForClient({
    userId: req.user!.id, name: req.user!.name, email: req.user!.email, phone: req.user!.phone, source: 'captacao', interest: 'venda',
    activity: `Proprietário enviou imóvel para captação: ${b.title}`,
  });
  await run('UPDATE properties SET agent_id = ? WHERE id = ?', lead.agent_id, id);
  await notifyStaff({ type: 'captacao', title: 'Novo imóvel para avaliação', body: b.title, link: `/crm/imoveis/${id}` });
  await audit(req, 'property.submit', { id });
  res.status(201).json({ id });
});

propertiesRouter.get('/mine/submissions', requireAuth, async (req, res) => {
  res.json(await withExtras(await all<{ id: number }>(`SELECT ${PUBLIC_COLS}, p.review_note FROM properties p WHERE p.owner_id = ? ORDER BY p.created_at DESC`, req.user!.id)));
});

/* ---------------- Upload de fotos ---------------- */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 12 } });

function detectImage(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null; // SVG e outros formatos são recusados (risco de XSS)
}

propertiesRouter.post('/upload', requireAuth, upload.array('files', 12), async (req, res) => {
  const files = (req.files as Express.Multer.File[]) ?? [];
  if (!files.length) throw badRequest('Nenhum arquivo enviado.');
  const urls: string[] = [];
  for (const f of files) {
    // Valida pelo conteúdo (magic bytes), não pela extensão/MIME informados pelo navegador
    const ext = detectImage(f.buffer);
    if (!ext) throw badRequest(`"${f.originalname.slice(0, 60)}" não é uma imagem JPG, PNG ou WEBP válida.`);
    const name = `${crypto.randomUUID()}.${ext}`;
    await run('INSERT INTO files (name, mime, data, size, created_at) VALUES (?,?,?,?,?)', name, `image/${ext === 'jpg' ? 'jpeg' : ext}`, new Uint8Array(f.buffer), f.size, now());
    urls.push(`/uploads/${name}`);
  }
  await audit(req, 'upload.images', { count: urls.length });
  res.status(201).json({ urls });
});

/* ---------------- Alertas de busca ---------------- */
export async function matchSavedSearches(propertyId: number) {
  const p = await get<any>('SELECT * FROM properties WHERE id = ?', propertyId);
  if (!p || p.status !== 'disponivel') return;
  for (const s of await all<{ id: number; user_id: number; name: string; filters: string }>('SELECT * FROM saved_searches WHERE alert = 1')) {
    const f = JSON.parse(s.filters);
    const ok =
      (!f.purpose || f.purpose === p.purpose) &&
      (!f.type || String(f.type).split(',').includes(p.type)) &&
      (!f.city || f.city === p.city) &&
      (!f.maxPrice || p.price <= Number(f.maxPrice)) &&
      (!f.minPrice || p.price >= Number(f.minPrice)) &&
      (!f.bedrooms || p.bedrooms >= Number(f.bedrooms));
    if (ok) await notify(s.user_id, { type: 'alerta', title: `Novo imóvel no seu alerta "${s.name}"`, body: p.title, link: `/imovel/${p.id}` });
  }
}
