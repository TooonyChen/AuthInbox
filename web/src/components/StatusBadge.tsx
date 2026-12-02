import type { RawMailStatus } from '@/api';
import { cn } from '@/lib/utils';

// raw_mails 处理状态徽章, 风格与 CategoryBadge 一致。
// 失败类用红, 处理中用琥珀, 无验证码用天蓝, 推广低饱和, 迁移前历史数据用虚线。
export const STATUS_LABELS: Record<RawMailStatus, string> = {
	ai_failed: 'AI failed',
	error: 'Error',
	pending: 'Pending',
	no_code: 'No code',
	promotional: 'Promotional',
	unknown: 'Unknown',
	extracted: 'Extracted',
};

const STYLES: Record<RawMailStatus, string> = {
	ai_failed: 'border-red-500/40 bg-red-500/10 text-red-300',
	error: 'border-red-500/40 bg-red-500/10 text-red-300',
	pending: 'border-amber-400/40 bg-amber-400/10 text-amber-300',
	no_code: 'border-sky-400/40 bg-sky-400/10 text-sky-300',
	promotional: 'border-border bg-secondary text-muted-foreground',
	unknown: 'border-dashed border-border bg-transparent text-muted-foreground',
	extracted: 'border-primary/40 bg-primary/10 text-primary',
};

export function StatusBadge({ status, className }: { status: string; className?: string }): JSX.Element {
	const known = status in STYLES ? (status as RawMailStatus) : null;
	return (
		<span
			className={cn(
				'inline-flex items-center whitespace-nowrap rounded-md border px-2 py-0.5 font-mono text-[11px] leading-4',
				known ? STYLES[known] : STYLES.unknown,
				className,
			)}
		>
			{known ? STATUS_LABELS[known] : status}
		</span>
	);
}
