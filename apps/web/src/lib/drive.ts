import { AuthExpiredError, OfflineError } from "./api";

/**
 * Google 雲端硬碟 REST API 的精簡用戶端（只用到 drive.file 權限：
 * App 只看得到自己建立的檔案，看不到使用者雲端硬碟裡的其他東西）。
 *
 * access token 跟我們的 Worker 換（/auth/google/token），只放在記憶體裡。
 */

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const FOLDER_MIME = "application/vnd.google-apps.folder";

export interface GoogleUser {
  id: string;
  email: string;
}

interface TokenInfo {
  access_token: string;
  expires_at: number;
  user: GoogleUser;
}

let token: TokenInfo | null = null;

export async function getToken(force = false): Promise<TokenInfo> {
  if (!force && token && token.expires_at - Date.now() > 60_000) return token;
  let res: Response;
  try {
    res = await fetch("/auth/google/token", { method: "POST", credentials: "same-origin" });
  } catch {
    throw new OfflineError();
  }
  if (res.status === 401) {
    token = null;
    throw new AuthExpiredError();
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `登入服務錯誤 (${res.status})`);
  }
  token = (await res.json()) as TokenInfo;
  return token;
}

export async function logout(): Promise<void> {
  token = null;
  await fetch("/auth/google/logout", { method: "POST", credentials: "same-origin" }).catch(() => undefined);
}

export class DriveError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function driveFetch(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const t = await getToken(attempt > 0);
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers: { ...init?.headers, authorization: `Bearer ${t.access_token}` } });
    } catch {
      throw new OfflineError();
    }
    // token 可能剛好過期：強制換新的再試一次
    if (res.status === 401 && attempt === 0) continue;
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new DriveError(res.status, `雲端硬碟錯誤 (${res.status})：${body?.error?.message ?? res.statusText}`);
    }
    return res;
  }
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  /** 每次內容或屬性改變都會變大，用來判斷要不要重新下載 */
  version: string;
  createdTime: string;
  modifiedTime: string;
  appProperties?: Record<string, string>;
}

const FILE_FIELDS = "id,name,mimeType,version,createdTime,modifiedTime,appProperties";

export async function listFiles(q: string, orderBy = "createdTime"): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const params = new URLSearchParams({
      q,
      orderBy,
      pageSize: "1000",
      spaces: "drive",
      fields: `nextPageToken,files(${FILE_FIELDS})`,
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await driveFetch(`${API}/files?${params}`);
    const body = (await res.json()) as { files: DriveFile[]; nextPageToken?: string };
    out.push(...body.files);
    pageToken = body.nextPageToken;
  } while (pageToken);
  return out;
}

export async function createFolder(name: string, appProperties: Record<string, string>): Promise<DriveFile> {
  const res = await driveFetch(`${API}/files?fields=${FILE_FIELDS}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, appProperties }),
  });
  return (await res.json()) as DriveFile;
}

export async function download(fileId: string): Promise<ArrayBuffer> {
  const res = await driveFetch(`${API}/files/${encodeURIComponent(fileId)}?alt=media`);
  return res.arrayBuffer();
}

/** 建立檔案（metadata + 內容一次上傳） */
export async function createFile(
  meta: { name: string; parents: string[]; mimeType: string; appProperties: Record<string, string> },
  content: Blob,
): Promise<DriveFile> {
  const boundary = `accounting-${Math.random().toString(36).slice(2)}`;
  const body = new Blob([
    `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
    `--${boundary}\r\ncontent-type: ${meta.mimeType}\r\n\r\n`,
    content,
    `\r\n--${boundary}--`,
  ]);
  const res = await driveFetch(`${UPLOAD}/files?uploadType=multipart&fields=${FILE_FIELDS}`, {
    method: "POST",
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body,
  });
  return (await res.json()) as DriveFile;
}

export async function getFile(fileId: string): Promise<DriveFile> {
  const res = await driveFetch(`${API}/files/${encodeURIComponent(fileId)}?fields=${FILE_FIELDS}`);
  return (await res.json()) as DriveFile;
}

/** 丟到垃圾桶（不是永久刪除：雲端硬碟會保留 30 天，可以還原） */
export async function trashFile(fileId: string): Promise<void> {
  await driveFetch(`${API}/files/${encodeURIComponent(fileId)}?fields=id`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ trashed: true }),
  });
}

/** 覆寫檔案內容 */
export async function updateFile(fileId: string, content: Blob): Promise<DriveFile> {
  const res = await driveFetch(`${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=${FILE_FIELDS}`, {
    method: "PATCH",
    headers: { "content-type": content.type || "application/octet-stream" },
    body: content,
  });
  return (await res.json()) as DriveFile;
}

// ── 壓縮：記帳資料是 JSON，gzip 後大約剩 1/6 ─────────────────────────────

const canGzip = typeof CompressionStream === "function";

export async function encodeJson(value: unknown): Promise<{ blob: Blob; mimeType: string; ext: string }> {
  const json = new Blob([JSON.stringify(value)], { type: "application/json" });
  if (!canGzip) return { blob: json, mimeType: "application/json", ext: "json" };
  const gz = await new Response(json.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  return { blob: new Blob([gz], { type: "application/gzip" }), mimeType: "application/gzip", ext: "json.gz" };
}

export async function decodeJson(buf: ArrayBuffer): Promise<unknown> {
  const bytes = new Uint8Array(buf);
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!gzipped) return JSON.parse(new TextDecoder().decode(bytes));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return JSON.parse(await new Response(stream).text());
}
