import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { createRequire } from "node:module";
import dotenv from "dotenv";
import { normalizeNumeroForGame } from "./src/lib/game-utils";
import {
  DEFAULT_GAME_LIMITS_CS,
  evaluateLimits,
  resolveLimitAmount,
  addTicketToSoldByNumber,
  getTicketCycleDate,
  getTicketPlaysCs,
  isTicketCancelled,
  convertToCs,
  TOTAL_CONSUMPTION_KEY,
  type SoldByNumber,
  type LimitRule
} from "./src/lib/limit-engine";

// ─── ENVIRONMENT: load .env.local ONLY for local development ────────
// App Hosting inyecta FIREBASE_CONFIG_JSON via Secret Manager — NO usa archivos.
if (process.env.NODE_ENV !== "production") {
  dotenv.config({ path: ".env.local" });
}

// ─── FIREBASE ADMIN: safe dynamic import for ESM (tsx) and CJS (esbuild) ──
// createRequire(import.meta.url) falla en CJS bundler cuando import.meta.url
// no está disponible. Usamos un try-catch con fallback a process.cwd().
let _require: ReturnType<typeof createRequire>;
try {
  _require = createRequire(import.meta.url);
} catch {
  _require = createRequire(process.cwd() + "/server.ts");
}
const firebaseAdmin: any = (() => {
  try {
    const mod = _require("firebase-admin");
    return mod?.default || mod;
  } catch {
    return null;
  }
})();

if (!firebaseAdmin) {
  console.error("[Firebase Admin] No se pudo importar el módulo 'firebase-admin'. Verifique que esté instalado.");
}

const app = express();
const activePaymentLocks = new Set<string>();

