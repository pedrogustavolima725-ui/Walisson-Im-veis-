import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Cookie } from 'lucide-react';
import { api, DEMO } from './api';

/*
 * Pixel da Meta e Google Analytics 4 — só carregam se o administrador ativar em Integrações
 * E o visitante aceitar no aviso de cookies (LGPD).
 */
type Cfg = { meta_pixel_id?: string | null; ga4_id?: string | null };
const KEY = 'wi_cookie_consent';
let cfg: Cfg | null = null;
let loaded = false;
const w = window as any;

const readConsent = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
const hasIds = (c: Cfg | null) => !!(c?.meta_pixel_id || c?.ga4_id);

function inject() {
  if (loaded || !cfg || readConsent() !== 'sim') return;
  loaded = true;
  if (cfg.meta_pixel_id) {
    const f: any = (w.fbq = function (...a: unknown[]) { f.callMethod ? f.callMethod(...a) : f.queue.push(a); });
    if (!w._fbq) w._fbq = f;
    f.push = f; f.loaded = true; f.version = '2.0'; f.queue = [];
    const s = document.createElement('script');
    s.async = true;
    s.src = 'https://connect.facebook.net/en_US/fbevents.js';
    document.head.appendChild(s);
    w.fbq('init', cfg.meta_pixel_id);
  }
  if (cfg.ga4_id) {
    const s = document.createElement('script');
    s.async = true;
    s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(cfg.ga4_id)}`;
    document.head.appendChild(s);
    w.dataLayer = w.dataLayer || [];
    w.gtag = function () { w.dataLayer.push(arguments); }; // eslint-disable-line prefer-rest-params
    w.gtag('js', new Date());
    w.gtag('config', cfg.ga4_id, { send_page_view: false, anonymize_ip: true });
  }
}

function pageView(path: string) {
  if (!loaded) return;
  w.fbq?.('track', 'PageView');
  w.gtag?.('event', 'page_view', { page_path: path, page_location: location.href, page_title: document.title });
}

/** Registra um contato/cadastro como conversão (Lead) nos anúncios. */
export function trackLead(kind: 'contato' | 'cadastro' | 'visita' | 'proposta' | 'anuncio', extra: Record<string, unknown> = {}) {
  if (!loaded) return;
  w.fbq?.('track', kind === 'cadastro' ? 'CompleteRegistration' : kind === 'visita' ? 'Schedule' : 'Lead', { content_category: kind, ...extra });
  w.gtag?.('event', kind === 'cadastro' ? 'sign_up' : 'generate_lead', { method: kind, ...extra });
}

/** Volta a perguntar sobre cookies (link na Política de Privacidade). */
export function resetCookieConsent() {
  try { localStorage.removeItem(KEY); } catch { /* sem armazenamento */ }
  location.reload();
}

/** Aviso de cookies + visualizações de página. Fica no topo da árvore de rotas. */
export function Tracking() {
  const { pathname } = useLocation();
  const [ask, setAsk] = useState(false);

  useEffect(() => {
    if (DEMO) return;
    api<{ tracking: Cfg }>('/public-config')
      .then((r) => {
        cfg = r.tracking ?? {};
        if (!hasIds(cfg)) return;
        if (readConsent() === null) setAsk(true);
        inject();
        pageView(location.pathname);
      })
      .catch(() => {});
  }, []);
  useEffect(() => { pageView(pathname); }, [pathname]);

  if (!ask) return null;
  const choose = (v: 'sim' | 'nao') => {
    try { localStorage.setItem(KEY, v); } catch { /* sem armazenamento */ }
    setAsk(false);
    if (v === 'sim') { inject(); pageView(location.pathname); }
  };
  return (
    <div className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+84px)] z-[70] mx-auto max-w-lg rounded-3xl border border-line bg-bg-elev p-4 shadow-soft sm:bottom-4">
      <div className="flex gap-3">
        <Cookie className="mt-0.5 size-5 shrink-0 text-accent" />
        <p className="text-[13px] leading-relaxed text-muted">
          Usamos cookies de estatística (Meta e Google) para entender as visitas e melhorar nossos anúncios. Você escolhe.{' '}
          <Link to="/privacidade#cookies" className="font-medium text-accent">Saiba mais</Link>
        </p>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <button onClick={() => choose('nao')} className="h-9 rounded-full px-4 text-[13px] font-semibold text-muted hover:bg-surface-2">Recusar</button>
        <button onClick={() => choose('sim')} className="h-9 rounded-full bg-primary px-4 text-[13px] font-semibold text-primary-ink">Aceitar</button>
      </div>
    </div>
  );
}
