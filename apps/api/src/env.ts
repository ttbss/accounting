/** wrangler.jsonc 產生的 Env，加上用 `wrangler secret put` / .dev.vars 設定的值。 */
export type AppEnv = Env & {
  /** 例如 myteam.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access 應用程式的 Application Audience (AUD) Tag */
  ACCESS_AUD?: string;
  /** 允許使用的 email，逗號分隔。正式環境必填。 */
  ALLOWED_EMAILS?: string;
  /** 只在 localhost 生效的假登入 email */
  DEV_USER_EMAIL?: string;

  // ── 雲端硬碟版（Google 登入）──
  /** Google Cloud 的 OAuth 用戶端 ID（網頁應用程式） */
  GOOGLE_CLIENT_ID?: string;
  /** OAuth 用戶端密鑰 */
  GOOGLE_CLIENT_SECRET?: string;
  /** 加密登入 cookie 的金鑰，隨便一串夠長的亂數 */
  SESSION_SECRET?: string;
  /** 網頁的網址（本機開發時是 vite 的 http://localhost:5173）；沒設就用請求的網址 */
  APP_ORIGIN?: string;
};

export interface AuthUser {
  id: string;
  email: string;
}

export type HonoEnv = {
  Bindings: AppEnv;
  Variables: { user: AuthUser };
};