// Identificador de instancia para rastrear en logs qué proceso escribe/lee.
// App Hosting puede tener varias instancias simultáneas (maxInstances: 2).
const INSTANCE_ID = `${process.env.K_SERVICE || "local"}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;

// ─── SESIONES PERMANENTES (token stateless firmado) ───────────────────
// Sin Map en memoria y SIN TTL. El token transporta el id del usuario
// firmado con HMAC-SHA256, así la sesión sobrevive al escalado a cero de
// App Hosting (minInstances: 0), a los cold starts y al balanceo entre
// instancias. Permanece abierta indefinidamente, sin importar si la app
// pasa a segundo plano o el navegador se minimiza, hasta el logout
// explícito del usuario.
//
// La revocación por token (logout) es best-effort en memoria; la revocación
// real por usuario se hace con `sesion_ver` (ver createSession/validateSession).

const SESSION_TOKEN_VERSION = 1;
const SESSION_TOKEN_PREFIX = "sess_";
let _sessionSecret: string | null = null;

// Clave estable entre instancias: SESSION_SECRET si está definido; si no, se
// deriva de FIREBASE_CONFIG_JSON (idéntico en todas las instancias de App
// Hosting). El último recurso aleatorio solo sirve en dev local (1 instancia).
function getSessionSecret(): string {
  if (_sessionSecret) return _sessionSecret;

  const fromEnv = (process.env.SESSION_SECRET || "").trim();
  if (fromEnv.length >= 32) {
    _sessionSecret = fromEnv;
  } else {
    const cfg = process.env.FIREBASE_CONFIG_JSON || "";
    if (cfg) {
      _sessionSecret = crypto
        .createHash("sha256")
        .update(`loto-pos/session/v${SESSION_TOKEN_VERSION}|${cfg}`)
        .digest("hex");
      console.warn("[Auth] SESSION_SECRET no definido; clave derivada de FIREBASE_CONFIG_JSON.");
    } else {
      _sessionSecret = crypto.randomBytes(32).toString("hex");
      console.warn(
        "[Auth] SESSION_SECRET no definido — clave efímera de proceso. Las sesiones NO sobrevivirán a un reinicio (solo aceptable en desarrollo local)."
      );
    }
  }
  return _sessionSecret;
}

function b64url(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function signPayload(payload: string): string {
  return b64url(crypto.createHmac("sha256", getSessionSecret()).update(payload).digest());
}

// `cv` = versión de credenciales. Si el usuario cambia su contraseña se
// incrementa en el documento, y todo token emitido con el valor anterior
// deja de validar. Es lo que permite revocar sin poder enumerar tokens.
function createSession(user: any): string {
  const payload = b64url(
    JSON.stringify({
      v: SESSION_TOKEN_VERSION,
      uid: user.id,
      cv: Number(user.sesion_ver) || 0,
      iat: Date.now(),
    })
  );
  return `${SESSION_TOKEN_PREFIX}${payload}.${signPayload(payload)}`;
}

// Lista de revocación best-effort en memoria (se pierde al reiniciar la
// instancia). Acotada y con caducidad para no crecer sin límite.
const REVOKED_TTL_MS = 24 * 60 * 60 * 1000;
const REVOKED_MAX = 5000;
const revokedSessions = new Map<string, number>();

function destroySession(token: string): void {
  if (typeof token !== "string" || !token) return;
  revokedSessions.set(token, Date.now());
  if (revokedSessions.size <= REVOKED_MAX) return;

  const cutoff = Date.now() - REVOKED_TTL_MS;
  for (const [t, ts] of revokedSessions) {
    if (ts < cutoff) revokedSessions.delete(t);
  }
  while (revokedSessions.size > REVOKED_MAX) {
    const oldest = revokedSessions.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    revokedSessions.delete(oldest);
  }
}

function validateSession(token: string): { id: string; cv: number } | null {
  if (typeof token !== "string" || !token) return null;
  if (revokedSessions.has(token)) return null;
  if (!token.startsWith(SESSION_TOKEN_PREFIX)) return null;

  // La firma cubre el payload SIN el prefijo, igual que en createSession.
  const parts = token.slice(SESSION_TOKEN_PREFIX.length).split(".");
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  if (!payload || !signature) return null;

  // timingSafeEqual exige buffers del mismo tamaño.
  const expected = Buffer.from(signPayload(payload));
  const provided = Buffer.from(signature);
  if (expected.length !== provided.length) return null;
  if (!crypto.timingSafeEqual(expected, provided)) return null;

  try {
    // Node acepta el alfabeto base64url (- y _) en el decodificador base64.
    const data = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
    if (data?.v !== SESSION_TOKEN_VERSION) return null;
    if (typeof data?.uid !== "string" || !data.uid) return null;
    return { id: data.uid, cv: Number(data.cv) || 0 };
  } catch {
    return null;
  }
}

// ─── MIDDLEWARE checkAuth (con soporte de roles) ───────────────────────
function checkAuth(allowedRoles?: string[]) {
  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const authHeader = req.headers.authorization;
    const routeLabel = `${req.method} ${req.path}`;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      console.log(`[Auth] 401 → ${routeLabel} — No Bearer token. Headers: ${JSON.stringify(Object.keys(req.headers))}`);
      return res.status(401).json({ error: "No token provided." });
    }
    try {
      const token = authHeader.split(" ")[1];
      const sessionUser = validateSession(token);

      console.log(`[Auth] Token "${token.substring(0, 16)}..." → ${routeLabel} | Resultado: ${sessionUser ? `VALID (id=${sessionUser.id})` : "INVALID"}`);

      if (!sessionUser) {
        return res.status(401).json({ error: "Sesión inválida o expirada. Por favor inicie sesión nuevamente." });
      }

      // Re-validar que el usuario sigue existiendo y activo en la DB
      let freshUser = db.usuarios.find((u: any) => u.id === sessionUser.id);
      if (!freshUser) {
        try {
          const firestoreDb = getFirestoreInstance();
          const userDoc = await firestoreDb.collection("usuarios").doc(sessionUser.id).get();
          if (userDoc.exists) {
            freshUser = { id: userDoc.id, ...userDoc.data() } as any;
            db.usuarios.push(freshUser!);
            console.log(`[Auth] Usuario ${sessionUser.id} recuperado de Firestore y agregado a caché.`);
          }
        } catch (err) {
          console.error("[Auth] Error fetching user from Firestore:", err);
        }
      }

      if (!freshUser) {
        destroySession(token);
        return res.status(401).json({ error: "Usuario no encontrado. Sesión cerrada." });
      }
      if (!freshUser.activo) {
        destroySession(token);
        return res.status(403).json({ error: "Cuenta desactivada. Sesión cerrada." });
      }

      // Revocación por cambio de contraseña: el token se emitió con una
      // versión de credenciales anterior, así que ya no es válido.
      if ((Number(freshUser.sesion_ver) || 0) !== sessionUser.cv) {
        destroySession(token);
        return res.status(401).json({ error: "Credenciales actualizadas. Por favor inicie sesión nuevamente." });
      }

      // Verificación de roles
      if (allowedRoles && allowedRoles.length > 0) {
        const userRole = freshUser.rol;
        if (!allowedRoles.includes(userRole)) {
          return res.status(403).json({ error: `Acceso denegado. Se requiere uno de estos roles: ${allowedRoles.join(", ")}.` });
        }
      }

      // Inyectar datos frescos del usuario en la request
      (req as any).user = { ...freshUser, password: undefined };
      return next();
    } catch (err) {
      // 500 y NO 401: un fallo transitorio (Firestore lento, cold start) no
      // debe cerrar la sesión del usuario. El interceptor del frontend solo
      // cierra sesión ante 401/403, así que un 500 deja la sesión intacta.
      console.error("[Auth] Error verificando sesión:", err);
      return res.status(500).json({ error: "Error temporal verificando la sesión." });
    }
  };
}

const requireAdmin = checkAuth(["administrador"]);



function isJuega4Game(juego: string): boolean {
  const clean = String(juego || "")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
  return (
    clean === "JUEGA 4" ||
    clean === "JUEGA4" ||
    clean.startsWith("JUEGA 4 ") ||
    clean.startsWith("JUEGA4 ")
  );
}

function numbersMatchForGame(a: any, b: any, juego: string): boolean {
  if (isJuega4Game(juego)) {
    return normalizeNumeroForGame(a, juego) === normalizeNumeroForGame(b, juego);
  }
  return String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
}

function calculatePrizeMultiplier(juego: string, sorteo: string = ""): number {
  if (!juego) return 80;
  const cleanJuego = juego
    .replace(/\s*\([^)]*\)/g, "")
    .trim();

  const cleanJuegoUpper = cleanJuego.toUpperCase();

  const multipliers: Record<string, number> = {
    "JUEGA 4": 6000,
    "JUEGA4": 6000,
    "JUGÁ 3": 610,
    "JUGA 3": 610,
    "PEGA 3": 600,
    "PREMIA2": 4000,
    "FECHAS": 210,
    "3 MONAZOS": 650,
    "DIARIA": 80,
    "LA DIARIA": 80,
    "SALVADOR": 80,
    "SALVADOREÑA": 80,
    "TICA": 80,
    "TERMINACIÓN 2": 80,
    "TERMINACION 2": 80,
    "SABADITO": 80,
    "LA PRIMERA": 80,
  };

  if (cleanJuegoUpper in multipliers) {
    return multipliers[cleanJuegoUpper];
  }

  if (cleanJuegoUpper.includes("JUEGA 4") || cleanJuegoUpper.includes("JUEGA4")) return 6000;
  if (cleanJuegoUpper.includes("JUGA 3") || cleanJuegoUpper.includes("JUGÁ 3")) return 610;
  if (cleanJuegoUpper.includes("PEGA 3")) return 600;
  if (cleanJuegoUpper.includes("PREMIA")) return 4000;
  if (cleanJuegoUpper.includes("FECHA")) return 210;
  if (cleanJuegoUpper.includes("MONAZO")) return 650;

  return 80;
}

const PORT = parseInt(process.env.PORT || "8080", 10);

// ─── HEALTH CHECK: responde ANTES de todo middleware ─────────────────
app.get("/health", (_req, res) => {
  res.status(200).send("OK");
});

// ─── CORS: abierto para diagnosticar el bloqueo POST ────────────────
app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json({ limit: "10mb" }));

// ─── REQUEST LOGGER: TODAS las peticiones ───────────────────────────
app.use((req, res, next) => {
  const origin = req.headers.origin || "no-origin";
  const ua = (req.headers["user-agent"] || "").substring(0, 60);
  process.stdout.write(`[HTTP] ${req.method} ${req.originalUrl} | origin=${origin} | ct=${req.headers["content-type"] || "N/A"} | ua=${ua}\n`);
  next();
});

// ─── FIREBASE CONFIGURATION (env-configurable) ──────────────────────
// Proyecto activo en producción: rapigestion-2.
// App Hosting inyecta el service account vía FIREBASE_CONFIG_JSON (Secret Manager).
const FIREBASE_PROJECT_ID = (process.env.FIREBASE_PROJECT_ID || "").trim() || "rapigestion-2";
const FIRESTORE_DATABASE_ID =
  (process.env.FIRESTORE_DATABASE_ID || "").trim() ||
  "ai-studio-puntodeventadelo-99bc134f-793f-40a0-acdb-49f626766fdc";
const NODE_ENV = process.env.NODE_ENV || "development";
console.log(`[Firebase] Proyecto: ${FIREBASE_PROJECT_ID} | Database: ${FIRESTORE_DATABASE_ID} | Entorno: ${NODE_ENV}`);

function getFirestoreInstance() {
  return FIRESTORE_DATABASE_ID === "(default)"
    ? getFirestore()
    : getFirestore(FIRESTORE_DATABASE_ID);
}

function getLocalDateString(date = new Date()): string {
  // Extract YYYY-MM-DD directly in Nicaragua timezone — no manual offset math
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Managua",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(date); // "2026-07-14"
}

/**
 * Extrae la fecha YYYY-MM-DD de un ticket usando la MISMA prioridad que el
 * frontend: fecha_venta (servidor) > timestamp_servidor > fecha_emision.
 * Evita que un ticket se cuente en el día equivocado al cerrar caja.
 */
function getTicketDateStr(ticket: any): string {
  // Misma prioridad que el frontend: fecha_venta > timestamp_servidor > fecha_emision.
  const candidates = [
    ticket?.fecha_venta,
    ticket?.timestamp_servidor,
    ticket?.fecha_emision,
    ticket?.timestamp
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    if (typeof raw === "string") {
      const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
      const dmy = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
      if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
      const parsed = new Date(raw);
      if (!isNaN(parsed.getTime())) return getLocalDateString(parsed);
      continue;
    }
    if (typeof raw.toDate === "function") {
      try { return getLocalDateString(raw.toDate()); } catch { continue; }
    }
    if (typeof raw.seconds === "number") {
      return getLocalDateString(new Date(raw.seconds * 1000));
    }
  }
  return "";
}

/** Monto del ticket en su propia moneda (nunca mezcla C$/USD). */
function getTicketAmountForClosure(ticket: any): number {
  const raw = ticket?.total_apostado ?? ticket?.monto_pago;
  const num = typeof raw === "number" ? raw : parseFloat(String(raw));
  if (Number.isFinite(num)) return num;
  if (Array.isArray(ticket?.jugadas)) {
    return ticket.jugadas.reduce((sum: number, j: any) => sum + (Number(j?.monto) || 0), 0);
  }
  return 0;
}

function roundMoney(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// ─── Nicaragua Timezone Helpers (UTC-6) ───────────────────────────────
// All lottery operations use Nicaragua local time (America/Managua, UTC-6).
// Uses Intl.DateTimeFormat for robust timezone extraction — no manual offset math.

/**
 * Returns an ISO-8601 string with -06:00 offset representing the current
 * Nicaragua local time. Uses Intl.DateTimeFormat to extract the exact time
 * in America/Managua regardless of the server's system timezone.
 *
 * Example output: "2026-07-14T19:30:00.000-06:00"
 */
function getNicaraguaISOString(date = new Date()): string {
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Managua",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
  // sv-SE produces "2026-07-14 19:30:00,000" — replace space→T, comma→period, append offset
  return fmt.format(date).replace(" ", "T").replace(",", ".") + "-06:00";
}

/**
 * Returns a Date whose getHours()/getMinutes()/getDay() return Nicaragua local time.
 * Derived from getNicaraguaISOString() for consistency.
 */
function getNicaraguaNow(date = new Date()): Date {
  const iso = getNicaraguaISOString(date);
  // Parse the time parts directly to avoid double-offset issues
  const match = iso.match(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  if (match) {
    return new Date(
      parseInt(match[1]), parseInt(match[2]) - 1, parseInt(match[3]),
      parseInt(match[4]), parseInt(match[5]), parseInt(match[6])
    );
  }
  // Fallback: should never happen
  return new Date(date);
}


// ─── SERVER DATA INTERFACES ────────────────────────────────────────────
interface ServerSorteo {
  id: string;
  juego: string;
  hora_sorteo: string;
  hora_cierre: string;
  nombre: string;
  dias_habilitados?: number[];
}

interface ServerConfiguracion {
  tasa_cambio: number;
  contador_global_tickets: number;
  formato_ticket: any;
  sorteos: ServerSorteo[];
  limites_numeros: any[];
  resultados: any[];
  cobros: any[];
  ingresos?: any[];
  pagos_comision?: any[];
}

interface ServerUsuario {
  id: string;
  requiereCambioPassword: boolean;
  nombre: string;
  usuario: string;
  rol: string;
  estado: string;
  conexion: string;
  activo: boolean;
  region: string;
  email: string;
  id_supervisor: string;
  vendedoresAsignados: any[];
  password?: string;
  configuracion?: ServerConfiguracion;
  // Versión de credenciales de la sesión. Se incrementa al cambiar la
  // contraseña para invalidar los tokens emitidos con el valor anterior.
  sesion_ver?: number;
}

interface ServerDB {
  usuarios: ServerUsuario[];
  configuracion: ServerConfiguracion;
  ventas: any[];
  cierres_caja: any[];
  resumenes_diarios: any[];
  cobros_admin: any[];
  pagos_comision: any[];
  fcm_tokens: string[];
}

// In-memory defaults — all persistence is in Firestore. No local file I/O.
function initDatabase(): ServerDB {
  const initialDB: ServerDB = {
    usuarios: [
      {
        id: "admin_1",
        requiereCambioPassword: true,
        nombre: "Administrador Global",
        usuario: "admin",
        rol: "administrador",
        estado: "activo",
        conexion: "online",
        activo: true,
        region: "Nicaragua",
        email: "jessica26@gmail.com",
        id_supervisor: "",
        vendedoresAsignados: [],
        password: bcrypt.hashSync("199206J", 10)
      }
    ],
    configuracion: {
      tasa_cambio: 36.50,
      contador_global_tickets: 1000,
      formato_ticket: {
        titulo: "",
        ruc: "exiga su ticket en su compra de su numero.",
        mensaje_pie: "¡Gracias por su compra! Verifique su ticket en línea."
      },
      sorteos: [
        // Nicaragua (NI)
        { id: "ni_diaria_11", juego: "Diaria", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Diaria 11:00 AM (NI)" },
        { id: "ni_diaria_15", juego: "Diaria", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Diaria 3:00 PM (NI)" },
        { id: "ni_diaria_21", juego: "Diaria", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Diaria 9:00 PM (NI)" },
        { id: "ni_fechas_11", juego: "Fechas", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Fechas 11:00 AM (NI)" },
        { id: "ni_fechas_15", juego: "Fechas", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Fechas 3:00 PM (NI)" },
        { id: "ni_fechas_21", juego: "Fechas", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Fechas 9:00 PM (NI)" },
        { id: "ni_juga3_11", juego: "Jugá 3", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Jugá 3 11:00 AM (NI)" },
        { id: "ni_juga3_15", juego: "Jugá 3", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Jugá 3 3:00 PM (NI)" },
        { id: "ni_juga3_21", juego: "Jugá 3", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Jugá 3 9:00 PM (NI)" },
        { id: "ni_premia_11", juego: "Premia2", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Premia2 11:00 AM (NI)" },
        { id: "ni_premia_15", juego: "Premia2", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Premia2 3:00 PM (NI)" },
        { id: "ni_premia_21", juego: "Premia2", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Premia2 9:00 PM (NI)" },
        { id: "ni_term_11", juego: "Terminación 2", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Terminación 2 11:00 AM (NI)" },
        { id: "ni_term_15", juego: "Terminación 2", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Terminación 2 3:00 PM (NI)" },
        { id: "ni_term_21", juego: "Terminación 2", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Terminación 2 9:00 PM (NI)" },

        // Honduras (HN)
        { id: "hn_diaria_11", juego: "La Diaria", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "La Diaria 11:00 AM (HN)" },
        { id: "hn_diaria_15", juego: "La Diaria", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "La Diaria 3:00 PM (HN)" },
        { id: "hn_diaria_21", juego: "La Diaria", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "La Diaria 9:00 PM (HN)" },
        { id: "hn_premia_11", juego: "Premia2", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Premia2 11:00 AM (HN)" },
        { id: "hn_premia_15", juego: "Premia2", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Premia2 3:00 PM (HN)" },
        { id: "hn_premia_21", juego: "Premia2", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Premia2 9:00 PM (HN)" },
        { id: "hn_pega3_11", juego: "Pega 3", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "Pega 3 11:00 AM (HN)" },
        { id: "hn_pega3_15", juego: "Pega 3", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "Pega 3 3:00 PM (HN)" },
        { id: "hn_pega3_21", juego: "Pega 3", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Pega 3 9:00 PM (HN)" },
        { id: "hn_super_21", juego: "Súper Premio", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "Súper Premio 9:00 PM (HN)" },

        // El Salvador (SV) — Juego SALVADOR (independiente, misma dinámica que Diaria)
        { id: "sv_diaria_11", juego: "SALVADOR", hora_sorteo: "11:00", hora_cierre: "10:55", nombre: "SALVADOR 11:00 AM (SV)" },
        { id: "sv_diaria_15", juego: "SALVADOR", hora_sorteo: "15:00", hora_cierre: "14:55", nombre: "SALVADOR 3:00 PM (SV)" },
        { id: "sv_diaria_21", juego: "SALVADOR", hora_sorteo: "21:00", hora_cierre: "20:55", nombre: "SALVADOR 9:00 PM (SV)" }
      ],
      limites_numeros: [],
      resultados: [],
      cobros: []
    },
    ventas: [],
    cierres_caja: [],
    resumenes_diarios: [],
    cobros_admin: [],
    pagos_comision: [],
    fcm_tokens: []
  };

  return initialDB;
}

let db: ServerDB = initDatabase();
// Ensure dynamic backward compatibility
db.resumenes_diarios = db.resumenes_diarios || [];
db.cobros_admin = db.cobros_admin || [];
db.pagos_comision = db.pagos_comision || [];
db.fcm_tokens = db.fcm_tokens || [];

// ─── CONFIG PERSISTENCE GUARD ───────────────────────────────────────
// `configLoadedFromFirestore` evita el bug crítico de pérdida de sorteos:
// si Firestore tarda/falla al arrancar, `db.configuracion` queda con los
// valores por defecto. Antes, el primer saveToDB (token FCM, cobro, cierre,
// etc.) escribía esa configuración por defecto y borraba los sorteos que el
// administrador había creado. Ahora la configuración SOLO se escribe después
// de haber sido leída desde Firestore, y solo los campos modificados.
let configLoadedFromFirestore = false;
let configLoadedAt = 0;

type ConfigField = Exclude<keyof ServerConfiguracion, "contador_global_tickets">;

interface SaveOptions {
  users?: boolean | any[];
  cierres?: boolean | any[];
  fcm?: boolean;
  configFields?: ConfigField[];
  resumenes?: boolean | any[];
  cobrosAdmin?: boolean | any[];
  pagosComision?: boolean | any[];
}

/**
 * `true` = reescribir todo el arreglo (solo migraciones/backfill).
 * Array = escribir únicamente esos documentos (evita revertir cambios de
 * otra instancia en documentos que este proceso no tocó).
 */
function docsToSave(value: boolean | any[] | undefined, all: any[]): any[] {
  if (value === true) return all;
  if (Array.isArray(value)) return value;
  return [];
}

function logConfig(level: "LOAD" | "SAVE" | "SEED" | "ABORT" | "ERROR", message: string) {
  process.stdout.write(`[Config][${level}] instance=${INSTANCE_ID} ${message}\n`);
}

async function loadConfigFromFirestore(seedIfMissing = false): Promise<boolean> {
  if (!initFirebaseAdmin()) return false;
  try {
    const firestoreDb = getFirestoreInstance();
    const configRef = firestoreDb.collection("configuracion").doc("general");
    const configSnap = await configRef.get();

    if (configSnap.exists) {
      db.configuracion = { ...db.configuracion, ...(configSnap.data() || {}) } as ServerConfiguracion;
      configLoadedFromFirestore = true;
      configLoadedAt = Date.now();
      const sorteos = db.configuracion.sorteos || [];
      logConfig("LOAD", `sorteos=${sorteos.length} ids=${sorteos.map((s: any) => s?.id).filter(Boolean).join(",")}`);
      return true;
    }

    if (seedIfMissing) {
      const { contador_global_tickets, ...seed } = db.configuracion;
      await configRef.set(seed, { merge: true });
      configLoadedFromFirestore = true;
      configLoadedAt = Date.now();
      logConfig("SEED", `documento general inexistente: sembrados ${(seed.sorteos || []).length} sorteos por defecto.`);
      return true;
    }

    logConfig("LOAD", "documento general NO existe; no se escribe nada.");
    return false;
  } catch (err: any) {
    logConfig("ERROR", `leyendo configuración: ${err?.message || err}`);
    return false;
  }
}

/**
 * Mantiene la instancia alineada con Firestore cuando hay varias instancias.
 * Sin esto, una instancia con caché vieja rechazaría ventas de un sorteo
 * recién creado (o aceptaría uno eliminado). TTL corto y lectura de 1 doc.
 */
async function ensureConfigFresh(maxAgeMs = 15000): Promise<boolean> {
  if (configLoadedFromFirestore && Date.now() - configLoadedAt < maxAgeMs) return true;
  return loadConfigFromFirestore(false);
}

/**
 * Antes de mutar un arreglo de configuración (sorteos, límites, resultados,
 * cobros, ingresos) se relee Firestore. Si no se puede leer, se rechaza la
 * escritura para no reemplazar el arreglo real con el estado local por defecto.
 */
async function ensureConfigForMutation(res: express.Response): Promise<boolean> {
  const ok = await loadConfigFromFirestore(false);
  if (!ok) {
    logConfig("ABORT", "mutación rechazada: no se pudo leer configuración desde Firestore.");
    res.status(503).json({
      error: "No se pudo leer la configuración actual desde la base de datos. El cambio no se guardó para evitar sobrescribir datos."
    });
    return false;
  }
  return true;
}

async function saveToDB(options: SaveOptions = {}) {
  const isReady = initFirebaseAdmin();
  if (!isReady) {
    process.stdout.write(`[DB][SAVE][SKIP] instance=${INSTANCE_ID} Firebase Admin no disponible. options=${JSON.stringify(options)}\n`);
    return;
  }

  try {
    const firestoreDb = getFirestoreInstance();

    // ── Configuración: escritura quirúrgica de campos ─────────────────
    if (options.configFields && options.configFields.length > 0) {
      if (!configLoadedFromFirestore) {
        await loadConfigFromFirestore(false);
      }

      if (!configLoadedFromFirestore) {
        logConfig(
          "ABORT",
          `se evita sobrescribir configuración con valores locales/default. fields=${options.configFields.join(",")}`
        );
      } else {
        const patch: Record<string, any> = {};
        for (const field of options.configFields) {
          patch[field] = (db.configuracion as any)[field];
        }
        await firestoreDb.collection("configuracion").doc("general").set(patch, { merge: true });
        logConfig(
          "SAVE",
          `fields=${Object.keys(patch).join(",")} sorteos=${(db.configuracion.sorteos || []).length}`
        );
      }
    }

    if (options.fcm) {
      await firestoreDb.collection("configuracion").doc("fcm").set({ tokens: db.fcm_tokens || [] });
    }

    const usersToSave = docsToSave(options.users, db.usuarios);
    if (usersToSave.length > 0) {
      for (const u of usersToSave) {
        const { id, ...userData } = u;
        await firestoreDb.collection("usuarios").doc(id).set(userData, { merge: true });
      }
      process.stdout.write(`[DB][SAVE] instance=${INSTANCE_ID} usuarios=${usersToSave.length}\n`);
    }

    // NOTE: tickets (db.ventas) are NO longer bulk-written here.
    // Each endpoint (POST /api/ventas, POST /api/ventas/:id/pagar, etc.)
    // writes directly to Firestore "tickets" collection atomically.

    const cierresToSave = docsToSave(options.cierres, db.cierres_caja);
    if (cierresToSave.length > 0) {
      for (const c of cierresToSave) {
        const { id, ...closureData } = c;
        await firestoreDb.collection("cierres_caja").doc(id).set(closureData, { merge: true });
      }
      process.stdout.write(`[DB][SAVE] instance=${INSTANCE_ID} cierres=${cierresToSave.length}\n`);
    }

    const resumenesToSave = docsToSave(options.resumenes, db.resumenes_diarios);
    if (resumenesToSave.length > 0) {
      for (const r of resumenesToSave) {
        const { id, ...resumenData } = r;
        await firestoreDb.collection("resumenes_diarios").doc(id).set(resumenData, { merge: true });
      }
      process.stdout.write(`[DB][SAVE] instance=${INSTANCE_ID} resumenes=${resumenesToSave.length}\n`);
    }

    const cobrosToSave = docsToSave(options.cobrosAdmin, db.cobros_admin);
    if (cobrosToSave.length > 0) {
      for (const c of cobrosToSave) {
        const { id, ...cobroData } = c;
        await firestoreDb.collection("cobros_admin").doc(id).set(cobroData, { merge: true });
      }
      process.stdout.write(`[DB][SAVE] instance=${INSTANCE_ID} cobros_admin=${cobrosToSave.length}\n`);
    }

    const pagosToSave = docsToSave(options.pagosComision, db.pagos_comision);
    if (pagosToSave.length > 0) {
      for (const p of pagosToSave) {
        const { id, ...pagoData } = p;
        await firestoreDb.collection("pagos_comision").doc(id).set(pagoData, { merge: true });
      }
      process.stdout.write(`[DB][SAVE] instance=${INSTANCE_ID} pagos_comision=${pagosToSave.length}\n`);
    }
  } catch (err) {
    console.error("[Firestore Sync] Error al sincronizar base de datos con Firestore:", err);
  }
}

async function syncFromFirestore() {
  const isReady = initFirebaseAdmin();
  if (!isReady) {
    console.log("[Firestore Sync] Firebase Admin no está configurado. Usando base de datos local.");
    return;
  }

  try {
    console.log("[Firestore Sync] Cargando datos en tiempo real desde Firestore...");
    const firestoreDb = getFirestoreInstance();

    const fetchPromise = (async () => {
      const configDoc = await firestoreDb.collection("configuracion").doc("general").get();
      if (configDoc.exists) {
        db.configuracion = { ...db.configuracion, ...(configDoc.data() || {}) } as ServerConfiguracion;
        configLoadedFromFirestore = true;
        configLoadedAt = Date.now();
        const sorteosLeidos = db.configuracion.sorteos || [];
        logConfig("LOAD", `sorteos=${sorteosLeidos.length} ids=${sorteosLeidos.map((s: any) => s?.id).filter(Boolean).join(",")}`);
        console.log("[Firestore Sync] Configuración cargada desde Firestore.");
      } else {
        console.log("[Firestore Sync] Guardando configuración predeterminada en Firestore...");
        const { contador_global_tickets, ...seedConfig } = db.configuracion;
        await firestoreDb.collection("configuracion").doc("general").set(seedConfig);
        configLoadedFromFirestore = true;
        configLoadedAt = Date.now();
        logConfig("SEED", `documento general inexistente: sembrados ${(seedConfig.sorteos || []).length} sorteos por defecto.`);
      }

      const resultadosSnapshot = await firestoreDb.collection("resultados").get();
      if (!resultadosSnapshot.empty) {
        const resList: any[] = [];
        resultadosSnapshot.forEach((doc: any) => {
          resList.push({ id: doc.id, ...doc.data() });
        });
        db.configuracion.resultados = resList;
        console.log(`[Firestore Sync] ${resList.length} resultados oficiales cargados desde Firestore.`);
      }

      // Migración automática: sorteos de El Salvador etiquetados aún como "Diaria" → juego "SALVADOR"
      const isSorteoSV = (s: any) =>
        String(s.nombre || "").includes("(SV)") ||
        String(s.id || "").startsWith("sv_") ||
        String(s.id || "").startsWith("sv-");
      const sorteosSV = (db.configuracion.sorteos || []).filter(s => isSorteoSV(s) && s.juego !== "SALVADOR");
      if (sorteosSV.length > 0) {
        db.configuracion.sorteos = (db.configuracion.sorteos || []).map(s =>
          isSorteoSV(s)
            ? { ...s, juego: "SALVADOR", nombre: s.nombre.replace(/^Diaria\b/i, "SALVADOR") }
            : s
        );
        // Escritura quirúrgica: solo sorteos. Nunca el documento completo, para
        // no pisar cambios concurrentes de otra instancia en otros campos.
        await firestoreDb.collection("configuracion").doc("general").set(
          { sorteos: db.configuracion.sorteos },
          { merge: true }
        );
        logConfig("SAVE", `fields=sorteos motivo=migracion_sv sorteos=${(db.configuracion.sorteos || []).length}`);
        console.log(`[Firestore Sync] ${sorteosSV.length} sorteos de El Salvador migrados a juego "SALVADOR".`);
      }

      const usersSnapshot = await firestoreDb.collection("usuarios").get();
      if (!usersSnapshot.empty) {
        const usersList: any[] = [];
        usersSnapshot.forEach((doc: any) => {
          usersList.push({ id: doc.id, ...doc.data() });
        });
        db.usuarios = usersList;
        console.log(`[Firestore Sync] ${usersList.length} usuarios cargados desde Firestore.`);
      } else {
        console.log("[Firestore Sync] Guardando usuario administrador por defecto en Firestore...");
        for (const u of db.usuarios) {
          const { id, ...userData } = u;
          await firestoreDb.collection("usuarios").doc(id).set(userData);
        }
      }

      const salesSnapshot = await firestoreDb.collection("tickets").get();
      const salesList: any[] = [];
      salesSnapshot.forEach((doc: any) => {
        salesList.push({ id: doc.id, ...doc.data() });
      });
      db.ventas = salesList;
      console.log(`[Firestore Sync] ${salesList.length} ventas cargadas desde Firestore (tickets).`);

      const closuresSnapshot = await firestoreDb.collection("cierres_caja").get();
      const closuresList: any[] = [];
      closuresSnapshot.forEach((doc: any) => {
        closuresList.push({ id: doc.id, ...doc.data() });
      });
      db.cierres_caja = closuresList;
      console.log(`[Firestore Sync] ${closuresList.length} cierres de caja cargados desde Firestore.`);

      const fcmDoc = await firestoreDb.collection("configuracion").doc("fcm").get();
      if (fcmDoc.exists) {
        db.fcm_tokens = fcmDoc.data().tokens || [];
      } else {
        await firestoreDb.collection("configuracion").doc("fcm").set({ tokens: db.fcm_tokens || [] });
      }
    })();

    // Timeout de 6 segundos para abortar si la petición se cuelga
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error("FIRESTORE_TIMEOUT")), 6000);
    });

    await Promise.race([fetchPromise, timeoutPromise]);

    console.log("[Firestore Sync] Sincronización inicial completada con éxito.");
  } catch (err: any) {
    if (err.message === "FIRESTORE_TIMEOUT") {
      console.warn("⚠️ Firestore tardó demasiado en responder. Usando caché local temporal...");
    } else {
      console.error("[Firestore Sync] Error al obtener datos iniciales de Firestore:", err);
    }
  }
}

// Live real-time notification subscribers (SSE)
let sseClients: any[] = [];

// ─── FIREBASE ADMIN INITIALIZATION ──────────────────────────────────
// FIREBASE_CONFIG_JSON (Secret Manager) → applicationDefault() fallback
function initFirebaseAdminAtStartup(): boolean {
  if (!firebaseAdmin) {
    console.error("[Firebase Admin] Módulo no disponible. Firestore/FCM deshabilitados.");
    return false;
  }

  if (firebaseAdmin.apps?.length > 0) {
    console.log("[Firebase Admin] Ya inicializado previamente.");
    return true;
  }

  // 1. FIREBASE_CONFIG_JSON desde Secret Manager
  const configJson = process.env.FIREBASE_CONFIG_JSON;
  if (configJson) {
    try {
      const serviceAccount = JSON.parse(configJson);
      firebaseAdmin.initializeApp({
        credential: firebaseAdmin.cert(serviceAccount),
        projectId: FIREBASE_PROJECT_ID
      });
      console.log(`[Firebase Admin] OK (FIREBASE_CONFIG_JSON) → Proyecto: ${FIREBASE_PROJECT_ID} | Database: ${FIRESTORE_DATABASE_ID}`);
      return true;
    } catch (error: any) {
      console.error(`[Firebase Admin] Error con FIREBASE_CONFIG_JSON: ${error.message}`);
    }
  }

  // 2. Application Default Credentials (Cloud Run / App Hosting automático)
  try {
    firebaseAdmin.initializeApp({
      credential: firebaseAdmin.credential?.applicationDefault?.() || undefined,
      projectId: FIREBASE_PROJECT_ID
    });
    console.log(`[Firebase Admin] OK (ADC) → Proyecto: ${FIREBASE_PROJECT_ID} | Database: ${FIRESTORE_DATABASE_ID}`);
    return true;
  } catch (error: any) {
    console.error(`[Firebase Admin] Error con Application Default Credentials: ${error.message}`);
  }

  console.error("[Firebase Admin] ERROR CRÍTICO: No se encontraron credenciales válidas.");
  return false;
}

let firebaseReady = initFirebaseAdminAtStartup();

// Safe wrapper — returns true only if initialized
function initFirebaseAdmin(): boolean {
  if (firebaseReady) return true;
  if (firebaseAdmin?.apps?.length > 0) {
    firebaseReady = true;
    return true;
  }
  return false;
}

// Emite un Custom Token de Firebase Auth para que el cliente satisfaga
// `allow read: if request.auth != null` en firestore.rules durante onSnapshot.
async function createFirebaseCustomToken(user: { id: string; rol?: string }): Promise<string | null> {
  if (!initFirebaseAdmin()) return null;
  const uid = String(user?.id || "").trim();
  if (!uid) return null;
  const claims = user?.rol ? { rol: String(user.rol) } : undefined;
  try {
    const adminAuth = typeof firebaseAdmin?.auth === "function" ? firebaseAdmin.auth() : getAuth();
    return await adminAuth.createCustomToken(uid, claims);
  } catch (err: any) {
    console.error(`[Auth] No se pudo emitir firebaseToken para uid="${uid}":`, err?.message || err);
    return null;
  }
}

// Broadcast to active SSE clients
function broadcastToSSE(notification: any) {
  const dataString = `data: ${JSON.stringify(notification)}\n\n`;
  sseClients.forEach((res) => {
    try {
      res.write(dataString);
    } catch (err) {
      console.error("Error al transmitir por SSE:", err);
    }
  });
}

// Send real FCM message to registered tokens if FCM is initialized
async function sendFCMPushNotification(title: string, body: string, data: any) {
  const isReady = initFirebaseAdmin();
  if (!isReady) {
    console.log("[FCM Push Bypass] Firebase Admin no está configurado. Alerta transmitida vía SSE.");
    return;
  }

  const tokens = db.fcm_tokens || [];
  if (tokens.length === 0) {
    console.log("[FCM Push] No hay tokens de dispositivos registrados.");
    return;
  }

  // Use sendEachForMulticast to target all registered tokens
  const message = {
    notification: { title, body },
    data: {
      ...data,
      click_action: "FLUTTER_NOTIFICATION_CLICK"
    },
    tokens: tokens
  };

  try {
    const response = await getMessaging().sendEachForMulticast(message);
    console.log(`[FCM Push] Enviadas ${response.successCount} notificaciones push. Fallidas: ${response.failureCount}`);
  } catch (error) {
    console.error("[FCM Push] Error al enviar notificaciones push:", error);
  }
}

// Generate human-friendly 6-character unique ticket signatures (e.g., A9X-2M)
function generateDigitalSignature(ticketId: string, timestamp: string, juego: string, numero: string, monto: number, moneda: string) {
  const payload = `${ticketId}-${timestamp}-${juego}-${numero}-${monto}-${moneda}`;
  let hash = 0;
  for (let i = 0; i < payload.length; i++) {
    hash = (hash << 5) - hash + payload.charCodeAt(i);
    hash |= 0;
  }
  const code = Math.abs(hash).toString(36).toUpperCase().substring(0, 5).padEnd(5, "X");
  return `${code.substring(0, 3)}-${code.substring(3, 5)}`;
}

// REST API Endpoints

// NOTIFICATIONS: SSE stream for real-time dashboard events
app.get("/api/notifications/subscribe", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });

  // Prevent connection timeout by sending a ping
  res.write("data: {\"type\":\"ping\"}\n\n");

  sseClients.push(res);

  const keepAliveInterval = setInterval(() => {
    try {
      res.write("data: {\"type\":\"ping\"}\n\n");
    } catch (e) {
      // client dropped
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(keepAliveInterval);
    sseClients = sseClients.filter((c) => c !== res);
  });
});

// NOTIFICATIONS: Register FCM registration token (Web Push / Mobile device)
app.post("/api/notifications/register-token", async (req, res) => {
  const { token } = req.body;
  if (!token) {
    return res.status(400).json({ error: "Token es requerido." });
  }

  // Avoid duplicates
  if (!db.fcm_tokens.includes(token)) {
    db.fcm_tokens.push(token);

    // arrayUnion evita borrar tokens registrados por otra instancia aunque
    // esta instancia tenga una copia incompleta en memoria.
    if (initFirebaseAdmin()) {
      try {
        await getFirestoreInstance().collection("configuracion").doc("fcm").set(
          { tokens: FieldValue.arrayUnion(token) },
          { merge: true }
        );
      } catch (err) {
        console.error("[FCM Token] Error guardando token en Firestore:", err);
      }
    }
    console.log(`[FCM Token] Nuevo token registrado: ${token.substring(0, 10)}...`);
  }

  res.status(200).json({ success: true, message: "Token registrado con éxito." });
});

// Server Reloj
app.get("/api/reloj", (req, res) => {
  res.json({
    timestamp_servidor: getNicaraguaISOString(),
    local_time_readable: getNicaraguaNow().toLocaleTimeString("es-ES")
  });
});

// ─── LOGIN ENDPOINT (Firestore-direct con logs garantizados) ──────────
app.post("/api/login", async (req, res) => {
  const ts = getNicaraguaISOString();
  const { email, username, usuario, password } = req.body || {};
  const loginIdentifier = String(email ?? username ?? usuario ?? "").trim();

  // Logs con process.stdout.write para garantizar que aparecen en Cloud Logging
  const log = (msg: string) => {
    const line = `[Login][${ts}] ${msg}\n`;
    process.stdout.write(line);
    console.log(line.trimEnd());
  };

  log(`════════════════════════════════════════`);
  log(`Buscando en colección: 'usuarios', identificador: "${loginIdentifier}"`);

  if (!loginIdentifier || !password) {
    log(`RECHAZADO 400: campos vacíos (identificador=${!!loginIdentifier}, password=${!!password})`);
    return res.status(400).json({ error: "Usuario/email y contraseña son requeridos." });
  }

  const emailLower = loginIdentifier.toLowerCase();

  // ─── PASO 1: Intentar Firebase Admin ──────────────────────────────
  const adminReady = initFirebaseAdmin();
  log(`Firebase Admin inicializado: ${adminReady}`);

  if (!adminReady) {
    log(`ERROR FATAL: Firebase Admin NO inicializado. SIN ACCESO A FIRESTORE.`);
    log(`Causa probable: variable de entorno FIREBASE_CONFIG_JSON no configurada.`);
    log(`════════════════════════════════════════`);
    return res.status(503).json({ error: "Servidor sin conexión a base de datos. Contacte al administrador." });
  }

  // ─── PASO 2: Buscar en Firestore por campo 'email' ───────────────
  const firestoreDb = getFirestoreInstance();
  let userDoc: any = null;
  let user: any = null;
  let sourceField = "";

  try {
    log(`Consultando Firestore: collection('usuarios').where('email','==','${emailLower}')`);
    const byEmail = await firestoreDb.collection('usuarios').where('email', '==', emailLower).get();
    log(`¿Documento encontrado?: ${!byEmail.empty} (${byEmail.size} resultado(s))`);

    if (!byEmail.empty) {
      userDoc = byEmail.docs[0];
      sourceField = "email";
    }
  } catch (err: any) {
    log(`ERROR en query Firestore (email): ${err.message}`);
  }

  // ─── PASO 3: Si no encontró por email, buscar por campo 'usuario' ─
  if (!userDoc) {
    try {
      log(`Consultando Firestore: collection('usuarios').where('usuario','==','${emailLower}')`);
      const byUsuario = await firestoreDb.collection('usuarios').where('usuario', '==', emailLower).get();
      log(`¿Documento encontrado?: ${!byUsuario.empty} (${byUsuario.size} resultado(s))`);

      if (!byUsuario.empty) {
        userDoc = byUsuario.docs[0];
        sourceField = "usuario";
      }
    } catch (err: any) {
      log(`ERROR en query Firestore (usuario): ${err.message}`);
    }
  }

  // ─── PASO 4: Listar todos los documentos para diagnóstico ─────────
  if (!userDoc) {
    log(`USUARIO NO ENCONTRADO por ningún campo. Listando TODOS los documentos de 'usuarios':`);
    try {
      const allDocs = await firestoreDb.collection('usuarios').get();
      log(`Total documentos en colección 'usuarios': ${allDocs.size}`);
      allDocs.forEach((d: any) => {
        const data = d.data();
        log(`  → doc ${d.id}: email="${data.email || "N/A"}", usuario="${data.usuario || "N/A"}", activo=${data.activo}, password=${data.password ? "SÍ" : "NO"}`);
      });
    } catch (err: any) {
      log(`ERROR listando documentos: ${err.message}`);
    }
    log(`════════════════════════════════════════`);
    return res.status(401).json({ error: "Credenciales incorrectas o usuario no encontrado." });
  }

  // ─── PASO 5: Usuario encontrado — preparar datos ─────────────────
  user = { id: userDoc.id, ...userDoc.data() };
  log(`Usuario encontrado. Validando password...`);
  log(`Estructura de usuario recibida: ${JSON.stringify({ ...user, password: "***" })}`);

  if (!user.activo) {
    log(`USUARIO DESACTIVADO (activo=false) → 403`);
    log(`════════════════════════════════════════`);
    return res.status(403).json({ error: "Acceso denegado. Su cuenta se encuentra suspendida." });
  }

  // ─── PASO 6: Comparación de contraseña ────────────────────────────
  if (!user.password) {
    log(`Campo password: ${user.password === undefined ? "UNDEFINED" : "NULL/vacío"}`);
    log(`Error: El usuario NO tiene campo 'password' en Firestore.`);
    log(`════════════════════════════════════════`);
    return res.status(401).json({ error: "Credenciales incorrectas." });
  }

  const isBcrypt = user.password.startsWith("$2");
  log(`Hash stored: "${user.password.substring(0, 24)}..." (len=${user.password.length}, tipo=${isBcrypt ? "bcrypt" : "texto_plano"})`);

  let isMatch = false;
  let wasPlaintext = false;

  if (isBcrypt) {
    isMatch = bcrypt.compareSync(password, user.password);
    log(`bcrypt.compareSync("${password}", "${user.password.substring(0, 20)}...") → ${isMatch}`);
  } else {
    isMatch = user.password === password;
    wasPlaintext = isMatch;
    log(`Comparación directa === → ${isMatch}`);
  }

  if (!isMatch) {
    log(`Error: La comparación de password devolvió false.`);
    log(`════════════════════════════════════════`);
    return res.status(401).json({ error: "Credenciales incorrectas." });
  }

  // ─── PASO 7: Migración texto plano → bcrypt ──────────────────────
  if (wasPlaintext) {
    try {
      log(`Migrando contraseña texto plano → bcrypt...`);
      const hashed = bcrypt.hashSync(password, 10);
      await firestoreDb.collection("usuarios").doc(user.id).update({ password: hashed });
      user.password = hashed;
      log(`Migración completada.`);
    } catch (err: any) {
      log(`Error en migración: ${err.message}`);
    }
  }

  // ─── PASO 8: Login exitoso ───────────────────────────────────────
  const { password: _, ...safeUser } = user;
  
  // Sync memory cache to prevent stale checkAuth de-synchronization
  const userCacheIndex = db.usuarios.findIndex((u: any) => u.id === user.id);
  if (userCacheIndex > -1) {
    db.usuarios[userCacheIndex] = { ...db.usuarios[userCacheIndex], ...user };
  } else {
    db.usuarios.push(user);
  }

  const sessionToken = createSession(safeUser);
  const firebaseToken = await createFirebaseCustomToken(safeUser);
  if (!firebaseToken) {
    log(`ERROR 503: No se pudo emitir firebaseToken para uid=${user.id}. Verifique FIREBASE_CONFIG_JSON.`);
    log(`════════════════════════════════════════`);
    return res.status(503).json({
      error: "No se pudo emitir el token de lectura de Firebase. Verifique las credenciales del servidor."
    });
  }
  log(`LOGIN EXITOSO → id=${user.id}, usuario=${user.usuario || "N/A"}, email=${user.email}, rol=${user.rol}`);
  log(`════════════════════════════════════════`);

  res.json({
    success: true,
    user: safeUser,
    localToken: sessionToken,
    firebaseToken,
    message: "Autenticación exitosa"
  });
});

// ─── AUTH ENDPOINTS (Custom auth with bcrypt + Firestore) ────────────

// Validar sesión actual — usado por el frontend para rehidratación y renovación de Firebase Auth
app.get("/api/auth/me", checkAuth(), async (req, res) => {
  try {
    const sessionUser = (req as any).user;
    // Re-validar que el usuario sigue existiendo y activo en la DB
    const freshUser = db.usuarios.find((u: any) => u.id === sessionUser.id) || sessionUser;
    if (!freshUser) {
      const token = req.headers.authorization?.split(" ")[1];
      if (token) destroySession(token);
      return res.status(401).json({ error: "Usuario no encontrado. Sesión cerrada." });
    }
    if (!freshUser.activo) {
      const token = req.headers.authorization?.split(" ")[1];
      if (token) destroySession(token);
      return res.status(403).json({ error: "Cuenta desactivada. Sesión cerrada." });
    }
    const { password: _, ...safeUser } = freshUser;
    const firebaseToken = await createFirebaseCustomToken(safeUser);
    if (!firebaseToken) {
      return res.status(503).json({
        error: "No se pudo emitir el token de lectura de Firebase. Intente nuevamente."
      });
    }
    res.json({ success: true, user: safeUser, firebaseToken });
  } catch (err) {
    console.error("[Auth Me] Error:", err);
    res.status(500).json({ error: "Error al validar sesión." });
  }
});

// Registro protegido — solo administradores pueden crear usuarios
app.post("/api/auth/register", requireAdmin, async (req, res) => {
  try {
    const { nombre, usuario, email, password, rol, region, id_supervisor } = req.body;

    if (!nombre || !usuario || !email || !password) {
      return res.status(400).json({ error: "Nombre, usuario, email y contraseña son requeridos." });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres." });
    }

    const usernameLower = usuario.trim().toLowerCase();
    if (db.usuarios.some((u: any) => u.usuario.toLowerCase() === usernameLower)) {
      return res.status(400).json({ error: `El nickname "${usuario}" ya está en uso.` });
    }

    if (db.usuarios.some((u: any) => u.email && u.email.toLowerCase() === email.trim().toLowerCase())) {
      return res.status(400).json({ error: `El email "${email}" ya está registrado.` });
    }

    const prefix = "U-";
    let nextNum = 1;
    while (db.usuarios.some((u: any) => u.id === `${prefix}${String(nextNum).padStart(3, "0")}`)) {
      nextNum++;
    }
    const id = `${prefix}${String(nextNum).padStart(3, "0")}`;

    const resolvedRol = rol === "admin" || rol === "administrador" ? "administrador" : (rol === "supervisor" ? "supervisor" : "vendedor");

    const newUser: ServerUsuario = {
      id,
      nombre: nombre.trim(),
      usuario: usernameLower,
      rol: resolvedRol,
      email: email.trim(),
      password: bcrypt.hashSync(password, 10),
      estado: "activo" as const,
      conexion: "offline" as const,
      activo: true,
      region: region || "Nicaragua" as const,
      id_supervisor: id_supervisor || "",
      vendedoresAsignados: [],
      requiereCambioPassword: true
    };

    db.usuarios.push(newUser);

    // Sync to Firestore
    if (initFirebaseAdmin()) {
      const { password: _, ...firestoreUser } = newUser;
      getFirestoreInstance().collection("usuarios").doc(id).set(firestoreUser).catch((err: any) => {
        console.error(`[Firestore Sync] Error al crear usuario ${id} en Firestore:`, err);
      });
    }

    saveToDB({ users: [newUser] });
    const { password: _, ...safeUser } = newUser;
    res.status(201).json({ success: true, user: safeUser });
  } catch (err) {
    console.error("[Auth Register] Error creando usuario:", err);
    res.status(500).json({ error: "Error interno al crear usuario." });
  }
});

app.post("/api/auth/change-password", checkAuth(), async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = (req as any).user?.uid || (req as any).user?.id;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "Contraseña actual y nueva contraseña son requeridas." });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: "La nueva contraseña debe tener al menos 6 caracteres." });
    }

    const user = db.usuarios.find((u: any) => u.id === userId);
    if (!user) {
      return res.status(404).json({ error: "Usuario no encontrado." });
    }

    let isMatch = false;
    if (user.password) {
      if (user.password.startsWith("$2")) {
        isMatch = bcrypt.compareSync(currentPassword, user.password);
      } else {
        isMatch = user.password === currentPassword;
      }
    }

    if (!isMatch) {
      return res.status(401).json({ error: "La contraseña actual es incorrecta." });
    }

    // Invalida TODAS las sesiones del usuario. Con tokens stateless no se
    // pueden enumerar para revocar una por una, así que se incrementa
    // `sesion_ver`: todo token emitido con el valor anterior deja de validar.
    // Se reemite un token nuevo para que la sesión actual pueda continuar.
    user.sesion_ver = (Number(user.sesion_ver) || 0) + 1;
    user.password = bcrypt.hashSync(newPassword, 10);
    user.requiereCambioPassword = false;
    await saveToDB({ users: [user] });

    const refreshedToken = createSession(user);
    const firebaseToken = await createFirebaseCustomToken(user);
    res.json({
      success: true,
      message: "Contraseña actualizada correctamente.",
      localToken: refreshedToken,
      ...(firebaseToken ? { firebaseToken } : {})
    });
  } catch (err) {
    console.error("[Auth ChangePassword] Error:", err);
    res.status(500).json({ error: "Error interno al cambiar contraseña." });
  }
});

app.post("/api/auth/logout", checkAuth(), (req, res) => {
  try {
    const token = req.headers.authorization?.split(" ")[1];
    if (token) {
      destroySession(token);
    }
    res.json({ success: true, message: "Sesión cerrada correctamente." });
  } catch (err) {
    console.error("[Auth Logout] Error:", err);
    res.status(500).json({ error: "Error al cerrar sesión." });
  }
});

// ─────────────────────────────────────────────────────────────────────

// Setup Administrator Account Route (Temporary / Recovery utility)
app.post("/api/setup-admin", async (req, res) => {
  const hasAdmin = db.usuarios.some((u: any) => u.rol === "administrador");
  if (hasAdmin) {
    return res.status(403).json({ success: false, message: "Ya existe un administrador en el sistema." });
  }

  const adminEmail = req.body.email || "admin@sistema.com";
  const adminPassword = req.body.password || "Admin123456!";

  let userInDb = db.usuarios.find((u: any) => u.email.toLowerCase() === adminEmail.toLowerCase());

  if (!userInDb) {
    userInDb = {
      id: "admin_1",
      nombre: "Administrador Global",
      usuario: "admin",
      rol: "administrador",
      estado: "activo",
      conexion: "online",
      activo: true,
      region: "Nicaragua",
      email: adminEmail,
      id_supervisor: "",
      vendedoresAsignados: [],
      password: bcrypt.hashSync(adminPassword, 10),
      requiereCambioPassword: true
    };
    db.usuarios.push(userInDb);
    saveToDB({ users: [userInDb] });
  }

  const { password: _, ...safeUser } = userInDb;
  res.json({
    success: true,
    dbUser: safeUser,
    message: "Administrador inicializado correctamente. Ya puede iniciar sesión."
  });
});

// Users
app.get("/api/usuarios", (req, res) => {
  const safeUsers = db.usuarios.map((u: any) => {
    const { password, ...safeUser } = u;
    return safeUser;
  });
  res.json(safeUsers);
});

app.post("/api/usuarios", requireAdmin, async (req, res) => {
  const { nombre, usuario, rol, email, password, estado, region, id_supervisor, vendedoresAsignados } = req.body;
  if (!nombre || !rol || !email || !usuario || !password) {
    return res.status(400).json({ error: "Nombre, Usuario (nickname), Contraseña, Rol y Correo son campos obligatorios." });
  }

  if (String(password).trim().length < 6) {
    return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres." });
  }

  // Ensure unique username (usuario)
  const usernameLower = usuario.trim().toLowerCase();
  if (db.usuarios.some((u: any) => u.usuario.toLowerCase() === usernameLower)) {
    return res.status(400).json({ error: `El nickname de acceso "${usuario}" ya está en uso.` });
  }

  // Auto-generate U-001 format ID
  const prefix = "U-";
  let nextNum = 1;
  while (db.usuarios.some((u: any) => u.id === `${prefix}${String(nextNum).padStart(3, "0")}`)) {
    nextNum++;
  }
  const id = `${prefix}${String(nextNum).padStart(3, "0")}`;

  const resolvedRol = rol === "admin" || rol === "administrador" ? "administrador" : (rol === "supervisor" ? "supervisor" : "vendedor");
  const isActivo = estado !== "inactivo";

  const newUser: ServerUsuario = {
    id,
    nombre: nombre.trim(),
    usuario: usernameLower,
    rol: resolvedRol,
    email: email.trim(),
    password: bcrypt.hashSync(String(password).trim(), 10),
    estado: isActivo ? "activo" : "inactivo",
    conexion: "offline",
    activo: isActivo,
    region: region || "Nicaragua",
    id_supervisor: id_supervisor || "",
    vendedoresAsignados: (resolvedRol === "supervisor" && Array.isArray(vendedoresAsignados)) ? vendedoresAsignados : [],
    requiereCambioPassword: true
  };

  db.usuarios.push(newUser);

  const modifiedUsers: ServerUsuario[] = [newUser];
  // If this is a supervisor and has assigned vendors, update those vendors' supervisor ID
  if (newUser.rol === "supervisor" && newUser.vendedoresAsignados.length > 0) {
    db.usuarios.forEach((u: any) => {
      if (u.rol === "vendedor" && newUser.vendedoresAsignados.includes(u.id)) {
        u.id_supervisor = id;
        modifiedUsers.push(u);
      }
    });
  }

  await saveToDB({ users: modifiedUsers });
  const { password: _, ...safeNewUser } = newUser;
  res.status(201).json(safeNewUser);
});

app.put("/api/usuarios/:id/password", requireAdmin, async (req, res) => {
  const user = db.usuarios.find((u: any) => u.id === req.params.id);
  if (!user) {
    return res.status(404).json({ error: "Usuario no encontrado" });
  }
  const nextPwd = String(req.body?.newPassword ?? req.body?.password ?? "").trim();
  if (nextPwd.length < 6) {
    return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres." });
  }
  user.password = bcrypt.hashSync(nextPwd, 10);
  user.sesion_ver = (Number(user.sesion_ver) || 0) + 1;
  user.requiereCambioPassword = false;
  await saveToDB({ users: [user] });
  return res.json({ success: true, message: "Contraseña actualizada correctamente." });
});

app.put("/api/usuarios/:id", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const user = db.usuarios.find((u: any) => u.id === id);

  if (!user) {
    return res.status(404).json({ error: "Usuario no encontrado" });
  }

  const { nombre, usuario, rol, email, password, estado, region, id_supervisor, vendedoresAsignados, activo } = req.body;

  if (typeof password === "string" && password.trim().length > 0) {
    if (password.trim().length < 6) {
      return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres." });
    }
    user.password = bcrypt.hashSync(password.trim(), 10);
    user.sesion_ver = (Number(user.sesion_ver) || 0) + 1;
    user.requiereCambioPassword = false;
  }

  if (usuario !== undefined) {
    const usernameLower = usuario.trim().toLowerCase();
    if (usernameLower !== user.usuario.toLowerCase() && db.usuarios.some((u: any) => u.id !== id && u.usuario.toLowerCase() === usernameLower)) {
      return res.status(400).json({ error: `El nickname de acceso "${usuario}" ya está en uso.` });
    }
    user.usuario = usernameLower;
  }

  if (nombre !== undefined) user.nombre = nombre.trim();
  if (email !== undefined) user.email = email.trim();
  if (rol !== undefined) {
    user.rol = rol === "admin" || rol === "administrador" ? "administrador" : (rol === "supervisor" ? "supervisor" : "vendedor");
  }

  if (estado !== undefined) {
    user.estado = estado === "activo" ? "activo" : "inactivo";
    user.activo = (estado === "activo");
  } else if (activo !== undefined) {
    user.activo = activo;
    user.estado = activo ? "activo" : "inactivo";
  }

  if (region !== undefined) user.region = region;

  if (id_supervisor !== undefined && user.rol === "vendedor") {
    user.id_supervisor = id_supervisor;
  }

  if (vendedoresAsignados !== undefined && user.rol === "supervisor") {
    user.vendedoresAsignados = vendedoresAsignados;
    // Sync id_supervisor for vendors
    db.usuarios.forEach((u: any) => {
      if (u.rol === "vendedor") {
        if (vendedoresAsignados.includes(u.id)) {
          u.id_supervisor = id;
        } else if (u.id_supervisor === id) {
          u.id_supervisor = "";
        }
      }
    });
  }

  // Also sync bidirectional updates (if vendedor's supervisor changed, update that supervisor's list)
  db.usuarios.forEach((u: any) => {
    if (u.rol === "supervisor") {
      u.vendedoresAsignados = db.usuarios
        .filter((v: any) => v.rol === "vendedor" && v.id_supervisor === u.id)
        .map((v: any) => v.id);
    }
  });

  await saveToDB({ users: true });
  const { password: _, ...safeUser } = user;
  res.json(safeUser);
});

app.delete("/api/usuarios/:id", requireAdmin, (req, res) => {
  const { id } = req.params;
  const index = db.usuarios.findIndex((u: any) => u.id === id);

  if (index === -1) {
    return res.status(404).json({ error: "Usuario no encontrado" });
  }

  const deletedUser = db.usuarios[index];
  db.usuarios.splice(index, 1);

  // Clean supervisor references
  if (deletedUser.rol === "supervisor") {
    db.usuarios.forEach((u: any) => {
      if (u.rol === "vendedor" && u.id_supervisor === id) {
        u.id_supervisor = "";
      }
    });
  } else if (deletedUser.rol === "vendedor") {
    db.usuarios.forEach((u: any) => {
      if (u.rol === "supervisor" && u.vendedoresAsignados) {
        u.vendedoresAsignados = u.vendedoresAsignados.filter((vId: string) => vId !== id);
      }
    });
  }

  saveToDB({ users: true });
  if (initFirebaseAdmin()) {
    getFirestoreInstance().collection("usuarios").doc(id).delete().catch((err: any) => {
      console.error(`[Firestore Sync] Error al eliminar usuario ${id} de Firestore:`, err);
    });
  }
  res.json({ success: true, message: `Usuario "${deletedUser.nombre}" eliminado.` });
});

// Number Limits Management
app.get("/api/limites-numeros", (req, res) => {
  res.json(db.configuracion.limites_numeros || []);
});

app.post("/api/limites-numeros", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const {
    juego,
    numero,
    max_monto,
    id_vendedor,
    vendedorId,
    pais,
    sorteo,
    hora,
    montoMaximo,
    hora_limite,
    numero_jugado,
    techo_dinero,
    id_sorteo
  } = req.body;

  const resolvedJuego = String(juego || sorteo || "TODOS").trim() || "TODOS";
  const rawNumero = String(numero !== undefined ? numero : (numero_jugado !== undefined ? numero_jugado : "TODOS")).trim() || "TODOS";
  const resolvedNumero = rawNumero.toUpperCase() === "TODOS"
    ? "TODOS"
    : normalizeNumeroForGame(rawNumero, resolvedJuego);
  const resolvedMonto = resolveLimitAmount({ max_monto, montoMaximo, techo_dinero });
  if (!Number.isFinite(resolvedMonto) || resolvedMonto <= 0) {
    return res.status(400).json({ error: "max_monto debe ser un número finito mayor a cero." });
  }
  const resolvedVendedor = id_vendedor || vendedorId || "";
  const resolvedSorteoId = String(id_sorteo || "").trim();
  const resolvedHora = String(hora || hora_limite || "TODOS").trim() || "TODOS";

  const newLimit = {
    id: "lim_" + Math.random().toString(36).substring(2, 9),
    juego: resolvedJuego,
    numero: resolvedNumero,
    max_monto: resolvedMonto,
    id_vendedor: resolvedVendedor,

    // extra granular keys
    vendedorId: resolvedVendedor,
    pais: pais || "",
    sorteo: String(sorteo || "TODOS").trim() || "TODOS",
    ...(resolvedSorteoId ? { id_sorteo: resolvedSorteoId } : {}),
    hora: resolvedHora,
    montoMaximo: resolvedMonto,
    techo_dinero: resolvedMonto,
    numero_jugado: resolvedNumero,
    hora_limite: resolvedHora
  };

  db.configuracion.limites_numeros = db.configuracion.limites_numeros || [];
  db.configuracion.limites_numeros.push(newLimit);
  await saveToDB({ configFields: ["limites_numeros"] });
  res.status(201).json(newLimit);
});

app.put("/api/limites-numeros/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;
  const {
    juego,
    numero,
    max_monto,
    id_vendedor,
    vendedorId,
    pais,
    sorteo,
    hora,
    montoMaximo,
    hora_limite,
    numero_jugado,
    techo_dinero,
    id_sorteo
  } = req.body;

  db.configuracion.limites_numeros = db.configuracion.limites_numeros || [];
  const index = db.configuracion.limites_numeros.findIndex((l: any) => l.id === id);

  if (index === -1) {
    return res.status(404).json({ error: "Límite no encontrado." });
  }

  const resolvedJuego = String(juego || sorteo || "TODOS").trim() || "TODOS";
  const rawNumero = String(numero !== undefined ? numero : (numero_jugado !== undefined ? numero_jugado : "TODOS")).trim() || "TODOS";
  const resolvedNumero = rawNumero.toUpperCase() === "TODOS"
    ? "TODOS"
    : normalizeNumeroForGame(rawNumero, resolvedJuego);
  const resolvedMonto = resolveLimitAmount({ max_monto, montoMaximo, techo_dinero });
  if (!Number.isFinite(resolvedMonto) || resolvedMonto <= 0) {
    return res.status(400).json({ error: "max_monto debe ser un número finito mayor a cero." });
  }
  const resolvedVendedor = id_vendedor || vendedorId || "";
  const resolvedSorteoId = String(id_sorteo || "").trim();
  const resolvedHora = String(hora || hora_limite || "TODOS").trim() || "TODOS";

  const updatedLimit: any = {
    ...db.configuracion.limites_numeros[index],
    juego: resolvedJuego,
    numero: resolvedNumero,
    max_monto: resolvedMonto,
    id_vendedor: resolvedVendedor,
    vendedorId: resolvedVendedor,
    pais: pais || "",
    sorteo: String(sorteo || "TODOS").trim() || "TODOS",
    hora: resolvedHora,
    montoMaximo: resolvedMonto,
    techo_dinero: resolvedMonto,
    numero_jugado: resolvedNumero,
    hora_limite: resolvedHora
  };
  if (resolvedSorteoId) updatedLimit.id_sorteo = resolvedSorteoId;
  else delete updatedLimit.id_sorteo;

  db.configuracion.limites_numeros[index] = updatedLimit;
  await saveToDB({ configFields: ["limites_numeros"] });
  res.json(updatedLimit);
});


app.delete("/api/limites-numeros", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const id = req.query.id;
  if (!id) {
    return res.status(400).json({ error: "Límite ID es requerido." });
  }
  db.configuracion.limites_numeros = (db.configuracion.limites_numeros || []).filter((l: any) => l.id !== id);
  await saveToDB({ configFields: ["limites_numeros"] });
  res.json({ success: true, message: "Límite eliminado." });
});

app.delete("/api/limites-numeros/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const id = req.params.id || req.query.id;
  db.configuracion.limites_numeros = (db.configuracion.limites_numeros || []).filter((l: any) => l.id !== id);
  await saveToDB({ configFields: ["limites_numeros"] });
  res.json({ success: true, message: "Límite eliminado." });
});

// ─── ESCRUTINIO DE TICKETS ──────────────────────────────────────────────────────
// Escrutates all Firestore tickets for a given sorteo+fecha against a winning number.
// Marks each ticket with es_premiado (bool) and monto_premio (number in C$).
// Supports batched writes (>500 tickets) and re-scrutinio (clears stale state).
async function escrutarTickets(id_sorteo: string, sorteoName: string, fecha: string, numero_ganador: string) {
  const sorteoObj = db.configuracion.sorteos.find((s: any) => s.id === id_sorteo);
  if (!sorteoObj) {
    console.log("[Escrutinio] Sorteo no encontrado:", id_sorteo);
    return { scrutinized: 0, winners: 0 };
  }

  const juego = sorteoObj.juego;
  const multiplicador = calculatePrizeMultiplier(juego, sorteoName);

  if (!initFirebaseAdmin()) {
    console.log("[Escrutinio] Firebase Admin no disponible.");
    return { scrutinized: 0, winners: 0 };
  }

  try {
    const firestoreDb = getFirestoreInstance();

    // Query all tickets for this date (avoid composite index; filter sorteo in-memory)
    const ticketsSnap = await firestoreDb.collection("tickets")
      .where("fecha_venta", "==", fecha)
      .get();

    let scrutinized = 0;
    let winners = 0;
    const batchOps: { ref: any; data: any }[] = [];

    for (const ticketDoc of ticketsSnap.docs) {
      const ticket = ticketDoc.data();
      if (ticket.estado === "anulado") continue;
      if (ticket.id_sorteo !== id_sorteo) continue;

      scrutinized++;
      let ticketPrize = 0;

      // Multi-jugada support
      if (ticket.jugadas && ticket.jugadas.length > 0) {
        for (const jugada of ticket.jugadas) {
          if (numbersMatchForGame(jugada.numero, numero_ganador, juego)) {
            const montoInCs = ticket.moneda === "USD"
              ? jugada.monto * (db.configuracion.tasa_cambio || 36.5)
              : jugada.monto;
            ticketPrize += montoInCs * multiplicador;
          }
        }
      } else if (ticket.numero_jugado) {
        if (numbersMatchForGame(ticket.numero_jugado, numero_ganador, juego)) {
          const montoInCs = ticket.moneda === "USD"
            ? (ticket.monto_pago || 0) * (db.configuracion.tasa_cambio || 36.5)
            : (ticket.monto_pago || 0);
          ticketPrize = montoInCs * multiplicador;
        }
      }

      batchOps.push({
        ref: ticketDoc.ref,
        data: {
          es_premiado: ticketPrize > 0,
          monto_premio: ticketPrize,
          escrutinio_timestamp: getNicaraguaISOString()
        }
      });
      if (ticketPrize > 0) winners++;
    }

    // Commit in chunks of 500 (Firestore batch limit)
    for (let i = 0; i < batchOps.length; i += 500) {
      const chunk = batchOps.slice(i, i + 500);
      const batch = firestoreDb.batch();
      for (const op of chunk) {
        batch.update(op.ref, op.data);
      }
      await batch.commit();
    }

    // Also update local ventas array for consistency
    for (const venta of db.ventas) {
      if (venta.anulado) continue;
      if (venta.sorteo !== sorteoName) continue;
      const ventaDate = venta.timestamp_servidor.split("T")[0];
      if (ventaDate !== fecha) continue;

      let prize = 0;
      if (venta.jugadas && venta.jugadas.length > 0) {
        for (const j of venta.jugadas) {
          if (numbersMatchForGame(j.numero, numero_ganador, juego)) {
            const montoInCs = venta.moneda === "USD"
              ? j.monto * (db.configuracion.tasa_cambio || 36.5)
              : j.monto;
            prize += montoInCs * multiplicador;
          }
        }
      } else if (venta.numero_jugado) {
        if (numbersMatchForGame(venta.numero_jugado, numero_ganador, juego)) {
          const montoInCs = venta.moneda === "USD"
            ? venta.monto_pago * (db.configuracion.tasa_cambio || 36.5)
            : venta.monto_pago;
          prize = montoInCs * multiplicador;
        }
      }

      venta.es_premiado = prize > 0;
      venta.monto_premio = prize;
    }

    // Sin guardado masivo: el escrutinio ya actualizó cada ticket en Firestore
    // y no debe tocar configuración/usuarios/cierres.
    console.log(`[Escrutinio] Completado: ${scrutinized} tickets escrutados, ${winners} ganadores.`);
    return { scrutinized, winners };
  } catch (err) {
    console.error("[Escrutinio] Error durante escrutinio:", err);
    return { scrutinized: 0, winners: 0 };
  }
}

// Standalone escrutinio endpoint (re-escrutable)
app.post("/api/escrutar", requireAdmin, async (req, res) => {
  const { id_sorteo, fecha, numero_ganador } = req.body;
  if (!id_sorteo || !fecha || !numero_ganador) {
    return res.status(400).json({ error: "id_sorteo, fecha y numero_ganador son requeridos." });
  }

  const sorteoObj = db.configuracion.sorteos.find((s: any) => s.id === id_sorteo);
  const sorteoName = sorteoObj ? sorteoObj.nombre : "";

  try {
    const result = await escrutarTickets(id_sorteo, sorteoName, fecha, numero_ganador);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[Escrutinio] Error endpoint:", err);
    res.status(500).json({ error: "Error durante el escrutinio." });
  }
});

// ─── RESULTADOS (Winning Numbers) ──────────────────────────────────────────────
app.get("/api/resultados", (req, res) => {
  res.json(db.configuracion.resultados || []);
});

app.post("/api/resultados", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id_sorteo, fecha, numero_ganador, sorteo, pais } = req.body;
  if (!id_sorteo || !fecha || !numero_ganador) {
    return res.status(400).json({ error: "Sorteo, Fecha y Número ganador son requeridos." });
  }

  // Juega 4: validar y normalizar el número ganador a 4 dígitos (0000-9999).
  const sorteoCfgResultado = db.configuracion.sorteos.find((s: any) => s.id === id_sorteo);
  let resultadoGanador = numero_ganador;
  if (sorteoCfgResultado && isJuega4Game(sorteoCfgResultado.juego)) {
    if (!/^\d{1,4}$/.test(String(numero_ganador))) {
      return res.status(400).json({ error: `El juego ${sorteoCfgResultado.juego} requiere un número ganador de 4 dígitos (0000-9999).` });
    }
    resultadoGanador = normalizeNumeroForGame(numero_ganador, sorteoCfgResultado.juego);
  }

  db.configuracion.resultados = db.configuracion.resultados || [];
  const exists = db.configuracion.resultados.some((r: any) => r.id_sorteo === id_sorteo && r.fecha === fecha);
  if (exists) {
    return res.status(400).json({ error: "Ya existe un resultado registrado para este sorteo en la fecha seleccionada." });
  }

  const newResult = {
    id: "res_" + Math.random().toString(36).substring(2, 9),
    id_sorteo,
    sorteo: sorteo || "",
    pais: pais || "",
    fecha, // YYYY-MM-DD
    numero_ganador: resultadoGanador,
    timestamp: getNicaraguaISOString()
  };

  db.configuracion.resultados = db.configuracion.resultados || [];
  db.configuracion.resultados.push(newResult);
  saveToDB({ configFields: ["resultados"] });

  // Sync to Firestore 'resultados' collection
  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("resultados").doc(newResult.id).set(newResult);
  } catch (errSync) {
    console.error("[Firestore Sync] Error al crear resultado en Firestore:", errSync);
  }

  // Auto-trigger escrutinio after saving the result
  try {
    await escrutarTickets(id_sorteo, newResult.sorteo, fecha, resultadoGanador);
  } catch (err) {
    console.error("[Escrutinio] Error post-resultado:", err);
  }

  res.status(201).json(newResult);
});

app.put("/api/resultados/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;
  const { id_sorteo, fecha, numero_ganador, sorteo, pais } = req.body;
  if (!id_sorteo || !fecha || !numero_ganador) {
    return res.status(400).json({ error: "Sorteo, Fecha y Número ganador son requeridos." });
  }

  // Juega 4: validar y normalizar el número ganador a 4 dígitos (0000-9999).
  const sorteoCfgResultado = db.configuracion.sorteos.find((s: any) => s.id === id_sorteo);
  let resultadoGanador = numero_ganador;
  if (sorteoCfgResultado && isJuega4Game(sorteoCfgResultado.juego)) {
    if (!/^\d{1,4}$/.test(String(numero_ganador))) {
      return res.status(400).json({ error: `El juego ${sorteoCfgResultado.juego} requiere un número ganador de 4 dígitos (0000-9999).` });
    }
    resultadoGanador = normalizeNumeroForGame(numero_ganador, sorteoCfgResultado.juego);
  }

  db.configuracion.resultados = db.configuracion.resultados || [];
  const idx = db.configuracion.resultados.findIndex((r: any) => r.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: "Resultado no encontrado." });
  }

  const exists = db.configuracion.resultados.some((r: any) => r.id_sorteo === id_sorteo && r.fecha === fecha && r.id !== id);
  if (exists) {
    return res.status(400).json({ error: "Ya existe un resultado registrado para este sorteo en la fecha seleccionada." });
  }

  db.configuracion.resultados[idx].id_sorteo = id_sorteo;
  db.configuracion.resultados[idx].sorteo = sorteo || "";
  db.configuracion.resultados[idx].pais = pais || "";
  db.configuracion.resultados[idx].fecha = fecha;
  db.configuracion.resultados[idx].numero_ganador = resultadoGanador;

  saveToDB({ configFields: ["resultados"] });

  // Sync to Firestore 'resultados' collection
  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("resultados").doc(id).set(db.configuracion.resultados[idx]);
  } catch (errSync) {
    console.error("[Firestore Sync] Error al actualizar resultado en Firestore:", errSync);
  }

  res.json(db.configuracion.resultados[idx]);
});

app.delete("/api/resultados/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;
  db.configuracion.resultados = (db.configuracion.resultados || []).filter((r: any) => r.id !== id);
  saveToDB({ configFields: ["resultados"] });

  // Sync to Firestore 'resultados' collection
  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("resultados").doc(id).delete();
  } catch (errSync) {
    console.error("[Firestore Sync] Error al eliminar resultado de Firestore:", errSync);
  }

  res.json({ success: true, message: "Resultado de sorteo eliminado." });
});

// Cobros / Collections
app.get("/api/cobros", (req, res) => {
  res.json(db.configuracion.cobros || []);
});

app.post("/api/cobros", checkAuth(), async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id_vendedor, id_supervisor, monto_cs, monto_usd, comentario, fecha: fechaOverride } = req.body;
  if (!id_vendedor || !id_supervisor || monto_cs === undefined || monto_usd === undefined) {
    return res.status(400).json({ error: "Vendedor, Supervisor, monto en C$ y monto en USD son obligatorios." });
  }

  const supervisor = db.usuarios.find((u: any) => u.id === id_supervisor);
  if (!supervisor || (supervisor.rol !== "supervisor" && supervisor.rol !== "administrador")) {
    return res.status(403).json({ error: "El usuario que autoriza no es un supervisor o administrador autorizado." });
  }

  const user = db.usuarios.find((u: any) => u.id === id_vendedor);
  const newCobro = {
    id: "cob_" + Math.random().toString(36).substring(2, 9),
    id_vendedor,
    nombre_vendedor: user ? (user.nombre || '').toUpperCase().trim() : "VENDEDOR DESCONOCIDO",
    id_supervisor,
    monto_cs: Number(monto_cs) || 0,
    monto_usd: Number(monto_usd) || 0,
    fecha: (fechaOverride && /^\d{4}-\d{2}-\d{2}$/.test(fechaOverride)) ? fechaOverride : getLocalDateString(),
    timestamp: getNicaraguaISOString(),
    comentario: comentario || ""
  };

  db.configuracion.cobros = db.configuracion.cobros || [];
  db.configuracion.cobros.push(newCobro);

  const cierresAfectados: any[] = [];
  if (db.cierres_caja) {
    db.cierres_caja.forEach((cc: any) => {
      if (cc.id_vendedor === id_vendedor) {
        cc.cobrado = true;
        cierresAfectados.push(cc);
      }
    });
  }

  await saveToDB({ configFields: ["cobros"], cierres: cierresAfectados });

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "CREATE_COBRO",
      id_cobro_afectado: newCobro.id,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing CREATE_COBRO logs_auditoria:", err);
  }

  res.status(201).json(newCobro);
});

// Update cobro (admin only)
app.put("/api/cobros/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;
  const { monto_cs, monto_usd, comentario, id_vendedor, fecha: fechaOverride } = req.body;

  db.configuracion.cobros = db.configuracion.cobros || [];
  const index = db.configuracion.cobros.findIndex((c: any) => c.id === id);

  if (index === -1) {
    return res.status(404).json({ error: "Cobro no encontrado." });
  }

  const existing = db.configuracion.cobros[index];
  
  let nombre_vendedor = existing.nombre_vendedor;
  if (id_vendedor && id_vendedor !== existing.id_vendedor) {
    const user = db.usuarios.find((u: any) => u.id === id_vendedor);
    nombre_vendedor = user ? (user.nombre || '').toUpperCase().trim() : "VENDEDOR DESCONOCIDO";
  }

  const updatedCobro = {
    ...existing,
    id_vendedor: id_vendedor !== undefined ? id_vendedor : existing.id_vendedor,
    nombre_vendedor,
    monto_cs: monto_cs !== undefined ? Number(monto_cs) || 0 : existing.monto_cs,
    monto_usd: monto_usd !== undefined ? Number(monto_usd) || 0 : existing.monto_usd,
    comentario: comentario !== undefined ? comentario || "" : existing.comentario,
    fecha: (fechaOverride && /^\d{4}-\d{2}-\d{2}$/.test(fechaOverride)) ? fechaOverride : existing.fecha
  };

  db.configuracion.cobros[index] = updatedCobro;

  await saveToDB({ configFields: ["cobros"] });

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "EDIT_COBRO",
      id_cobro_afectado: id,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing EDIT_COBRO logs_auditoria:", err);
  }

  res.json({ success: true, cobro: updatedCobro });
});

// Delete cobro (admin only)
app.delete("/api/cobros/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;

  db.configuracion.cobros = db.configuracion.cobros || [];
  const index = db.configuracion.cobros.findIndex((c: any) => c.id === id);

  if (index === -1) {
    return res.status(404).json({ error: "Cobro no encontrado." });
  }

  db.configuracion.cobros.splice(index, 1);

  await saveToDB({ configFields: ["cobros"] });

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "DELETE_COBRO",
      id_cobro_afectado: id,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing DELETE_COBRO logs_auditoria:", err);
  }

  res.json({ success: true, message: "Cobro eliminado exitosamente." });
});

// ─── INGRESOS (Supervisor entrega dinero al vendedor) ──────────────────────
app.get("/api/ingresos", checkAuth(), (req, res) => {
  res.json((db.configuracion as any).ingresos || []);
});

app.post("/api/ingresos", checkAuth(), async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id_vendedor, id_supervisor, monto_cs, monto_usd, comentario, fecha: fechaOverride } = req.body;
  if (!id_vendedor || !id_supervisor) {
    return res.status(400).json({ error: "Vendedor y Supervisor son obligatorios." });
  }

  const supervisor = db.usuarios.find((u: any) => u.id === id_supervisor);
  if (!supervisor || (supervisor.rol !== "supervisor" && supervisor.rol !== "administrador")) {
    return res.status(403).json({ error: "El usuario que autoriza (id_supervisor) no es un supervisor o administrador autorizado." });
  }

  const user = db.usuarios.find((u: any) => u.id === id_vendedor);
  const newIngreso = {
    id: "ing_" + Math.random().toString(36).substring(2, 9),
    id_vendedor,
    nombre_vendedor: user ? (user.nombre || '').toUpperCase().trim() : "VENDEDOR DESCONOCIDO",
    id_supervisor,
    monto_cs: Number(monto_cs) || 0,
    monto_usd: Number(monto_usd) || 0,
    fecha: (fechaOverride && /^\d{4}-\d{2}-\d{2}$/.test(fechaOverride)) ? fechaOverride : getLocalDateString(),
    timestamp: getNicaraguaISOString(),
    comentario: comentario || ""
  };

  (db.configuracion as any).ingresos = (db.configuracion as any).ingresos || [];
  (db.configuracion as any).ingresos.push(newIngreso);

  await saveToDB({ configFields: ["ingresos"] });

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "CREATE",
      id_ingreso_afectado: newIngreso.id,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing CREATE logs_auditoria:", err);
  }

  res.status(201).json(newIngreso);
});

// Update income (admin only)
app.put("/api/ingresos/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;
  const { monto_cs, monto_usd, comentario, id_vendedor, fecha: fechaOverride } = req.body;

  (db.configuracion as any).ingresos = (db.configuracion as any).ingresos || [];
  const index = (db.configuracion as any).ingresos.findIndex((i: any) => i.id === id);

  if (index === -1) {
    return res.status(404).json({ error: "Ingreso no encontrado." });
  }

  const existing = (db.configuracion as any).ingresos[index];
  
  let nombre_vendedor = existing.nombre_vendedor;
  if (id_vendedor && id_vendedor !== existing.id_vendedor) {
    const user = db.usuarios.find((u: any) => u.id === id_vendedor);
    nombre_vendedor = user ? (user.nombre || '').toUpperCase().trim() : "VENDEDOR DESCONOCIDO";
  }

  const updatedIngreso = {
    ...existing,
    id_vendedor: id_vendedor !== undefined ? id_vendedor : existing.id_vendedor,
    nombre_vendedor,
    monto_cs: monto_cs !== undefined ? Number(monto_cs) || 0 : existing.monto_cs,
    monto_usd: monto_usd !== undefined ? Number(monto_usd) || 0 : existing.monto_usd,
    comentario: comentario !== undefined ? comentario || "" : existing.comentario,
    fecha: (fechaOverride && /^\d{4}-\d{2}-\d{2}$/.test(fechaOverride)) ? fechaOverride : existing.fecha
  };

  (db.configuracion as any).ingresos[index] = updatedIngreso;

  await saveToDB({ configFields: ["ingresos"] });

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "EDIT",
      id_ingreso_afectado: id,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing EDIT logs_auditoria:", err);
  }

  res.json({ success: true, ingreso: updatedIngreso });
});

// Delete income (admin only)
app.delete("/api/ingresos/:id", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { id } = req.params;

  (db.configuracion as any).ingresos = (db.configuracion as any).ingresos || [];
  const index = (db.configuracion as any).ingresos.findIndex((i: any) => i.id === id);

  if (index === -1) {
    return res.status(404).json({ error: "Ingreso no encontrado." });
  }

  (db.configuracion as any).ingresos.splice(index, 1);

  await saveToDB({ configFields: ["ingresos"] });

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "DELETE",
      id_ingreso_afectado: id,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing DELETE logs_auditoria:", err);
  }

  res.json({ success: true, message: "Ingreso eliminado correctamente." });
});

// Mark closure as collected manually
app.put("/api/cierres/:id/cobrar", requireAdmin, (req, res) => {
  const { id } = req.params;
  const cc = db.cierres_caja.find((c: any) => c.id === id);
  if (!cc) {
    return res.status(404).json({ error: "Cierre de caja no encontrado." });
  }
  cc.cobrado = true;
  saveToDB({ cierres: [cc] });
  res.json({ success: true, message: "Cierre de caja marcado como cobrado.", closure: cc });
});

// Configuration
app.get("/api/configuracion", async (_req, res) => {
  // Si el arranque no pudo cargar Firestore (timeout/cold start), reintenta
  // antes de responder. Así nunca se sirve la config por defecto como si
  // fuera la real ni se propaga a escrituras posteriores.
  await ensureConfigFresh(5000);
  res.json(db.configuracion);
});

app.put("/api/configuracion", requireAdmin, async (req, res) => {
  if (!(await ensureConfigForMutation(res))) return;

  const { tasa_cambio, formato_ticket, sorteos } = req.body;
  const changedFields: ConfigField[] = [];

  if (tasa_cambio !== undefined) {
    db.configuracion.tasa_cambio = Number(tasa_cambio);
    changedFields.push("tasa_cambio");
  }
  if (formato_ticket !== undefined) {
    db.configuracion.formato_ticket = {
      ...db.configuracion.formato_ticket,
      ...formato_ticket
    };
    changedFields.push("formato_ticket");
  }
  if (sorteos !== undefined) {
    if (!Array.isArray(sorteos)) {
      return res.status(400).json({ error: "El campo sorteos debe ser un arreglo." });
    }
    const before = (db.configuracion.sorteos || []).map((s: any) => s?.id).filter(Boolean);
    db.configuracion.sorteos = sorteos;
    changedFields.push("sorteos");
    process.stdout.write(
      `[Config][SORTEOS] instance=${INSTANCE_ID} user=${(req as any).user?.id} ANTES=${before.length} [${before.join(",")}] DESPUES=${sorteos.length} [${sorteos.map((s: any) => s?.id).filter(Boolean).join(",")}]\n`
    );
  }

  if (changedFields.length > 0) {
    await saveToDB({ configFields: changedFields });
  }

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: (req as any).user.id,
      accion: "UPDATE_CONFIGURACION",
      campos: changedFields,
      sorteos_count: (db.configuracion.sorteos || []).length,
      sorteos_ids: (db.configuracion.sorteos || []).map((s: any) => s?.id).filter(Boolean),
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing UPDATE_CONFIGURACION logs_auditoria:", err);
  }

  res.json(db.configuracion);
});

// Verification public route
app.get("/verificar", (req, res) => {
  const ticketId = req.query.ticket as string || "";
  const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Verificación de Boleto</title>
      <style>
        body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; padding: 20px; text-align: center; background-color: #f3f4f6; color: #1f2937; }
        .ticket { background: white; border: 1px solid #d1d5db; padding: 20px; border-radius: 12px; max-width: 400px; margin: 20px auto; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1); }
        .success { color: #059669; font-weight: bold; padding: 8px; background: #d1fae5; border-radius: 8px; margin-top: 15px;}
        .error { color: #dc2626; font-weight: bold; padding: 8px; background: #fee2e2; border-radius: 8px; margin-top: 15px;}
        .details { text-align: left; margin-top: 15px; border-top: 1px dashed #ccc; padding-top: 15px; }
        .details p { margin: 5px 0; font-size: 14px; }
      </style>
    </head>
    <body>
      <h2>Sistema de Verificación</h2>
      <div id="content">
        <p>Verificando boleto <strong>${ticketId}</strong>...</p>
      </div>
      <script>
        fetch('/api/ventas?ticket=${ticketId}')
          .then(res => res.json())
          .then(data => {
            if (data && data.length > 0) {
              const ticket = data[0];
              const estadoHtml = ticket.anulado 
                ? '<div class="error">❌ BOLETO ANULADO</div>'
                : '<div class="success">✅ BOLETO VÁLIDO</div>';
                
              document.getElementById('content').innerHTML = \`
                <div class="ticket">
                  <h3 style="margin-top:0;">\${ticket.juego}</h3>
                  <h1 style="font-size: 3rem; margin: 10px 0;">\${ticket.numero_jugado}</h1>
                  \${estadoHtml}
                  <div class="details">
                    <p><strong>Sorteo:</strong> \${ticket.sorteo}</p>
                    <p><strong>Inversión:</strong> \${ticket.moneda} \${ticket.monto_pago.toFixed(2)}</p>
                    <p><strong>Fecha:</strong> \${(() => { const d = new Date(ticket.timestamp_servidor); const day = String(d.getDate()).padStart(2, '0'); const month = String(d.getMonth()+1).padStart(2, '0'); const year = d.getFullYear(); let h = d.getHours(); const ampm = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; const min = String(d.getMinutes()).padStart(2, '0'); return day + '/' + month + '/' + year + ', ' + h + ':' + min + ' ' + ampm; })()}</p>
                    <p><strong>Vendedor:</strong> \${ticket.nombre_vendedor.substring(0,15)}</p>
                  </div>
                </div>
              \`;
            } else {
              document.getElementById('content').innerHTML = '<div class="ticket error">❌ BOLETO NO ENCONTRADO O INVÁLIDO</div>';
            }
          })
          .catch(err => {
            document.getElementById('content').innerHTML = '<div class="ticket error">⚠️ Error de conexión al verificar el boleto</div>';
          });
      </script>
    </body>
    </html>
  `;
  res.send(html);
});

