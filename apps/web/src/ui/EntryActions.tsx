/* 条目级动作按钮（复制链接 / 打开原文）：卡片页、文章页、卡片详情共用这一份。
 *
 * 此前两页各写一套：卡片页在「没有链接」时渲染一个 `disabled` 的复制图标（title=\"无链接\"），
 * 文章页直接不渲染。同一条目在两页表现不同，而且置灰按钮不可点也不解释，正是
 * OpenButton 注释里要避免的「像上了锁」。现在统一为「没有链接就不渲染」：
 * 一排动作按钮里出现几个，就代表能做什么，不会出现点不动的东西。
 *
 * 视觉分层：打开原文 = 导航型动作（主色浅底 + ↗ 图标），复制链接 = 安静的
 * 即时确认型工具（中性描边，成功后短暂转绿）。此前复制按钮静止态是实心主色，
 * 在正文底部 / 卡片浮层里比标题还亮。`labeled` 变体用于正文底部与详情：带文案的
 * 胶囊按钮（复制链接 / 打开原文），图标方块只留给卡片与列表行。
 */

import { core } from '@core';
import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.tsx';

const S = () => core;

/** 条目里与链接相关的字段（Card / EntryDetail / 日报引用项都满足）。 */
export interface LinkEntry {
  links?: readonly string[] | null;
  link?: string | null;
  sourceUrl?: string | null;
}

/** 可复制的链接列表：多条时优先 links，单条退回 link */
export function copyableLinks(e: LinkEntry): string[] {
  const list = Array.isArray(e.links) ? e.links.filter(Boolean) : [];
  if (list.length) return list;
  return e.link ? [e.link] : [];
}

/** 链接兜底清洗：只放行 http(s) / mailto，其余（javascript: / file: / data: …）一律返回空。
 *  服务端入库前已清洗过，这里再兜一层，防历史脏数据或回归把危险协议塞进 <a href>。
 *  卡片页 OpenButton、文章页正文链接、AI 日报条目共用这一份，别处不再各写一套。 */
export function safeHref(h: unknown): string {
  const s = String(h || '');
  return /^(https?:|mailto:)/i.test(s) ? s : '';
}

/** 复制 + 反馈的唯一实现：成功换勾 1.6s，失败 toast 提示。
 *  两个视觉（.btn-copy / .icon-btn）共用它，避免第三份复制逻辑再长出来。
 *  连续点击重置计时，避免第二次点击被第一次的定时器提前熄灭。 */
export function useEntryCopy() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const run = async (url: string) => {
    const ok = await S().copyText(url);
    if (!ok) {
      S().toast('复制失败，请手动选择链接', false);
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1600);
    S().toast('已复制：' + (S().linkLabel ? S().linkLabel(url) : url));
  };
  return { copied, run };
}

/** 复制按钮：单条直接复制，多条弹选择菜单（复用 openLinkMenu）。
 *  labeled=true 时显示文案（复制链接 / 已复制），用于正文底部与详情弹窗；
 *  默认是 32px 图标方块，靠 data-tip 在指针悬停 / 键盘聚焦时出提示。 */
export function CopyButton({ e, labeled = false }: { e: LinkEntry; labeled?: boolean }) {
  const { copied, run } = useEntryCopy();
  const list = copyableLinks(e);

  // 没有链接就什么都不渲染（两页一致；见文件头注释）
  if (!list.length) return null;

  const many = list.length > 1;
  const onClick = (ev: ReactMouseEvent<HTMLButtonElement>) => {
    const first = list[0];
    if (!many) {
      if (first) run(first);
      return;
    }
    if (S().openLinkMenu) S().openLinkMenu(ev.currentTarget, list, run);
    else if (first) run(first);
  };

  return (
    <button
      type="button"
      className={'btn-copy' + (labeled ? ' is-labeled' : '') + (copied ? ' copied' : '')}
      onClick={onClick}
      aria-label={many ? `复制链接（${list.length} 条，可选择）` : '复制链接'}
      data-tip={labeled ? undefined : many ? `复制链接（${list.length} 条）` : '复制链接'}
    >
      <Icon n={copied ? 'check' : 'copy'} />
      {labeled ? <span className="btn-label">{copied ? '已复制' : '复制链接'}</span> : null}
      {!labeled ? (
        <span className="sr-only" role="status">
          {copied ? '已复制链接' : ''}
        </span>
      ) : null}
    </button>
  );
}

/** 紧凑版复制按钮（日报条目用）：同样是「复制链接 + 成功换勾」，
 *  只是视觉是 .icon-btn —— 行为与 CopyButton 共用同一个 hook，不再各写一份。 */
export function CopyIconButton({ url }: { url?: string | null }) {
  const { copied, run } = useEntryCopy();
  if (!url) return null;
  return (
    <button
      type="button"
      className={'icon-btn' + (copied ? ' ok' : '')}
      title="复制链接"
      aria-label="复制链接"
      onClick={() => run(url)}
    >
      <Icon n={copied ? 'check' : 'copy'} />
      <span className="sr-only" role="status">
        {copied ? '已复制链接' : ''}
      </span>
    </button>
  );
}

/** 打开原文：只在有「安全」地址时出现，不做禁用态。
 *  sourceUrl / link 先过 safeHref：危险协议（javascript: 等）清洗成空 → 不渲染。
 *  图标用右上箭头 ↗（外链 / 新标签页的通用语），不再用「方框里出箭头」的旧外链图。 */
