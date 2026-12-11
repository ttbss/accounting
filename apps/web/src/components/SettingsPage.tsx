import { type ChangeEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api, AuthExpiredError, OfflineError, relogin } from "../lib/api";
import { exportCsv } from "../lib/csv";
import { usePendingCount } from "../lib/data";
import { useLiveQuery } from "dexie-react-hooks";
import { clearLocalData, db, getMeta, type Session } from "../lib/db";
import { logout } from "../lib/drive";
import { driveFolderUrl } from "../lib/driveSync";
import { applyImport, exportLedgerFile, prepareImport } from "../lib/ledgerFile";
import { ImportError } from "../lib/migrate";
import { DRIVE_MODE } from "../lib/mode";
import { relativeTime } from "../lib/format";
import { syncNow } from "../lib/sync";
import { loadTheme, saveTheme, type ThemePref } from "../lib/theme";
import {
  IconArchive,
  IconCloud,
  IconExternal,
  IconLogout,
  IconSheet,
  IconStore,
  IconSync,
  IconTag,
  IconTheme,
  IconUpload,
  IconWallet,
} from "./icons";
import { Segmented, toast, useLastSyncAt, useSyncState, useTick } from "./ui";

export function SettingsPage({ session, onOpen }: { session: Session; onOpen: (p: "categories" | "accounts" | "merchants") => void }) {
  const state = useSyncState();
  const pending = usePendingCount() ?? 0;
  const lastSyncAt = useLastSyncAt();
  useTick();

  const [backup, setBackup] = useState<{ uploaded: string; bytes: number } | null | "unknown">("unknown");
  const [backingUp, setBackingUp] = useState(false);
  const [theme, setTheme] = useState<ThemePref>(loadTheme);
  const driveMeta = useLiveQuery(() => (DRIVE_MODE ? getMeta("drive") : undefined));
  // 管理清單右邊顯示的數量（不含已刪除的）
  const counts = useLiveQuery(async () => {
    const alive = (rows: { deleted_at: number | null }[]) => rows.filter((r) => r.deleted_at === null).length;
    const [categories, accounts, merchants] = await Promise.all([
      db.categories.where("ledger_id").equals(session.ledgerId).toArray(),
      db.accounts.where("ledger_id").equals(session.ledgerId).toArray(),
      db.merchants.where("ledger_id").equals(session.ledgerId).toArray(),
    ]);
    return { categories: alive(categories), accounts: alive(accounts), merchants: alive(merchants) };
  }, [session.ledgerId]);

  const loadBackup = useCallback(async () => {
    try {
      const { latest } = await api.latestBackup();
      setBackup(latest);
    } catch {
      setBackup("unknown");
    }
  }, []);

  useEffect(() => {
    if (!DRIVE_MODE) void loadBackup();
  }, [loadBackup]);

  async function onLogout() {
    const warn =
      pending > 0
        ? `還有 ${pending} 筆沒同步到雲端硬碟，登出後會遺失。確定要登出嗎？`
        : "登出後，這台裝置上的資料會清除（雲端硬碟裡的不受影響）。確定要登出嗎？";
    if (!window.confirm(warn)) return;
    await logout();
    await clearLocalData();
    window.location.reload();
  }

  async function backupNow() {
    setBackingUp(true);
    try {
      await syncNow(); // 先把手機上的資料送上去，備份才完整
      await api.backupNow();
      toast("備份完成");
      await loadBackup();
    } catch (err) {
      if (err instanceof OfflineError) toast("沒有網路，無法備份");
      else if (err instanceof AuthExpiredError) relogin();
      else toast(`備份失敗：${err instanceof Error ? err.message : err}`);
    } finally {
      setBackingUp(false);
    }
  }

  async function onExport() {
    const { count } = await exportCsv(session.ledgerId);
    toast(`已匯出 ${count} 筆`);
  }

  async function onExportAll() {
    try {
      const { count } = await exportLedgerFile(session.ledgerId);
      toast(`已匯出 ${count} 筆記帳和所有設定`);
    } catch (err) {
      toast(`匯出失敗：${err instanceof Error ? err.message : err}`);
    }
  }

  const importInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  async function onImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // 同一個檔案可以再選一次
    if (!file) return;
    setImporting(true);
    try {
      const { plan, skipped } = await prepareImport(file);
      const lines = [`要匯入「${plan.ledger.name}」：${plan.importedCount} 筆記帳，以及分類、帳戶和店家。`];
      if (plan.reimport) lines.push("這本帳本之前匯入過，只會更新檔案裡比較新的資料。");
      else if (plan.movedCount > 0)
        lines.push(`目前帳本裡的 ${plan.movedCount} 筆記帳會一起搬進去（同名的分類、帳戶、店家會合併）。`);
      else lines.push("目前的空白帳本會被取代。");
      if (skipped > 0) lines.push(`有 ${skipped} 筆格式不對，會略過。`);
      if (!window.confirm(`${lines.join("\n")}\n\n確定要匯入嗎？`)) return;
      await applyImport(plan);
      toast("匯入完成，正在上傳到雲端硬碟");
      void syncNow();
    } catch (err) {
      toast(err instanceof ImportError ? err.message : `匯入失敗：${err instanceof Error ? err.message : err}`);
    } finally {
      setImporting(false);
    }
  }


  const sync = syncStatus(state, pending, lastSyncAt);

  return (
    <div className="page settings">
      <header className="page-header">
        <h1 className="page-title">設定</h1>
      </header>

      <section className="card profile-card">
        <div className="profile-main">
          <span className="avatar" aria-hidden>
            {session.email.slice(0, 1).toUpperCase()}
          </span>
          <div className="grow">
            <div className="profile-email ellipsis">{session.email}</div>
            <div className="profile-sub">{DRIVE_MODE ? "Google 帳號・資料存在你的雲端硬碟" : "資料存在 Cloudflare，每天自動備份"}</div>
          </div>
        </div>
        <div className="profile-sync">
          <span className="status-dot" data-tone={sync.tone} aria-hidden />
          <div className="grow">
            <div className="status-title">{sync.title}</div>
            <div className="sub ellipsis">{sync.detail}</div>
          </div>
          {state.kind === "auth" ? (
            <button className="btn small primary" onClick={relogin}>
              重新登入
            </button>
          ) : (
            <button
              className={`round-btn${state.kind === "syncing" ? " spinning" : ""}`}
              disabled={state.kind === "syncing"}
              onClick={() => void syncNow()}
              aria-label="立即同步"
            >
              <IconSync />
            </button>
          )}
        </div>
      </section>

      <div className="section-title">資料</div>
      <div className="card list">
        {DRIVE_MODE ? (
          <SettingRow
            icon={<IconCloud />}
            tone="blue"
            title="雲端硬碟資料夾"
            sub="資料只存在你自己的雲端硬碟"
            href={driveMeta ? driveFolderUrl(driveMeta.folderId) : undefined}
            right={<span className="chev-icon"><IconExternal /></span>}
          />
        ) : (
          <SettingRow
            icon={<IconCloud />}
            tone="blue"
            title="雲端備份"
            sub={
              backup === "unknown"
                ? "連上網路後可查看"
                : backup
                  ? `上次備份：${relativeTime(Date.parse(backup.uploaded))}`
                  : "還沒有備份"
            }
            right={
              <button className="btn small" disabled={backingUp} onClick={backupNow}>
                {backingUp ? "備份中…" : "立即備份"}
              </button>
            }
          />
        )}
        <SettingRow icon={<IconSheet />} tone="green" title="匯出 CSV" sub="所有記帳紀錄，可用 Excel 開啟" onClick={onExport} />
        {DRIVE_MODE ? (
          <SettingRow
            icon={<IconUpload />}
            tone="teal"
            title={importing ? "匯入中…" : "從原本的版本匯入"}
            sub="匯出的資料檔或 Cloudflare 備份檔"
            disabled={importing}
            onClick={() => importInput.current?.click()}
          />
        ) : (
          <SettingRow icon={<IconArchive />} tone="teal" title="匯出全部資料" sub="可以搬到雲端硬碟版" onClick={onExportAll} />
        )}
      </div>
      {DRIVE_MODE && (
        <input ref={importInput} type="file" accept=".json,.gz,application/json,application/gzip" hidden onChange={onImportFile} />
      )}

      <div className="section-title">管理</div>
      <div className="card list">
        <SettingRow icon={<IconTag />} tone="orange" title="分類" value={counts?.categories} onClick={() => onOpen("categories")} />
        <SettingRow icon={<IconWallet />} tone="yellow" title="帳戶" value={counts?.accounts} onClick={() => onOpen("accounts")} />
        <SettingRow icon={<IconStore />} tone="pink" title="店家" value={counts?.merchants} onClick={() => onOpen("merchants")} />
      </div>

      <div className="section-title">外觀</div>
      <div className="card theme-card">
        <SettingRow icon={<IconTheme />} tone="purple" title="主題" sub="只套用在這台裝置" />
        <div className="theme-picker">
          <Segmented
            full
            value={theme}
            onChange={(t) => {
              setTheme(t);
              saveTheme(t);
            }}
            options={[
              { value: "system", label: "跟隨系統" },
              { value: "light", label: "淺色" },
              { value: "dark", label: "深色" },
            ]}
          />
        </div>
      </div>

      {DRIVE_MODE && (
        <>
          <div className="section-title">帳號</div>
          <div className="card list">
            <SettingRow icon={<IconLogout />} tone="red" title="登出" danger onClick={onLogout} />
          </div>
        </>
      )}

      {DRIVE_MODE && (
        <footer className="settings-footer">
          <a href="/privacy">隱私權政策</a>
        </footer>
      )}
    </div>
  );
}