// Ping
app.get("/api/ping", (req, res) => {
  res.json({ ok: true, time: getNicaraguaISOString() });
});

// Sales (Ventas)
app.get("/api/ventas", async (req, res) => {
  if (req.query.ticket) {
    const ticketId = (req.query.ticket as string).toUpperCase();
    let found = db.ventas.find((v: any) =>
      v.id === ticketId ||
      v.numero_ticket === ticketId ||
      v.id_ticket === ticketId ||
      (v.firma_digital && v.firma_digital.toUpperCase() === ticketId)
    );

    if (!found && initFirebaseAdmin()) {
      try {
        const firestoreDb = getFirestoreInstance();
        // 1. Direct doc lookup by auto-ID or correlativo ID
        const docRef = await firestoreDb.collection("tickets").doc(ticketId).get();
        if (docRef.exists) {
          found = { id: docRef.id, ...docRef.data() };
        } else {
          // 2. Query by numero_ticket field
          const qNum = await firestoreDb.collection("tickets").where("numero_ticket", "==", ticketId).limit(1).get();
          if (!qNum.empty) {
            const doc = qNum.docs[0];
            found = { id: doc.id, ...doc.data() };
          } else {
            // 3. Query by firma_digital field
            const qFirma = await firestoreDb.collection("tickets").where("firma_digital", "==", ticketId).limit(1).get();
            if (!qFirma.empty) {
              const doc = qFirma.docs[0];
              found = { id: doc.id, ...doc.data() };
            }
          }
        }
        if (found) {
          // Cache in memory array if missing
          if (!db.ventas.some((v: any) => v.id === found.id)) {
            db.ventas.push(found);
          }
        }
      } catch (fsErr) {
        console.error("[GET /api/ventas] Error buscando ticket en Firestore:", fsErr);
      }
    }

    return res.json(found ? [found] : []);
  }
  res.json(db.ventas);
});

