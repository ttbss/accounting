import {
  accountSchema,
  buildDefaultLedger,
  categorySchema,
  ledgerSchema,
  merchantSchema,
  transactionSchema,
} from "@accounting/shared";
import type { z } from "zod";
import { clearLocalData, db, type DriveMeta, getMeta, type Local, setMeta } from "./db";
import {
  createFile,
  createFolder,
  decodeJson,
  download,
  DriveError,
  type DriveFile,
  encodeJson,
  FOLDER_MIME,
  getFile,
  getToken,
  listFiles,
  trashFile,
  updateFile,
} from "./drive";
import { CLEANUP_INTERVAL, pickStaleDeviceFiles } from "./driveCleanup";
import { newId } from "./format";
import { incomingWins, type Versioned } from "./lww";

/**
 * 雲端硬碟版的同步
 *
 * 雲端硬碟「記帳本」資料夾裡，每台裝置各有一個檔案 device-<id>.json.gz，
 * 內容是那台裝置看到的「全部資料」。每台裝置只寫自己的檔案，所以永遠不會互相覆蓋；
 * 讀的時候把其他裝置的檔案逐筆合併（updated_at 新的贏，見 lww.ts）。
 *
 * 一次同步：
 * 1. 找到（或建立）資料夾
 * 2. 下載其他裝置有變動的檔案，合併進手機
 * 3. 第一次使用、資料夾裡什麼都沒有 → 建立預設帳本
 * 4. 手機上有還沒上傳的修改 → 把全部資料寫進自己的檔案
 * 5. 一天一次：把很久沒更新、內容都已經合併過的舊裝置檔案丟到垃圾桶（見 driveCleanup.ts）
 */

const APP = "accounting";
const FORMAT = 1;
const FOLDER_NAME = "記帳本";

const TABLES = {
  ledgers: ledgerSchema,
  accounts: accountSchema,
  categories: categorySchema,
  merchants: merchantSchema,
  transactions: transactionSchema,
} as const;
type TableName = keyof typeof TABLES;
const TABLE_NAMES = Object.keys(TABLES) as TableName[];

type DeviceFile = { app: typeof APP; format: number; deviceId: string; writtenAt: number } & {
  [K in TableName]: z.infer<(typeof TABLES)[K]>[];
};

type AnyRow = Local<Versioned>;

export async function driveSyncOnce(): Promise<void> {
  const { user } = await getToken();

  // 換了 Google 帳號：清掉手機上前一個人的資料
  const session = await getMeta("session");
  if (session && session.userId !== user.id) await clearLocalData();

  const meta = await ensureDriveMeta();
  const others = await pullOthers(meta);
  const ledgerId = await ensureLedger(meta);

  const ledger = await db.ledgers.get(ledgerId);
  await setMeta("session", { userId: user.id, email: user.email, ledgerId, currency: ledger?.currency ?? "TWD" });

  await pushOwn(meta);
  await cleanupOldDevices(meta, others);
}

/** 第一次同步：找到使用者雲端硬碟裡的「記帳本」資料夾，沒有就建一個 */
async function ensureDriveMeta(): Promise<DriveMeta> {
  const existing = await getMeta("drive");
  if (existing) return existing;
  const folders = await listFiles(
    `appProperties has { key='${APP}' and value='root' } and mimeType='${FOLDER_MIME}' and trashed=false`,
  );
  // 兩台裝置同時第一次使用可能各建一個；大家都用最早建立的那個
  const folder = folders[0] ?? (await createFolder(FOLDER_NAME, { [APP]: "root" }));
  const meta: DriveMeta = { folderId: folder.id, deviceId: newId(), ownFileId: null, seen: {} };
  await setMeta("drive", meta);
  return meta;
}

/** 下載並合併其他裝置的檔案；回傳資料夾裡其他裝置的檔案清單 */
async function pullOthers(meta: DriveMeta): Promise<DriveFile[]> {
  const files = await listFiles(`'${meta.folderId}' in parents and trashed=false`);
  const devices = files.filter((f) => f.appProperties?.[APP] === "device" && f.id !== meta.ownFileId);

  for (const f of devices) {
    if (meta.seen[f.id] === f.version) continue;
    const data = parseDeviceFile(await decodeJson(await download(f.id)));
    if (!data) {
      console.warn(`略過看不懂的檔案 ${f.name}`);
      continue;
    }
    await db.transaction("rw", [db.ledgers, db.accounts, db.categories, db.merchants, db.transactions, db.meta], async () => {
      for (const t of TABLE_NAMES) await mergeInto(t, data[t]);
      meta.seen[f.id] = f.version;
      await setMeta("drive", meta);
    });
  }

  // 被刪掉的檔案不用再記
  const alive = new Set(devices.map((f) => f.id));
  for (const id of Object.keys(meta.seen)) if (!alive.has(id)) delete meta.seen[id];
  await setMeta("drive", meta);
  return devices;
}

/** 檢查格式；不合格的單筆直接略過，不要讓一筆壞資料弄壞整個 App */
function parseDeviceFile(raw: unknown): DeviceFile | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.app !== APP || typeof obj.format !== "number" || obj.format > FORMAT) return null;
  const out = { app: APP, format: obj.format, deviceId: String(obj.deviceId), writtenAt: Number(obj.writtenAt) } as DeviceFile;
  for (const t of TABLE_NAMES) {
    const rows = Array.isArray(obj[t]) ? (obj[t] as unknown[]) : [];
    const schema = TABLES[t] as z.ZodType;
    (out as Record<TableName, unknown[]>)[t] = rows.flatMap((r) => {
      const res = schema.safeParse(r);
      return res.success ? [res.data] : [];
    });
  }
  return out;
}