type Tone = "blue" | "green" | "teal" | "orange" | "yellow" | "pink" | "purple" | "red";

/** 設定清單的一列：左邊彩色圓章，右邊預設是「›」；有 onClick 是按鈕、有 href 是連結 */
function SettingRow({
  icon,
  tone,
  title,
  sub,
  value,
  right,
  onClick,
  href,
  disabled,
  danger,
}: {
  icon: ReactNode;
  tone: Tone;
  title: string;
  sub?: string;
  value?: number;
  right?: ReactNode;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  danger?: boolean;
}) {
  const body = (
    <>
      <span className="row-badge" data-tone={tone} aria-hidden>
        {icon}
      </span>
      <div className="grow">
        <div className={danger ? "row-title danger-text" : "row-title"}>{title}</div>
        {sub && <div className="sub ellipsis">{sub}</div>}
      </div>
      {value !== undefined && <span className="value">{value}</span>}
      {right ?? ((onClick || href) && !danger && <span className="chev">›</span>)}
    </>
  );
  if (href) {
    return (
      <a className="list-row" href={href} target="_blank" rel="noreferrer">
        {body}
      </a>
    );
  }
  if (onClick) {
    return (
      <button className="list-row" disabled={disabled} onClick={onClick}>
        {body}
      </button>
    );
  }
  return <div className="list-row">{body}</div>;
}

/** 個人卡片下方的同步狀態：一個色點 + 一行標題 + 一行說明 */
function syncStatus(
  state: ReturnType<typeof useSyncState>,
  pending: number,
  lastSyncAt: number | null | undefined,
): { tone: "ok" | "pending" | "busy" | "bad" | "idle"; title: string; detail: string } {
  const last = lastSyncAt ? `上次同步：${relativeTime(lastSyncAt)}` : "尚未同步";
  switch (state.kind) {
    case "syncing":
      return { tone: "busy", title: "同步中…", detail: last };
    case "offline":
      return { tone: "idle", title: "目前離線", detail: "有網路時會自動同步" };
    case "auth":
      return { tone: "bad", title: "登入已過期", detail: "重新登入後就會繼續同步" };
    case "error":
      return { tone: "bad", title: "同步失敗", detail: state.message };
    default:
      return pending > 0
        ? { tone: "pending", title: `${pending} 筆還沒同步`, detail: last }
        : { tone: "ok", title: "所有資料都已在雲端", detail: last };
  }
}