const LIMITES_CONSUMO_COLLECTION = "limites_consumo";

/**
 * ID determinístico del agregado de consumo: sorteo + fecha de ciclo + número
 * (o TOTAL_CONSUMPTION_KEY para el total del sorteo). Se codifica cada parte
 * para evitar "/" u otros caracteres inválidos en IDs de documento.
 */
function buildLimitConsumptionDocId(sorteoId: string, fecha: string, numeroKey: string): string {
  // [APLICACION_TECHO_QUEMADO] Reinicio automático del acumulado al cambiar de sorteo (id_sorteo) o fecha de ciclo
  return encodeURIComponent(JSON.stringify([
    String(sorteoId ?? ""),
    String(fecha ?? ""),
    String(numeroKey ?? "")
  ]));
}

function ticketMatchesAggregateSorteo(ticket: any, sorteoId: string, juego: string, sorteoNombre: string): boolean {
  // [APLICACION_TECHO_QUEMADO] Aislar consumo únicamente a los boletos que pertenecen al mismo id_sorteo / sorteo activo
  const ticketSorteoId = String(ticket?.id_sorteo ?? "").trim();
  const ticketJuego = String(ticket?.id_juego ?? ticket?.juego ?? "").trim();
  if (ticketSorteoId && ticketSorteoId === sorteoId) return true;
  if (ticketSorteoId && ticketSorteoId === sorteoNombre && ticketJuego === juego) return true;
  return ticketJuego === juego && String(ticket?.sorteo ?? "").trim() === sorteoNombre;
}

