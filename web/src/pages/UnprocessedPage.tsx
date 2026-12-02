import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, RefreshCw, Search, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import {
	getJson,
	postJson,
	type RawMailDetail,
	type RawMailFilter,
	type RawMailListResponse,
	type RawMailStatus,
	type ReprocessResult,
} from '@/api';
import { STATUS_LABELS, StatusBadge } from '@/components/StatusBadge';
import { Button } from '@/components/ui/button';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { formatDate, toPreviewHtml } from '@/lib/mail';

/*
 * Admin 专用: 查看没进 Inbox 的原始邮件 (推广过滤 / 无验证码 / AI 调用失败 / 迁移前历史数据),
 * 看失败原因, 并可单封重跑 AI 提取。后端: /api/admin/raw-mails (src/routes/rawMails.ts)。
 */

const PAGE_SIZE = 20;

const ALL_STATUSES: RawMailStatus[] = ['pending', 'promotional', 'no_code', 'ai_failed', 'error', 'extracted', 'unknown'];

const FILTERS: { value: RawMailFilter; label: string }[] = [
	{ value: 'unextracted', label: 'Not extracted' },
	{ value: 'ai_failed', label: 'AI failed' },
	{ value: 'error', label: 'Error' },
	{ value: 'pending', label: 'Pending' },
	{ value: 'no_code', label: 'No code' },
	{ value: 'promotional', label: 'Promotional' },
	{ value: 'unknown', label: 'Before tracking' },
	{ value: 'all', label: 'All' },
];

// 没有 statusDetail 时的一句话说明
const STATUS_EXPLANATIONS: Partial<Record<RawMailStatus, string>> = {
	promotional: 'Blocked by the promotional filter before any AI call.',
	no_code: 'The AI found no code or link in this mail.',
	pending: 'Still processing, or the worker stopped before finishing.',
	unknown: 'Received before status tracking was added.',
};

const EMPTY_MESSAGES: Partial<Record<RawMailFilter, string>> = {
	unextracted: 'Every mail reached the inbox. Nothing to review.',
	all: 'No mail received yet.',
};

// statusCounts 以 status 值为键; 筛选项里的 unextracted / all 是汇总
function filterCount(counts: RawMailListResponse['statusCounts'], filter: RawMailFilter): number {
	const of = (status: RawMailStatus): number => counts[status] ?? 0;
	if (filter === 'all') return ALL_STATUSES.reduce((sum, status) => sum + of(status), 0);
	if (filter === 'unextracted') {
		return ALL_STATUSES.filter((status) => status !== 'extracted').reduce((sum, status) => sum + of(status), 0);
	}
	return of(filter);
}

const PRE_CLASS =
	'max-h-[420px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/80 bg-[#0a0a0a] p-4 font-mono text-xs leading-6 text-slate-300';

