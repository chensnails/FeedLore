/* 图标出口（v2.3.1）：<use href="#i-xxx"> 的 sprite 引用。
 *
 * 此前 5 个组件（AiView / CardDetail / CardsView / ChannelList / ReaderView）各自写了一份
 * 完全相同的定义 —— 改一次 aria 属性要改五处，漏一处就是无障碍口径分叉。
 *
 * P1 复用收口：全项目手写的 <svg class="ico"><use href="#i-…"> 收敛到本组件。
 * 为兼容两种调用，n 支持两种形态（以 # 开头即视为完整引用，否则拼 #i-）：
 *  - 短名 'check' / 'chevron-right'（原有调用）→ #i-check；
 *  - 完整引用 '#i-x' / 动态表达式（迁移出来的调用）→ 原样使用。
 * className 承载额外的定位 / 状态类（feed-caret / toast-ico err …），
 * 输出顺序仍是 'ico ' + 额外类，与迁移前的 class 属性逐字一致。
 * hidden={false} 仅用于两处原本没有 aria-hidden 的历史图标（父级已 aria-hidden），
 * 保持 DOM 逐字不变；新代码不要传。
 *
 * 约定：图标一律 aria-hidden + focusable="false"，语义由父级按钮的 aria-label / 文本承担；
 * 需要独立语义时给它套一个带 aria-label 的元素，别在这里加 role。
 */

export interface IconProps {
  n: string;
  className?: string;
  /** 默认输出 aria-hidden="true"；仅两处历史 DOM 传 false 保持逐字一致。 */
  hidden?: boolean;
}

export const Icon = ({ n, className, hidden = true }: IconProps) => (
  <svg
    className={className ? 'ico ' + className : 'ico'}
    aria-hidden={hidden ? 'true' : undefined}
    focusable="false"
  >
    <use href={n.startsWith('#') ? n : '#i-' + n} />
  </svg>
);