function inferPaisFromSorteo(sorteo: any): string {
  const direct = String(sorteo?.pais ?? "").trim();
  if (direct) return direct;
  const nombre = String(sorteo?.nombre ?? "");
  if (/\(NI\)/i.test(nombre)) return "Nicaragua";
  if (/\(HN\)/i.test(nombre)) return "Honduras";
  if (/\(SV\)/i.test(nombre)) return "El Salvador";
  if (/\(LP\)/i.test(nombre)) return "La Primera";
  if (/\(CR\)/i.test(nombre)) return "Costa Rica";
  return "";
}

function normalizeAggregateConsumption(raw: any): { totalCs: number; porVendedor: Record<string, number> } {
  const totalNumber = Number(raw?.total_cs);
  const totalCs = Number.isFinite(totalNumber) ? totalNumber : 0;
  const porVendedor: Record<string, number> = {};
  const source = raw?.por_vendedor;
  if (source && typeof source === "object") {
    for (const [sellerId, amount] of Object.entries(source)) {
      const numeric = Number(amount);
      if (Number.isFinite(numeric)) porVendedor[String(sellerId)] = numeric;
    }
  }
  return { totalCs, porVendedor };
}

/**
 * Identidad de agregado que corresponde a un ticket: sorteo, fecha de ciclo,
 * juego y C$ por número (excluye tickets anulados/cancelados).
 */
function buildTicketAggregateIdentity(ticket: any): {
  fecha: string;
  sorteoId: string;
  juego: string;
  perNumber: SoldByNumber;
  numberKeys: string[];
} {
  const fecha = getTicketCycleDate(ticket);
  const juego = String(ticket?.id_juego || ticket?.juego || "").trim();
  let sorteoId = String(ticket?.id_sorteo || "").trim();
  if (!sorteoId) {
    const sorteoNombre = String(ticket?.sorteo || "").trim();
    const matchedSorteo = (db.configuracion.sorteos || []).find((s: any) =>
      String(s?.nombre || "").trim() === sorteoNombre &&
      (!juego || String(s?.juego || "").trim() === juego)
    );
    sorteoId = String(matchedSorteo?.id || sorteoNombre).trim();
  }
  const tasa = Number(ticket?.tasa_cambio_aplicada) || Number(db.configuracion.tasa_cambio) || 36.5;
  const perNumber: SoldByNumber = {};
  // [APLICACION_TECHO_QUEMADO] Excluir tickets anulados/cancelados al construir identidad de consumo de techos
  if (fecha && sorteoId && juego && !isTicketCancelled(ticket)) {
    addTicketToSoldByNumber(perNumber, ticket, juego, tasa);
  }
  const numberKeys = Object.keys(perNumber).filter((numero) => numero && numero !== TOTAL_CONSUMPTION_KEY);
  return { fecha, sorteoId, juego, perNumber, numberKeys };
}

function adjustAggregateConsumption(
  raw: any,
  perNumber: SoldByNumber,
  numberKeys: string[],
  sign: 1 | -1
): { totalCs: number; porVendedor: Record<string, number> } {
  const base = normalizeAggregateConsumption(raw);
  let totalCs = base.totalCs;
  const porVendedor: Record<string, number> = { ...base.porVendedor };

  for (const numero of numberKeys) {
    const playAgg = perNumber[numero];
    if (!playAgg) continue;
    totalCs += sign * (Number(playAgg.totalCs) || 0);
    for (const [sellerId, amount] of Object.entries(playAgg.porVendedor || {})) {
      porVendedor[sellerId] = (Number(porVendedor[sellerId]) || 0) + sign * (Number(amount) || 0);
    }
  }

  totalCs = Math.max(0, totalCs);
  if (Math.abs(totalCs) < 0.005) totalCs = 0;
  for (const sellerId of Object.keys(porVendedor)) {
    const adjusted = Math.max(0, porVendedor[sellerId]);
    if (Math.abs(adjusted) < 0.005) delete porVendedor[sellerId];
    else porVendedor[sellerId] = adjusted;
  }
  return { totalCs, porVendedor };
}

function buildAdjustedAggregateWrite(
  snap: any,
  perNumber: SoldByNumber,
  numberKeys: string[],
  metadata: { sorteoId: string; fecha: string; numero: string; juego: string },
  nowIso: string,
  sign: 1 | -1
): Record<string, any> | null {
  if (!snap?.exists) return null;
  const raw = snap.data() || {};
  const adjusted = adjustAggregateConsumption(raw, perNumber, numberKeys, sign);
  return {
    id_sorteo: raw.id_sorteo ?? metadata.sorteoId,
    fecha: raw.fecha ?? metadata.fecha,
    numero: raw.numero ?? metadata.numero,
    juego: raw.juego ?? metadata.juego,
    total_cs: adjusted.totalCs,
    por_vendedor: adjusted.porVendedor,
    actualizado_en: nowIso
  };
}

/**
 * Anula un ticket y libera su consumo de techos en la misma transacción.
 * Solo ajusta agregados existentes (nunca crea documentos parciales).
 */
async function findTicketRefByAnyId(firestoreDb: any, id: string): Promise<{ ref: any; id: string } | null> {
  const directRef = firestoreDb.collection("tickets").doc(id);
  const directSnap = await directRef.get();
  if (directSnap.exists) return { ref: directRef, id: directSnap.id };
  for (const field of ["id_ticket", "numero_ticket", "firma_digital"]) {
    const candidates = field === "firma_digital" ? [id, id.toUpperCase()] : [id];
    for (const candidate of Array.from(new Set(candidates))) {
      const snap = await firestoreDb.collection("tickets").where(field, "==", candidate).limit(1).get();
      if (!snap.empty) {
        const docSnap = snap.docs[0];
        return { ref: docSnap.ref, id: docSnap.id };
      }
    }
  }
  return null;
}

async function cancelTicketAtomic(firestoreDb: any, docId: string, nowIso: string): Promise<void> {
  const ticketRef = firestoreDb.collection("tickets").doc(docId);
  await firestoreDb.runTransaction(async (transaction: any) => {
    const ticketSnap = await transaction.get(ticketRef);
    if (!ticketSnap.exists) {
      const err: any = new Error("Ticket no encontrado.");
      err.statusCode = 404;
      throw err;
    }
    const latest = ticketSnap.data();
    if (isTicketCancelled(latest)) {
      const err: any = new Error("Este ticket ya se encuentra anulado.");
      err.statusCode = 400;
      throw err;
    }

    // [APLICACION_TECHO_QUEMADO] Al anular un boleto en transacción, liberar inmediatamente su consumo del agregado por número/vendedor/sorteo
    const identity = buildTicketAggregateIdentity(latest);
    if (identity.numberKeys.length > 0 && identity.fecha) {
      const aggregateCollection = firestoreDb.collection(LIMITES_CONSUMO_COLLECTION);
      const totalRef = aggregateCollection.doc(
        buildLimitConsumptionDocId(identity.sorteoId, identity.fecha, TOTAL_CONSUMPTION_KEY)
      );
      const numberRefs = identity.numberKeys.map((numero) =>
        aggregateCollection.doc(buildLimitConsumptionDocId(identity.sorteoId, identity.fecha, numero))
      );
      const [totalSnap, ...numberSnaps] = await transaction.getAll(totalRef, ...numberRefs);

      const totalWrite = buildAdjustedAggregateWrite(
        totalSnap,
        identity.perNumber,
        identity.numberKeys,
        { sorteoId: identity.sorteoId, fecha: identity.fecha, numero: TOTAL_CONSUMPTION_KEY, juego: identity.juego },
        nowIso,
        -1
      );
      if (totalWrite) transaction.set(totalRef, totalWrite);

      numberRefs.forEach((ref: any, index: number) => {
        const numero = identity.numberKeys[index];
        const write = buildAdjustedAggregateWrite(
          numberSnaps[index],
          identity.perNumber,
          [numero],
          { sorteoId: identity.sorteoId, fecha: identity.fecha, numero, juego: identity.juego },
          nowIso,
          -1
        );
        if (write) transaction.set(ref, write);
      });
    }

    transaction.update(ticketRef, {
      anulado: true,
      estado: "anulado",
      timestamp_anulacion: nowIso
    });
  });
}

/**
 * Edita fechas de un ticket (admin). Si cambia la fecha de ciclo, mueve su
 * consumo de techos: resta en agregados existentes de la fecha vieja y suma
 * en los existentes de la nueva. Los ausentes se sembrarán luego desde tickets.
 */
