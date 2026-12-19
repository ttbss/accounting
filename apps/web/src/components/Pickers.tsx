import { type KeyboardEvent, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MerchantInfo, NoteInfo } from "../lib/data";
import { useBackLayer } from "../lib/back";
import { toDateStr, todayStr } from "../lib/format";

interface Option {
  text: string;
  /** 最後一次記帳的日期（YYYY-MM-DD），沒用過就是空字串 */
  date: string;
}

interface Group {
  label: string;
  /** 前面的分組都沒有東西時改用這個標題（例如「所有店家」） */
  soloLabel?: string;
  options: Option[];
}

/** 「今天」「昨天」「12/3」，不是今年的加上年份 */
function shortDate(date: string): string {
  if (!date) return "";
  if (date === todayStr()) return "今天";
  if (date === toDateStr(new Date(Date.now() - 86_400_000))) return "昨天";
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return y === new Date().getFullYear() ? `${m}/${d}` : `${y}/${m}/${d}`;
}

// 手機上不要一打開就跳鍵盤，先讓人看最近用過的
const COARSE = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

/**
 * 從用過的文字裡挑一個，或輸入新的（店家、備註共用）。
 * - 沒輸入：依分組列出用過的（呼叫的人已經排好，最近的在上面）。
 * - 輸入文字：用關鍵字篩選；沒有一模一樣的時，可以直接用輸入的文字。
 */
