/**
 * Minimal HTTP abstraction so the BookStack client runs both inside Obsidian
 * (via `requestUrl`, which bypasses CORS on desktop and mobile) and in Node
 * for tests (via `fetch`).
 *
 * Contract: a transport resolves with the response for ANY HTTP status and
 * only rejects on network-level failures (DNS, refused connection, timeout).
 */
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface HttpRequest {
	method: HttpMethod;
	url: string;
	headers: Record<string, string>;
	/** JSON text, or raw bytes for multipart uploads. */
	body?: string | Uint8Array;
}

export interface HttpResponse {
	status: number;
	/** Header names are lower-cased. */
	headers: Record<string, string>;
	text: string;
	/** Raw body; transports should provide it (needed for file downloads). */
	bytes?: Uint8Array;
}

export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export function lowerCaseHeaders(h: Record<string, string> | undefined | null): Record<string, string> {
	const out: Record<string, string> = {};
	if (!h) return out;
	for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
	return out;
}

/** `fetch`-based transport (Node 18+, browsers). */
export function createFetchTransport(timeoutMs = 30000): Transport {
	return async (req) => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			const res = await fetch(req.url, {
				method: req.method,
				headers: req.headers,
				body: req.body as BodyInit | undefined,
				signal: ctrl.signal,
			});
			const headers: Record<string, string> = {};
			res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
			const bytes = new Uint8Array(await res.arrayBuffer());
			return { status: res.status, headers, text: new TextDecoder().decode(bytes), bytes };
		} finally {
			clearTimeout(timer);
		}
	};
}