async function editTicketDatesAtomic(
  firestoreDb: any,
  docId: string,
  updates: Record<string, string>,
  nowIso: string
): Promise<Record<string, any>> {
  const ticketRef = firestoreDb.collection("tickets").doc(docId);
  return firestoreDb.runTransaction(async (transaction: any) => {
    const ticketSnap = await transaction.get(ticketRef);
    if (!ticketSnap.exists) {
      const err: any = new Error("Ticket no encontrado.");
      err.statusCode = 404;
      throw err;
    }
    const latest = ticketSnap.data();
    const nextTicket = { ...latest, ...updates };
    const oldDate = getTicketCycleDate(latest);
    const newDate = getTicketCycleDate(nextTicket);
    // [APLICACION_TECHO_QUEMADO] Al editar la fecha de ciclo de un boleto activo, trasladar su consumo al nuevo ciclo/sorteo
    const identity = buildTicketAggregateIdentity(latest);

    if (
      !isTicketCancelled(latest) &&
      identity.numberKeys.length > 0 &&
      oldDate &&
      newDate &&
      oldDate !== newDate
    ) {
      const aggregateCollection = firestoreDb.collection(LIMITES_CONSUMO_COLLECTION);
      const oldTotalRef = aggregateCollection.doc(
        buildLimitConsumptionDocId(identity.sorteoId, oldDate, TOTAL_CONSUMPTION_KEY)
      );
      const oldNumberRefs = identity.numberKeys.map((numero) =>
        aggregateCollection.doc(buildLimitConsumptionDocId(identity.sorteoId, oldDate, numero))
      );
      const newTotalRef = aggregateCollection.doc(
        buildLimitConsumptionDocId(identity.sorteoId, newDate, TOTAL_CONSUMPTION_KEY)
      );
      const newNumberRefs = identity.numberKeys.map((numero) =>
        aggregateCollection.doc(buildLimitConsumptionDocId(identity.sorteoId, newDate, numero))
      );

      const oldSnaps = await transaction.getAll(oldTotalRef, ...oldNumberRefs);
      const newSnaps = await transaction.getAll(newTotalRef, ...newNumberRefs);
      const oldTotalSnap = oldSnaps[0];
      const oldNumberSnaps = oldSnaps.slice(1);
      const newTotalSnap = newSnaps[0];
      const newNumberSnaps = newSnaps.slice(1);

      const oldTotalWrite = buildAdjustedAggregateWrite(
        oldTotalSnap,
        identity.perNumber,
        identity.numberKeys,
        { sorteoId: identity.sorteoId, fecha: oldDate, numero: TOTAL_CONSUMPTION_KEY, juego: identity.juego },
        nowIso,
        -1
      );
      if (oldTotalWrite) transaction.set(oldTotalRef, oldTotalWrite);

      oldNumberRefs.forEach((ref: any, index: number) => {
        const numero = identity.numberKeys[index];
        const write = buildAdjustedAggregateWrite(
          oldNumberSnaps[index],
          identity.perNumber,
          [numero],
          { sorteoId: identity.sorteoId, fecha: oldDate, numero, juego: identity.juego },
          nowIso,
          -1
        );
        if (write) transaction.set(ref, write);
      });

      const newTotalWrite = buildAdjustedAggregateWrite(
        newTotalSnap,
        identity.perNumber,
        identity.numberKeys,
        { sorteoId: identity.sorteoId, fecha: newDate, numero: TOTAL_CONSUMPTION_KEY, juego: identity.juego },
        nowIso,
        1
      );
      if (newTotalWrite) transaction.set(newTotalRef, newTotalWrite);

      newNumberRefs.forEach((ref: any, index: number) => {
        const numero = identity.numberKeys[index];
        const write = buildAdjustedAggregateWrite(
          newNumberSnaps[index],
          identity.perNumber,
          [numero],
          { sorteoId: identity.sorteoId, fecha: newDate, numero, juego: identity.juego },
          nowIso,
          1
        );
        if (write) transaction.set(ref, write);
      });
    }

    transaction.update(ticketRef, updates);
    return { ...latest, ...updates };
  });
}

app.post("/api/ventas", checkAuth(), async (req, res) => {
  const { juego, sorteo, id_sorteo, numero_jugado, monto_pago, moneda, id_vendedor, nombre_cliente,
          premio_posible_cs, jugadas, fecha_venta } = req.body;

  // Identidad: un vendedor solo puede vender con su propio id_vendedor.
  // Administradores y supervisores pueden registrar ventas a nombre de otro.
  const sessionUser = (req as any).user;
  const sessionRole = String(sessionUser?.rol || "").toLowerCase();
  const canSellForOthers = ["administrador", "admin", "supervisor"].includes(sessionRole);
  if (!canSellForOthers && String(id_vendedor || "") !== String(sessionUser?.id || "")) {
    return res.status(403).json({
      error: "No está autorizado para registrar ventas a nombre de otro vendedor."
    });
  }

  // Alinear sorteos/tasa/techos con Firestore (otra instancia pudo cambiarlos).
  // Si la configuración no se puede leer, NO se vende: evita aceptar tickets
  // con sorteos/tasas por defecto que luego sobrescriban la configuración real.
  const configOk = await ensureConfigFresh(15000);
  if (!configOk || !Array.isArray(db.configuracion.sorteos) || db.configuracion.sorteos.length === 0) {
    return res.status(503).json({
      error: "No se pudo verificar la configuración de sorteos. Intente nuevamente en unos segundos.",
      retryable: true
    });
  }

  if (!juego || !sorteo || !numero_jugado || !monto_pago || !moneda || !id_vendedor) {
    console.log("Validación de venta fallida, detalles:", { juego, sorteo, numero_jugado, monto_pago, moneda, id_vendedor, nombre_cliente });
    return res.status(400).json({ error: "Faltan datos obligatorios para registrar la venta." });
  }

  // 0. LÍMITE GENERAL: techo por número individual (jugada) en C$ para TODOS los vendedores.
  const MAX_MONTO_POR_NUMERO_CS = 500;
  const tasaCambio = db.configuracion.tasa_cambio || 36.5;
  const rawJugadasBody = Array.isArray(jugadas) && jugadas.length > 0 ? jugadas : [{ numero: numero_jugado, monto: Number(monto_pago) }];

  // Validación y normalización de entrada para Juega 4 (0000-9999).
  // No altera la validación de los juegos existentes.
  if (isJuega4Game(juego)) {
    for (const j of rawJugadasBody) {
      const rawNumero = String(j.numero ?? "");
      if (!/^\d{4}$/.test(rawNumero)) {
        return res.status(400).json({
          error: `VENTA RECHAZADA: El juego ${juego} requiere exactamente 4 dígitos (0000-9999). Valor recibido: "${rawNumero}".`
        });
      }
    }
  }

  const jugadasBody = rawJugadasBody.map((j: any) => ({
    ...j,
    // [APLICACION_TECHO_QUEMADO] Normalización temprana de ceros a la izquierda para Juega 4 (0000-9999)
    numero: isJuega4Game(juego) ? normalizeNumeroForGame(j.numero, juego) : j.numero
  }));
  const normalizedNumeroJugado = isJuega4Game(juego)
    ? normalizeNumeroForGame(numero_jugado, juego)
    : numero_jugado;

  for (const j of jugadasBody) {
    const montoJugadaCs = moneda === "C$"
      ? Number(j.monto) || 0
      : (Number(j.monto) || 0) * tasaCambio;
    if (!Number.isFinite(montoJugadaCs) || montoJugadaCs <= 0) {
      return res.status(400).json({
        error: `VENTA RECHAZADA: Monto de jugada inválido para el número "${j.numero}".`
      });
    }
    if (montoJugadaCs > MAX_MONTO_POR_NUMERO_CS) {
      return res.status(400).json({
        error: `VENTA RECHAZADA (LÍMITE GENERAL): No se puede apostar mǭs de C$ ${MAX_MONTO_POR_NUMERO_CS} por nǧmero. El nǧmero "${j.numero}" excede el techo (${moneda} ${Number(j.monto)}).`
      });
    }
  }

  // 1. Verify seller is active & online
  const user = db.usuarios.find((u: any) => u.id === id_vendedor);
  if (!user) {
    return res.status(403).json({ error: "Vendedor no registrado." });
  }
  if (!user.activo) {
    return res.status(403).json({ error: "Su cuenta de vendedor está inactiva. Comuníquese con el administrador." });
  }

  // 2. Bloqueo por Tiempo de Sorteo (Server-Side Validation — PER-SORTEO by ID)
  // Primary match: by unique sorteo ID. Fallback: by nombre+juego for backward compat.
  const selectedSorteo = id_sorteo
    ? db.configuracion.sorteos.find((s: any) => s.id === id_sorteo)
    : db.configuracion.sorteos.find((s: any) => s.nombre === sorteo && s.juego === juego);
  const now = getNicaraguaNow();
  // fecha_venta_servidor: SIEMPRE la fecha real del servidor (hoy).
  // No confiamos en fecha_venta del cliente — en juego Fechas puede ser la fecha del sorteo apostado.
  const fecha_venta_servidor = getLocalDateString(now);

  if (!selectedSorteo) {
    return res.status(400).json({
      error: `VENTA RECHAZADA: No se encontró el sorteo "${sorteo}" (id: ${id_sorteo || "N/A"}) en la configuración del servidor.`
    });
  }
  if (String(selectedSorteo.juego || "").trim() !== String(juego || "").trim()) {
    return res.status(400).json({
      error: `VENTA RECHAZADA: El sorteo seleccionado no corresponde al juego "${juego}".`
    });
  }
  if (String(selectedSorteo.nombre || "").trim() !== String(sorteo || "").trim()) {
    return res.status(400).json({
      error: `VENTA RECHAZADA: El sorteo seleccionado no coincide con "${sorteo}".`
    });
  }

  {
    const [cierreHour, cierreMin] = selectedSorteo.hora_cierre.split(":").map(Number);

    // Nicaragua-local clock compared ONLY against this specific sorteo's hora_cierre
    const currentHour = now.getHours();
    const currentMin = now.getMinutes();

    // Check if we are past the draw closure time for THIS sorteo
    const isPastCierre = (currentHour > cierreHour) || (currentHour === cierreHour && currentMin >= cierreMin);

    // If it's after closure, it is BLOCKED (anti-fraude)
    if (isPastCierre) {
      return res.status(400).json({
        error: `VENTA RECHAZADA (ANTI-FRAUDE): El sorteo ${selectedSorteo.nombre} cerró a las ${selectedSorteo.hora_cierre} (Hora Servidor: ${now.toLocaleTimeString("es-ES")}).`
      });
    }

    // Check day-of-week restriction
    if (selectedSorteo.dias_habilitados && selectedSorteo.dias_habilitados.length > 0) {
      const currentDay = now.getDay(); // 0=Sun..6=Sat
      if (!selectedSorteo.dias_habilitados.includes(currentDay)) {
        const diasNames = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
        const diasStr = selectedSorteo.dias_habilitados.map((d: number) => diasNames[d]).join(", ");
        return res.status(400).json({
          error: `VENTA RECHAZADA: El sorteo ${selectedSorteo.nombre} solo está habilitado los días ${diasStr}.`
        });
      }
    }
  }

  // 2.5 AGREGADO DE TECHOS: claves del sorteo/fecha y montos solicitados en C$
  // [APLICACION_TECHO_QUEMADO] Reinicio por sorteo y ciclo diario: clave compuesta por (aggregateSorteoId, aggregateDate)
  const aggregateSorteoId = String(selectedSorteo?.id || id_sorteo || sorteo);
  const aggregateSorteoName = String(selectedSorteo?.nombre || sorteo);
  const aggregateJuego = String(selectedSorteo?.juego || juego);
  const aggregateDate = fecha_venta_servidor;
  const requestedByNumberCs = new Map<string, number>();
  for (const j of jugadasBody) {
    // [APLICACION_TECHO_QUEMADO] Normalización de ceros a la izquierda por juego (2/3/4 dígitos y DD-Mes en Fechas)
    const numeroKey = normalizeNumeroForGame(j.numero, juego);
    if (!numeroKey || numeroKey === TOTAL_CONSUMPTION_KEY) {
      return res.status(400).json({
        error: `VENTA RECHAZADA: Nǧmero de jugada invǭlido "${j.numero}".`
      });
    }
    const amountCs = convertToCs(j.monto, moneda, tasaCambio);
    requestedByNumberCs.set(numeroKey, (requestedByNumberCs.get(numeroKey) || 0) + amountCs);
  }
  const requestedTotalCs = Array.from(requestedByNumberCs.values()).reduce((sum, amount) => sum + amount, 0);
  let tasaAplicada = tasaCambio;

  // 3. ATOMIC COUNTER + LIMIT AGGREGATE: una sola transacción crea el ticket,
  // incrementa el contador y actualiza techos por número/total del sorteo-día.
  const serverTimeStr = getNicaraguaISOString();
  let numero_ticket = "";
  let ticketDocId = "";
  let firestoreCreated = false;
  let newSaleData: any = null;

  try {
    const firestoreDb = getFirestoreInstance();
    const configRef = firestoreDb.collection("configuracion").doc("general");

    await firestoreDb.runTransaction(async (transaction) => {
      const aggregateCollection = firestoreDb.collection(LIMITES_CONSUMO_COLLECTION);
      const totalRef = aggregateCollection.doc(
        buildLimitConsumptionDocId(aggregateSorteoId, aggregateDate, TOTAL_CONSUMPTION_KEY)
      );
      const numberKeys = Array.from(requestedByNumberCs.keys());
      const numberRefs = numberKeys.map((numero) =>
        aggregateCollection.doc(buildLimitConsumptionDocId(aggregateSorteoId, aggregateDate, numero))
      );

      // TODAS las lecturas antes de cualquier escritura (requisito Firestore).
      const [configSnap, totalSnap, ...numberSnaps] = await transaction.getAll(
        configRef,
        totalRef,
        ...numberRefs
      );

      if (!configSnap.exists) {
        throw new Error("configuracion/general no existe en Firestore");
      }

      const configData = configSnap.data()!;
      const tasaTx = Number(configData.tasa_cambio) || tasaCambio;
      const limitsTx: LimitRule[] = Array.isArray(configData.limites_numeros)
        ? configData.limites_numeros
        : [];
      tasaAplicada = tasaTx;

      // Si falta algún agregado (primer ticket del día o migración), sembrarlo
      // desde los tickets reales de ese sorteo/fecha para no arrancar en cero.
      let seededByNumber: SoldByNumber = {};
      const seededTotal = { totalCs: 0, porVendedor: {} as Record<string, number> };
      const needsSeed = !totalSnap.exists || numberSnaps.some((snap) => !snap.exists);
      if (needsSeed) {
        const ticketDocsById = new Map<string, any>();
        const byFechaVenta = await transaction.get(
          firestoreDb.collection("tickets").where("fecha_venta", "==", aggregateDate)
        );
        byFechaVenta.forEach((docSnap) => {
          ticketDocsById.set(docSnap.id, { id: docSnap.id, ...docSnap.data() });
        });
        const dayStart = `${aggregateDate}T00:00:00`;
        const dayEnd = `${aggregateDate}T23:59:59.999`;
        const byTimestamp = await transaction.get(
          firestoreDb.collection("tickets")
            .where("timestamp_servidor", ">=", dayStart)
            .where("timestamp_servidor", "<=", dayEnd)
        );
        byTimestamp.forEach((docSnap) => {
          if (!ticketDocsById.has(docSnap.id)) {
            ticketDocsById.set(docSnap.id, { id: docSnap.id, ...docSnap.data() });
          }
        });

        for (const rawTicket of ticketDocsById.values()) {
          // [APLICACION_TECHO_QUEMADO] Excluir tickets anulados/cancelados y boletos de otros sorteos/fechas al sembrar agregados
          if (isTicketCancelled(rawTicket)) continue;
          if (getTicketCycleDate(rawTicket) !== aggregateDate) continue;
          if (!ticketMatchesAggregateSorteo(rawTicket, aggregateSorteoId, aggregateJuego, aggregateSorteoName)) continue;
          const plays = getTicketPlaysCs(rawTicket, aggregateJuego, tasaTx);
          if (plays.length === 0) continue;

          const sellerId = String(rawTicket.id_vendedor ?? "");
          const perNumber: SoldByNumber = {};
          addTicketToSoldByNumber(perNumber, rawTicket, aggregateJuego, tasaTx);
          for (const [numero, agg] of Object.entries(perNumber)) {
            const target = seededByNumber[numero] || { totalCs: 0, porVendedor: {} };
            target.totalCs += Number(agg.totalCs) || 0;
            if (agg.porVendedor) {
              target.porVendedor = target.porVendedor || {};
              for (const [aggSeller, amount] of Object.entries(agg.porVendedor)) {
                target.porVendedor[aggSeller] = (Number(target.porVendedor[aggSeller]) || 0) + (Number(amount) || 0);
              }
            }
            seededByNumber[numero] = target;
          }
          for (const play of plays) {
            seededTotal.totalCs += play.amountCs;
            if (sellerId) {
              seededTotal.porVendedor[sellerId] = (Number(seededTotal.porVendedor[sellerId]) || 0) + play.amountCs;
            }
          }
        }
      }

      const soldByNumber: SoldByNumber = {};
      const aggregatesToUse = new Map<string, { totalCs: number; porVendedor?: Record<string, number> }>();
      numberKeys.forEach((numero, index) => {
        const snap = numberSnaps[index];
        const aggregate = snap.exists
          ? normalizeAggregateConsumption(snap.data())
          : (seededByNumber[numero] || { totalCs: 0, porVendedor: {} });
        soldByNumber[numero] = aggregate;
        aggregatesToUse.set(numero, aggregate);
      });
      const totalAggregate = totalSnap.exists
        ? normalizeAggregateConsumption(totalSnap.data())
        : seededTotal;

      // Validación de techos DENTRO de la transacción: lectura + validación +
      // escritura son atómicas, por lo que dos ventas concurrentes no pueden
      // superar el mismo techo.
      // [APLICACION_TECHO_QUEMADO] Evaluación atómica en runTransaction combinando `limites_numeros` de Firestore y `DEFAULT_GAME_LIMITS_CS`
      const limitEvaluation = evaluateLimits({
        juego: aggregateJuego,
        sorteo: aggregateSorteoName,
        idSorteo: aggregateSorteoId,
        horaSorteo: (selectedSorteo as any)?.hora_sorteo,
        pais: inferPaisFromSorteo(selectedSorteo),
        vendedorId: String(id_vendedor),
        moneda,
        tasaCambio: tasaTx,
        jugadas: jugadasBody.map((j: any) => ({ numero: j.numero, monto: Number(j.monto) || 0 })),
        limits: limitsTx,
        soldByNumber,
        totalSoldCs: totalAggregate.totalCs,
        totalSoldBySeller: totalAggregate.porVendedor,
        defaultGameLimitsCs: DEFAULT_GAME_LIMITS_CS
      });

      if (limitEvaluation?.isExceeded) {
        const isHardcodedDefault = Boolean(limitEvaluation.rule?.es_techo_quemado);
        const scopeLabel = limitEvaluation.scope === "GLOBAL" ? "GLOBAL" : "INDIVIDUAL (Vendedor)";
        const sourceLabel = isHardcodedDefault ? " POR DEFECTO" : "";
        const availableCs = Math.max(0, limitEvaluation.disponibleCs);
        const availableMsg = moneda === "C$"
          ? `C$ ${availableCs.toFixed(2)}`
          : `$ ${(availableCs / tasaTx).toFixed(2)}`;
        const limitError: any = new Error(
          `VENTA RECHAZADA (LÍMITE ${scopeLabel}${sourceLabel}): El número "${limitEvaluation.numero}" en "${aggregateJuego}" para el sorteo "${aggregateSorteoName}" tiene un techo de venta asignado de C$ ${limitEvaluation.limitMontoCs.toFixed(2)}. Vendido en este sorteo (hoy): C$ ${limitEvaluation.totalPrevSalesCs.toFixed(2)}. Cupo restante: ${availableMsg}.`
        );
        limitError.statusCode = 400;
        throw limitError;
      }

      const currentCounter = configData.contador_global_tickets || 0;
      const newCounter = currentCounter + 1;
      numero_ticket = String(newCounter).padStart(6, "0");

      // El ID del documento SIEMPRE es el id_ticket (ej. "040850"), nunca un Auto-ID
      ticketDocId = numero_ticket;
      const ticketRef = firestoreDb.collection("tickets").doc(ticketDocId);

      const sellerId = String(id_vendedor);
      const nextTotalBySeller = { ...totalAggregate.porVendedor };
      nextTotalBySeller[sellerId] = (Number(nextTotalBySeller[sellerId]) || 0) + requestedTotalCs;

      // Escrituras: contador + agregados (mismo batch atómico que el ticket).
      transaction.update(configRef, { contador_global_tickets: newCounter });
      transaction.set(totalRef, {
        id_sorteo: aggregateSorteoId,
        fecha: aggregateDate,
        numero: TOTAL_CONSUMPTION_KEY,
        juego: aggregateJuego,
        total_cs: totalAggregate.totalCs + requestedTotalCs,
        por_vendedor: nextTotalBySeller,
        actualizado_en: serverTimeStr
      });
      numberKeys.forEach((numero, index) => {
        const base = aggregatesToUse.get(numero)!;
        const addCs = requestedByNumberCs.get(numero) || 0;
        const nextBySeller = { ...base.porVendedor };
        nextBySeller[sellerId] = (Number(nextBySeller[sellerId]) || 0) + addCs;
        transaction.set(numberRefs[index], {
          id_sorteo: aggregateSorteoId,
          fecha: aggregateDate,
          numero,
          juego: aggregateJuego,
          total_cs: base.totalCs + addCs,
          por_vendedor: nextBySeller,
          actualizado_en: serverTimeStr
        });
      });

      const signature = generateDigitalSignature(numero_ticket, serverTimeStr, juego, normalizedNumeroJugado, monto_pago, moneda);

      // Normalize jugadas: preserve dia_juego if present, but NEVER let a jugada's date
      // pollute the ticket root's fecha_venta. Juega 4 queda guardado con 4 dígitos.
      const jugadasNormalized = jugadasBody.map((j: any) => ({
        numero: j.numero,
        monto: Number(j.monto),
        ...(j.dia_juego ? { dia_juego: j.dia_juego } : {})
      }));

      // AUDIT: verify fecha_venta is today before writing to Firestore
      process.stdout.write(`[AUDIT Firestore] ticket ${numero_ticket} (doc ${ticketDocId}): fecha_venta_servidor=${fecha_venta_servidor} | jugadas=${JSON.stringify(jugadasNormalized)}\n`);

      newSaleData = {
        id: ticketDocId,
        id_ticket: numero_ticket,
        id_vendedor,
        fecha_emision: serverTimeStr,
        // fecha_venta: SIEMPRE la fecha real del servidor. Nunca la fecha del sorteo apostado (juego Fechas).
        fecha_venta: fecha_venta_servidor,
        tasa_cambio_aplicada: tasaAplicada,
        id_juego: juego,
        id_sorteo: selectedSorteo?.id || id_sorteo || sorteo,
        juego_sorteo: `${juego} ${sorteo}`,
        jugadas: jugadasNormalized,
        estado: "pendiente",
        total_apostado: Number(monto_pago),
        nombre_vendedor: (user.nombre || '').toUpperCase().trim(),
        nombre_cliente: nombre_cliente || "Genérico",
        premio_posible_cs: Number(premio_posible_cs) || 0,
        firma_digital: signature,
        anulado: false,
        // ── Legacy compat aliases (frontend Venta type expects these) ──
        timestamp_servidor: serverTimeStr,
        numero_ticket,
        numero_jugado: normalizedNumeroJugado,
        monto_pago: Number(monto_pago),
        moneda,
        juego,
        sorteo,
      };

      // transaction.create() guarantees atomic creation and fails immediately if document already exists
      transaction.create(ticketRef, newSaleData);
    });

    firestoreCreated = true;
    // Sync counter to local DB
    db.configuracion.contador_global_tickets = parseInt(numero_ticket, 10);
    console.log(`[Ventas] Ticket ${numero_ticket} (doc ${ticketDocId}) creado en Firestore con transaction.create()`);
  } catch (txErr: any) {
    if (txErr?.statusCode === 400) {
      console.warn("[Ventas] Venta rechazada por techo (transacción):", txErr.message);
      return res.status(400).json({ error: txErr.message });
    }
    console.error("[Ventas] FALLO transacción Firestore — ticket NO creado:", txErr.message);
    return res.status(500).json({
      error: `No se pudo generar el ticket. Error de transacción: ${txErr.message}. Intente nuevamente.`,
      retryable: true
    });
  }

  const jugadasNormalizedFallback = jugadasBody.map((j: any) => ({
    numero: j.numero,
    monto: Number(j.monto),
    ...(j.dia_juego ? { dia_juego: j.dia_juego } : {})
  }));

  const newSale = newSaleData || {
    id: ticketDocId,
    id_ticket: numero_ticket,
    numero_ticket,
    timestamp_servidor: serverTimeStr,
    fecha_venta: fecha_venta_servidor,
    juego,
    sorteo,
    id_sorteo: selectedSorteo?.id || id_sorteo || "",
    numero_jugado: normalizedNumeroJugado,
    monto_pago: Number(monto_pago),
    moneda,
    id_vendedor,
    nombre_vendedor: (user.nombre || '').toUpperCase().trim(),
    nombre_cliente: nombre_cliente || "Genérico",
    premio_posible_cs: Number(premio_posible_cs) || 0,
    firma_digital: generateDigitalSignature(numero_ticket, serverTimeStr, juego, normalizedNumeroJugado, monto_pago, moneda),
    anulado: false,
    estado: "pendiente",
    ...(Array.isArray(jugadas) && jugadas.length > 0 ? { jugadas: jugadasNormalizedFallback } : {})
  };

  db.ventas.push(newSale);

  // NOTIFICATION TRIGGER: Send live real-time and FCM alerts
  const notifTitle = "Nuevo Ticket Generado";
  const notifBody = `Vendedor: ${user.nombre} • Juego: ${juego} • Núm: ${normalizedNumeroJugado} • Pago: ${moneda} ${monto_pago}`;
  const notifPayload = {
    id: `notif_${Math.random().toString(36).substring(2, 9)}`,
    title: notifTitle,
    body: notifBody,
    vendedor: user.nombre,
    monto: `${moneda} ${monto_pago}`,
    juego,
    sorteo,
    numero_jugado: normalizedNumeroJugado,
    ticketNum: numero_ticket,
    timestamp: serverTimeStr
  };

  broadcastToSSE(notifPayload);
  sendFCMPushNotification(notifTitle, notifBody, notifPayload).catch((err) => {
    console.error("FCM dispatch error (silent):", err);
  });

  res.status(201).json(newSale);
});

