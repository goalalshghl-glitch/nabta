// Firebase adapter: e-mail + password sign-in and Firestore storage under users/{uid}/...
// Loaded on demand so the app still starts offline or without an account.
import { initializeApp, type FirebaseApp } from "firebase/app";
import {
  createUserWithEmailAndPassword, getAuth, onAuthStateChanged, sendPasswordResetEmail,
  signInWithEmailAndPassword, signOut, type Auth, type User
} from "firebase/auth";
import {
  collection, doc, getDocs, getFirestore, query, runTransaction, serverTimestamp,
  Timestamp, where, writeBatch, type Firestore
} from "firebase/firestore";
import type { SyncState } from "../types";
import { mergeSyncStates, unionRows, type CloudCollection, type CloudDoc, type ReadingRow } from "./merge";
import type { ChunkDoc, Remote } from "./engine";
import { firebaseConfig } from "./config";

let app: FirebaseApp, auth: Auth, db: Firestore;
function init() {
  if (!app) {
    app = initializeApp(firebaseConfig!);
    auth = getAuth(app);
    auth.languageCode = "ar";
    db = getFirestore(app);
  }
}

export function watchUser(cb: (u: { uid: string; email: string | null } | null) => void): () => void {
  init();
  return onAuthStateChanged(auth, (u: User | null) => cb(u ? { uid: u.uid, email: u.email } : null));
}
export async function signIn(email: string, password: string) { init(); await signInWithEmailAndPassword(auth, email, password); }
export async function signUp(email: string, password: string) { init(); await createUserWithEmailAndPassword(auth, email, password); }
export async function resetPassword(email: string) { init(); await sendPasswordResetEmail(auth, email); }
export async function logOut() { init(); await signOut(auth); }

const COLS: CloudCollection[] = ["plants", "calibrations", "links", "syncStates", "chunks"];

export function firestoreRemote(uid: string): Remote {
  init();
  const col = (c: CloudCollection) => collection(db, "users", uid, c);
  return {
    async pull(since) {
      const docs: CloudDoc[] = [];
      let maxServerMs: number | null = null;
      for (const c of COLS) {
        const q = since === null ? query(col(c)) : query(col(c), where("u", ">", Timestamp.fromMillis(since)));
        const snap = await getDocs(q);
        snap.forEach(d => {
          const raw = d.data();
          const u = raw.u instanceof Timestamp ? raw.u.toMillis() : null;
          if (u !== null && (maxServerMs === null || u > maxServerMs)) maxServerMs = u;
          const data = c === "chunks"
            ? { deviceId: raw.deviceId, bootId: raw.bootId, rows: JSON.parse(raw.r ?? "[]") as ReadingRow[] }
            : (raw.v as Record<string, unknown>);
          docs.push({ col: c, id: d.id, data });
        });
      }
      return { docs, maxServerMs };
    },
    async put(list) {
      for (let i = 0; i < list.length; i += 400) {
        const batch = writeBatch(db);
        for (const d of list.slice(i, i + 400)) batch.set(doc(col(d.col), d.id), { v: d.data, u: serverTimestamp() });
        await batch.commit();
      }
    },
    async mergeChunk(id, chunk: ChunkDoc) {
      const ref = doc(col("chunks"), id);
      await runTransaction(db, async tx => {
        const cur = await tx.get(ref);
        const old = cur.exists() ? JSON.parse(cur.data().r ?? "[]") as ReadingRow[] : [];
        tx.set(ref, { deviceId: chunk.deviceId, bootId: chunk.bootId, r: JSON.stringify(unionRows(old, chunk.rows)), u: serverTimestamp() });
      });
    },
    async mergeSyncState(state: SyncState) {
      const ref = doc(col("syncStates"), state.deviceId);
      await runTransaction(db, async tx => {
        const cur = await tx.get(ref);
        const merged = mergeSyncStates(cur.exists() ? cur.data().v as SyncState : undefined, state)!;
        tx.set(ref, { v: merged, u: serverTimestamp() });
      });
    }
  };
}


/** Arabic text for Firebase sign-in errors. */
export function authErrorText(e: unknown): string {
  const code = (e as { code?: string })?.code ?? "";
  const map: Record<string, string> = {
    "auth/invalid-email": "البريد الإلكتروني غير صحيح.",
    "auth/missing-password": "اكتب كلمة المرور.",
    "auth/weak-password": "كلمة المرور قصيرة: 6 أحرف على الأقل.",
    "auth/email-already-in-use": "هذا البريد له حساب. اختر «دخول».",
    "auth/invalid-credential": "البريد أو كلمة المرور غير صحيحة.",
    "auth/wrong-password": "البريد أو كلمة المرور غير صحيحة.",
    "auth/user-not-found": "لا يوجد حساب بهذا البريد. اختر «إنشاء حساب».",
    "auth/too-many-requests": "محاولات كثيرة. انتظر قليلًا ثم أعد المحاولة.",
    "auth/network-request-failed": "لا يوجد اتصال بالإنترنت."
  };
  return map[code] ?? "تعذّر تسجيل الدخول. أعد المحاولة.";
}
