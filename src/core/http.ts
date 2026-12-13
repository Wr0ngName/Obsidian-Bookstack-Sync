/**
 * Minimal HTTP abstraction so the BookStack client runs both inside Obsidian
 * (via `requestUrl`, which bypasses CORS on desktop and mobile) and in Node
 * for tests (via `fetch`).
 *
 * Contract: a transport resolves with the response for ANY HTTP status and
 * only rejects on network-level failures (DNS, refused connection, timeout).
 */
export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";

export interface HttpRequest {
	method: HttpMethod;
	url: string;
	headers: Record<string, string>;
	/** JSON text, or raw bytes for multipart uploads. */
	body?: string | Uint8Array;
	/** Give up (reject, as a network failure) after this long without an answer. */
	timeoutMs?: number;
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