// Anulación de Tickets (Basado en Hora de Cierre o Admin)
app.post("/api/ventas/:id/anular", checkAuth(), async (req, res) => {
  const { id } = req.params;
  // El rol efectivo SIEMPRE proviene de la sesión autenticada, nunca del body.
  const sessionUser = (req as any).user;
  const effectiveRole = String(sessionUser?.rol || "").toLowerCase();

  console.log(`[Anulación] Petición recibida para ticket "${id}" con rol "${effectiveRole}"`);

  // Buscar venta primero en memoria local
  let sale = db.ventas.find((v: any) => v.id === id || v.numero_ticket === id || v.id_ticket === id);

  // Si no está en memoria, buscar directamente en Firestore
  if (!sale && initFirebaseAdmin()) {
    try {
      const firestoreDb = getFirestoreInstance();
      const ticketDoc = await firestoreDb.collection("tickets").doc(id).get();
      if (ticketDoc.exists) {
        sale = { id: ticketDoc.id, ...ticketDoc.data() };
        db.ventas.push(sale);
      } else {
        // Buscar por numero_ticket
        const snap = await firestoreDb.collection("tickets").where("numero_ticket", "==", id).get();
        if (!snap.empty) {
          const docItem = snap.docs[0];
          sale = { id: docItem.id, ...docItem.data() };
          db.ventas.push(sale);
        }
      }
    } catch (err: any) {
      console.error(`[Anulación] Error al consultar Firestore para ticket ${id}:`, err.message);
    }
  }

  if (!sale) {
    return res.status(404).json({ error: `Ticket "${id}" no encontrado en el sistema.` });
  }

  // Un vendedor solo puede anular sus propios tickets; admin/supervisor pueden anular cualquiera.
  const canManageOthers = ["administrador", "admin", "supervisor"].includes(effectiveRole);
  if (!canManageOthers && String(sale.id_vendedor || "") !== String(sessionUser?.id || "")) {
    return res.status(403).json({ error: "No está autorizado para anular tickets de otro vendedor." });
  }

  if (isTicketCancelled(sale)) {
    return res.status(400).json({ error: "Este ticket ya se encuentra anulado." });
  }

  // Validación de hora de sorteo (Admin bypass)
  if (effectiveRole !== "admin" && effectiveRole !== "administrador") {
    const selectedSorteo = sale.id_sorteo
      ? db.configuracion.sorteos.find((s: any) => s.id === sale.id_sorteo)
      : db.configuracion.sorteos.find((s: any) => s.nombre === sale.sorteo && s.juego === sale.juego);

    if (selectedSorteo && selectedSorteo.hora_sorteo) {
      try {
        const now = getNicaraguaNow();
        const [sorteoHour, sorteoMin] = selectedSorteo.hora_sorteo.split(":").map(Number);
        const currentHour = now.getHours();
        const currentMin = now.getMinutes();

        const isPastSorteo = (currentHour > sorteoHour) || (currentHour === sorteoHour && currentMin >= sorteoMin);

        if (isPastSorteo) {
          return res.status(400).json({
            error: `VENTA BLOQUEADA: El sorteo ${selectedSorteo.nombre} ya sortea a las ${selectedSorteo.hora_sorteo}. No se puede anular.`
          });
        }
      } catch (e: any) {
        console.warn("[Anulación] Advertencia parseando hora de sorteo:", e.message);
      }
    }
  }

  // Anular ticket y liberar techos en una sola transaccion atomica.
  if (!initFirebaseAdmin()) {
    return res.status(503).json({ error: "Firestore no disponible para anular el ticket." });
  }
  try {
    const firestoreDb = getFirestoreInstance();
    const targetDocId = sale.id || id;
    const nowIso = getNicaraguaISOString();
    await cancelTicketAtomic(firestoreDb, targetDocId, nowIso);
    sale.anulado = true;
    sale.estado = "anulado";
    sale.timestamp_anulacion = nowIso;
  } catch (fireErr: any) {
    if (fireErr?.statusCode) {
      return res.status(fireErr.statusCode).json({ error: fireErr.message });
    }
    console.error("[Anulacion] Error anulando ticket en Firestore:", fireErr.message);
    return res.status(500).json({ error: `No se pudo anular el ticket: ${fireErr.message}` });
  }

  return res.status(200).json({
    success: true,
    message: "Ticket anulado con éxito.",
    ticket: sale
  });
});

// Validación y Pago de Tickets con QR
// Registro de pago manual desde la interfaz del vendedor (reemplaza updateDoc directo).
app.post("/api/ventas/:id/registrar-pago", checkAuth(), async (req, res) => {
  const { id } = req.params;
  const { monto_premio } = req.body || {};
  const sessionUser = (req as any).user;
  const role = String(sessionUser?.rol || "").toLowerCase();
  const canManageOthers = ["administrador", "admin", "supervisor"].includes(role);

  if (!initFirebaseAdmin()) {
    return res.status(503).json({ error: "Firestore no disponible para registrar el pago." });
  }

  try {
    const firestoreDb = getFirestoreInstance();
    const found = await findTicketRefByAnyId(firestoreDb, id);
    if (!found) {
      return res.status(404).json({ error: "Ticket no encontrado." });
    }

    const nowIso = getNicaraguaISOString();
    const fechaPago = getLocalDateString();
    const montoPremioNum = Number(monto_premio);
    const hasMontoPremio = monto_premio != null && Number.isFinite(montoPremioNum) && montoPremioNum > 0;

    const updatedTicket = await firestoreDb.runTransaction(async (transaction: any) => {
      const ticketSnap = await transaction.get(found.ref);
      if (!ticketSnap.exists) {
        const err: any = new Error("Ticket no encontrado.");
        err.statusCode = 404;
        throw err;
      }
      const ticket = ticketSnap.data();
      if (!canManageOthers && String(ticket.id_vendedor || "") !== String(sessionUser?.id || "")) {
        const err: any = new Error("No está autorizado para registrar pagos de tickets de otro vendedor.");
        err.statusCode = 403;
        throw err;
      }
      if (isTicketCancelled(ticket)) {
        const err: any = new Error("Este ticket está anulado y no puede pagarse.");
        err.statusCode = 400;
        throw err;
      }
      const estadoActual = String(ticket.estado || "").toLowerCase();
      if (estadoActual === "pagado" || estadoActual === "cobrado") {
        const err: any = new Error("Este ticket ya fue pagado.");
        err.statusCode = 400;
        throw err;
      }

      const updates: Record<string, any> = {
        estado: "pagado",
        fecha_pago: fechaPago,
        timestamp_pago: nowIso,
        ...(hasMontoPremio ? { monto_premio: montoPremioNum } : {})
      };
      transaction.update(found.ref, updates);
      return { ...ticket, ...updates };
    });

    return res.status(200).json({ success: true, ticket: updatedTicket });
  } catch (err: any) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error("[Pago vendedor] Error registrando pago:", err?.message);
    return res.status(500).json({ error: "No se pudo registrar el pago del ticket." });
  }
});

// Edicion de fechas de ticket (solo admin) con ajuste atomico de agregados.
app.post("/api/tickets/:id/fechas", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { fecha_emision, fecha_venta } = req.body || {};
  const updates: Record<string, string> = {};

  if (fecha_emision !== undefined && fecha_emision !== null && fecha_emision !== "") {
    const emision = String(fecha_emision).trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?/.test(emision) || Number.isNaN(Date.parse(emision))) {
      return res.status(400).json({ error: "fecha_emision no tiene un formato válido." });
    }
    updates.fecha_emision = emision;
    updates.timestamp_servidor = emision;
    updates.timestamp = emision;
    updates.created_at = emision;
  }
  if (fecha_venta !== undefined && fecha_venta !== null && fecha_venta !== "") {
    const venta = String(fecha_venta).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(venta) || Number.isNaN(Date.parse(`${venta}T12:00:00`))) {
      return res.status(400).json({ error: "fecha_venta no tiene un formato válido (YYYY-MM-DD)." });
    }
    updates.fecha_venta = venta;
  }
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: "Debe indicar al menos una fecha para actualizar." });
  }
  if (!initFirebaseAdmin()) {
    return res.status(503).json({ error: "Firestore no disponible para editar el ticket." });
  }

  try {
    const firestoreDb = getFirestoreInstance();
    const found = await findTicketRefByAnyId(firestoreDb, id);
    if (!found) {
      return res.status(404).json({ error: "Ticket no encontrado." });
    }
    const updatedTicket = await editTicketDatesAtomic(firestoreDb, found.id, updates, getNicaraguaISOString());
    return res.status(200).json({ success: true, ticket: updatedTicket, updates });
  } catch (err: any) {
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.message });
    console.error("[Ticket fechas] Error actualizando ticket:", err?.message);
    return res.status(500).json({ error: "No se pudieron guardar los cambios del ticket." });
  }
});

app.post("/api/ventas/:id/pagar", requireAdmin, async (req, res) => {
  const { id } = req.params;

  if (activePaymentLocks.has(id)) {
    return res.status(409).json({ error: "Transacción en proceso, por favor espere." });
  }
  activePaymentLocks.add(id);

  try {
    const sale = db.ventas.find((v: any) => v.id === id || v.numero_ticket === id || v.id_ticket === id || (v.firma_digital && v.firma_digital.toUpperCase() === id.toUpperCase()));

    if (!sale) {
      return res.status(404).json({ error: "Ticket no encontrado." });
    }

    if (sale.anulado || sale.estado === "anulado") {
      return res.status(400).json({ error: "Este ticket está anulado." });
    }

    if (sale.estado === "pagado") {
      return res.status(400).json({ error: "Este ticket ya ha sido pagado." });
    }

    if (sale.estado === "perdedor") {
      return res.status(400).json({ error: "Este ticket ya fue procesado y no resultó ganador." });
    }

    const saleDateStr = sale.timestamp_servidor.split("T")[0];

    // Find resultado: first try in-memory cache, then Firestore
    let resultado = (db.configuracion.resultados || []).find((r: any) => {
      if (r.fecha !== saleDateStr) return false;
      const sorteoObj = db.configuracion.sorteos.find((s: any) => s.id === r.id_sorteo);
      return sorteoObj && sorteoObj.nombre === sale.sorteo && sorteoObj.juego === sale.juego;
    });

    if (!resultado && initFirebaseAdmin()) {
      try {
        const firestoreDb = getFirestoreInstance();
        const snap = await firestoreDb.collection("resultados")
          .where("fecha", "==", saleDateStr)
          .get();
        for (const d of snap.docs) {
          const r = d.data();
          const sorteoObj = db.configuracion.sorteos.find((s: any) => s.id === r.id_sorteo);
          if (sorteoObj && sorteoObj.nombre === sale.sorteo && sorteoObj.juego === sale.juego) {
            resultado = r;
            break;
          }
        }
      } catch (err) {
        console.error("[Escrutinio] Error leyendo resultados de Firestore:", err);
      }
    }

    if (!resultado) {
      return res.status(400).json({ error: "Aún no hay resultados registrados para este sorteo." });
    }

    if (numbersMatchForGame(resultado.numero_ganador, sale.numero_jugado, sale.juego)) {
      // Calcular el premio real del lado del servidor
      const multiplicador = calculatePrizeMultiplier(sale.juego, sale.sorteo);
      const montoInCs = sale.moneda === "USD" ? sale.monto_pago * (db.configuracion.tasa_cambio || 36.5) : sale.monto_pago;
      const premioReal = montoInCs * multiplicador;

      // fecha_pago: día real del desembolso (no la fecha del ticket)
      // Garantiza que el motor financiero descuente en el corte del día correcto.
      const fechaPago = getLocalDateString();
      const timestampPago = getNicaraguaISOString(); // Sello de auditoría

      sale.estado = "pagado";
      sale.premio_posible_cs = premioReal; // Sobrescribir con el calculado por el servidor
      sale.monto_premio = premioReal;
      sale.es_premiado = true;
      sale.fecha_pago = fechaPago;
      sale.timestamp_pago = timestampPago;

      // Direct Firestore write to tickets collection for real-time vendor notification
      if (initFirebaseAdmin()) {
        try {
          const firestoreDb = getFirestoreInstance();
          await firestoreDb.collection("tickets").doc(id).update({
            estado: "pagado",
            monto_premio: premioReal,
            es_premiado: true,
            fecha_pago: fechaPago,
            timestamp_pago: timestampPago
          });
          console.log(`[Pago] Ticket ${id} actualizado en Firestore (pagado) | fecha_pago=${fechaPago}`);
        } catch (fireErr: any) {
          console.error("[Pago] Firestore direct write failed (fallback to saveToDB):", fireErr.message);
        }
      }

      return res.json({
        message: "¡Ganador!",
        ganador: true,
        ticket: sale,
        monto_ganado_cs: premioReal
      });
    } else {
      sale.estado = "perdedor";

      // Direct Firestore write to tickets collection for real-time vendor notification
      if (initFirebaseAdmin()) {
        try {
          const firestoreDb = getFirestoreInstance();
          await firestoreDb.collection("tickets").doc(id).update({
            estado: "perdedor"
          });
          console.log(`[Pago] Ticket ${id} actualizado en Firestore (perdedor)`);
        } catch (fireErr: any) {
          console.error("[Pago] Firestore direct write failed:", fireErr.message);
        }
      }

      return res.json({
        message: "Ticket No Premiado.",
        ganador: false,
        ticket: sale
      });
    }
  } finally {
    activePaymentLocks.delete(id);
  }
});

// Reporte de ventas por sorteo y fecha — desglose por número (Vendedor)
app.get("/api/vendedor/reporte-sorteo", checkAuth(), async (req, res) => {
  const vendedorId = (req.query.vendedorId as string) || "";
  const fecha = (req.query.fecha as string) || "";
  const juego = (req.query.juego as string) || "";
  const sorteo = (req.query.sorteo as string) || "";
  const idSorteo = (req.query.idSorteo as string) || "";

  if (!vendedorId || !fecha || (!juego.trim() && !sorteo.trim() && !idSorteo)) {
    return res.status(400).json({ error: "vendedorId, fecha y al menos uno de (juego, sorteo, idSorteo) son requeridos." });
  }

  // Anti-fraude: un vendedor SOLO puede consultar sus propios reportes.
  const sessionUser = (req as any).user;
  if (sessionUser && sessionUser.rol === "vendedor" && sessionUser.id !== vendedorId) {
    return res.status(403).json({ error: "No puede consultar reportes de otro vendedor." });
  }

  const tasaCambio = db.configuracion.tasa_cambio || 36.5;
  const cleanJuego = juego.trim().toUpperCase();
  const sorteoTarget = sorteo.trim();
  const juegoSorteoTarget = `${juego.trim()} ${sorteoTarget}`;

  // Filtra por juego/sorteo apoyándose primero en id_sorteo (más robusto),
  // y con fallback por nombre (sorteo, juego_sorteo) para tickets legacy.
  const matchesJuegoSorteo = (t: any): boolean => {
    if (idSorteo && t.id_sorteo && String(t.id_sorteo) === idSorteo) return true;
    if (!cleanJuego && !sorteoTarget) return false;
    const tJuego = String(t.id_juego || t.juego || "").toUpperCase();
    const tSorteo = String(t.sorteo || "");
    const tJuegoSorteo = String(t.juego_sorteo || "");
    const juegoOk = !cleanJuego || tJuego === cleanJuego || tJuego === juego.trim().toUpperCase();
    const sorteoOk = !sorteoTarget || tSorteo === sorteoTarget || tJuegoSorteo === juegoSorteoTarget;
    return juegoOk && sorteoOk;
  };

  let tickets: any[] = [];

  // Fuente primaria: Firestore (single-field query para evitar composite index;
  // el filtro fino por vendedor/juego/sorteo se hace en memoria).
  if (initFirebaseAdmin()) {
    try {
      const firestoreDb = getFirestoreInstance();
      const snap = await firestoreDb.collection("tickets").where("fecha_venta", "==", fecha).get();
      snap.forEach((doc: any) => {
        tickets.push({ id: doc.id, ...doc.data() });
      });
    } catch (err: any) {
      console.error("[Reporte Sorteo] Error consultando Firestore:", err);
    }
  }

  // Fallback: si Firestore no está disponible o vino vacío, usar caché en memoria.
  if (tickets.length === 0) {
    tickets = db.ventas.filter(
      (v: any) => v.fecha_venta === fecha || (v.timestamp_servidor || "").startsWith(fecha)
    );
  }

  const filtered = tickets.filter((t: any) => {
    if (t.id_vendedor !== vendedorId) return false;
    if (t.anulado || t.estado === "anulado") return false;
    return matchesJuegoSorteo(t);
  });

  const detalleMap = new Map<string, { montoTotalCs: number; cantidadJugadas: number; boletos: Set<string> }>();
  let totalVendidoCs = 0;
  let totalBoletos = 0;

  for (const t of filtered) {
    let ticketMontoCs = 0;
    const jugadasTicket = Array.isArray(t.jugadas) && t.jugadas.length > 0
      ? t.jugadas
      : [{ numero: t.numero_jugado, monto: t.monto_pago }];

    for (const j of jugadasTicket) {
      const numero = String(j.numero == null ? "" : j.numero).trim();
      const montoCs = (t.moneda === "USD"
        ? (Number(j.monto) || 0) * tasaCambio
        : Number(j.monto) || 0);
      ticketMontoCs += montoCs;

      if (numero) {
        const entry = detalleMap.get(numero) || { montoTotalCs: 0, cantidadJugadas: 0, boletos: new Set<string>() };
        entry.montoTotalCs += montoCs;
        entry.cantidadJugadas += 1;
        entry.boletos.add(t.id_ticket || t.id);
        detalleMap.set(numero, entry);
      }
    }

    if (ticketMontoCs > 0) {
      totalVendidoCs += ticketMontoCs;
      totalBoletos += 1;
    }
  }

  const detalles = Array.from(detalleMap.entries())
    .map(([numero, e]) => ({
      numero,
      monto_total_cs: Math.round(e.montoTotalCs * 100) / 100,
      cantidad_jugadas: e.cantidadJugadas,
      cantidad_boletos: e.boletos.size,
    }))
    .sort((a, b) => b.monto_total_cs - a.monto_total_cs || a.numero.localeCompare(b.numero, "es", { numeric: true }));

  const totalJugadas = detalles.reduce((acc, d) => acc + d.cantidad_jugadas, 0);

  process.stdout.write(`[Reporte Sorteo] vendedor=${vendedorId} fecha=${fecha} juego=${juego} sorteo=${sorteo} idSorteo=${idSorteo} → ${detalles.length} números | boletos=${totalBoletos} | total=C$ ${Math.round(totalVendidoCs * 100) / 100}\n`);

  res.json({
    vendedorId,
    fecha,
    juego: cleanJuego,
    sorteo: sorteoTarget,
    idSorteo: idSorteo || null,
    total_vendido_cs: Math.round(totalVendidoCs * 100) / 100,
    total_boletos: totalBoletos,
    total_jugadas: totalJugadas,
    detalles,
  });
});

