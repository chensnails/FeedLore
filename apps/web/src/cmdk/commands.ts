/* 命令面板的命令清单与过滤逻辑（从原 public/app.js 的 cmdk 模块移植）。
 * 具体动作由调用方把 `core` 单例作为 S 传入，本模块只保留纯逻辑，不直接触碰全局。 */

import type { Card, EntityId, Feed, ReaderScope, ThemeMode, ViewTab } from '../core/types.ts';
import { visibleTabs } from '../settings/tabs.ts';
import { cjkPinyin } from './pinyin.ts';

/** 命令面板里的一条命令。 */
export interface Command {
  group: string;
  icon: string;
  label: string;
  hint: string;
  keywords?: string;
  /** 预计算的拼音（全拼 + 首字母），供过滤使用。 */
  py?: string;
  run: () => void;
}

/** buildCommands 需要的 core 能力面（最小依赖）。 */
export interface CommandsCore {
  switchView: (tab: ViewTab) => unknown;
  applyTheme: (mode: ThemeMode | string, animate: boolean) => void;
  openSettings: (tab?: string) => void;
  selectScope: (scope: ReaderScope) => void;
  jumpToFeed: (id: EntityId, focusId?: EntityId | null) => void;
  focusSearchBox: () => void;
  exportOpml: () => void;
  refresh: () => unknown;
  scrollTop: () => unknown;
  /* 文章级动作：命令面板补全阅读页已有操作（展开 / 收藏 / 标未读 / 单篇刷新 / 复制链接）。 */
  readerToggleArt?: (id: EntityId) => unknown;
  readerToggleFav?: (id: EntityId) => unknown;
  readerMarkUnread?: (id: EntityId) => unknown;
  readerRefreshEntry?: (id: EntityId) => unknown;
  copyText?: (text: string) => Promise<boolean>;
  state: {
    feedList?: Feed[] | null;
    rdEntries?: Card[];
    rdExpanded?: Set<EntityId>;
  };
  isReadonly?: () => boolean;
  isAdmin?: () => boolean;
  shortFeedName: (name: unknown) => string;
  feedTitle: (feed: unknown) => string;
  toast?: (msg: string, ok?: boolean) => void;
  THEME_MODES: readonly string[];
  THEME_META: Record<string, { label: string }>;
}

/* 构建命令列表。S = core 单例，需提供：
 * switchView / applyTheme / openSettings / selectScope / jumpToFeed /
 * focusSearchBox / exportOpml / refresh / scrollTop / state / digestIsEnabled /
 * shortFeedName / feedTitle / THEME_MODES / THEME_META */
