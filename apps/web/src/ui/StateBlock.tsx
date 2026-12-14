import type { ReactNode } from 'react';
import { Icon } from './Icon.tsx';

export interface StateBlockProps {
  id?: string;
  className?: string;
  /** sprite 图标名；传 spinner=true 时忽略 */
  icon?: string;
  /** 图标包裹层类名。旧布局（#empty / #readerEmpty）依赖 .empty-ico 选择器，迁到本组件时传入即可保持视觉。 */
  iconClassName?: string;
  hidden?: boolean;
  spinner?: boolean;
  /** 失败态：补 role=alert 让读屏立刻播报 */
  alert?: boolean;
  children?: ReactNode;
}

export function StateBlock({
  id,
  className = '',
  icon,
  iconClassName = 'dg-empty-ico',
  hidden,
  spinner = false,
  alert = false,
  children,
}: StateBlockProps) {
  return (
    <div
      id={id}
      className={['state-block', className].filter(Boolean).join(' ')}
      hidden={hidden}
      role={alert ? 'alert' : undefined}
    >
      {spinner ? (
        <div className="dg-spinner" />
      ) : icon ? (
        <div className={iconClassName}>
          <Icon n={icon} />
        </div>
      ) : null}
      {children}
    </div>
  );
}