// Cash Closure (Cierre de Caja)
app.get("/api/cierres", (req, res) => {
  res.json(db.cierres_caja);
});

app.post("/api/cierres", checkAuth(), async (req, res) => {
  const sessionUser = (req as any).user;
  const { id_vendedor, denominaciones, monto_entregado_cs, monto_entregado_usd, fecha: fechaBody } = req.body || {};

  if (!id_vendedor || !denominaciones) {
    return res.status(400).json({ error: "Datos de arqueo incompletos." });
  }

  // Un vendedor solo puede cerrar SU propia caja. Admin/supervisor pueden
  // registrar cierres de cualquier vendedor.
  if (sessionUser?.rol === "vendedor" && sessionUser.id !== id_vendedor) {
    return res.status(403).json({ error: "No puede registrar el cierre de caja de otro vendedor." });
  }

  let user: any = db.usuarios.find((u: any) => u.id === id_vendedor);
  if (!user && initFirebaseAdmin()) {
    // La memoria puede estar incompleta tras un cold start; leer el usuario
    // real de Firestore antes de rechazar el cierre.
    try {
      const userSnap = await getFirestoreInstance().collection("usuarios").doc(id_vendedor).get();
      if (userSnap.exists) {
        user = { id: userSnap.id, ...userSnap.data() };
      }
    } catch (err: any) {
      process.stdout.write(`[Cierre][WARN] instance=${INSTANCE_ID} no se pudo leer vendedor ${id_vendedor}: ${err?.message || err}\n`);
    }
  }
  if (!user) {
    return res.status(404).json({ error: "Vendedor no encontrado." });
  }

  // Fecha del corte: por defecto HOY en Nicaragua. El cierre NUNCA debe sumar
  // el historial completo del vendedor (ese era el origen del descuadre).
  const fecha = (typeof fechaBody === "string" && /^\d{4}-\d{2}-\d{2}$/.test(fechaBody))
    ? fechaBody
    : getLocalDateString();

  // Fuente de verdad: Firestore. La memoria de una instancia puede estar
  // incompleta (cold start / otra instancia / ticket creado en otro proceso).
  let rawTickets: any[] = [];
  let source = "memory";
  if (initFirebaseAdmin()) {
    try {
      const firestoreDb = getFirestoreInstance();
      const snap = await firestoreDb.collection("tickets").where("fecha_venta", "==", fecha).get();
      snap.forEach((doc: any) => rawTickets.push({ id: doc.id, ...doc.data() }));

      // Tickets legacy sin fecha_venta: se incluyen por rango de
      // timestamp_servidor (que sí guarda la fecha local con offset -06:00).
      try {
        const startIso = `${fecha}T00:00:00`;
        const nextIso = getLocalDateString(new Date(new Date(`${fecha}T12:00:00Z`).getTime() + 24 * 60 * 60 * 1000));
        const endIso = `${nextIso}T00:00:00`;
        const legacySnap = await firestoreDb.collection("tickets")
          .where("timestamp_servidor", ">=", startIso)
          .where("timestamp_servidor", "<", endIso)
          .get();
        legacySnap.forEach((doc: any) => rawTickets.push({ id: doc.id, ...doc.data() }));
      } catch (legacyErr: any) {
        process.stdout.write(`[Cierre][WARN] instance=${INSTANCE_ID} consulta legacy por timestamp falló: ${legacyErr?.message || legacyErr}\n`);
      }

      source = "firestore";
    } catch (err: any) {
      process.stdout.write(`[Cierre][WARN] instance=${INSTANCE_ID} Firestore falló, usando memoria: ${err?.message || err}\n`);
    }
  }

  if (source !== "firestore") {
    rawTickets = db.ventas.filter((v: any) => getTicketDateStr(v) === fecha);
  }

  const seen = new Set<string>();
  const sellerNameNorm = (user.nombre || "").toUpperCase().trim();
  let systemCs = 0;
  let systemUsd = 0;
  let countedTickets = 0;
  let cancelledTickets = 0;
  let otherSellerTickets = 0;
  let zeroAmountTickets = 0;
  const countedIds: string[] = [];

  for (const t of rawTickets) {
    const key = String(t.id || t.numero_ticket || t.id_ticket || "");
    if (key) {
      if (seen.has(key)) continue; // deduplicación por si se mezclan fuentes
      seen.add(key);
    }

    // Mismo criterio que el frontend: id_vendedor manda; solo si el ticket
    // legacy no tiene id se acepta por nombre normalizado.
    const belongsToSeller = t.id_vendedor
      ? t.id_vendedor === id_vendedor
      : String(t.nombre_vendedor || "").toUpperCase().trim() === sellerNameNorm;
    if (!belongsToSeller) {
      otherSellerTickets++;
      continue;
    }

    // Excluir anulados y cancelados explícitamente.
    if (t.anulado || t.estado === "anulado" || t.estado === "cancelado") {
      cancelledTickets++;
      continue;
    }

    const amount = getTicketAmountForClosure(t);
    if (!(amount > 0)) {
      zeroAmountTickets++;
      continue;
    }

    const moneda = String(t.moneda || "C$").trim().toUpperCase();
    if (moneda === "USD" || moneda === "$" || moneda === "US$") {
      systemUsd += amount;
    } else {
      systemCs += amount;
    }
    countedTickets++;
    if (key) countedIds.push(key);
  }

  systemCs = roundMoney(systemCs);
  systemUsd = roundMoney(systemUsd);

  const entregadoCs = roundMoney(Number(monto_entregado_cs) || 0);
  const entregadoUsd = roundMoney(Number(monto_entregado_usd) || 0);

  const descuadreCs = roundMoney(entregadoCs - systemCs);
  const descuadreUsd = roundMoney(entregadoUsd - systemUsd);

  const cierreId = "cierre_" + Math.random().toString(36).substring(2, 9);
  const newCierre = {
    id: cierreId,
    id_vendedor,
    nombre_vendedor: user.nombre,
    fecha,
    denominaciones,
    monto_entregado_cs: entregadoCs,
    monto_entregado_usd: entregadoUsd,
    monto_sistema_cs: systemCs,
    monto_sistema_usd: systemUsd,
    descuadre_cs: descuadreCs,
    descuadre_usd: descuadreUsd,
    tickets_contados: countedTickets,
    ticket_ids: countedIds.slice(0, 100),
    fuente: source,
    timestamp: getNicaraguaISOString()
  };

  db.cierres_caja.push(newCierre);
  await saveToDB({ cierres: [newCierre] });

  process.stdout.write(
    `[Cierre][CALC] instance=${INSTANCE_ID} vendedor=${id_vendedor} fecha=${fecha} fuente=${source} tickets=${countedTickets} anulados=${cancelledTickets} otros_vendedores=${otherSellerTickets} monto_cero=${zeroAmountTickets} sistema_C$=${systemCs} sistema_USD=${systemUsd} entregado_C$=${entregadoCs} entregado_USD=${entregadoUsd} descuadre_C$=${descuadreCs} descuadre_USD=${descuadreUsd}\n`
  );

  try {
    const firestoreDb = getFirestoreInstance();
    await firestoreDb.collection("logs_auditoria").add({
      admin_id: sessionUser?.id || "",
      accion: "CREATE_CIERRE",
      id_cierre: cierreId,
      id_vendedor,
      fecha,
      monto_sistema_cs: systemCs,
      monto_sistema_usd: systemUsd,
      tickets_contados: countedTickets,
      fuente: source,
      timestamp: getNicaraguaISOString()
    });
  } catch (err) {
    console.error("[Audit Log] Error writing CREATE_CIERRE logs_auditoria:", err);
  }

  res.status(201).json(newCierre);
});

// Marcar cierre como cobrado
app.patch("/api/cierres/:id", checkAuth(["administrador", "supervisor"]), (req, res) => {
  const { id } = req.params;
  const cc = db.cierres_caja.find((c: any) => c.id === id);
  if (!cc) {
    return res.status(404).json({ error: "Cierre de caja no encontrado." });
  }
  cc.cobrado = true;
  saveToDB({ cierres: [cc] });
  res.json({ success: true, message: "Cierre marcado como cobrado exitosamente.", closure: cc });
});

// FASE 2: API de Resumen Diario, Cobros y Pagos

// ============================================================================
// FASE 3: STARTUP SYNC, BACKFILL Y AUDITORÍA
// ============================================================================

// Sincronización robusta "Get or Create" para el Resumen Diario
function getOrCreateResumenDiario(id_vendedor: string, nombre_vendedor: string, dateStr: string) {
  const resumenId = `${id_vendedor}_${dateStr}`;
  let resumen = db.resumenes_diarios.find((r: any) => r.id === resumenId);

  if (!resumen) {
    resumen = {
      id: resumenId,
      id_vendedor,
      nombre_vendedor,
      fecha: dateStr,
      vendido: 0,
      pagado: 0,
      cierre: 'pendiente',
      egreso: 0,
      timestamp_creacion: getNicaraguaISOString(),
      timestamp_actualizacion: getNicaraguaISOString()
    };
    db.resumenes_diarios.push(resumen);
    saveToDB({ resumenes: [resumen] });
  }
  return resumen;
}

// Endpoint invocado desde App.tsx (Login) para inicializar el día
app.post("/api/resumen-diario/init", checkAuth(), (req, res) => {
  const { id_vendedor, nombre_vendedor } = req.body;
  if (!id_vendedor || !nombre_vendedor) {
    return res.status(400).json({ error: "Faltan datos." });
  }

  const today = getNicaraguaNow();
  const dateStr = getLocalDateString(today);

  const resumen = getOrCreateResumenDiario(id_vendedor, nombre_vendedor, dateStr);
  res.json({ success: true, resumen });
});

// Endpoint de migración histórica (Backfill)
app.post("/api/admin/backfill-resumenes", requireAdmin, (req, res) => {
  const { default_status = 'pagado' } = req.body; // Puede ser 'pagado' o 'pendiente'

  // 1. Obtener todas las ventas no anuladas
  const ventasValidas = db.ventas.filter((v: any) => v.estado !== 'anulado');

  // 2. Agrupar por vendedor y fecha
  const groups: Record<string, { id_vendedor: string, nombre_vendedor: string, fecha: string, vendido: number, pagado: number }> = {};

  ventasValidas.forEach((v: any) => {
    const dateStr = getLocalDateString(new Date(v.timestamp_servidor));
    const key = `${v.id_vendedor}_${dateStr}`;

    if (!groups[key]) {
      groups[key] = {
        id_vendedor: v.id_vendedor,
        nombre_vendedor: v.nombre_vendedor || "Vendedor",
        fecha: dateStr,
        vendido: 0,
        pagado: 0
      };
    }

    groups[key].vendido += v.total_apostado || v.monto_pago || 0;
    if (v.estado === 'pagado') {
      groups[key].pagado += v.monto_premio || 0;
    }
  });

  // 3. Upsert en resumenes_diarios
  let migrados = 0;
  for (const key in groups) {
    const g = groups[key];
    let resumen = db.resumenes_diarios.find((r: any) => r.id === key);

    if (!resumen) {
      resumen = {
        id: key,
        id_vendedor: g.id_vendedor,
        nombre_vendedor: g.nombre_vendedor,
        fecha: g.fecha,
        vendido: g.vendido,
        pagado: g.pagado,
        cierre: default_status, // Estado por defecto elegido por el admin
        egreso: default_status === 'pagado' ? (g.vendido - g.pagado) : 0,
        timestamp_creacion: getNicaraguaISOString(),
        timestamp_actualizacion: getNicaraguaISOString()
      };
      db.resumenes_diarios.push(resumen);
      migrados++;
    } else {
      // Solo actualizamos los montos si ya existe, no tocamos el estado para no corromper cobros actuales
      resumen.vendido = g.vendido;
      resumen.pagado = g.pagado;
      resumen.timestamp_actualizacion = getNicaraguaISOString();
      migrados++;
    }
  }

  saveToDB({ resumenes: true });
  res.json({ success: true, message: `Migración completada. ${migrados} resúmenes diarios actualizados/creados.` });
});

// Endpoint de Anulación de Cobro
app.post("/api/cobros/:id/anular", requireAdmin, (req, res) => {
  const { id } = req.params;

  const cobro = db.cobros_admin.find((c: any) => c.id === id);
  if (!cobro) {
    return res.status(404).json({ error: "Cobro no encontrado." });
  }

  if (cobro.estado === 'anulado') {
    return res.status(400).json({ error: "El cobro ya se encuentra anulado." });
  }

  // 1. Anular el cobro
  cobro.estado = 'anulado';

  // 2. Revertir los resumenes_diarios asociados
  let resumenesRevertidos = 0;
  const resumenesAfectados: any[] = [];
  db.resumenes_diarios.forEach((r: any) => {
    if (r.id_cobro === id) {
      r.cierre = 'pendiente';
      r.egreso = 0;
      delete r.id_cobro;
      delete r.timestamp_cobro;
      delete r.procesado_por;
      r.timestamp_actualizacion = getNicaraguaISOString();
      resumenesRevertidos++;
      resumenesAfectados.push(r);
    }
  });

  // 3. Anular pagos de comisión relacionados
  let comisionesAnuladas = 0;
  const pagosAfectados: any[] = [];
  db.pagos_comision.forEach((p: any) => {
    if (p.id_cobro_relacionado === id && p.estado !== 'anulado') {
      p.estado = 'anulado';
      comisionesAnuladas++;
      pagosAfectados.push(p);
    }
  });

  saveToDB({ cobrosAdmin: [cobro], resumenes: resumenesAfectados, pagosComision: pagosAfectados });
  res.json({
    success: true,
    message: "Cobro anulado exitosamente.",
    resumenes_revertidos: resumenesRevertidos,
    comisiones_anuladas: comisionesAnuladas
  });
});


app.get("/api/resumen-diario/pendientes", (req, res) => {
  const { id_vendedor, fecha_inicio, fecha_fin } = req.query;
  if (!id_vendedor || !fecha_inicio || !fecha_fin) {
    return res.status(400).json({ error: "Faltan parámetros" });
  }

  const ventasPeriodo = db.ventas.filter((v: any) => {
    const vDateStr = getLocalDateString(new Date(v.timestamp_servidor));
    return v.id_vendedor === id_vendedor && vDateStr >= (fecha_inicio as string) && vDateStr <= (fecha_fin as string);
  });

  const grouped: Record<string, any> = {};
  ventasPeriodo.forEach((v: any) => {
    const dateStr = getLocalDateString(new Date(v.timestamp_servidor));
    if (!grouped[dateStr]) {
      grouped[dateStr] = { vendido: 0, pagado: 0 };
    }
    if (v.estado !== 'anulado') {
      grouped[dateStr].vendido += v.total_apostado || v.monto_pago || 0;
    }
    if (v.estado === 'pagado') {
      grouped[dateStr].pagado += v.monto_premio || 0;
    }
  });

  const resumenes = [];
  let hayVentas = Object.keys(grouped).length > 0;

  for (const dateStr of Object.keys(grouped)) {
    const id = `${id_vendedor}_${dateStr}`;
    const existente = db.resumenes_diarios.find((r: any) => r.id === id);
    if (existente && existente.cierre === 'pagado') {
      continue;
    }

    const vendedorInfo = db.usuarios.find((u: any) => u.id === id_vendedor);

    resumenes.push({
      id,
      id_vendedor,
      nombre_vendedor: vendedorInfo ? (vendedorInfo.nombre || '').toUpperCase().trim() : "DESCONOCIDO",
      fecha: dateStr,
      vendido: grouped[dateStr].vendido,
      pagado: grouped[dateStr].pagado,
      cierre: 'pendiente',
      egreso: 0,
      timestamp_creacion: getNicaraguaISOString(),
      timestamp_actualizacion: getNicaraguaISOString()
    });
  }

  if (hayVentas && resumenes.length === 0) {
    return res.json({ resumenes: [], mensaje: "Los días dentro de este rango ya han sido liquidados y cobrados anteriormente." });
  }

  res.json({ resumenes, mensaje: "" });
});

app.post("/api/cobros/procesar", requireAdmin, (req, res) => {
  const { id_admin, id_supervisor, id_vendedor, rango_inicio, rango_fin, dias_cerrados, total_vendido, total_pagado, total_neto } = req.body;

  const procesadorId = id_admin || id_supervisor;
  const admin = db.usuarios.find((u: any) => u.id === procesadorId);
  const vendedor = db.usuarios.find((u: any) => u.id === id_vendedor);

  const id_cobro = `cobro_${Date.now()}`;
  const timestamp = getNicaraguaISOString();

  const nuevoCobro = {
    id: id_cobro,
    id_admin: procesadorId, // backward compatible, stores who processed it
    nombre_admin: admin ? admin.nombre : (id_supervisor ? "Supervisor" : "Admin"),
    id_vendedor,
    nombre_vendedor: vendedor ? (vendedor.nombre || '').toUpperCase().trim() : "VENDEDOR",
    rango_inicio,
    rango_fin,
    total_vendido,
    total_pagado,
    total_neto,
    dias_cerrados: dias_cerrados.map((d: any) => d.id),
    timestamp
  };

  db.cobros_admin.push(nuevoCobro);

  const resumenesAfectados: any[] = [];
  for (const dia of dias_cerrados) {
    let rd = db.resumenes_diarios.find((r: any) => r.id === dia.id);
    if (!rd) {
      rd = { ...dia };
      db.resumenes_diarios.push(rd);
    }
    rd.cierre = 'pagado';
    rd.egreso = rd.vendido - rd.pagado;
    rd.id_cobro = id_cobro;
    rd.timestamp_cobro = timestamp;
    rd.procesado_por = procesadorId;
    rd.timestamp_actualizacion = timestamp;
    resumenesAfectados.push(rd);
  }

  saveToDB({ cobrosAdmin: [nuevoCobro], resumenes: resumenesAfectados });
  res.json({ success: true, cobro: nuevoCobro });
});

app.post("/api/pagos/registrar", requireAdmin, (req, res) => {
  const { id_admin, id_vendedor, monto_pago, concepto, id_cobro_relacionado } = req.body;
  const vendedor = db.usuarios.find((u: any) => u.id === id_vendedor);

  const nuevoPago = {
    id: `pago_${Date.now()}`,
    id_admin,
    id_vendedor,
    nombre_vendedor: vendedor ? (vendedor.nombre || '').toUpperCase().trim() : "VENDEDOR",
    monto_pago,
    concepto,
    id_cobro_relacionado,
    timestamp: getNicaraguaISOString()
  };

  db.pagos_comision.push(nuevoPago);
  saveToDB({ pagosComision: [nuevoPago] });
  res.json({ success: true, pago: nuevoPago });
});

// ─── STARTUP: listen FIRST, sync Firestore in background ───────────
// Dev: Express expone SOLO la API (puerto 8080). El frontend corre en
// Vite (5173) con proxy /api → localhost:8080 (ver vite.config.ts).
// Prod: Express sirve el build de dist/.
function startServer() {
  if (process.env.NODE_ENV !== "production") {
    listen();
  } else {
    registerCatchAllRoutes();
    listen();
  }
}

function registerCatchAllRoutes() {
  const distPath = path.join(process.cwd(), "dist");

  if (process.env.NODE_ENV === "production") {
    // Hashed assets (JS/CSS): immutable long cache
    app.use('/assets', express.static(path.join(distPath, "assets"), {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      }
    }));
    app.use('/assets', (_req, res) => { res.status(404).send('Asset no encontrado'); });

    // Serve root static assets (logo.png, manifest.json, etc.)
    app.use(express.static(distPath, { index: false }));

    // sw.js: never cache
    app.get('/sw.js', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Service-Worker-Allowed', '/');
      res.sendFile(path.join(distPath, 'sw.js'));
    });

    // index.html: never cache (forces browser to check for new hashed assets)
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }
}

function listen() {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Express API] Servidor escuchando en puerto ${PORT} — listo para recibir tráfico`);
    // Sync Firestore en background — NO bloquea el arranque
    syncFromFirestore().then(() => {
      console.log(`[Express API] Firestore sincronizado. Usuarios en memoria: ${db.usuarios.length}`);
    }).catch((err) => {
      console.error(`[Express API] Error sincronizando Firestore:`, err.message);
    });
  });
}

startServer();
