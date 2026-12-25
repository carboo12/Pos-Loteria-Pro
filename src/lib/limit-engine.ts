import { normalizeNumeroForGame } from "./game-utils";
import { toNicaraguaDateStr } from "./date-utils";

export const DEFAULT_TASA_CAMBIO = 36.5;
export const TOTAL_CONSUMPTION_KEY = "__TOTAL__";

export interface LimitRule {
  id?: string;
  juego?: string;
  numero?: string | number;
  numero_jugado?: string | number;
  id_sorteo?: string;
  sorteo?: string;
  hora?: string;
  hora_limite?: string;
  pais?: string;
  id_vendedor?: string;
  vendedorId?: string;
  max_monto?: number;
  montoMaximo?: number;
  techo_dinero?: number;
}

export interface SellPlay {
  numero: string | number;
  monto: number;
}

export interface NumberSalesAggregate {
  totalCs: number;
  porVendedor?: Record<string, number>;
}

export type SoldByNumber = Record<string, NumberSalesAggregate>;

export interface EvaluateLimitsInput {
  juego: string;
  sorteo: string;
  idSorteo?: string;
  horaSorteo?: string;
  pais?: string;
  vendedorId?: string;
  moneda: string;
  tasaCambio: number;
  jugadas: SellPlay[];
  limits: LimitRule[];
  soldByNumber: SoldByNumber;
  totalSoldCs?: number;
  totalSoldBySeller?: Record<string, number>;
}

export interface LimitEvaluation {
  isExceeded: boolean;
  rule: LimitRule;
  numero: string;
  limitMontoCs: number;
  totalPrevSalesCs: number;
  requestedMontoCs: number;
  disponibleCs: number;
  scope: "GLOBAL" | "INDIVIDUAL";
}

function safeTasa(tasaCambio: unknown): number {
  const rate = Number(tasaCambio);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_TASA_CAMBIO;
}

export function isCsCurrency(moneda: unknown): boolean {
  if (moneda === null || moneda === undefined) return true;
  const clean = String(moneda).trim().toUpperCase();
  return clean === "" || clean === "C$" || clean === "CS" || clean === "CÓRDOBA" || clean === "CORDOBA";
}

export function convertToCs(monto: unknown, moneda: unknown, tasaCambio: unknown): number {
  const amount = Number(monto) || 0;
  if (isCsCurrency(moneda)) return amount;
  return amount * safeTasa(tasaCambio);
}

/**
 * Resuelve el techo de una regla ignorando valores 0/NaN legados: el primer
 * campo positivo finito entre max_monto, montoMaximo y techo_dinero gana.
 */
export function resolveLimitAmount(rule: Partial<LimitRule> | any): number {
  if (!rule) return 0;
  const candidates = [rule.max_monto, rule.montoMaximo, rule.techo_dinero];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === "") continue;
    const value = Number(candidate);
    if (Number.isFinite(value) && value > 0) return value;
  }
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === "") continue;
    const value = Number(candidate);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function getRuleNumero(rule: LimitRule): string {
  const raw = rule.numero ?? rule.numero_jugado ?? "TODOS";
  const clean = String(raw ?? "").trim();
  if (!clean) return "TODOS";
  return clean.toUpperCase() === "TODOS" ? "TODOS" : clean;
}

function getRuleSellerId(rule: LimitRule): string {
  const raw = rule.id_vendedor ?? rule.vendedorId ?? "";
  const clean = String(raw ?? "").trim();
  return clean.toUpperCase() === "TODOS" ? "" : clean;
}

function isSellerScoped(rule: LimitRule): boolean {
  return getRuleSellerId(rule) !== "";
}

