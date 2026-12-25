/**
 * Utilidades de juegos. Centraliza el reconocimiento de "Juega 4" para que
 * pueda habilitarse desde el panel admin (creando sus sorteos en Firestore)
 * sin necesidad de parches adicionales en el POS.
 */

export const JUEGA4_GAME_NAME = "Juega 4";
export const JUEGA4_GAME_KEY = "juega4";
export const JUEGA4_DIGITS = 4;

function cleanGameName(juego?: string): string {
  return String(juego || "")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

export function isJuega4(juego?: string): boolean {
  const clean = cleanGameName(juego);
  return (
    clean === "JUEGA 4" ||
    clean === "JUEGA4" ||
    clean.startsWith("JUEGA 4 ") ||
    clean.startsWith("JUEGA4 ")
  );
}

/**
 * Devuelve el nombre canónico usado en Firestore para un juego.
 * Permite que el admin escriba "juega4", "JUEGA4" o "Juega 4" y que
 * todos se persistan con el identificador consistente "Juega 4".
 */
export function canonicalGameName(juego?: string): string {
  const trimmed = String(juego ?? "").trim();
  return isJuega4(trimmed) ? JUEGA4_GAME_NAME : trimmed;
}

/**
 * Cantidad de dígitos esperada por juego para la entrada del POS.
 * Los juegos no contemplados mantienen el comportamiento histórico (2 dígitos).
 */
export function getMaxDigitsForGame(juego?: string): number {
  const clean = cleanGameName(juego);
  if (isJuega4(clean)) return JUEGA4_DIGITS;
  if (clean === "PREMIA2" || clean === "PREMIA 2") return 4;
  if (
    clean === "JUGÁ 3" || clean === "JUGA 3" || clean === "JUGÁ3" || clean === "JUGA3" ||
    clean === "3 MONAZOS" || clean === "3 MONAZO" ||
    clean === "PEGA 3" || clean === "PEGA3"
  ) return 3;
  if (clean === "SÚPER PREMIO" || clean === "SUPER PREMIO" || clean === "SÚPER PREMIOS" || clean === "SUPER PREMIOS") return 12;
  return 2;
}

const FECHAS_MONTHS_CANONICAL: Record<string, string> = {
  ene: "Enero", enero: "Enero",
  feb: "Febrero", febrero: "Febrero",
  mar: "Marzo", marzo: "Marzo",
  abr: "Abril", abril: "Abril",
  may: "Mayo", mayo: "Mayo",
  jun: "Junio", junio: "Junio",
  jul: "Julio", julio: "Julio",
  ago: "Agosto", agosto: "Agosto",
  sep: "Septiembre", sept: "Septiembre", septiembre: "Septiembre",
  oct: "Octubre", octubre: "Octubre",
  nov: "Noviembre", noviembre: "Noviembre",
  dic: "Diciembre", diciembre: "Diciembre",
};

/**
 * Normaliza un número para compararlo/almacenarlo según el juego.
 * Usa la misma longitud que valida la entrada del POS (2/3/4/12 dígitos).
 * Los valores no numéricos (fechas, "TODOS", etc.) se conservan o canonizan.
 */
export function normalizeNumeroForGame(numero: string | number, juego?: string): string {
  const raw = String(numero ?? "").trim();
  if (!raw) return raw;
  // [APLICACION_TECHO_QUEMADO] Normalización de ceros a la izquierda en Fechas ("5-enero" / "5 Ene" -> "05-Enero")
  if (cleanGameName(juego) === "FECHAS") {
    const fechaMatch = raw.match(/^(\d{1,2})\s*[-/\s]\s*([A-Za-zÁÉÍÓÚáéíóúñÑ]+)$/);
    if (fechaMatch) {
      const dayNum = parseInt(fechaMatch[1], 10);
      const dayPadded = dayNum >= 1 && dayNum <= 31
        ? String(dayNum).padStart(2, "0")
        : fechaMatch[1].padStart(2, "0");
      const monthRaw = fechaMatch[2].trim();
      const monthCanon = FECHAS_MONTHS_CANONICAL[monthRaw.toLowerCase()]
        || (monthRaw.charAt(0).toUpperCase() + monthRaw.slice(1).toLowerCase());
      return `${dayPadded}-${monthCanon}`;
    }
  }
  if (!/^\d+$/.test(raw)) return raw;
  // [APLICACION_TECHO_QUEMADO] Normalización de ceros a la izquierda según dígitos del juego (2/3/4/12 dígitos)
  return raw.padStart(getMaxDigitsForGame(juego), "0");
}

export function numbersMatchForGame(a: string | number, b: string | number, juego?: string): boolean {
  if (isJuega4(juego)) {
    return normalizeNumeroForGame(a, juego) === normalizeNumeroForGame(b, juego);
  }
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}
