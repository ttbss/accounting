import { type KeyboardEvent, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MerchantInfo } from "../lib/data";
import { useBackLayer } from "../lib/back";
import { toDateStr, todayStr } from "../lib/format";

interface Option {
  name: string;
  /** 最後一次記帳的日期（YYYY-MM-DD），沒用過就是空字串 */
  date: string;
}

/** 「今天」「昨天」「12/3」，不是今年的加上年份 */
function shortDate(date: string): string {
  if (!date) return "";
  if (date === todayStr()) return "今天";
  if (date === toDateStr(new Date(Date.now() - 86_400_000))) return "昨天";
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return y === new Date().getFullYear() ? `${m}/${d}` : `${y}/${m}/${d}`;
}

// 手機上不要一打開就跳鍵盤，先讓人看最近用過的店家
const COARSE = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

/**
 * 選店家的對話框。
 * - 沒輸入：先列這個（子）分類用過的店家（記帳日期最近的在上面），其他店家接在後面。
 * - 輸入文字：用關鍵字找店家；沒有一模一樣的名稱時，可以用輸入的文字新增店家（存檔時才建立）。
 */
export function MerchantPicker({
  merchants,
  categoryId,
  categoryLabel,
  current,
  onPick,
  onClose,
}: {
  merchants: MerchantInfo;
  categoryId: string | null;
  /** 分類名稱，顯示成「在「早餐」用過」 */
  categoryLabel?: string;
  current: string;
  onPick: (name: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  // 手機按返回 = 只關掉這個對話框
  useBackLayer(true, onClose);
  // Esc 只關掉這個對話框，不要連後面的記帳表單一起關
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const recentIds = categoryId ? (merchants.byCategory.get(categoryId) ?? []) : [];
  const recentDates = categoryId ? merchants.lastDateInCategory.get(categoryId) : undefined;
  const recent: Option[] = recentIds.flatMap((id) => {
    const m = merchants.byId.get(id);
    return m ? [{ name: m.name, date: recentDates?.get(id) ?? "" }] : [];
  });
  const recentSet = new Set(recentIds);
  const others: Option[] = merchants.list
    .filter((m) => !recentSet.has(m.id))
    .map((m) => ({ name: m.name, date: merchants.stats.get(m.id)?.lastDate ?? "" }))
    .sort((a, b) => b.date.localeCompare(a.date));

  const typed = q.trim();
  const needle = typed.toLowerCase();
  const match = (o: Option) => !needle || o.name.toLowerCase().includes(needle);
  const top = recent.filter(match);
  const rest = others.filter(match);
  const exact = typed ? [...top, ...rest].find((o) => o.name === typed) : undefined;
  const canCreate = typed !== "" && !exact;
  const noMatch = top.length + rest.length === 0;
  /** 按 Enter 會選的那個：名稱完全一樣的 → 第一個相符的 → 新增 */
  const enterPick = typed ? (exact?.name ?? top[0]?.name ?? rest[0]?.name ?? typed) : null;

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (enterPick) onPick(enterPick.slice(0, 100));
  }

  const option = (o: Option) => (
    <button
      key={o.name}
      type="button"
      role="option"
      aria-selected={o.name === current.trim()}
      data-active={o.name === enterPick || undefined}
      className="merchant-option"
      onClick={() => onPick(o.name)}
    >
      <span className="merchant-option-name">{o.name}</span>
      {o.date && <span className="merchant-option-date">{shortDate(o.date)}</span>}
    </button>
  );

  const createButton = (
    <button
      type="button"
      className="merchant-option merchant-create"
      data-active={enterPick === typed && noMatch ? true : undefined}
      onClick={() => onPick(typed.slice(0, 100))}
    >
      <span className="merchant-create-plus" aria-hidden>
        ＋
      </span>
      <span className="merchant-option-name">新增店家「{typed}」</span>
    </button>
  );

  // 放到 body 底下，不受記帳表單的捲動和動畫影響
  return createPortal(
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className="dialog merchant-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="選擇店家"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-head dialog-head">
          <button type="button" className="link-btn" onClick={onClose}>
            取消
          </button>
          <h2>選擇店家</h2>
          {current.trim() ? (
            <button type="button" className="link-btn" onClick={() => onPick("")}>
              不填
            </button>
          ) : (
            <span style={{ width: 32 }} />
          )}
        </div>
        <input
          className="input"
          type="search"
          enterKeyHint="done"
          maxLength={100}
          autoComplete="off"
          autoFocus={!COARSE}
          placeholder={merchants.list.length ? `搜尋或輸入新店家（共 ${merchants.list.length} 個）` : "輸入店家名稱"}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="merchant-list" role="listbox" aria-label="店家">
          {noMatch ? (
            <>
              <div className="muted merchant-empty">
                {typed
                  ? `沒有符合「${typed}」的店家`
                  : "還沒有店家。在上面輸入店家名稱就能新增，存檔後會加進店家清單。"}
              </div>
              {canCreate && createButton}
            </>
          ) : (
            <>
              {top.length > 0 && (
                <div className="merchant-group" role="presentation">
                  {categoryLabel ? `在「${categoryLabel}」用過` : "這個分類用過"}
                </div>
              )}
              {top.map(option)}
              {rest.length > 0 && (
                <div className="merchant-group" role="presentation">
                  {top.length > 0 ? "其他店家" : typed ? "相符的店家" : "所有店家"}
                </div>
              )}
              {rest.map(option)}
              {canCreate && (
                <>
                  <div className="merchant-group" role="presentation">
                    都不是？
                  </div>
                  {createButton}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
