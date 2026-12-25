import { initializeApp, getApps, getApp } from "firebase/app";
import { getFirestore } from "firebase/firestore";
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  signInWithCustomToken,
  signOut,
  type User
} from "firebase/auth";

// Proyecto activo en producción: rapigestion-2
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyCrSMQ8jNJ7QOaET1GsmoDHXPpPOVqaThY",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "rapigestion-2.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "rapigestion-2",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "rapigestion-2.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "526997793036",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:526997793036:web:94edfe21744921f22a8129",
};

const FIRESTORE_DB_ID =
  import.meta.env.VITE_FIRESTORE_DATABASE_ID ||
  "ai-studio-puntodeventadelo-99bc134f-793f-40a0-acdb-49f626766fdc";

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const firestore = FIRESTORE_DB_ID === "(default)"
  ? getFirestore(app)
  : getFirestore(app, FIRESTORE_DB_ID);
export const auth = getAuth(app);

// Persistencia LOCAL: las credenciales/sesión de Firebase Auth sobreviven
// reinicios del navegador sin expirar de forma inesperada (PC y móviles).
const persistenceReady = setPersistence(auth, browserLocalPersistence).catch((e) =>
  console.error("[Auth] No se pudo configurar persistencia LOCAL:", e)
);

/**
 * Autentica el cliente en Firebase Auth con el Custom Token emitido por Express.
 * Debe completarse ANTES de iniciar cualquier listener onSnapshot.
 */
export async function signInFirebaseWithCustomToken(firebaseToken: string): Promise<User> {
  if (!firebaseToken) {
    throw new Error("Token de Firebase Auth ausente.");
  }
  await persistenceReady;
  const credential = await signInWithCustomToken(auth, firebaseToken);
  return credential.user;
}

let reauthInFlight: Promise<{ user: any; firebaseUser: User } | null> | null = null;

/**
 * Valida la sesión contra `/api/auth/me` y garantiza que `auth.currentUser`
 * esté autenticado con el UID del usuario activo (re-autenticando con
 * `signInWithCustomToken` si la sesión de Firebase Auth expiró o cambió).
 * Devuelve `null` únicamente cuando no hay sesión local o el backend la rechazó (401/403).
 */
export function ensureFirebaseAuthSession(
  options: { forceRefresh?: boolean } = {}
): Promise<{ user: any; firebaseUser: User } | null> {
  if (reauthInFlight) return reauthInFlight;

  reauthInFlight = (async () => {
    const localToken = localStorage.getItem("localToken");
    if (!localToken) return null;

    await persistenceReady;
    await auth.authStateReady();

    const res = await fetch("/api/auth/me");
    if (res.status === 401 || res.status === 403) {
      localStorage.removeItem("localToken");
      localStorage.removeItem("currentUser");
      await signOut(auth).catch(() => {});
      return null;
    }

    if (!res.ok) {
      // Ante fallo transitorio del backend (5xx/red), conservar sesión Firebase ya activa si existe.
      if (!options.forceRefresh && auth.currentUser) {
        let cachedUser: any = null;
        try {
          const raw = localStorage.getItem("currentUser");
          cachedUser = raw ? JSON.parse(raw) : null;
        } catch {}
        if (cachedUser && auth.currentUser.uid === cachedUser.id) {
          return { user: cachedUser, firebaseUser: auth.currentUser };
        }
      }
      throw new Error(`No se pudo sincronizar la sesión Firebase (HTTP ${res.status}).`);
    }

    const data = await res.json();
    const backendUser = data?.user;
    const firebaseToken = data?.firebaseToken;
    if (!backendUser?.id) {
      throw new Error("Respuesta inválida de /api/auth/me.");
    }

    localStorage.setItem("currentUser", JSON.stringify(backendUser));

    const needsCustomSignIn =
      Boolean(options.forceRefresh) ||
      !auth.currentUser ||
      auth.currentUser.uid !== String(backendUser.id);

    if (needsCustomSignIn) {
      const fbUser = await signInFirebaseWithCustomToken(firebaseToken);
      return { user: backendUser, firebaseUser: fbUser };
    }

    // Verificar que el ID token actual se pueda renovar; si expiró el refresh token, re-autenticar.
    try {
      await auth.currentUser!.getIdToken();
      return { user: backendUser, firebaseUser: auth.currentUser! };
    } catch {
      const fbUser = await signInFirebaseWithCustomToken(firebaseToken);
      return { user: backendUser, firebaseUser: fbUser };
    }
  })().finally(() => {
    reauthInFlight = null;
  });

  return reauthInFlight;
}

export default app;
