import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * 合并 Tailwind CSS 类名并自动解决样式冲突（shadcn/ui 标准工具函数）
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
