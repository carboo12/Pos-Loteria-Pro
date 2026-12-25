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

/**
 * Normaliza un número para compararlo/almacenarlo según el juego.
 * Usa la misma longitud que valida la entrada del POS (2/3/4/12 dígitos).
 * Los valores no numéricos (fechas, "TODOS", etc.) se conservan tal cual.
 */
export function normalizeNumeroForGame(numero: string | number, juego?: string): string {
  const raw = String(numero ?? "").trim();
  if (!raw) return raw;
  if (!/^\d+$/.test(raw)) return raw;
  return raw.padStart(getMaxDigitsForGame(juego), "0");
}

export function numbersMatchForGame(a: string | number, b: string | number, juego?: string): boolean {
  if (isJuega4(juego)) {
    return normalizeNumeroForGame(a, juego) === normalizeNumeroForGame(b, juego);
  }
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}
