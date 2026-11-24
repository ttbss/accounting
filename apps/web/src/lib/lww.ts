/**
 * 雲端硬碟版的合併規則（last-writer-wins，逐筆比較）
 *
 * 每台裝置把「自己看到的全部資料」寫成一個檔案；別的裝置讀進來後逐筆合併：
 * updated_at 比較新的贏。時間完全一樣（很少見）時，用內容排序決定，
 * 這樣不管合併順序怎樣，每台裝置最後都會得到一模一樣的資料。
 */

export interface Versioned {
  id: string;
  updated_at: number;
}

/** 別的裝置的這一筆，要不要蓋掉本機的 */
export function incomingWins(local: Versioned | undefined, incoming: Versioned): boolean {
  if (!local) return true;
  if (incoming.updated_at !== local.updated_at) return incoming.updated_at > local.updated_at;
  return canonical(incoming) > canonical(local);
}

/** 依欄位名稱排序後的 JSON（不含本機專用的 dirty），讓不同裝置算出同樣的字串 */
export function canonical(row: object): string {
  const entries = Object.entries(row)
    .filter(([k, v]) => k !== "dirty" && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}