function to24HourToken(raw: unknown): string {
  const clean = String(raw ?? "").trim().toUpperCase();
  if (!clean || clean === "TODOS" || clean === "CUALQUIERA") return "";
  const match = clean.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/);
  if (!match) return clean;
  let hour = Number(match[1]);
  const minutes = match[2];
  const meridiem = match[3];
  if (meridiem === "PM" && hour < 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${minutes}`;
}

function matchSorteo(rule: LimitRule, input: EvaluateLimitsInput): boolean {
  if (rule.id_sorteo && input.idSorteo) {
    return String(rule.id_sorteo) === String(input.idSorteo);
  }
  const ruleSorteo = String(rule.sorteo ?? "").trim();
  if (!ruleSorteo || ruleSorteo.toUpperCase() === "TODOS") return true;
  const active = String(input.sorteo ?? "").trim().toLowerCase();
  const wanted = ruleSorteo.toLowerCase();
  if (!active) return false;
  if (active === wanted) return true;
  return active.startsWith(`${wanted} `) || active.startsWith(`${wanted}-`);
}

function matchCommonRule(rule: LimitRule, input: EvaluateLimitsInput): boolean {
  const juego = String(input.juego ?? "");
  const limitJuego = String(rule.juego ?? "").trim();
  if (limitJuego && limitJuego.toUpperCase() !== "TODOS" && limitJuego.toLowerCase() !== juego.trim().toLowerCase()) {
    return false;
  }

  const limitSeller = getRuleSellerId(rule);
  if (limitSeller && limitSeller !== String(input.vendedorId ?? "")) return false;

  const limitPais = String(rule.pais ?? "").trim();
  if (limitPais && limitPais.toUpperCase() !== "TODOS") {
    const activePais = String(input.pais ?? "").trim();
    if (!activePais || limitPais.toLowerCase() !== activePais.toLowerCase()) return false;
  }

  if (!matchSorteo(rule, input)) return false;

  const limitHoraToken = to24HourToken(rule.hora ?? rule.hora_limite ?? "");
  if (limitHoraToken) {
    if (!input.horaSorteo) return false;
    const activeHoraToken = to24HourToken(input.horaSorteo);
    if (activeHoraToken !== limitHoraToken) return false;
  }

  return true;
}

export function evaluateLimits(input: EvaluateLimitsInput): LimitEvaluation | null {
  const juego = String(input.juego ?? "");
  const plays = (input.jugadas || [])
    .map((play) => ({
      numero: normalizeNumeroForGame(play.numero, juego),
      amountCs: convertToCs(play.monto, input.moneda, input.tasaCambio),
    }))
    .filter((play) => Number.isFinite(play.amountCs));

  if (plays.length === 0) return null;

  const amountByNumber = new Map<string, number>();
  for (const play of plays) {
    amountByNumber.set(play.numero, (amountByNumber.get(play.numero) || 0) + play.amountCs);
  }
  const distinctNumbers = Array.from(amountByNumber.keys());
  const totalRequestedCs = plays.reduce((sum, play) => sum + play.amountCs, 0);

  const soldByNumber = input.soldByNumber || {};
  const totalPrevCs = typeof input.totalSoldCs === "number" && Number.isFinite(input.totalSoldCs)
    ? input.totalSoldCs
    : Object.values(soldByNumber).reduce((sum, agg) => sum + (Number(agg?.totalCs) || 0), 0);
  const vendedorId = String(input.vendedorId ?? "");
  const totalSellerPrevCs = input.totalSoldBySeller && Number.isFinite(Number(input.totalSoldBySeller[vendedorId]))
    ? Number(input.totalSoldBySeller[vendedorId])
    : Object.values(soldByNumber).reduce(
        (sum, agg) => sum + (Number(agg?.porVendedor?.[vendedorId]) || 0),
        0
      );

  let best: LimitEvaluation | null = null;
  let bestRemaining = Number.POSITIVE_INFINITY;

  const consider = (
    rule: LimitRule,
    numero: string,
    prevCs: number,
    requestedCs: number
  ) => {
    const limitMontoCs = resolveLimitAmount(rule);
    if (!Number.isFinite(limitMontoCs) || limitMontoCs <= 0) return;
    const remaining = limitMontoCs - prevCs - requestedCs;
    const evaluation: LimitEvaluation = {
      isExceeded: remaining < 0,
      rule,
      numero,
      limitMontoCs,
      totalPrevSalesCs: prevCs,
      requestedMontoCs: requestedCs,
      disponibleCs: Math.max(0, remaining),
      scope: isSellerScoped(rule) ? "INDIVIDUAL" : "GLOBAL",
    };
    if (!best || remaining < bestRemaining) {
      best = evaluation;
      bestRemaining = remaining;
    }
  };

  for (const rule of input.limits || []) {
    if (!matchCommonRule(rule, input)) continue;
    const ruleNumeroRaw = getRuleNumero(rule);
    const sellerScoped = isSellerScoped(rule);

    if (ruleNumeroRaw === "TODOS") {
      const prev = sellerScoped ? totalSellerPrevCs : totalPrevCs;
      consider(rule, distinctNumbers[0] || "TODOS", prev, totalRequestedCs);
      continue;
    }

    const ruleNumero = normalizeNumeroForGame(ruleNumeroRaw, juego);
    if (!distinctNumbers.includes(ruleNumero)) continue;
    const agg = soldByNumber[ruleNumero];
    const prev = sellerScoped
      ? Number(agg?.porVendedor?.[vendedorId]) || 0
      : Number(agg?.totalCs) || 0;
    consider(rule, ruleNumero, prev, amountByNumber.get(ruleNumero) || 0);
  }

  return best;
}

export function isTicketCancelled(ticket: any): boolean {
  if (!ticket) return true;
  if (ticket.anulado === true) return true;
  const estado = String(ticket.estado ?? "").trim().toLowerCase();
  return estado === "anulado" || estado === "cancelado";
}

export function getTicketPlaysCs(ticket: any, juego: string, tasaCambio: number): { numero: string; amountCs: number }[] {
  if (isTicketCancelled(ticket)) return [];
  const moneda = ticket.moneda ?? "C$";
  const rawJugadas = Array.isArray(ticket.jugadas) && ticket.jugadas.length > 0
    ? ticket.jugadas
    : (ticket.numero_jugado !== undefined && ticket.numero_jugado !== null && String(ticket.numero_jugado).trim() !== ""
        ? [{ numero: ticket.numero_jugado, monto: ticket.monto_pago ?? ticket.total_apostado ?? 0 }]
        : []);

  return rawJugadas.map((play: any) => ({
    numero: normalizeNumeroForGame(play?.numero, juego),
    amountCs: convertToCs(play?.monto, moneda, tasaCambio),
  }));
}

export function addTicketToSoldByNumber(
  target: SoldByNumber,
  ticket: any,
  juego: string,
  tasaCambio: number
): void {
  const plays = getTicketPlaysCs(ticket, juego, tasaCambio);
  if (plays.length === 0) return;
  const sellerId = String(ticket?.id_vendedor ?? "");
  for (const play of plays) {
    if (!play.numero) continue;
    const entry = target[play.numero] || { totalCs: 0, porVendedor: {} };
    entry.totalCs = (Number(entry.totalCs) || 0) + play.amountCs;
    if (sellerId) {
      entry.porVendedor = entry.porVendedor || {};
      entry.porVendedor[sellerId] = (Number(entry.porVendedor[sellerId]) || 0) + play.amountCs;
    }
    target[play.numero] = entry;
  }
}

export function getTicketCycleDate(ticket: any): string {
  if (!ticket) return "";
  return toNicaraguaDateStr(
    ticket.fecha_venta ?? ticket.timestamp_servidor ?? ticket.fecha_emision ?? ticket.timestamp
  );
}
