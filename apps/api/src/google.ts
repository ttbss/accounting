import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "./env";

/**
 * Google 登入（雲端硬碟版用）
 *
 * 資料放在使用者自己的 Google 雲端硬碟，這個 Worker 不存任何帳務資料，只負責換 token：
 * - /auth/google/login     轉到 Google 同意畫面
 * - /auth/google/callback  用授權碼換 refresh token，加密後放進 httpOnly cookie（伺服器不存）
 * - /auth/google/token     用 cookie 裡的 refresh token 換一個新的 access token 給手機
 * - /auth/google/logout    撤銷 token、清掉 cookie
 *
 * 為什麼不純前端：純前端拿不到 refresh token，access token 一小時就過期，
 * 重新取得要跳視窗，在 iPhone 主畫面的 PWA 裡很不可靠。
 */

const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/drive.file"];
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

const SESSION_COOKIE = "gsession";
const STATE_COOKIE = "gstate";
const COOKIE_PATH = "/auth";

interface SessionPayload {
  /** refresh token */
  rt: string;
  /** Google 帳號 id（sub） */
  sub: string;
  email: string;
}

export const googleAuth = new Hono<{ Bindings: AppEnv }>().basePath("/auth/google");

googleAuth.use("*", async (c, next) => {
  if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET || !c.env.SESSION_SECRET) {
    return c.json({ error: "Google 登入尚未設定" }, 404);
  }
  await next();
});

googleAuth.get("/login", (c) => {
  const state = randomToken();
  setCookie(c, STATE_COOKIE, state, cookieOptions(c.req.url, 600));
  const params = new URLSearchParams({
    client_id: c.env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(c.req.url, c.env),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    // 每次都要求同意，確保拿得到 refresh token
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return c.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

googleAuth.get("/callback", async (c) => {
  const home = appOrigin(c.req.url, c.env);
  const expected = getCookie(c, STATE_COOKIE);
  deleteCookie(c, STATE_COOKIE, { path: COOKIE_PATH });
  const { code, state, error } = c.req.query();
  if (error) return c.redirect(`${home}/?auth_error=${encodeURIComponent(error)}`);
  if (!code || !state || !expected || state !== expected) return c.redirect(`${home}/?auth_error=state`);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: c.env.GOOGLE_CLIENT_ID!,
      client_secret: c.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri(c.req.url, c.env),
      grant_type: "authorization_code",
    }),
  });
  if (!res.ok) {
    console.error("Google token exchange failed", res.status, await res.text());
    return c.redirect(`${home}/?auth_error=exchange`);
  }
  const tokens = (await res.json()) as { refresh_token?: string; id_token?: string; scope?: string };

  // 同意畫面上使用者可以只勾一部分權限；沒給雲端硬碟權限就不能用
  if (!tokens.scope?.split(" ").includes(DRIVE_SCOPE)) return c.redirect(`${home}/?auth_error=drive_scope`);
  if (!tokens.refresh_token || !tokens.id_token) return c.redirect(`${home}/?auth_error=no_refresh_token`);

  // id_token 是直接從 Google 的 token 端點（HTTPS）拿到的，不需要再驗簽章
  const claims = decodeJwtPayload(tokens.id_token);
  if (typeof claims.sub !== "string" || typeof claims.email !== "string") {
    return c.redirect(`${home}/?auth_error=id_token`);
  }

  const session: SessionPayload = { rt: tokens.refresh_token, sub: claims.sub, email: claims.email.toLowerCase() };
  setCookie(c, SESSION_COOKIE, await seal(session, c.env.SESSION_SECRET!), cookieOptions(c.req.url, 400 * 86400));
  return c.redirect(`${home}/`);
});

googleAuth.post("/token", async (c) => {
  const session = await readSession(c.env, getCookie(c, SESSION_COOKIE));
  if (!session) return c.json({ error: "unauthorized" }, 401);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: c.env.GOOGLE_CLIENT_ID!,
      client_secret: c.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: session.rt,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    // invalid_grant = 使用者撤銷了授權、或 refresh token 過期（測試模式 7 天）
    if (body?.error === "invalid_grant") {
      deleteCookie(c, SESSION_COOKIE, { path: COOKIE_PATH });
      return c.json({ error: "unauthorized" }, 401);
    }
    console.error("Google refresh failed", res.status, body);
    return c.json({ error: "Google 暫時無法使用" }, 502);
  }
  const t = (await res.json()) as { access_token: string; expires_in: number };
  c.header("cache-control", "no-store");
  return c.json({
    access_token: t.access_token,
    expires_at: Date.now() + t.expires_in * 1000,
    user: { id: session.sub, email: session.email },
  });
});

googleAuth.post("/logout", async (c) => {
  const session = await readSession(c.env, getCookie(c, SESSION_COOKIE));
  deleteCookie(c, SESSION_COOKIE, { path: COOKIE_PATH });
  if (session) {
    // 撤銷失敗也沒關係，cookie 已經清掉了
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: session.rt }),
    }).catch(() => undefined);
  }
  return c.json({ ok: true });
});

// ── 小工具 ──────────────────────────────────────────────────────────────

/** 本機開發時網頁在 vite（5173），API 在 wrangler（8787），所以 Google 要轉回網頁那邊 */
function appOrigin(reqUrl: string, env: AppEnv): string {
  return (env.APP_ORIGIN?.trim() || new URL(reqUrl).origin).replace(/\/$/, "");
}

function redirectUri(reqUrl: string, env: AppEnv): string {
  return `${appOrigin(reqUrl, env)}/auth/google/callback`;
}

function cookieOptions(reqUrl: string, maxAge: number) {
  const host = new URL(reqUrl).hostname;
  const local = host === "localhost" || host === "127.0.0.1";
  return { path: COOKIE_PATH, httpOnly: true, secure: !local, sameSite: "Lax", maxAge } as const;
}

function randomToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(24)));
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1] ?? "";
  return JSON.parse(new TextDecoder().decode(fromB64url(part))) as Record<string, unknown>;
}

async function readSession(env: AppEnv, cookie: string | undefined): Promise<SessionPayload | null> {
  if (!cookie) return null;
  try {
    return await unseal(cookie, env.SESSION_SECRET!);
  } catch {
    return null; // 被竄改、或 SESSION_SECRET 換過
  }
}

async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-GCM 加密：refresh token 放在瀏覽器 cookie 裡，但只有這個 Worker 解得開 */
async function seal(payload: SessionPayload, secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(payload));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(secret), data));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}

async function unseal(value: string, secret: string): Promise<SessionPayload> {
  const bytes = fromB64url(value);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12) },
    await aesKey(secret),
    bytes.slice(12),
  );
  return JSON.parse(new TextDecoder().decode(pt)) as SessionPayload;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
}
