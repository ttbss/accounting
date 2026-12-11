import {
  type Account,
  accountSchema,
  type Category,
  categorySchema,
  type Ledger,
  ledgerSchema,
  type Merchant,
  merchantSchema,
  type Transaction,
  transactionSchema,
} from "@accounting/shared";
import type { z } from "zod";
import { incomingWins } from "./lww";

/**
 * 從原本的版本（Cloudflare / D1）搬資料到雲端硬碟版。這個檔案只有純邏輯，讀寫資料庫在 ledgerFile.ts。
 *
 * 讀得懂兩種檔案：
 * - 原本版本設定頁「匯出全部資料」產生的 JSON（accounting-export）
 * - Cloudflare R2 每天的備份 daily/*.json.gz（accounting-backup，整個資料庫）
 *
 * 匯入規則：
 * - 檔案裡的每一筆照原本的 id 和 updated_at 寫進來，本機已經有更新版本的就不蓋掉，
 *   所以同一個檔案（或更新過的檔案）重複匯入也不會重複或倒退。
 * - 雲端硬碟版原本的帳本會被取代：裡面還沒刪的記帳搬進匯入的帳本，
 *   用到的分類／帳戶／店家跟匯入的同名就合併，沒有同名的就一起搬過去；沒用到的直接刪掉。
 */

export const EXPORT_FORMAT = "accounting-export";
const EXPORT_VERSION = 1;

export interface LedgerData {
  ledger: Ledger;
  accounts: Account[];
  categories: Category[];
  merchants: Merchant[];
  transactions: Transaction[];
}

export type RowTable = "accounts" | "categories" | "merchants" | "transactions";
const ROW_TABLES: RowTable[] = ["accounts", "categories", "merchants", "transactions"];
const SCHEMAS = {
  accounts: accountSchema,
  categories: categorySchema,
  merchants: merchantSchema,
  transactions: transactionSchema,
} as const;

export class ImportError extends Error {}

export function buildExport(data: LedgerData, now: number) {
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, exported_at: new Date(now).toISOString(), ...data };
}

export interface ParsedImport {
  data: LedgerData;
  /** 格式不對、被略過的筆數 */
  skipped: number;
}