export function buildCommands(S: CommandsCore): Command[] {
  if (!S || typeof S.switchView !== 'function') return [];
  const readonly = !!(S.isReadonly && S.isReadonly());
  const admin = !!(S.isAdmin && S.isAdmin());
  const cmds: Command[] = [];
  const viewItems: Array<[ViewTab, string]> = [
    ['reader', '文章'],
    ['cards', '卡片'],
    ['ai', '探索'],
  ];
  viewItems.forEach((v) => {
    // 探索是常驻页（问答不依赖日报开关），命令面板始终保留；日报开关只管日报那块。
    cmds.push({
      group: '视图',
      icon: v[0] === 'reader' ? 'inbox' : v[0] === 'cards' ? 'grid' : 'sparkle',
      label: '切换到' + v[1] + '页',
      hint: v[1],
      keywords: 'view ' + v[1] + ' 页面切换',
      run: () => S.switchView(v[0]),
    });
  });
  S.THEME_MODES.forEach((m) => {
    const meta = S.THEME_META && S.THEME_META[m] ? S.THEME_META[m] : { label: m };
    cmds.push({
      group: '主题',
      icon: 'theme-auto',
      label: '主题：' + meta.label,
      hint: meta.label,
      keywords: 'theme dark light 主题 暖灰 暗黑 暗色 浅色 外观',
      run: () => S.applyTheme(m, true),
    });
  });
  visibleTabs(admin, readonly).forEach((t) => {
    cmds.push({
      group: '设置',
      icon: t.icon,
      label: '打开设置 · ' + t.label,
      hint: t.label,
      keywords: 'settings ' + t.label + ' ' + t.desc + ' ' + t.keywords,
      run: () => S.openSettings(t.name),
    });
  });
  const scopeItems: Array<[ReaderScope, string]> = [
    ['all', '全部文章'],
    ['unread', '未读'],
    ['favorite', '收藏'],
  ];
  scopeItems.forEach((s) => {
    cmds.push({
      group: '阅读范围',
      icon: s[0] === 'favorite' ? 'star' : s[0] === 'unread' ? 'dot' : 'circle',
      label: '阅读范围：' + s[1],
      hint: s[1],
      keywords: 'scope ' + s[1] + ' 未读 收藏',
      run: () => S.selectScope(s[0]),
    });
  });
  if (!readonly) {
    cmds.push({
      group: '操作',
      icon: 'refresh',
      label: '重新拉取',
      hint: '刷新',
      keywords: 'refresh 刷新 同步',
      run: () => S.refresh(),
    });
  }
  cmds.push({
    group: '操作',
    icon: 'search',
    label: '聚焦搜索',
    hint: '/',
    keywords: 'search 搜索 查找',
    run: () => S.focusSearchBox(),
  });
  cmds.push({
    group: '操作',
    icon: 'arrow-up',
    label: '回到顶部',
    hint: 'Top',
    keywords: 'top 顶部',
    run: () => S.scrollTop(),
  });
  cmds.push({
    group: '操作',
    icon: 'download',
    label: '导出 OPML',
    hint: '备份',
    keywords: 'opml export 导出 备份 订阅源 频道',
    run: () => S.exportOpml(),
  });
  ((S.state && S.state.feedList) || []).forEach((f: Feed) => {
    cmds.push({
      group: '跳转到频道',
      icon: 'circle',
      label: S.shortFeedName(S.feedTitle(f)),
      hint: '频道',
      keywords: 'feed channel ' + (f.title || '') + ' ' + (f.groupName || ''),
      run: () => S.jumpToFeed(f.id),
    });
  });
  /* 当前文章级动作：以「正在展开的那篇」为准；一篇都没展开时取列表第一篇。
     只列当前状态下真实可执行的动作（没展开→展开、已读→标未读），不出现点不动的项。 */
  const entries = S.state?.rdEntries || [];
  const expandedRaw = S.state?.rdExpanded ? Array.from(S.state.rdExpanded) : [];
  const curId = expandedRaw.length ? expandedRaw[expandedRaw.length - 1] : entries[0]?.id;
  const cur = curId != null ? entries.find((e) => String(e.id) === String(curId)) : null;
  if (cur) {
    const isOpen = expandedRaw.some((x) => String(x) === String(cur.id));
    const rawName = cur.name || '当前文章';
    const shortName = rawName.length > 22 ? rawName.slice(0, 22) + '…' : rawName;
    const nameKw = ' ' + rawName;
    if (typeof S.readerToggleArt === 'function') {
      cmds.push({
        group: '当前文章',
        icon: 'file',
        label: isOpen ? '收起当前文章' : '展开第一篇文章',
        hint: shortName,
        keywords: 'article open close expand 展开 收起 当前' + nameKw,
        run: () => {
          S.readerToggleArt?.(cur.id);
        },
      });
    }
    if (!readonly && typeof S.readerToggleFav === 'function') {
      cmds.push({
        group: '当前文章',
        icon: cur.isFavorite ? 'star' : 'star-o',
        label: cur.isFavorite ? '取消收藏当前文章' : '收藏当前文章',
        hint: shortName,
        keywords: 'favorite star 收藏' + nameKw,
        run: () => {
          S.readerToggleFav?.(cur.id);
        },
      });
    }
    if (!readonly && cur.isRead && typeof S.readerMarkUnread === 'function') {
      cmds.push({
        group: '当前文章',
        icon: 'circle',
        label: '把当前文章标为未读',
        hint: shortName,
        keywords: 'unread 未读' + nameKw,
        run: () => {
          S.readerMarkUnread?.(cur.id);
        },
      });
    }
    if (!readonly && typeof S.readerRefreshEntry === 'function') {
      cmds.push({
        group: '当前文章',
        icon: 'refresh',
        label: '重新抓取当前文章',
        hint: shortName,
        keywords: 'refresh article 刷新 重新抓取' + nameKw,
        run: () => {
          void Promise.resolve(S.readerRefreshEntry?.(cur.id)).then(
            () => S.toast?.('已重新抓取当前文章'),
            () => {
              /* 失败提示由单篇刷新自身流程与按钮反馈承担；这里不重复弹 */
            },
          );
        },
      });
    }
    const link = cur.link || cur.sourceUrl || (cur.links && cur.links[0]) || '';
    if (link && typeof S.copyText === 'function') {
      cmds.push({
        group: '当前文章',
        icon: 'copy',
        label: '复制当前文章链接',
        hint: shortName,
        keywords: 'copy link 复制 链接' + nameKw,
        run: () => {
          void S.copyText?.(link).then((ok) => {
            S.toast?.(ok ? '已复制文章链接' : '复制失败', ok);
          });
        },
      });
    }
  }
  /* 快捷键发现入口：只列当前真实存在的键位，不恢复已下线的 j/k/o/s/u/?。
   * 点这条只弹中文说明，不新增手势、不抢 `/` 让位逻辑。 */
  cmds.push({
    group: '帮助',
    icon: 'settings',
    label: '查看键盘快捷键',
    hint: '?',
    keywords: '快捷键 帮助 keyboard shortcut',
    run: () => {
      if (S.toast) S.toast('⌘K / Ctrl K 打开命令面板，/ 聚焦搜索，↑↓ 选择、↵ 执行、Esc 关闭');
    },
  });
  // 预计算每个命令的拼音（全拼 + 首字母），供命令面板按拼音过滤
  cmds.forEach((c) => {
    c.py = cjkPinyin((c.label || '') + ' ' + (c.keywords || '') + ' ' + (c.hint || ''));
  });
  return cmds;
}

/* 过滤：子序列匹配 + 拼音（全拼 / 首字母）。与旧实现一致。 */
export function cmdkFilter(commands: Command[], q: string): Command[] {
  q = (q || '').trim().toLowerCase();
  if (!q) return commands;
  return commands.filter((c) => {
    const hay = (
      c.label +
      ' ' +
      (c.keywords || '') +
      ' ' +
      (c.hint || '') +
      ' ' +
      (c.py || '')
    ).toLowerCase();
    if (hay.indexOf(q) >= 0) return true;
    let i = 0;
    for (let k = 0; k < q.length; k++) {
      i = hay.indexOf(q[k] ?? '', i);
      if (i < 0) return false;
      i++;
    }
    return true;
  });
}
