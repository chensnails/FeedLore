/* feeds 的组件订阅层。
 *
 * 为什么单独一个文件：`kernel/query.ts` 是纯 JS 模块（core 层会 import 它），
 * 而 `useQuery` 只能在组件里跑 —— 把 React 依赖挡在这里，core 侧继续零 React 依赖。
 *
 * 订阅的意义：`invalidateFeeds()` 重取完成后，所有订阅者自动重渲染。
 * 在此之前，频道栏只能靠 core 派发的 tick 事件间接触发重绘；一旦某条写路径忘了
 * bump（或 bump 早于取数返回），UI 就停在旧列表上 —— 这正是「开了卡片开关，
 * 频道栏要刷新页面才更新」的成因。
 *
 * 数据仍以 core 的 state 为准（同一份 loadFeeds 回填），这里只做「变更通知 + 取数」。
 * 因此测试桩替换 @core 之后，这些组件行为与改造前完全一致。
 */

import { useQuery } from '@tanstack/react-query';
import { qk, readFeedsQuery } from './query.ts';

/**
 * 订阅 feeds。返回 `version`（每次失效重取后递增），供组件把
 * 「feeds 变了」纳入 memo / effect 依赖。
 *
 * 注意不要在组件里直接用返回的数据渲染 —— core 的 state 才是渲染口径，
 * 这里只负责把「该重绘了」这件事传出去，避免出现两套数据源。
 */
export function useFeedsVersion(): number {
  const q = useQuery({
    queryKey: qk.feeds,
    // 缓存由 core.loadFeeds 填充；这里没有数据时给一个稳定空值，绝不自己发请求，
    // 否则会和 loadFeeds 抢同一次请求、并在首屏多打一发 /api/feeds。
    queryFn: () => readFeedsQuery() ?? Promise.reject(new Error('feeds not loaded')),
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
  // updatedAt 在每次 setQueryData / 重取后变化，正好当版本号用
  return q.dataUpdatedAt;
}
