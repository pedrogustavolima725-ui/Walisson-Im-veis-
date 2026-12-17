import { getIntegration, logEvent } from './integrations.ts';

export const GRAPH = 'https://graph.facebook.com/v21.0';

export async function whatsappReady() {
  const i = await getIntegration('whatsapp');
  return i.enabled && !!i.config.phone_number_id && !!i.config.access_token;
}

/**
 * Envia texto pela API oficial (WhatsApp Cloud API). Mensagem livre só é aceita
 * até 24h depois da última mensagem do cliente (regra da Meta).
 */
export async function sendWhatsAppText(toDigits: string, body: string): Promise<{ ok: true; id: string } | { ok: false; error: string; outsideWindow?: boolean }> {
  const i = await getIntegration('whatsapp');
  if (!i.enabled || !i.config.phone_number_id || !i.config.access_token) return { ok: false, error: 'A integração do WhatsApp não está ativa.' };
  const to = toDigits.startsWith('55') ? toDigits : `55${toDigits}`;
  try {
    const r = await fetch(`${GRAPH}/${encodeURIComponent(i.config.phone_number_id)}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${i.config.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: true, body } }),
      signal: AbortSignal.timeout(15_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (r.ok && j.messages?.[0]?.id) {
      await logEvent('whatsapp', 'saida', true, `Mensagem enviada para ${to}`);
      return { ok: true, id: j.messages[0].id };
    }
    const code = j.error?.code;
    const outsideWindow = code === 131047 || code === 131051 || /24 ?hours|re-engagement/i.test(j.error?.message ?? '');
    const error = outsideWindow
      ? 'Fora da janela de 24h: pela regra da Meta, só dá para mandar mensagem livre até 24h depois da última mensagem do cliente. Use o WhatsApp normal.'
      : code === 190 ? 'O token de acesso do WhatsApp expirou ou é inválido. Atualize em Integrações.'
      : `O WhatsApp recusou o envio${j.error?.message ? `: ${j.error.message}` : ` (erro ${r.status})`}.`;
    await logEvent('whatsapp', 'saida', false, `Envio para ${to} recusado: ${j.error?.message ?? r.status}`);
    return { ok: false, error, outsideWindow };
  } catch (e) {
    await logEvent('whatsapp', 'saida', false, `Envio para ${to} falhou: ${(e as Error).message}`);
    return { ok: false, error: 'Não foi possível falar com o WhatsApp agora. Tente novamente.' };
  }
}
