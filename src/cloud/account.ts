// Account state for the UI: who is signed in, sync status, and when to sync.
import { clearAllLocalData, getSetting, putSetting } from "../db";
import { firebaseConfig } from "./config";
import { runSync } from "./engine";

export type SyncStatus = "off" | "idle" | "syncing" | "ok" | "offline" | "error";
export interface AccountState { enabled: boolean; ready: boolean; user: { uid: string; email: string | null } | null; status: SyncStatus; lastSyncAt: number | null; guest: boolean }

export const account: AccountState = { enabled: !!firebaseConfig, ready: !firebaseConfig, user: null, status: "off", lastSyncAt: null, guest: false };
type Listener = (why: "auth" | "status" | "data") => void;
const listeners: Listener[] = [];
export const onAccount = (l: Listener) => { listeners.push(l); };
const emit = (why: "auth" | "status" | "data") => listeners.forEach(l => l(why));

let fb: typeof import("./firebase") | null = null;
const load = async () => (fb ??= await import("./firebase"));

let running = false, again = false, timer = 0;

async function syncNow(): Promise<void> {
  if (!account.user || !fb) return;
  if (running) { again = true; return; }
  if (!navigator.onLine) { setStatus("offline"); return; }
  running = true;
  setStatus("syncing");
  try {
    const r = await runSync(fb.firestoreRemote(account.user.uid));
    account.lastSyncAt = Date.now();
    await putSetting("cloud:lastSyncAt", account.lastSyncAt);
    setStatus("ok");
    if (r.changedLocal) emit("data");
  } catch (e) {
    console.warn("sync failed", e);
    setStatus(navigator.onLine ? "error" : "offline");
  } finally {
    running = false;
    if (again) { again = false; void syncNow(); }
  }
}

function setStatus(s: SyncStatus) { account.status = s; emit("status"); }

/** Call after any local change; syncs shortly after the last one. */
export function requestSync(delay = 1500): void {
  if (!account.user) return;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void syncNow(), delay);
}

export async function startAccount(): Promise<void> {
  account.guest = (await getSetting<boolean>("account:guest")) === true;
  account.lastSyncAt = (await getSetting<number>("cloud:lastSyncAt")) ?? null;
  if (!account.enabled) return;
  try {
    await load();
  } catch {
    // Offline on a phone that never loaded the account code: the app works locally.
    account.ready = true; setStatus("offline"); emit("auth"); return;
  }
  fb!.watchUser(async u => {
    if (u) {
      const prev = await getSetting<string>("account:uid");
      if (prev && prev !== u.uid) await clearAllLocalData();          // another person's data must not stay
      await putSetting("account:uid", u.uid);
      account.guest = false;
    }
    account.user = u;
    account.ready = true;
    setStatus(u ? "idle" : "off");
    emit("auth");
    if (u) void syncNow();
  });
  window.addEventListener("online", () => void syncNow());
  window.addEventListener("offline", () => setStatus("offline"));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void syncNow(); });
  window.setInterval(() => { if (document.visibilityState === "visible") void syncNow(); }, 60_000);
}

export async function signIn(email: string, password: string) { await (await load()).signIn(email, password); }
export async function signUp(email: string, password: string) { await (await load()).signUp(email, password); }
export async function resetPassword(email: string) { await (await load()).resetPassword(email); }
export async function authErrorText(e: unknown) { return (await load()).authErrorText(e); }
export const syncNowFromUi = () => syncNow();

export async function continueAsGuest() {
  await putSetting("account:guest", true);
  account.guest = true;
  emit("auth");
}

/** Pushes pending changes if possible, then removes this account's data from this phone. */
export async function signOutAndClear(): Promise<void> {
  if (navigator.onLine) await syncNow();
  await (await load()).logOut();
  await clearAllLocalData();
}