export function OpenButton({ e, labeled = false }: { e: LinkEntry; labeled?: boolean }) {
  const url = safeHref(e.sourceUrl) || safeHref(e.link);
  if (!url) return null;
  return (
    <a
      className={'btn-open' + (labeled ? ' is-labeled' : '')}
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="打开原文（在新标签页打开）"
      data-tip={labeled ? undefined : '打开原文'}
    >
      <Icon n="arrow-up-right" />
      {labeled ? <span className="btn-label">打开原文</span> : null}
    </a>
  );
}

/** 正文底部那一排动作（复制 / 打开原文，弹窗再加收藏 / 在文章页查看）。
 *  ArtBody 内部用它；卡片详情在「没有正文」的分支也直接渲染这一排，
 *  保证两处都是同一组按钮、同一套间距。复制 / 打开带文案，收藏 / 跳文章保持图标方块。 */
export function ArtActions({ e, extraActions }: { e: LinkEntry; extraActions?: ReactNode }) {
  return (
    <div className="art-actions">
      <CopyButton e={e} labeled />
      <OpenButton e={e} labeled />
      {extraActions}
    </div>
  );
}

/** 卡片顶部「时间 + ⋯」融合胶囊：整个胶囊即菜单触发器，把复制 / 打开收进一枚菜单，
 *  时间与动作不再分家，也不再挤占频道名称需要的宽度。菜单以 Portal 挂到 body（fixed 定位），
 *  避开 .card 的 overflow:hidden 与 hover transform 包含块；键盘 Esc / ↑↓ / 外点关闭，
 *  关闭后焦点回到触发器。无链接时回退为只读时间胶囊（fallback），不渲染空动作。
 *  复制链接复用 useEntryCopy，多条链接仍走 openLinkMenu。 */
export function CardActionsMenu({
  e,
  children,
  title,
  fallback,
}: {
  e: LinkEntry;
  children?: ReactNode;
  title?: string;
  fallback?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties>({});
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { copied, run } = useEntryCopy();
  const list = copyableLinks(e);
  const openUrl = safeHref(e.sourceUrl) || safeHref(e.link);
  const canCopy = list.length > 0;
  const canOpen = !!openUrl;

  const close = (returnFocus = false) => {
    setOpen(false);
    if (returnFocus && btnRef.current) btnRef.current.focus();
  };

  const toggle = () => {
    if (open) {
      close();
      return;
    }
    const r = btnRef.current?.getBoundingClientRect();
    const menuW = 148;
    const menuH = (canCopy ? 40 : 0) + (canOpen ? 40 : 0) + 8;
    const left = r
      ? Math.min(Math.max(8, r.right - menuW), Math.max(8, window.innerWidth - menuW - 8))
      : 8;
    let top = r ? r.bottom + 6 : 8;
    if (r && top + menuH > window.innerHeight - 8) top = Math.max(8, r.top - menuH - 6);
    setPos({ left, top });
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDocDown = (ev: MouseEvent) => {
      const t = ev.target;
      if (t instanceof Node && (menuRef.current?.contains(t) || btnRef.current?.contains(t)))
        return;
      close();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        close(true);
        return;
      }
      if (ev.key === 'Tab') {
        close();
        return;
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('button, a') || []);
        if (!items.length) return;
        ev.preventDefault();
        const idx = items.indexOf(document.activeElement as HTMLElement);
        const next =
          ev.key === 'ArrowDown'
            ? (idx + 1) % items.length
            : (idx - 1 + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const onDismiss = () => close();
    // 延后一帧挂外点关闭，避免这次点击本身把刚打开的菜单关掉
    const timer = window.setTimeout(() => {
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onKey, true);
      window.addEventListener('resize', onDismiss, { passive: true });
      window.addEventListener('scroll', onDismiss, { capture: true, passive: true });
    }, 0);
    const focusTimer = window.setTimeout(() => {
      menuRef.current?.querySelector<HTMLElement>('button, a')?.focus();
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(focusTimer);
      document.removeEventListener('mousedown', onDocDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('scroll', onDismiss, true);
    };
  }, [open]);

  const onCopy = () => {
    close();
    const first = list[0];
    if (list.length > 1) {
      if (S().openLinkMenu && btnRef.current) S().openLinkMenu(btnRef.current, list, run);
      else if (first) run(first);
    } else if (first) {
      run(first);
    }
  };

  if (!canCopy && !canOpen) return fallback ?? null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className="card-meta card-act-btn"
        aria-label="更多操作"
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={toggle}
      >
        {children}
        <Icon n="more" />
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              className="card-action-menu"
              role="menu"
              aria-label="条目动作"
              style={pos}
            >
              {canCopy ? (
                <button
                  type="button"
                  role="menuitem"
                  className={'card-action-item' + (copied ? ' copied' : '')}
                  onClick={onCopy}
                >
                  <Icon n={copied ? 'check' : 'copy'} />
                  <span>{copied ? '已复制' : '复制链接'}</span>
                </button>
              ) : null}
              {canOpen ? (
                <a
                  role="menuitem"
                  className="card-action-item"
                  href={openUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => close()}
                >
                  <Icon n="arrow-up-right" />
                  <span>打开原文</span>
                </a>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
