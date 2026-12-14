/* 设置面板共用构件：折叠分组 / 结果提示 / 底部动作栏。
 *
 * 八个面板原先各抄一份 `<details class="sec">`、`.test-result`、`.pane-foot` 标记，
 * 调一次标题层级或间距要改八遍，漏一处同一面板里就出现两种节奏。这里只收敛标记，
 * 不改类名与 data-sec —— 样式与折叠状态持久化仍完全依赖原有的 class / 属性。
 */

import type { MouseEventHandler, ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * 表单面板的异步回填守卫。
 *
 * 面板一挂载就发 GET /api/prefs，用户完全可能在响应回来前就开始输入。
 * 旧实现拿到数据后无条件 `setForm(next)` + `setSaved(...)`，会把用户刚敲的内容
 * 整块覆盖、改动静默丢失（浏览器实测：拨「每天自动生成」后 checked 被弹回、
 * 不进脏态，保存按钮仍是禁用的）。而且时序一变就复现，属于典型的隐性竞态。
 *
 * 用法：
 *   const guard = useFormLoadGuard();
 *   每次用户输入 → guard.mark()
 *   load() 回填   → guard.apply(() => { setForm(next); setSaved(...) })
 * apply 返回 false 表示「用户已编辑，本次回填被跳过」，调用方只需保证脏态基线有效。
 */
export function useFormLoadGuard() {
  const touched = useRef(false);
  const mark = useCallback(() => {
    touched.current = true;
  }, []);
  const apply = useCallback((fn: () => void): boolean => {
    if (touched.current) return false;
    fn();
    return true;
  }, []);
  const reset = useCallback(() => {
    touched.current = false;
  }, []);
  return { mark, apply, reset };
}

/** 可折叠分组的 props。除 children 外全部可选：大多数面板只用其中几个字段。 */
export interface SectionProps {
  secKey?: string;
  title?: ReactNode;
  sub?: ReactNode;
  subId?: string;
  open?: boolean;
  id?: string;
  advanced?: boolean;
  cardNo?: ReactNode;
  cardDesc?: ReactNode;
  children?: ReactNode;
}

/**
 * 一个可折叠分组。`open` 只是首次默认值；用户改过之后以 bindSections 记住的状态为准。
 * `subId` 留给需要被旧逻辑按 id 取用的摘要（频道计数、采集参数摘要）。
 */
export function Section({
  secKey,
  title,
  sub,
  subId,
  open,
  id,
  advanced,
  cardNo,
  cardDesc,
  children,
}: SectionProps) {
  /* 两层结构：`advanced` 的组默认收起并打「高级」标，常用组照旧默认展开。
   * 不做「外层再套一个高级折叠容器」：那会变成两级折叠（点开外层还要再点内层），
   * 也会让 bindSections 记的折叠状态与用户的直觉错位。
   *
   * cardNo/cardDesc：可选的「大卡片」外观（模型页四块用）。只在传了 cardNo 时
   * 加 .model-card 类与卡片头里的编号、说明行；其它面板一个 props 都不传，
   * DOM 与旧实现逐字一致。折叠仍走原生 details + data-sec，bindSections 照常记状态。 */
  const isCard = cardNo != null;
  return (
    <details
      className={'sec' + (advanced ? ' is-advanced' : '') + (isCard ? ' model-card' : '')}
      data-sec={secKey}
      id={id}
      open={advanced ? undefined : open || undefined}
    >
      <summary className="sec-head">
        <svg className="sec-arrow" aria-hidden="true" focusable="false">
          <use href="#i-chevron-right" />
        </svg>
        {isCard ? (
          <span className="model-card-no" aria-hidden="true">
            {cardNo}
          </span>
        ) : null}
        <span className="sec-title">{title}</span>
        {advanced ? (
          <span className="sec-adv" aria-label="高级设置">
            高级
          </span>
        ) : null}
        <span className="sec-sub" id={subId}>
          {sub}
        </span>
        {isCard && cardDesc ? <span className="model-card-desc">{cardDesc}</span> : null}
      </summary>
      <div className="sec-body">{children}</div>
    </details>
  );
}

/** 面板底部固定动作栏的 props，全部可选。 */
export interface PaneFootProps {
  lead?: ReactNode;
  note?: ReactNode;
  children?: ReactNode;
  dirty?: boolean;
}

/** 面板底部固定动作栏：左侧说明 / 次要动作，右侧主动作。
 *  dirty 时在保存按钮旁补一枚常驻提示：它和弹层标题、页签圆点说的是同一件事，
 *  但就在手边 —— 长面板滚到底时不必抬头找状态。这枚是纯视觉提示（aria-hidden），
 *  播报交给标题那枚 role=status，避免读屏把同一句「未保存」连念三遍。
 *  动作栏本身在滚动容器之外，恒可见。
 */
export function PaneFoot({ lead, note, children, dirty }: PaneFootProps) {
  return (
    <div className={'pane-foot' + (dirty ? ' is-dirty' : '')}>
      {lead != null ? lead : null}
      {children ? (
        <div className="pane-foot-btns">
          {dirty ? (
            <span className="pane-foot-dirty" aria-hidden="true">
              有未保存的更改
            </span>
          ) : null}
          {children}
        </div>
      ) : null}
      {note ? <span className="pane-foot-note">{note}</span> : null}
    </div>
  );
}

/** 只读字段的 props，全部可选。 */
export interface ReadonlyFieldProps {
  label?: ReactNode;
  value?: ReactNode;
  hint?: ReactNode;
  mono?: boolean;
}

/** 只读字段：默认态用文本表达当前值，需要修改时由外层展开输入框。
 *  刻意不用 disabled input —— 它看起来仍像可点，复制文本也不方便。
 */
export function ReadonlyField({ label, value, hint, mono }: ReadonlyFieldProps) {
  return (
    <div className="ro-field">
      <span className="ro-field-label">{label}</span>
      <span className={'ro-field-value' + (mono ? ' is-mono' : '')}>{value || '未设置'}</span>
      {hint ? <span className="ro-field-hint">{hint}</span> : null}
    </div>
  );
}

/** 编辑态开关的 props，全部可选。 */
export interface EditToggleProps {
  editing?: boolean;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  editText?: string;
  closeText?: string;
  id?: string;
}

/** 编辑态开关：默认「修改…」，展开后变「收起」。aria-expanded 让读屏知道表单是否已展开。 */
export function EditToggle({
  editing,
  onClick,
  editText = '编辑',
  closeText = '收起',
  id,
}: EditToggleProps) {
  return (
    <button
      type="button"
      id={id}
      className="btn btn-ghost btn-sm ro-toggle"
      aria-expanded={editing ? 'true' : 'false'}
      onClick={onClick}
    >
      {editing ? closeText : editText}
    </button>
  );
}

/** 内联结果提示的数据形状。 */
export interface ResultData {
  ok: boolean;
  msg: ReactNode;
}

/** 内联结果提示的 props，全部可选。 */
export interface ResultProps {
  id?: string;
  result?: ResultData | null;
}

/** 内联结果提示。ok 由调用方决定何时清除（多数面板 4 秒，err 常驻）。
 *  失败用 role=alert（隐含 assertive）：以前一律 polite，导入 / 还原失败会排在
 *  其它状态消息之后播报，读屏用户可能几分钟后才知道操作没成功。
 */
export function Result({ id, result }: ResultProps) {
  const failed = !!(result && !result.ok);
  return (
    <div
      id={id}
      role={failed ? 'alert' : 'status'}
      aria-live={failed ? 'assertive' : 'polite'}
      aria-atomic="true"
      className={'test-result' + (result ? ' show ' + (result.ok ? 'ok' : 'err') : '')}
    >
      {result ? result.msg : ''}
    </div>
  );
}

/**
 * 字段级校验错误：只存「哪个字段错、错什么」，不接管提交流程与顶部摘要。
 * 服务端错误仍由 Result 播报；这里的错误常驻到用户改动该字段为止，
 * 避免保存失败后用户还要猜是哪一项不合法。
 */
export function useFieldErrors<K extends string>() {
  const [errors, setErrors] = useState<Partial<Record<K, string>>>({});
  const set = useCallback((field: K, msg: string) => {
    setErrors((prev) => ({ ...prev, [field]: msg }));
  }, []);
  const clear = useCallback((field: K) => {
    setErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);
  const clearAll = useCallback(() => setErrors({}), []);
  return { errors, set, clear, clearAll };
}

/** 字段旁的红色提示：复用现有 form-tip 排版，只在出错时出现，不新增 toast 队列。 */
export function FieldError({ id, message }: { id: string; message?: string | null }) {
  return message ? (
    <small className="form-tip is-warn" id={id} role="alert">
      {message}
    </small>
  ) : null;
}

/** 给输入框拼 aria-invalid / aria-describedby，保留字段原有的说明文本 id。 */
export function fieldAria(errorId: string, hasError?: boolean, tipId?: string) {
  return {
    'aria-invalid': hasError ? ('true' as const) : undefined,
    'aria-describedby':
      [tipId, hasError ? errorId : undefined].filter(Boolean).join(' ') || undefined,
  };
}

/** test-result 的配套状态：ok 4 秒后自动清除，err 常驻（与旧 showResult 语义一致）。 */
export function useResult(
  state?: ResultData | null,
): [ResultData | null, (ok: boolean, msg: ReactNode) => void, () => void] {
  const [result, setResult] = useState<ResultData | null>(state || null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );
  const show = (ok: boolean, msg: ReactNode) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setResult({ ok, msg });
    if (ok) timerRef.current = setTimeout(() => setResult(null), 4000);
  };
  const clear = () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setResult(null);
  };
  return [result, show, clear];
}
