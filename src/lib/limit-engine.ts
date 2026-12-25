import { normalizeNumeroForGame } from "./game-utils";
import { toNicaraguaDateStr } from "./date-utils";

export const DEFAULT_TASA_CAMBIO = 36.5;
export const TOTAL_CONSUMPTION_KEY = "__TOTAL__";

// [TECHOS_QUEMADOS_INICIO]
/**
 * Techos de venta por defecto quemados en código (expresados en Córdobas C$).
 *
 * Alcance y ciclo de reinicio de cada juego:
 * - "Juega 4"   : 10 C$  — INDIVIDUAL por vendedor y por número de 4 dígitos (0000-9999).
 *                          Se reinicia automáticamente en cada sorteo/ciclo (id_sorteo + fecha).
 * - "Premia2"   : 10 C$  — INDIVIDUAL por vendedor y por número de 4 dígitos (0000-9999).
 *                          Se reinicia automáticamente en cada sorteo/ciclo (id_sorteo + fecha).
 * - "Jugá 3"    : 30 C$  — INDIVIDUAL por vendedor y POR NÚMERO individual de 3 dígitos (000-999),
 *                          NO agregado total del boleto ni bolsa total del sorteo: cada número
 *                          tiene su propio cupo de 30 C$ por vendedor en ese id_sorteo + fecha.
 * - "3 Monazos" : 25 C$  — INDIVIDUAL por vendedor y por número de 3 dígitos (000-999).
 *                          Se reinicia automáticamente en cada sorteo/ciclo (id_sorteo + fecha).
 * - "Fechas"    : 100 C$ — ALCANCE POR NÚMERO/FECHA JUGADA (combinación día-mes normalizada,
 *                          ej. "05-Enero", "16-Julio") E INDIVIDUAL POR VENDEDOR (no bolsa global
 *                          entre todas las fechas ni entre vendedores). Reinicia por id_sorteo + fecha.
 *
 * PRECEDENCIA FRENTE A `limites_numeros` DE FIRESTORE ("CONFIGURAR TECHO O LÍMITE" en panel Admin):
 * 1. SOBRESCRITURA EXPLÍCITA INDIVIDUAL POR NÚMERO: si el admin configura en Firestore una regla
 *    INDIVIDUAL para ese vendedor (`id_vendedor === vendedorId`) sobre ese número específico, la regla
 *    del admin SOBRESCRIBE al techo quemado para ese par (vendedor, número), permitiendo subirlo o bajarlo.
 * 2. COEXISTENCIA RESTRICTIVA (MÍNIMO CUPO RESTANTE): si el admin configura reglas GLOBALES de banca
 *    (`id_vendedor: "TODOS"`) o reglas generales de bolsa (`numero: "TODOS"`), ambas se evalúan junto
 *    al techo quemado y gana la restricción más estricta (`Math.min` del cupo disponible en C$).
 * 3. FALLBACK AUTOMÁTICO: si `limites_numeros` está vacío o no tiene sobrescritura individual para ese
 *    número, siempre se aplica `DEFAULT_GAME_LIMITS_CS` dentro de `runTransaction` y en el pre-check UI.
 */
export const DEFAULT_GAME_LIMITS_CS = {
  "Juega 4": 10,
  "Premia2": 10,
  "Jugá 3": 30,
  "3 Monazos": 25,
  "Fechas": 100,
} as const;

export type DefaultLimitedGameName = keyof typeof DEFAULT_GAME_LIMITS_CS;

export function resolveDefaultLimitedGame(juego?: string): DefaultLimitedGameName | null {
  const clean = String(juego ?? "")
    .replace(/\s*\([^)]*\)/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

  if (!clean) return null;
  if (clean === "JUEGA 4" || clean === "JUEGA4" || clean.startsWith("JUEGA 4 ") || clean.startsWith("JUEGA4 ")) {
    return "Juega 4";
  }
  if (clean === "PREMIA2" || clean === "PREMIA 2" || clean.startsWith("PREMIA2 ") || clean.startsWith("PREMIA 2 ")) {
    return "Premia2";
  }
  if (clean === "JUGA 3" || clean === "JUGA3" || clean.startsWith("JUGA 3 ") || clean.startsWith("JUGA3 ")) {
    return "Jugá 3";
  }
  if (clean === "3 MONAZOS" || clean === "3 MONAZO" || clean === "TRES MONAZOS" || clean.startsWith("3 MONAZOS ")) {
    return "3 Monazos";
  }
  if (clean === "FECHAS" || clean === "FECHA" || clean.startsWith("FECHAS ")) {
    return "Fechas";
  }
  return null;
}

export function getDefaultGameLimitCs(
  juego?: string,
  limitsMap: Readonly<Record<string, number>> = DEFAULT_GAME_LIMITS_CS
): number | null {
  const canonical = resolveDefaultLimitedGame(juego);
  if (!canonical) return null;
  const amount = Number(limitsMap[canonical]);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}
