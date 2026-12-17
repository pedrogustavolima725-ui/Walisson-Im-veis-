/**
 * Eventos do negócio (lead criado, etapa alterada, visita, proposta, pagamento...).
 * Quem precisa reagir se inscreve: webhook de saída, automações etc.
 */
export const EVENTS = [
  'lead.created', 'lead.stage_changed', 'lead.message_received', 'visit.scheduled', 'proposal.created', 'proposal.accepted', 'payment.paid',
] as const;
export type BusEvent = (typeof EVENTS)[number];
type Handler = (event: BusEvent, data: Record<string, any>) => Promise<unknown>;
const handlers: Handler[] = [];
export const onEvent = (h: Handler) => { handlers.push(h); };
export function emit(event: BusEvent, data: Record<string, any>) {
  for (const h of handlers) void h(event, data).catch((e) => console.error(`[evento ${event}]`, (e as Error).message));
}
