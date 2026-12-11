import { shareOrDownload } from "./csv";
import { db, getMeta, type Local, setMeta } from "./db";
import { decodeJson } from "./drive";
import { todayStr } from "./format";
import { buildExport, type ImportPlan, ImportError, type LedgerData, parseImportFile, planImport, type RowTable } from "./migrate";

/** 讀寫資料庫的部分；規則見 migrate.ts */

const ROW_TABLES: RowTable[] = ["accounts", "categories", "merchants", "transactions"];

/** 整本帳本（含已刪除的列，重複匯入時刪除才會跟著過去） */
async function loadLedger(ledgerId: string): Promise<LedgerData | null> {
  const ledger = await db.ledgers.get(ledgerId);
  if (!ledger) return null;
  const strip = <T extends object>(rows: Local<T>[]): T[] => rows.map(({ dirty: _dirty, ...rest }) => rest as T);
  const [accounts, categories, merchants, transactions] = await Promise.all(
    ROW_TABLES.map((t) => (db[t] as unknown as { where(k: string): { equals(v: string): { toArray(): Promise<Local<object>[]> } } }).where("ledger_id").equals(ledgerId).toArray()),
  );
  return {
    ledger: strip([ledger])[0]!,
    accounts: strip(accounts!) as LedgerData["accounts"],
    categories: strip(categories!) as LedgerData["categories"],
    merchants: strip(merchants!) as LedgerData["merchants"],
    transactions: strip(transactions!) as LedgerData["transactions"],
  };
}

/** 原本的版本：把整本帳本存成一個 JSON 檔（搬到雲端硬碟版用） */
export async function exportLedgerFile(ledgerId: string): Promise<{ count: number }> {
  const data = await loadLedger(ledgerId);
  if (!data) throw new Error("找不到帳本");
  const json = JSON.stringify(buildExport(data, Date.now()));
  await shareOrDownload(new File([json], `記帳-全部資料-${todayStr()}.json`, { type: "application/json" }));
  return { count: data.transactions.filter((t) => t.deleted_at === null).length };
}

export interface PreparedImport {
  plan: ImportPlan;
  skipped: number;
}

/** 雲端硬碟版：讀檔、算出要寫什麼（還沒寫入，讓使用者先確認） */
export async function prepareImport(file: File): Promise<PreparedImport> {
  let raw: unknown;
  try {
    raw = await decodeJson(await file.arrayBuffer());
  } catch {
    throw new ImportError("看不懂這個檔案（不是 JSON）");
  }
  const session = await getMeta("session");
  const { data, skipped } = parseImportFile(raw, session?.email);
  const current = session ? await loadLedger(session.ledgerId) : null;

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
  const lookup = async (table: RowTable | "ledgers", keys: string[]) => {
    const rows = await (db[table] as unknown as { bulkGet(k: string[]): Promise<({ id: string; updated_at: number } | undefined)[]> }).bulkGet(keys);
    return new Map(rows.filter((r) => r !== undefined).map((r) => [r.id, r]));
  };
  const local = {
    ledgers: await lookup("ledgers", [data.ledger.id]),
    accounts: await lookup("accounts", ids(data.accounts)),
    categories: await lookup("categories", ids(data.categories)),
    merchants: await lookup("merchants", ids(data.merchants)),
    transactions: await lookup("transactions", ids(data.transactions)),
  };
  return { plan: planImport(current, data, local, Date.now()), skipped };
}

/** 寫入並改用匯入的帳本；之後的同步會把它們上傳到雲端硬碟 */
export async function applyImport(plan: ImportPlan): Promise<void> {
  const dirty = <T extends object>(rows: T[]) => rows.map((r) => ({ ...r, dirty: 1 as const }));
  await db.transaction("rw", [db.ledgers, db.accounts, db.categories, db.merchants, db.transactions, db.meta], async () => {
    await db.ledgers.bulkPut(dirty(plan.writes.ledgers));
    await db.accounts.bulkPut(dirty(plan.writes.accounts));
    await db.categories.bulkPut(dirty(plan.writes.categories));
    await db.merchants.bulkPut(dirty(plan.writes.merchants));
    await db.transactions.bulkPut(dirty(plan.writes.transactions));
    const session = await getMeta("session");
    if (session) await setMeta("session", { ...session, ledgerId: plan.ledger.id, currency: plan.ledger.currency });
  });
}