/** 讀檔案內容；email 用來在整個資料庫的備份裡找出這個人的帳本 */
export function parseImportFile(raw: unknown, email?: string): ParsedImport {
  if (!raw || typeof raw !== "object") throw new ImportError("看不懂這個檔案");
  const obj = raw as Record<string, unknown>;

  if (obj.format === EXPORT_FORMAT) {
    if (typeof obj.version !== "number" || obj.version > EXPORT_VERSION) throw new ImportError("這個檔案是比較新的版本匯出的，請先更新 App");
    const ledger = ledgerSchema.safeParse(obj.ledger);
    if (!ledger.success) throw new ImportError("檔案裡沒有帳本資料");
    return pickRows(ledger.data, obj);
  }

  if (obj.format === "accounting-backup") {
    const tables = (obj.tables ?? {}) as Record<string, unknown>;
    const ledgers = asArray(tables.ledgers).flatMap((r) => {
      const res = ledgerSchema.safeParse(r);
      return res.success && res.data.deleted_at === null ? [{ ledger: res.data, ownerId: (r as { owner_id?: unknown }).owner_id }] : [];
    });
    let chosen = ledgers;
    if (chosen.length > 1 && email) {
      const users = asArray(tables.users) as { id?: unknown; email?: unknown }[];
      const me = users.find((u) => typeof u.email === "string" && u.email.toLowerCase() === email.toLowerCase());
      chosen = ledgers.filter((l) => me && l.ownerId === me.id);
    }
    if (chosen.length === 0) throw new ImportError(ledgers.length > 1 ? `備份檔裡找不到 ${email ?? "你"} 的帳本` : "備份檔裡沒有帳本");
    if (chosen.length > 1) throw new ImportError(`備份檔裡有 ${chosen.length} 本帳本，目前只能匯入一本`);
    return pickRows(chosen[0]!.ledger, tables);
  }

  throw new ImportError("看不懂這個檔案：請選原本版本「匯出全部資料」的檔案，或 Cloudflare 的備份檔");
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function pickRows(ledger: Ledger, source: Record<string, unknown>): ParsedImport {
  if (ledger.deleted_at !== null) throw new ImportError("這本帳本已經被刪除了");
  let skipped = 0;
  const out = { ledger } as LedgerData;
  for (const t of ROW_TABLES) {
    const schema = SCHEMAS[t] as z.ZodType<{ ledger_id: string }>;
    (out as unknown as Record<RowTable, unknown[]>)[t] = asArray(source[t]).flatMap((r) => {
      if ((r as { ledger_id?: unknown })?.ledger_id !== ledger.id) return []; // 別人的帳本
      const res = schema.safeParse(r);
      if (!res.success) skipped++;
      return res.success ? [res.data] : [];
    });
  }
  return { data: out, skipped };
}

// ── 匯入計畫 ───────────────────────────────────────────────────────────

export interface ImportPlan {
  /** 匯入後使用的帳本 */
  ledger: Ledger;
  /** 要寫進本機的資料（寫入時全部標成還沒上傳） */
  writes: { ledgers: Ledger[]; accounts: Account[]; categories: Category[]; merchants: Merchant[]; transactions: Transaction[] };
  /** 檔案裡的記帳筆數（沒刪除的） */
  importedCount: number;
  /** 雲端硬碟版原本帳本裡搬過去的記帳筆數 */
  movedCount: number;
  /** 這本帳本之前就匯入過了 */
  reimport: boolean;
}

type Row = { id: string; updated_at: number };

/**
 * @param current 雲端硬碟版目前使用的帳本（含已刪除的列）；還沒有就是 null
 * @param local   本機已經有的、跟檔案裡同 id 的資料，用來比較誰比較新
 */
export function planImport(
  current: LedgerData | null,
  incoming: LedgerData,
  local: Record<RowTable | "ledgers", Map<string, Row>>,
  now: number,
): ImportPlan {
  const writes: ImportPlan["writes"] = { ledgers: [], accounts: [], categories: [], merchants: [], transactions: [] };
  const newer = <T extends Row>(table: RowTable | "ledgers", rows: T[]) =>
    rows.filter((r) => incomingWins(local[table].get(r.id), r));

  writes.ledgers.push(...newer("ledgers", [incoming.ledger]));
  for (const t of ROW_TABLES) (writes[t] as Row[]).push(...newer(t, incoming[t] as Row[]));

  const alive = <T extends { deleted_at: number | null }>(rows: T[]) => rows.filter((r) => r.deleted_at === null);
  const importedCount = alive(incoming.transactions).length;
  const reimport = current?.ledger.id === incoming.ledger.id;
  if (!current || reimport) return { ledger: incoming.ledger, writes, importedCount, movedCount: 0, reimport };

  // ── 雲端硬碟版原本的帳本：搬進匯入的帳本後刪掉 ──
  const to = incoming.ledger.id;
  const tombstone = <T extends { deleted_at: number | null; updated_at: number }>(r: T): T => ({ ...r, deleted_at: now, updated_at: now });
  const rehome = <T extends { ledger_id: string; updated_at: number }>(r: T): T => ({ ...r, ledger_id: to, updated_at: now });

  const txs = alive(current.transactions);
  const used = new Set(txs.flatMap((t) => [t.category_id, t.account_id, t.to_account_id, t.merchant_id]).filter((x): x is string => !!x));

  // 帳戶、店家：同名合併
  const remap = new Map<string, string>();
  const byName = <T extends { id: string; name: string; deleted_at: number | null }>(rows: T[]) =>
    new Map(alive(rows).map((r) => [r.name.trim(), r.id]));
  for (const table of ["accounts", "merchants"] as const) {
    const target = byName(incoming[table] as { id: string; name: string; deleted_at: number | null }[]);
    for (const r of alive(current[table] as (Account | Merchant)[])) {
      const match = target.get(r.name.trim());
      if (match) remap.set(r.id, match);
      if (match || !used.has(r.id)) (writes[table] as Row[]).push(tombstone(r));
      else (writes[table] as Row[]).push(rehome(r));
    }
  }

  // 分類：用「收支 + 上層名稱 + 名稱」比對。子分類用到了，它的上層也算用到。
  const catKey = (c: Category, all: Map<string, Category>) =>
    `${c.kind}|${c.parent_id ? (all.get(c.parent_id)?.name.trim() ?? "?") : ""}|${c.name.trim()}`;
  const inCats = new Map(incoming.categories.map((c) => [c.id, c]));
  const curCats = new Map(current.categories.map((c) => [c.id, c]));
  const target = new Map(alive(incoming.categories).map((c) => [catKey(c, inCats), c.id]));
  for (const id of [...used]) {
    const parent = curCats.get(id)?.parent_id;
    if (parent) used.add(parent);
  }
  const ordered = alive(current.categories).sort((a, b) => Number(a.parent_id !== null) - Number(b.parent_id !== null));
  for (const c of ordered) {
    const match = target.get(catKey(c, curCats));
    if (match) remap.set(c.id, match);
    if (match || !used.has(c.id)) writes.categories.push(tombstone(c));
    else writes.categories.push(rehome({ ...c, parent_id: c.parent_id ? (remap.get(c.parent_id) ?? c.parent_id) : null }));
  }

  const m = (id: string | null) => (id ? (remap.get(id) ?? id) : null);
  for (const t of txs) {
    writes.transactions.push(
      rehome({ ...t, category_id: m(t.category_id), account_id: m(t.account_id), to_account_id: m(t.to_account_id), merchant_id: m(t.merchant_id) }),
    );
  }
  writes.ledgers.push(tombstone(current.ledger));

  return { ledger: incoming.ledger, writes, importedCount, movedCount: txs.length, reimport };
}
