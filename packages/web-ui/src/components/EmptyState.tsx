import type { ReactNode, Ref } from 'react';
import styles from './EmptyState.module.css';

interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  /** `h1` where this is the whole page. */
  titleAs?: 'h1' | 'h3';
  /** To move focus to the title, for a screen that replaces what somebody was using. */
  titleRef?: Ref<HTMLHeadingElement>;
}

export function EmptyState({ icon, title, description, action, titleAs: Title = 'h3', titleRef }: EmptyStateProps) {
  return (
    <div className={styles.container}>
      {icon && <div className={styles.icon}>{icon}</div>}
      <Title className={styles.title} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>{title}</Title>
      {description && <p className={styles.description}>{description}</p>}
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
