/* 文章（reader）视图（已 React 化，原 index.html 的 #readerView 内联 DOM +
 * app.js 的阅读页渲染迁移至此，P3c）。
 *
 * 渲染与控件留在组件：列表项、吸顶头部、频道抽屉；状态 / 搜索 / 文案在 ReaderView.hooks.ts，
 * 正文分层渲染在 ReaderView.body.tsx，列表项 / 抽屉外壳 / 空态在 ReaderView.parts.tsx。
 * 类名 / ID / data 属性与旧 DOM 一致，样式零改动。 */

import { core } from '@core';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clearSearchHistory, readSearchHistory } from '../core/searchHistory.ts';
import type { EntityId, EntryDetail, EntryFlagPatch } from '../core/types.ts';
import { useFeedsVersion } from '../kernel/useFeeds.ts';
import { useTopbarHeight } from '../shell/useTopbarHeight.ts';
import { ArtActions } from '../ui/EntryActions.tsx';
import { EntryAiBar } from '../ui/EntryAiBar.tsx';
import { EntryRefreshButton, type EntryRefreshPayload } from '../ui/EntryRefreshButton.tsx';
import { Icon } from '../ui/Icon.tsx';
import { NO_AUTOFILL_PROPS } from '../ui/noAutofill.ts';
import { OverflowMenu } from '../ui/OverflowMenu.tsx';
import { SavedSearches } from '../ui/SavedSearches.tsx';
import { ViewNav } from '../ui/ViewNav.tsx';
import type { ChannelGroup } from './ChannelList.tsx';
import { ChannelList } from './ChannelList.tsx';
import { parseBlocks, renderBodyContent } from './ReaderView.body.tsx';
import { useReaderVm } from './ReaderView.hooks.ts';
import {
  ArtItemInner,
  ReaderCountChip,
  ReaderEmpty,
  ReaderHeadActions,
  ReaderLoadMore,
  ReaderSidebar,
  ReaderSideResize,
} from './ReaderView.parts.tsx';

const S = () => core;

/** ArtBody 的 props：正文用 EntryDetail（列表 / 弹窗取到的是带 content 的详情）。 */
interface ArtBodyProps {
  e: EntryDetail;
  onTag?: (tag: string) => void;
  onAiTag?: (tag: string) => void;
  extraActions?: ReactNode;
  /** 卡片详情传入自己的 refetch；文章页省略，正文缓存由 core 就地替换。 */
  onRefreshed?: (payload: EntryRefreshPayload) => void | Promise<void>;
}

/** 正文（对应旧 artBodyHtml）：图文按原顺序内联；老数据回退为图集 + 段落。
 *  导出给卡片详情弹窗（src/views/CardDetail.tsx）复用，两处正文渲染保持一套。
 *  extraActions：弹窗会把「收藏 / 在文章页查看」也塞进这条动作行，保证一个弹窗只有一排按钮。 */
export function ArtBody({ e, onTag, onAiTag, extraActions, onRefreshed }: ArtBodyProps) {
  const s = S();
  const fmtFull = s.fmtFull || ((d: unknown) => (d ? String(d) : ''));
  const parts: ReactNode[] = [];
  /* 单条目 AI 动作条放在正文之前 —— 也就是标题行的正下方。
   * 文章页与卡片详情共用这个 ArtBody，一处生效两处；早先挂在正文末尾，
   * 要读完整篇才看得见入口（用户反馈后调整，别再挪回底部）。 */
  parts.push(<EntryAiBar key="ai" entryId={e.id} />);
  const blocks = parseBlocks(e.bodyJson);
  const refreshSlot = <EntryRefreshButton key="refresh" entryId={e.id} onRefreshed={onRefreshed} />;
  for (const p of renderBodyContent(e, blocks, fmtFull, onTag, onAiTag, refreshSlot)) parts.push(p);
  parts.push(<ArtActions key="acts" e={e} extraActions={extraActions} />);
  return <div className="art-inner">{parts}</div>;
}

export { bodyShowsText } from './ReaderView.body.tsx';