async function mergeInto(table: TableName, incoming: Versioned[]): Promise<void> {
  if (incoming.length === 0) return;
  const t = db[table] as unknown as {
    bulkGet(keys: string[]): Promise<(AnyRow | undefined)[]>;
    bulkPut(rows: AnyRow[]): Promise<unknown>;
  };
  const local = await t.bulkGet(incoming.map((r) => r.id));
  const winners = incoming.filter((row, i) => incomingWins(local[i], row)).map((row) => ({ ...row, dirty: 0 as const }));
  if (winners.length > 0) await t.bulkPut(winners);
}

/** 資料夾裡還沒有帳本（第一次使用）→ 建立預設帳本、分類和帳戶 */
async function ensureLedger(meta: DriveMeta): Promise<string> {
  const ledgers = await db.ledgers.toArray();
  const alive = ledgers.filter((l) => l.deleted_at === null).sort((a, b) => a.created_at - b.created_at);
  if (alive[0]) return alive[0].id;

  // id 由資料夾推算：兩台裝置同時建立也會得到同一份資料，合併後不會重複
  const seed = buildDefaultLedger(`d-${meta.folderId}`, Date.now());
  await db.transaction("rw", [db.ledgers, db.accounts, db.categories], async () => {
    await db.ledgers.put({ ...seed.ledger, dirty: 1 });
    await db.categories.bulkPut(seed.categories.map((c) => ({ ...c, dirty: 1 as const })));
    await db.accounts.bulkPut(seed.accounts.map((a) => ({ ...a, dirty: 1 as const })));
  });
  return seed.ledger.id;
}

/**
 * 有還沒上傳的修改，就把手機上的全部資料寫進這台裝置的檔案。
 * force：沒有修改也照寫（清理舊檔前，要確定自己的檔案包含剛合併進來的資料）
 */
async function pushOwn(meta: DriveMeta, force = false): Promise<void> {
  const snapshot = {} as Record<TableName, AnyRow[]>;
  for (const t of TABLE_NAMES) snapshot[t] = (await db[t].toArray()) as AnyRow[];
  const dirty = TABLE_NAMES.flatMap((t) => snapshot[t].filter((r) => r.dirty === 1).map((r) => ({ t, id: r.id, at: r.updated_at })));
  if (dirty.length === 0 && !force) return;

  const strip = (rows: AnyRow[]) => rows.map(({ dirty: _dirty, ...rest }) => rest);
  const file = {
    app: APP,
    format: FORMAT,
    deviceId: meta.deviceId,
    writtenAt: Date.now(),
    ...Object.fromEntries(TABLE_NAMES.map((t) => [t, strip(snapshot[t])])),
  };
  const { blob, mimeType, ext } = await encodeJson(file);

  let written;
  try {
    if (!meta.ownFileId) throw new DriveError(404, "not created yet");
    written = await updateFile(meta.ownFileId, blob);
  } catch (err) {
    // 還沒建立過，或被使用者從雲端硬碟刪掉了 → 建一個新的
    if (!(err instanceof DriveError) || err.status !== 404) throw err;
    written = await createFile(
      {
        name: `device-${meta.deviceId}.${ext}`,
        parents: [meta.folderId],
        mimeType,
        appProperties: { [APP]: "device", deviceId: meta.deviceId },
      },
      blob,
    );
  }
  meta.ownFileId = written.id;
  await setMeta("drive", meta);

  // 標記為已同步。上傳期間使用者又改了的（updated_at 變了），保持 dirty 下次再送。
  await db.transaction("rw", [db.ledgers, db.accounts, db.categories, db.merchants, db.transactions], async () => {
    for (const d of dirty) {
      const table = db[d.t] as unknown as { get(id: string): Promise<AnyRow | undefined>; update(id: string, c: object): Promise<number> };
      const current = await table.get(d.id);
      if (current && current.updated_at === d.at) await table.update(d.id, { dirty: 0 });
    }
  });
}

/**
 * 把舊裝置的檔案丟到垃圾桶（規則見 driveCleanup.ts）。
 * 只是省下載量，失敗了不影響同步，下次再試。
 */
async function cleanupOldDevices(meta: DriveMeta, others: DriveFile[]): Promise<void> {
  const now = Date.now();
  if (meta.lastCleanupAt && now - meta.lastCleanupAt < CLEANUP_INTERVAL) return;
  meta.lastCleanupAt = now;
  await setMeta("drive", meta);

  const stale = pickStaleDeviceFiles(others, meta.seen, now);
  if (stale.length === 0) return;
  try {
    // 先確定自己的檔案（在雲端上）包含這些舊檔的內容，丟掉它們才不會少資料
    await pushOwn(meta, true);
    for (const f of stale) {
      // 版本變了：那台裝置其實還在用，或是內容還沒合併過，不要動
      const current = await getFile(f.id);
      if (current.version !== meta.seen[f.id]) continue;
      await trashFile(f.id);
      delete meta.seen[f.id];
      await setMeta("drive", meta);
    }
  } catch (err) {
    console.warn("清理舊裝置的檔案失敗，明天再試", err);
  }
}

export function driveFolderUrl(folderId: string): string {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}
