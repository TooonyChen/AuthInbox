// 邮件展示的共享工具。所有邮件 HTML 必须经过 toPreviewHtml (DOMPurify) 再放进 sandbox iframe。
import DOMPurify from 'dompurify';

export function formatDate(value: string | null): string {
	if (!value) return '-';
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function toPreviewHtml(htmlBody: string, hideRemoteImages: boolean): string {
	const sanitized = DOMPurify.sanitize(htmlBody, {
		USE_PROFILES: { html: true },
		FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
		FORBID_ATTR: ['onerror', 'onload', 'onclick'],
	});

	const doc = new DOMParser().parseFromString(sanitized, 'text/html');
	if (hideRemoteImages) {
		doc.querySelectorAll('img').forEach((img) => img.remove());
	}
	doc.querySelectorAll('a').forEach((anchor) => {
		anchor.setAttribute('target', '_blank');
		anchor.setAttribute('rel', 'noopener noreferrer');
	});

	return `<!doctype html>
<html>
<head>
	<meta charset="utf-8" />
	<meta name="viewport" content="width=device-width, initial-scale=1" />
	<style>
		body { margin: 0; padding: 20px; font-family: "Manrope", sans-serif; color: #e5e5e5; background: #000000; line-height: 1.5; }
		a { color: #5fe0c0; }
		pre { white-space: pre-wrap; word-break: break-word; }
		img { max-width: 100%; height: auto; border-radius: 8px; }
	</style>
</head>
<body>${doc.body.innerHTML}</body>
</html>`;
}
