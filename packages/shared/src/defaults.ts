import type { Account, AccountType, Category, Ledger, TransactionKind } from "./index";

/** 新帳本的預設分類與帳戶（伺服器版和雲端硬碟版共用） */

export const DEFAULT_EXPENSE_CATEGORIES: [string, string][] = [
  ["🍱", "餐飲"],
  ["🚌", "交通"],
  ["🛍️", "購物"],
  ["🏠", "居住"],
  ["💡", "水電網路"],
  ["🎮", "娛樂"],
  ["🏥", "醫療"],
  ["📚", "學習"],
  ["🎁", "人情"],
  ["📦", "其他"],
];

export const DEFAULT_INCOME_CATEGORIES: [string, string][] = [
  ["💼", "薪資"],
  ["🎉", "獎金"],
  ["📈", "投資"],
  ["💰", "其他收入"],
];

export const DEFAULT_SUBCATEGORIES: Record<string, string[]> = {
  餐飲: ["早餐", "午餐", "晚餐", "點心零嘴"],
};

export const DEFAULT_ACCOUNTS: [string, AccountType][] = [
  ["現金", "cash"],
  ["銀行帳戶", "bank"],
  ["信用卡", "credit_card"],
];

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * 建立一本新帳本的所有資料列。id 全部由 ledgerId 推算（規則和伺服器的 seed 相同），
 * 所以兩台裝置同時建立也只會得到同一份，不會重複。
 */
export function buildDefaultLedger(
  ledgerId: string,
  now: number,
): { ledger: Ledger; categories: Category[]; accounts: Account[] } {
  const base = { ledger_id: ledgerId, created_at: now, updated_at: now, deleted_at: null };
  const top: { icon: string; name: string; kind: TransactionKind }[] = [
    ...DEFAULT_EXPENSE_CATEGORIES.map(([icon, name]) => ({ icon, name, kind: "expense" as const })),
    ...DEFAULT_INCOME_CATEGORIES.map(([icon, name]) => ({ icon, name, kind: "income" as const })),
  ];
  const categories: Category[] = [];
  top.forEach((c, i) => {
    const id = `${ledgerId}-cat-${pad(i + 1)}`;
    categories.push({ ...base, id, name: c.name, kind: c.kind, icon: c.icon, sort_order: i, parent_id: null });
    (DEFAULT_SUBCATEGORIES[c.name] ?? []).forEach((name, j) => {
      categories.push({ ...base, id: `${id}-sub-${pad(j + 1)}`, name, kind: c.kind, icon: "", sort_order: j, parent_id: id });
    });
  });
  const accounts: Account[] = DEFAULT_ACCOUNTS.map(([name, type], i) => ({
    ...base,
    id: `${ledgerId}-acc-${pad(i + 1)}`,
    name,
    type,
    initial_balance: 0,
    sort_order: i,
  }));
  return {
    ledger: { id: ledgerId, name: "我的帳本", currency: "TWD", created_at: now, updated_at: now, deleted_at: null },
    categories,
    accounts,
  };
}
