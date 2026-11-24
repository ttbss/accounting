/**
 * 資料放哪裡：
 * - 預設：Cloudflare Worker + D1（Cloudflare Access 登入）
 * - drive：使用者自己的 Google 雲端硬碟（Google 登入），用 `vite --mode drive` 開啟
 */
export const DRIVE_MODE = import.meta.env.MODE === "drive";