export function UnprocessedPage(): JSX.Element {
	const [page, setPage] = useState(1);
	const [filter, setFilter] = useState<RawMailFilter>('unextracted');
	const [search, setSearch] = useState('');
	const [activeSearch, setActiveSearch] = useState('');
	const [list, setList] = useState<RawMailListResponse>({
		page: 1,
		pageSize: PAGE_SIZE,
		status: 'unextracted',
		total: 0,
		statusCounts: {},
		items: [],
	});
	const [isListLoading, setIsListLoading] = useState(true);
	const [listError, setListError] = useState<string | null>(null);
	const [selectedMailId, setSelectedMailId] = useState<number | null>(null);
	// 移动端 (<lg) 主-从视图, 同 InboxPage
	const [isMobileDetailOpen, setIsMobileDetailOpen] = useState(false);

	const [detail, setDetail] = useState<RawMailDetail | null>(null);
	const [isDetailLoading, setIsDetailLoading] = useState(false);
	const [detailError, setDetailError] = useState<string | null>(null);
	const [detailReloadKey, setDetailReloadKey] = useState(0);
	const [hideRemoteImages, setHideRemoteImages] = useState(true);
	const [isReprocessing, setIsReprocessing] = useState(false);

	// 只采纳最后一次列表请求的结果, 避免快速切换筛选时旧响应覆盖新响应
	const listRequestSeq = useRef(0);

	const totalPages = Math.max(1, Math.ceil(list.total / PAGE_SIZE));

	// keepId: 重跑后保留当前选中的邮件, 即使它已不在当前筛选结果里 (比如已移入 Inbox)
	const refreshList = (keepId?: number): void => {
		const seq = ++listRequestSeq.current;
		setIsListLoading(true);
		setListError(null);
		const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), status: filter });
		if (activeSearch) params.set('q', activeSearch);

		getJson<RawMailListResponse>(`/api/admin/raw-mails?${params.toString()}`)
			.then((payload) => {
				if (seq !== listRequestSeq.current) return;
				setList(payload);
				setSelectedMailId((previousId) => {
					// 重跑期间用户若已改选别的邮件, 不要把选中项抢回来
					if (keepId !== undefined && previousId === keepId) return keepId;
					if (previousId && payload.items.some((item) => item.id === previousId)) {
						return previousId;
					}
					return payload.items[0]?.id ?? null;
				});
			})
			.catch((error: unknown) => {
				if (seq !== listRequestSeq.current) return;
				setListError(error instanceof Error ? error.message : 'Unable to load mail list.');
			})
			.finally(() => {
				if (seq === listRequestSeq.current) setIsListLoading(false);
			});
	};

	// 重跑是异步的, 完成时用最新一次渲染的 refreshList (当前筛选 / 页码), 而不是点击时的闭包
	const refreshListRef = useRef(refreshList);
	refreshListRef.current = refreshList;

	useEffect(() => {
		refreshList();
	}, [page, filter, activeSearch]);

	useEffect(() => {
		if (!selectedMailId) {
			setDetail(null);
			return;
		}
		let cancelled = false;
		setDetailError(null);
		setIsDetailLoading(true);

		getJson<RawMailDetail>(`/api/admin/raw-mails/${selectedMailId}`)
			.then((payload) => {
				if (!cancelled) setDetail(payload);
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				setDetail(null);
				setDetailError(error instanceof Error ? error.message : 'Unable to load mail details.');
			})
			.finally(() => {
				if (!cancelled) setIsDetailLoading(false);
			});

		return () => {
			cancelled = true;
		};
	}, [selectedMailId, detailReloadKey]);

	// 切换邮件时重新隐藏远程图片 (重跑后刷新同一封邮件不重置)
	useEffect(() => {
		setHideRemoteImages(true);
	}, [selectedMailId]);

	const previewHtml = useMemo(() => {
		if (!detail?.htmlBody) return null;
		return toPreviewHtml(detail.htmlBody, hideRemoteImages);
	}, [detail?.htmlBody, hideRemoteImages]);

	const applySearch = (): void => {
		setPage(1);
		setActiveSearch(search.trim());
	};

	const reprocess = (id: number): void => {
		setIsReprocessing(true);
		postJson<ReprocessResult>(`/api/admin/raw-mails/${id}/reprocess`)
			.then((result) => {
				const label = STATUS_LABELS[result.status] ?? result.status;
				if (result.status === 'extracted') {
					toast.success('Extracted. The mail is now in the Inbox.');
				} else if (result.status === 'ai_failed' || result.status === 'error') {
					toast.error(`Re-run finished: ${label}`, { description: result.detail ?? undefined });
				} else {
					toast(`Re-run finished: ${label}`, {
						description: result.detail ?? STATUS_EXPLANATIONS[result.status],
					});
				}
			})
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : 'Re-run failed.');
			})
			.finally(() => {
				setIsReprocessing(false);
				refreshListRef.current(id);
				setDetailReloadKey((key) => key + 1);
			});
	};

	const isExtracted = detail ? detail.status === 'extracted' || detail.codeMailId != null : false;
	const reasonText = detail && !detail.statusDetail?.trim() ? STATUS_EXPLANATIONS[detail.status] : undefined;

	return (
		<div className="grid gap-6 lg:grid-cols-[1.15fr_1fr] [&>*]:min-w-0">
			<Card className={cn('p-6', isMobileDetailOpen && 'hidden lg:block')}>
				<CardHeader className="p-0 pb-4">
					<CardTitle className="flex items-center gap-2">
						<TriangleAlert className="h-4 w-4" />
						Unprocessed Mail
					</CardTitle>
					<div className="text-xs text-muted-foreground">
						Mail that never reached the inbox: filtered, no code found, or the AI call failed. Admin only.
					</div>
				</CardHeader>

				<div className="mb-3 flex flex-wrap gap-1.5">
					{FILTERS.map((item) => {
						const active = item.value === filter;
						return (
							<button
								key={item.value}
								type="button"
								onClick={() => {
									setPage(1);
									setFilter(item.value);
								}}
								className={cn(
									'inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-border px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
									active && 'border-primary/50 bg-primary/10 text-primary hover:text-primary',
								)}
							>
								{item.label}
								<span className={cn('font-medium text-foreground', active && 'text-primary')}>
									{filterCount(list.statusCounts, item.value)}
								</span>
							</button>
						);
					})}
				</div>

				<div className="mb-3 flex gap-2">
					<div className="relative flex-1">
						<Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
						<Input
							placeholder="Filter by sender, recipient or subject"
							className="pl-8"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === 'Enter') applySearch();
							}}
						/>
					</div>
					<Button
						variant="outline"
						onClick={() => {
							applySearch();
							if (search.trim() === activeSearch && page === 1) refreshList();
						}}
						className="gap-2"
					>
						<RefreshCw className="h-4 w-4" />
						Refresh
					</Button>
				</div>

				{listError ? (
					<div className="mb-3 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">{listError}</div>
				) : null}

				<div className="overflow-hidden rounded-xl border border-border/80">
					<div className="max-h-[600px] overflow-auto">
						<table className="w-full border-collapse text-sm">
							<thead className="sticky top-0 bg-[#111111] text-left text-xs uppercase tracking-[0.08em] text-muted-foreground">
								<tr>
									<th className="px-3 py-3">From</th>
									<th className="px-3 py-3">Status</th>
									<th className="hidden px-3 py-3 sm:table-cell">Time</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-border/80">
								{isListLoading ? (
									Array.from({ length: 6 }).map((_, index) => (
										<tr key={`skeleton-${index}`} className="animate-pulse">
											<td className="px-3 py-3"><div className="h-3 w-32 rounded bg-slate-500/30" /></td>
											<td className="px-3 py-3"><div className="h-3 w-20 rounded bg-slate-500/30" /></td>
											<td className="hidden px-3 py-3 sm:table-cell"><div className="h-3 w-28 rounded bg-slate-500/30" /></td>
										</tr>
									))
								) : list.items.length === 0 ? (
									<tr>
										<td colSpan={3} className="px-3 py-8 text-center text-muted-foreground">
											{activeSearch
												? `No mail matches "${activeSearch}".`
												: (EMPTY_MESSAGES[filter] ?? 'No mail with this status.')}
										</td>
									</tr>
								) : (
									list.items.map((item) => {
										const active = item.id === selectedMailId;
										return (
											<tr
												key={item.id}
												className={cn(
													'cursor-pointer bg-transparent transition-colors hover:bg-[#1a1a1a]',
													active && 'bg-[#252525]',
												)}
												onClick={() => {
													setSelectedMailId(item.id);
													setIsMobileDetailOpen(true);
													if (!window.matchMedia('(min-width: 1024px)').matches) {
														window.scrollTo({ top: 0 });
													}
												}}
											>
												{/* w-full + max-w-0: From 列吃掉剩余宽度并截断, 状态 / 时间列按内容宽度, 窄屏不溢出 */}
												<td className="w-full max-w-0 px-3 py-3">
													<div className="truncate font-medium text-slate-100">{item.fromAddr || '-'}</div>
													<div className="truncate text-xs text-muted-foreground">{item.subject || ''}</div>
												</td>
												<td className="px-3 py-3 align-top">
													<StatusBadge status={item.status} />
												</td>
												<td className="hidden whitespace-nowrap px-3 py-3 align-top text-xs text-muted-foreground sm:table-cell">
													{formatDate(item.createdAt)}
												</td>
											</tr>
										);
									})
								)}
							</tbody>
						</table>
					</div>
				</div>

				<div className="mt-4 flex items-center justify-between gap-2">
					<Button variant="ghost" onClick={() => setPage((current) => Math.max(1, current - 1))} disabled={page <= 1 || isListLoading}>
						Previous
					</Button>
					<div className="text-xs text-muted-foreground">
						page {page} / {totalPages}
					</div>
					<Button
						variant="ghost"
						onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
						disabled={page >= totalPages || isListLoading}
					>
						Next
					</Button>
				</div>
			</Card>

			<Card className={cn('p-6', !isMobileDetailOpen && 'hidden lg:block')}>
				<CardHeader className="p-0 pb-4">
					<div className="flex items-center gap-1">
						<Button
							variant="ghost"
							size="icon"
							className="-ml-2 h-8 w-8 lg:hidden"
							onClick={() => setIsMobileDetailOpen(false)}
							title="Back to list"
						>
							<ArrowLeft className="h-4 w-4" />
						</Button>
						<CardTitle>Mail Detail</CardTitle>
					</div>
				</CardHeader>

				{detailError ? (
					<div className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">{detailError}</div>
				) : null}

				{!selectedMailId ? (
					<div className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
						Select one row from the list to inspect details.
					</div>
				) : isDetailLoading && detail?.id !== selectedMailId ? (
					<div className="space-y-3">
						<div className="h-4 w-1/2 animate-pulse rounded bg-slate-500/30" />
						<div className="h-4 w-full animate-pulse rounded bg-slate-500/30" />
						<div className="h-44 w-full animate-pulse rounded bg-slate-500/30" />
					</div>
				) : detail ? (
					<div className={cn('transition-opacity', isDetailLoading && 'opacity-60')}>
						<div className="mb-4 grid gap-2 rounded-lg border border-border/80 bg-[#111111] p-3 text-sm text-slate-300 [&>*]:min-w-0">
							<div className="break-words">
								<span className="text-muted-foreground">From:</span>{' '}
								<span className="break-all font-mono text-xs">{detail.fromAddr || '-'}</span>
							</div>
							<div className="break-words">
								<span className="text-muted-foreground">To:</span>{' '}
								<span className="break-all font-mono text-xs">{detail.toAddr || '-'}</span>
							</div>
							<div className="break-words"><span className="text-muted-foreground">Subject:</span> {detail.subject || '-'}</div>
							<div><span className="text-muted-foreground">Received:</span> {formatDate(detail.createdAt)}</div>
							<div className="flex items-center gap-2">
								<span className="text-muted-foreground">Status:</span>
								<StatusBadge status={detail.status} />
							</div>
						</div>

						{isExtracted ? (
							<div className="mb-4 rounded-lg border border-primary/40 bg-primary/10 p-3 text-sm text-primary">
								Extracted. This mail is in the Inbox
								{detail.codeMailId != null ? <span className="font-mono text-xs"> (entry #{detail.codeMailId})</span> : null}.
							</div>
						) : null}

						{detail.statusDetail?.trim() ? (
							<div className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 p-3">
								<div className="mb-1.5 text-sm font-semibold text-red-200">Why it's not in the inbox</div>
								<pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-300">
									{detail.statusDetail}
								</pre>
							</div>
						) : reasonText ? (
							<p className="mb-4 text-sm text-muted-foreground">{reasonText}</p>
						) : null}

						{!isExtracted ? (
							<div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
								<Button onClick={() => reprocess(detail.id)} disabled={isReprocessing || !detail.raw}>
									<RefreshCw className={cn('h-4 w-4', isReprocessing && 'animate-spin')} />
									{isReprocessing ? 'Re-running…' : 'Re-run AI extraction'}
								</Button>
								<span className="text-xs text-muted-foreground">
									{detail.raw ? 'On success the mail moves to the Inbox. No Bark push.' : 'No raw email payload saved, cannot re-run.'}
								</span>
							</div>
						) : null}

						<Tabs defaultValue="rendered">
							<TabsList>
								<TabsTrigger value="rendered">Rendered</TabsTrigger>
								<TabsTrigger value="text">Plain text</TabsTrigger>
								<TabsTrigger value="raw">Raw Email</TabsTrigger>
							</TabsList>

							<TabsContent value="rendered">
								<div className="mb-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
									<div>HTML is sanitized before preview and loaded in a sandboxed iframe.</div>
									<label className="inline-flex shrink-0 cursor-pointer items-center gap-2">
										<input
											type="checkbox"
											className="h-4 w-4 accent-primary"
											checked={hideRemoteImages}
											onChange={(event) => setHideRemoteImages(event.target.checked)}
										/>
										Hide remote images
									</label>
								</div>

								{previewHtml ? (
									<iframe
										title="mail-preview"
										sandbox=""
										srcDoc={previewHtml}
										className="h-[460px] w-full rounded-lg border border-border bg-[#000000]"
									/>
								) : detail.textBody ? (
									<pre className={PRE_CLASS}>{detail.textBody}</pre>
								) : (
									<div className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
										No renderable body found for this email.
									</div>
								)}
							</TabsContent>

							<TabsContent value="text">
								{detail.textBody ? (
									<pre className={PRE_CLASS}>{detail.textBody}</pre>
								) : (
									<div className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
										No plain-text part in this email.
									</div>
								)}
							</TabsContent>

							<TabsContent value="raw">
								<pre className="max-h-[420px] overflow-auto rounded-lg border border-border/80 bg-[#0a0a0a] p-4 font-mono text-xs leading-6 text-slate-300">
									{detail.raw || 'No raw email payload saved.'}
								</pre>
							</TabsContent>
						</Tabs>
					</div>
				) : (
					<div className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">No details loaded.</div>
				)}
			</Card>
		</div>
	);
}
