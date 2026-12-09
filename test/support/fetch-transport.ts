/** Test tooling: `fetch`-based transport for running the engine in Node (the plugin uses requestUrl). */
import type { Transport } from "../../src/core/http";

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
