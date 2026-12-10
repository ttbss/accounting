/**
 * 清理舊裝置的檔案（雲端硬碟版）
 *
 * 重裝 App、清除瀏覽器資料或重新登入，都會換一個新的裝置 id、寫一個新的 device-*.json.gz，
 * 舊的檔案就再也沒有人更新，但新裝置第一次同步時還是要下載它。
 *
 * 可以丟掉的舊檔案要同時符合：
 * - 很久沒更新（STALE_AFTER）：還在用的裝置每次記帳都會改寫自己的檔案，不會被誤清；
 * - 這台裝置已經合併過它「目前的版本」：它的內容都已經在這台的資料裡。
 *
 * 真正丟掉之前（driveSync.ts）還會：先把這台的全部資料重寫進自己的檔案，
 * 再確認舊檔的版本沒變，才丟到垃圾桶。兩台舊裝置同時醒來互相清理時，
 * 先寫的那台會讓自己的版本變掉，另一台就不會清它，所以不會兩個都被丟掉。
 */

const DAY = 24 * 60 * 60 * 1000;

/** 多久沒更新算是舊檔 */
export const STALE_AFTER = 30 * DAY;

/** 一天最多清一次（清理前要重寫自己的檔案，不要每次同步都做） */
export const CLEANUP_INTERVAL = DAY;

export interface DeviceFileInfo {
  id: string;
  version: string;
  modifiedTime: string;
}

export function pickStaleDeviceFiles<F extends DeviceFileInfo>(
  others: F[],
  seen: Record<string, string>,
  now: number,
): F[] {
  return others.filter((f) => seen[f.id] === f.version && now - Date.parse(f.modifiedTime) > STALE_AFTER);
}