/* 列表项做成 memo：每次 __readerTick 都会把整列 entries 重新 map 一遍，
 * 没变的那几百条不必跟着重新渲染。回调由本组件 useCallback 稳定化。 */
const ArtItem = memo(ArtItemInner);

export function ReaderView() {
  const vm = useReaderVm();
  const {
    s,
    st,
    title,
    accordionOn,
    hasUnread,
    anyExpanded,
    searchOpen,
    searchName,
    searchRef,
    q,
    qDraft,
    firstLoad,
    emptyMsg,
    emptyAction,
    onSearchInput,
    onSearchCompositionStart,
    onSearchCompositionEnd,
    onSearchKey,
    onSearchClear,
    toggleSearch,
    cbScope,
    cbFeed,
    cbGroup,
    cbFold,
    cbWatch,
    cbAdd,
    comfortable,
    entries,
    expanded,
    bodyMap,
    bodyErrSet,
    flashId,
    onUnreadArt,
    onRetryBodyArt,
    onTagArt,
    onAiTagArt,
  } = vm;

  // 合并后第一行（≡频道 / 标题 / 文章动作 / 搜索 / ⋮）即吸顶条，由其写入 --topbar-h
  const headRef = useRef<HTMLDivElement | null>(null);
  useTopbarHeight(headRef);

  // 频道栏：分组与折叠状态一次算好，头部「全部折叠」按钮与列表必须同源。
  // feedsVersion 让「开卡片开关 / 改名 / 改分组」后频道栏立刻重算，不必等下一次 tick。
  const feedsVersion = useFeedsVersion();
  const grouped: ChannelGroup[] = useMemo(
    () => (s.groupFeeds ? s.groupFeeds(vm.feeds) : [{ name: '', feeds: vm.feeds }]),
    [s, vm.feeds, feedsVersion],
  );
  const collapseKey = JSON.stringify(st.rdCollapsedGroups || []);
  const collapsed = useMemo(
    () => (s.readerCollapsedGroups ? s.readerCollapsedGroups() : new Set<string>()),
    [collapseKey],
  );
  const hasGroups = grouped.some((g) => g.name);
  const allCollapsed = hasGroups && grouped.every((g) => collapsed.has(g.name || ''));

  // memo 的前提是回调稳定：core 是单例，回调里现取即可。
  const onToggleArt = useCallback((id: EntityId) => {
    const c = S();
    if (c.readerToggleArt) c.readerToggleArt(id);
  }, []);
  const onFavArt = useCallback((id: EntityId) => {
    const c = S();
    if (c.readerToggleFav) c.readerToggleFav(id);
  }, []);

  /* ---------- 多选批量操作（只对可写账户显示入口） ---------- */
  const writable = !!(s.isWritable ? s.isWritable() : true);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const exitSelect = useCallback(() => {
    setSelectMode(false);
    setSelected(new Set());
  }, []);
  const toggleSelectMode = useCallback(() => {
    if (selectMode) {
      setSelectMode(false);
      setSelected(new Set());
    } else {
      setSelectMode(true);
    }
  }, [selectMode]);
  const onSelectOne = useCallback((id: EntityId) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const key = String(id);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const toggleSelectAll = useCallback(() => {
    setSelected((prev) => {
      const all = entries.length > 0 && entries.every((x) => prev.has(String(x.id)));
      return all ? new Set() : new Set(entries.map((x) => String(x.id)));
    });
  }, [entries]);
  const runBulk = useCallback(
    async (patch: EntryFlagPatch) => {
      const c = S();
      const ids = Array.from(selected);
      if (!ids.length || !c.readerBulkPatch) return;
      await c.readerBulkPatch(ids, patch);
      setSelectMode(false);
      setSelected(new Set());
    },
    [selected],
  );
  const allSelected = entries.length > 0 && entries.every((x) => selected.has(String(x.id)));

  /* ---------- 搜索历史（本机最近搜索） ---------- */
  const [histOpen, setHistOpen] = useState(false);
  const [hist, setHist] = useState<string[]>(() => readSearchHistory());
  useEffect(() => {
    setHist(readSearchHistory());
  }, [q, qDraft, histOpen]);
  useEffect(() => {
    if (!searchOpen) setHistOpen(false);
  }, [searchOpen]);
  const applyHistory = useCallback((word: string) => {
    const el = vm.searchRef.current;
    if (el) {
      el.value = word;
      el.dataset.hasval = '1';
    }
    setHistOpen(false);
    const c = S();
    if (c.readerSearch) c.readerSearch(word);
  }, []);

  return (
    <>
      <ReaderSidebar
        feedsCount={vm.feeds.length}
        badge={s.fmtBadge}
        hasGroups={hasGroups}
        allCollapsed={allCollapsed}
        onClose={() => s.readerCloseDrawer && s.readerCloseDrawer()}
        onToggleAll={() => s.readerToggleAllGroups && s.readerToggleAllGroups()}
      >
        <ChannelList
          variant="reader"
          groups={grouped}
          collapsed={collapsed}
          hasGroups={hasGroups}
          flags={vm.flags}
          activeScope={st.rdScope}
          activeFeedId={st.rdFeedId}
          activeGroup={st.rdGroup}
          activeWatch={st.rdWatch}
          onScope={cbScope}
          onFeed={cbFeed}
          onGroup={cbGroup}
          onFold={cbFold}
          onWatch={cbWatch}
          onAdd={cbAdd}
        />
      </ReaderSidebar>
      <ReaderSideResize />

      {/* 页面主区用原生 main：skip link 之外的读屏用户也能直接跳到唯一 landmark。
          CSS 全部走 .reader-main 类选择器，标签从 section 换成 main 不改任何几何。 */}
      <main className="reader-main" aria-labelledby="readerTitle">
        <div className="reader-head page-head view-toolbar" ref={headRef}>
          <button
            className="btn btn-ghost btn-sm reader-menu-btn vt-channel"
            id="readerMenuBtn"
            type="button"
            aria-label="打开频道列表"
            aria-controls="readerSide"
            aria-expanded="false"
            onClick={() => s.readerToggleDrawer && s.readerToggleDrawer()}
          >
            <Icon n="#i-menu" />
            <span className="reader-menu-label">频道</span>
          </button>
          <div className="reader-head-text">
            <h2 className="page-title vt-title" id="readerTitle">
              {title}
            </h2>
          </div>
          {/* 右侧簇：文章动作（单篇/多篇、全部已读、全部收起）+ 搜索 + ⋮ 菜单。 */}
          <div className="reader-head-tools page-tools vt-tools">
            <ReaderHeadActions
              s={s}
              accordionOn={accordionOn}
              hasUnread={hasUnread}
              anyExpanded={anyExpanded}
              selectMode={selectMode}
              writable={writable}
              onToggleSelect={toggleSelectMode}
            />
            {/* 搜索：桌面常驻胶囊、窄屏收进放大镜，展开时独占第二行 */}
            <div className={'reader-search page-search vt-search' + (searchOpen ? ' is-open' : '')}>
              <svg className="search-ico" aria-hidden="true" focusable="false">
                <use href="#i-search" />
              </svg>
              <input
                id="readerSearch"
                name={searchName}
                type="search"
                ref={searchRef}
                defaultValue={q}
                placeholder="搜索标题、描述、正文或标签…"
                title="搜索当前列表 · ⌘K / Ctrl K 打开命令面板"
                enterKeyHint="search"
                aria-label="搜索文章"
                onInput={onSearchInput}
                onCompositionStart={onSearchCompositionStart}
                onCompositionEnd={onSearchCompositionEnd}
                onKeyDown={onSearchKey}
                onFocus={() => {
                  setHist(readSearchHistory());
                  setHistOpen(true);
                }}
                onBlur={() => {
                  window.setTimeout(() => setHistOpen(false), 140);
                }}
                {...NO_AUTOFILL_PROPS}
              />
              <button
                className="reader-search-clear"
                id="readerSearchClear"
                type="button"
                hidden={!qDraft}
                aria-label="清除搜索"
                onClick={onSearchClear}
              >
                <Icon n="#i-x" />
              </button>
              {histOpen && !qDraft && hist.length > 0 ? (
                <div className="search-history" role="listbox" aria-label="最近搜索">
                  <div className="search-history-head">
                    <span>最近搜索</span>
                    <button
                      type="button"
                      className="search-history-clear"
                      onMouseDown={(ev) => ev.preventDefault()}
                      onClick={() => {
                        clearSearchHistory();
                        setHist([]);
                      }}
                    >
                      清空
                    </button>
                  </div>
                  {hist.map((word) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      className="search-history-item"
                      key={word}
                      onMouseDown={(ev) => ev.preventDefault()}
                      onClick={() => applyHistory(word)}
                    >
                      <Icon n="#i-search" />
                      <span>{word}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <button
              className={'btn btn-ghost btn-sm reader-search-toggle' + (searchOpen ? ' is-on' : '')}
              id="readerSearchToggle"
              type="button"
              aria-expanded={searchOpen ? 'true' : 'false'}
              aria-controls="readerSearch"
              title={searchOpen ? '收起搜索' : '搜索文章'}
              onClick={toggleSearch}
            >
              <Icon n={searchOpen ? '#i-x' : '#i-search'} />
            </button>
            <ViewNav />
            <OverflowMenu
              view="reader"
              readerControls
              readerState={{ accordionOn, hasUnread, anyExpanded }}
            />
          </div>
        </div>

        {selectMode ? (
          <div className="rd-bulkbar" role="toolbar" aria-label="批量操作">
            <span className="rd-bulk-count" role="status">
              已选 {selected.size} 篇
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={toggleSelectAll}>
              {allSelected ? '取消全选' : '全选本页'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!selected.size}
              onClick={() => runBulk({ isRead: true })}
            >
              标已读
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!selected.size}
              onClick={() => runBulk({ isRead: false })}
            >
              标未读
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!selected.size}
              onClick={() => runBulk({ isFavorite: true })}
            >
              收藏
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!selected.size}
              onClick={() => runBulk({ isFavorite: false })}
            >
              取消收藏
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm rd-bulk-done"
              onClick={exitSelect}
            >
              完成
            </button>
          </div>
        ) : null}

        {(q || st.rdTag || st.rdAiTag) && entries.length > 0 ? (
          <ReaderCountChip
            q={q}
            tag={st.rdTag}
            aiTag={st.rdAiTag}
            total={st.rdTotal}
            totalExact={st.rdTotalExact}
            scope={st.rdScope}
            onScope={(sc) => {
              const c = S();
              if (c.readerSetScope) c.readerSetScope(sc);
            }}
            onClearTag={() => s.readerSetTag('', false)}
            onClearAiTag={() => s.readerSetTag('', true)}
          />
        ) : null}
        <SavedSearches
          view="reader"
          q={q}
          onApply={(word) => {
            const c = S();
            if (c.readerSearch) c.readerSearch(word);
          }}
        />
        <div className="reader-list" id="readerList">
          {entries.map(
            /** @param {*} [e] */ (e) => (
              <ArtItem
                key={e.id}
                e={e}
                query={q}
                expanded={expanded.has(e.id)}
                full={bodyMap.get(e.id)}
                bodyErr={bodyErrSet.has(e.id)}
                flash={flashId != null && flashId === String(e.id)}
                comfortable={comfortable}
                selectMode={selectMode}
                selected={selected.has(String(e.id))}
                onSelect={onSelectOne}
                onToggle={onToggleArt}
                onFav={onFavArt}
                onUnread={onUnreadArt}
                onRetryBody={onRetryBodyArt}
                onTag={onTagArt}
                onAiTag={onAiTagArt}
              />
            ),
          )}
        </div>

        <ReaderEmpty msg={emptyMsg} action={emptyAction} hidden={entries.length > 0 || firstLoad} />
        <ReaderLoadMore
          err={!!st.rdLoadMoreErr}
          loading={!!st.rdLoading}
          onRetry={() => s.readerRetryMore()}
        />
        {entries.length > 0 && !st.rdHasMore && !st.rdLoading ? (
          <div className="list-end">已经到底了</div>
        ) : null}

        <footer className="foot">点标题阅读全文，再点一次收起</footer>
      </main>
    </>
  );
}