function PickerDialog({
  title,
  noun,
  groups,
  current,
  editCurrent,
  enter,
  maxLength,
  placeholder,
  emptyText,
  createLabel,
  onPick,
  onClose,
}: {
  title: string;
  /** 「店家」「備註」，用在「沒有符合「…」的店家」 */
  noun: string;
  groups: Group[];
  current: string;
  /** true = 打開時輸入框先放目前的文字（方便修改）；改動之前不篩選 */
  editCurrent?: boolean;
  /** 按 Enter：match = 選第一個相符的；typed = 直接用輸入的文字 */
  enter: "match" | "typed";
  maxLength: number;
  placeholder: string;
  /** 什麼都還沒用過時的說明 */
  emptyText: string;
  createLabel: (typed: string) => string;
  onPick: (text: string) => void;
  onClose: () => void;
}) {
  const initial = editCurrent ? current.trim() : "";
  const [q, setQ] = useState(initial);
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

  const typed = q.trim();
  // 帶入目前的文字、還沒改動時，清單照常全部列出
  const filtering = typed !== "" && typed !== initial;
  const needle = typed.toLowerCase();
  const shown = groups.map((g) => ({
    ...g,
    options: filtering ? g.options.filter((o) => o.text.toLowerCase().includes(needle)) : g.options,
  }));
  const matches = shown.flatMap((g) => g.options);
  const exact = typed ? groups.flatMap((g) => g.options).find((o) => o.text === typed) : undefined;
  const canCreate = typed !== "" && !exact;
  /** 按 Enter 會選的那個 */
  const enterPick = !typed
    ? null
    : (exact?.text ?? (enter === "match" && filtering ? (matches[0]?.text ?? typed) : typed));

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (enterPick) onPick(enterPick.slice(0, maxLength));
  }

  const option = (o: Option) => (
    <button
      key={o.text}
      type="button"
      role="option"
      aria-selected={o.text === current.trim()}
      data-active={o.text === enterPick || undefined}
      className="picker-option"
      onClick={() => onPick(o.text)}
    >
      <span className="picker-option-text">{o.text}</span>
      {o.date && <span className="picker-option-date">{shortDate(o.date)}</span>}
    </button>
  );

  const createButton = (
    <button
      type="button"
      className="picker-option picker-create"
      data-active={enterPick === typed || undefined}
      onClick={() => onPick(typed.slice(0, maxLength))}
    >
      <span className="picker-create-plus" aria-hidden>
        ＋
      </span>
      <span className="picker-option-text">{createLabel(typed)}</span>
    </button>
  );

  let anyBefore = false;
  // 放到 body 底下，不受記帳表單的捲動和動畫影響
  return createPortal(
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog picker-dialog" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head dialog-head">
          <button type="button" className="link-btn" onClick={onClose}>
            取消
          </button>
          <h2>{title}</h2>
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
          maxLength={maxLength}
          autoComplete="off"
          autoFocus={!COARSE}
          onFocus={(e) => editCurrent && e.currentTarget.select()}
          placeholder={placeholder}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="picker-list" role="listbox" aria-label={title}>
          {matches.length === 0 ? (
            <>
              <div className="muted picker-empty">{filtering ? `沒有符合「${typed}」的${noun}` : emptyText}</div>
              {canCreate && createButton}
            </>
          ) : (
            <>
              {shown.map((g) => {
                if (g.options.length === 0) return null;
                const label = !anyBefore && g !== shown[0] && g.soloLabel ? g.soloLabel : g.label;
                anyBefore = true;
                return [
                  <div key={`g-${g.label}`} className="picker-group" role="presentation">
                    {label}
                  </div>,
                  ...g.options.map(option),
                ];
              })}
              {canCreate && (
                <>
                  <div className="picker-group" role="presentation">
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

/**
 * 選店家：先列這個（子）分類用過的店家（記帳日期最近的在上面），其他店家接在後面。
 * 沒有相符的店家時可以新增（存檔時才建立）。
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
  const recentIds = categoryId ? (merchants.byCategory.get(categoryId) ?? []) : [];
  const recentDates = categoryId ? merchants.lastDateInCategory.get(categoryId) : undefined;
  const recent: Option[] = recentIds.flatMap((id) => {
    const m = merchants.byId.get(id);
    return m ? [{ text: m.name, date: recentDates?.get(id) ?? "" }] : [];
  });
  const recentSet = new Set(recentIds);
  const others: Option[] = merchants.list
    .filter((m) => !recentSet.has(m.id))
    .map((m) => ({ text: m.name, date: merchants.stats.get(m.id)?.lastDate ?? "" }))
    .sort((a, b) => b.date.localeCompare(a.date));
  const count = merchants.list.length;
  return (
    <PickerDialog
      title="選擇店家"
      noun="店家"
      groups={[
        { label: categoryLabel ? `在「${categoryLabel}」用過` : "這個分類用過", options: recent },
        { label: "其他店家", soloLabel: "店家", options: others },
      ]}
      current={current}
      enter="match"
      maxLength={100}
      placeholder={count ? `搜尋或輸入新店家（共 ${count} 個）` : "輸入店家名稱"}
      emptyText="還沒有店家。在上面輸入店家名稱就能新增，存檔後會加進店家清單。"
      createLabel={(t) => `新增店家「${t}」`}
      onPick={onPick}
      onClose={onClose}
    />
  );
}

/**
 * 選備註：先列表單上選的店家用過的備註（記帳日期最近的在上面），其他用過的備註接在後面。
 * 沒選店家時直接列全部用過的備註。
 * 打開時輸入框帶著目前的備註，可以直接修改。
 */
export function NotePicker({
  notes,
  merchantId,
  merchantLabel,
  transfer,
  current,
  onPick,
  onClose,
}: {
  notes: NoteInfo;
  /** 表單上選的店家（還沒建立的新店家是 null） */
  merchantId: string | null;
  merchantLabel?: string;
  /** 轉帳：列轉帳用過的備註 */
  transfer: boolean;
  current: string;
  onPick: (note: string) => void;
  onClose: () => void;
}) {
  const used = transfer ? notes.transfer : merchantId ? (notes.byMerchant.get(merchantId) ?? []) : [];
  const recent: Option[] = used.map((n) => ({ text: n.note, date: n.date }));
  const recentSet = new Set(recent.map((o) => o.text));
  const others: Option[] = notes.all.filter((n) => !recentSet.has(n.note)).map((n) => ({ text: n.note, date: n.date }));
  return (
    <PickerDialog
      title="備註"
      noun="備註"
      groups={[
        {
          label: transfer ? "轉帳用過" : merchantLabel ? `在「${merchantLabel}」用過` : "這個店家用過",
          options: recent,
        },
        { label: "其他備註", soloLabel: "用過的備註", options: others },
      ]}
      current={current}
      editCurrent
      enter="typed"
      maxLength={500}
      placeholder="搜尋或輸入備註"
      emptyText="還沒有記過備註。在上面輸入就好。"
      createLabel={(t) => `使用「${t}」`}
      onPick={onPick}
      onClose={onClose}
    />
  );
}