// [TECHOS_QUEMADOS_FIN]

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
  es_techo_quemado?: boolean;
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
  defaultGameLimitsCs?: Readonly<Record<string, number>>;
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
  // [APLICACION_TECHO_QUEMADO] Reinicio/aislamiento por sorteo usando id_sorteo exacto (o nombre de sorteo)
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
  if (limitJuego && limitJuego.toUpperCase() !== "TODOS") {
    const sameDirect = limitJuego.toLowerCase() === juego.trim().toLowerCase();
    const canonicalRuleGame = resolveDefaultLimitedGame(limitJuego);
    const canonicalInputGame = resolveDefaultLimitedGame(juego);
    const sameCanonical = Boolean(canonicalRuleGame && canonicalRuleGame === canonicalInputGame);
    if (!sameDirect && !sameCanonical) {
      return false;
    }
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
  // [APLICACION_TECHO_QUEMADO] Normalización de ceros a la izquierda en cada jugada entrante antes de agrupar montos
  const plays = (input.jugadas || [])
    .map((play) => ({
      numero: normalizeNumeroForGame(play.numero, juego),
      amountCs: convertToCs(play.monto, input.moneda, input.tasaCambio),
    }))
    .filter((play) => Boolean(play.numero) && Number.isFinite(play.amountCs));

  if (plays.length === 0) return null;

  const amountByNumber = new Map<string, number>();
  for (const play of plays) {
    amountByNumber.set(play.numero, (amountByNumber.get(play.numero) || 0) + play.amountCs);
  }
  const distinctNumbers = Array.from(amountByNumber.keys());
  const totalRequestedCs = plays.reduce((sum, play) => sum + play.amountCs, 0);

  // [APLICACION_TECHO_QUEMADO] `soldByNumber` contiene únicamente el acumulado vigente del sorteo (id_sorteo) y ciclo actual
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

  // Conjunto de números donde el admin definió una regla INDIVIDUAL específica
  // en `limites_numeros` (sobrescribe al techo quemado para ese vendedor y número).
  const sellerOverriddenNumbers = new Set<string>();

  for (const rule of input.limits || []) {
    if (!matchCommonRule(rule, input)) continue;
    const ruleNumeroRaw = getRuleNumero(rule);
    const sellerScoped = isSellerScoped(rule);

    if (ruleNumeroRaw === "TODOS") {
      const prev = sellerScoped ? totalSellerPrevCs : totalPrevCs;
      consider(rule, distinctNumbers[0] || "TODOS", prev, totalRequestedCs);
      continue;
    }

    // [APLICACION_TECHO_QUEMADO] Normalización de ceros a la izquierda al comparar número de regla Firestore vs jugada
    const ruleNumero = normalizeNumeroForGame(ruleNumeroRaw, juego);
    if (!distinctNumbers.includes(ruleNumero)) continue;
    if (sellerScoped && resolveLimitAmount(rule) > 0) {
      sellerOverriddenNumbers.add(ruleNumero);
    }
    const agg = soldByNumber[ruleNumero];
    const prev = sellerScoped
      ? Number(agg?.porVendedor?.[vendedorId]) || 0
      : Number(agg?.totalCs) || 0;
    consider(rule, ruleNumero, prev, amountByNumber.get(ruleNumero) || 0);
  }

  // [APLICACION_TECHO_QUEMADO] Aplicación del tope quemado por defecto (por vendedor, número normalizado y sorteo).
  // Precedencia: se evalúa para cada número jugado salvo sobrescritura INDIVIDUAL explícita en `limites_numeros`;
  // frente a reglas GLOBALES o `numero: "TODOS"` del admin, `consider(...)` conserva el mínimo cupo restante.
  const defaultLimitCs = getDefaultGameLimitCs(juego, input.defaultGameLimitsCs ?? DEFAULT_GAME_LIMITS_CS);
  if (defaultLimitCs !== null) {
    const canonicalGame = resolveDefaultLimitedGame(juego) || juego;
    const effectiveSellerScopeId = vendedorId || "__VENDEDOR_SESION__";
    for (const playNumero of distinctNumbers) {
      if (sellerOverriddenNumbers.has(playNumero)) continue;
      const agg = soldByNumber[playNumero];
      const prevSellerCs = vendedorId
        ? Number(agg?.porVendedor?.[vendedorId]) || 0
        : Number(agg?.totalCs) || 0;
      const requestedPlayCs = amountByNumber.get(playNumero) || 0;
      const hardcodedRule: LimitRule = {
        id: `hardcoded_${canonicalGame}_${playNumero}`,
        juego: canonicalGame,
        numero: playNumero,
        id_sorteo: input.idSorteo || undefined,
        sorteo: input.sorteo || "TODOS",
        id_vendedor: effectiveSellerScopeId,
        max_monto: defaultLimitCs,
        es_techo_quemado: true,
      };
      consider(hardcodedRule, playNumero, prevSellerCs, requestedPlayCs);
    }
  }

  return best;
}

export function isTicketCancelled(ticket: any): boolean {
  // [APLICACION_TECHO_QUEMADO] Exclusión de tickets anulados o cancelados para que no consuman techo
  if (!ticket) return true;
  if (ticket.anulado === true) return true;
  const estado = String(ticket.estado ?? "").trim().toLowerCase();
  return estado === "anulado" || estado === "cancelado";
}

export function getTicketPlaysCs(ticket: any, juego: string, tasaCambio: number): { numero: string; amountCs: number }[] {
  // [APLICACION_TECHO_QUEMADO] Ignorar jugadas de boletos anulados/cancelados y normalizar ceros a la izquierda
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
  // [APLICACION_TECHO_QUEMADO] Fecha de ciclo en zona America/Managua para reiniciar acumulados en cada jornada/sorteo
  if (!ticket) return "";
  return toNicaraguaDateStr(
    ticket.fecha_venta ?? ticket.timestamp_servidor ?? ticket.fecha_emision ?? ticket.timestamp
  );
}
