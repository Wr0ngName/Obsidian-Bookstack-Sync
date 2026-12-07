/**
 * Serialises sync runs and coalesces requests.
 *
 * - Only one run executes at a time; the lock is released in `finally`, so an
 *   exception can never leave it held (the v1 "frozen sync" bug).
 * - Requests made while a run is in progress collapse into ONE follow-up run.
 * - Debounced requests (e.g. after file edits) restart their timer.
 */
export interface Timers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

const realTimers: Timers = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class SyncScheduler {
	private running: Promise<void> | null = null;
	private rerun = false;
	private timer: unknown = null;
	private disposed = false;

	constructor(
		private readonly task: () => Promise<void>,
		private readonly onError: (e: unknown) => void,
		private readonly timers: Timers = realTimers,
	) {}

	get busy(): boolean {
		return this.running !== null;
	}

	/** Run as soon as possible; resolves when a run that started after this call has finished. */
	async runNow(): Promise<void> {
		this.cancelTimer();
		if (this.disposed) return;
		if (this.running) {
			this.rerun = true;
			// wait for the current run and the follow-up it will trigger
			while (this.running) await this.running;
			return;
		}
		this.running = this.loop();
		await this.running;
	}

	/** Debounced request: (re)starts a timer, then behaves like runNow(). */
	request(delayMs: number): void {
		if (this.disposed) return;
		this.cancelTimer();
		this.timer = this.timers.setTimeout(() => {
			this.timer = null;
			void this.runNow();
		}, delayMs);
	}

	private async loop(): Promise<void> {
		try {
			do {
				this.rerun = false;
				try {
					await this.task();
				} catch (e) {
					this.onError(e);
				}
			} while (this.rerun && !this.disposed);
		} finally {
			this.running = null;
		}
	}

	private cancelTimer(): void {
		if (this.timer !== null) {
			this.timers.clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/** Stop scheduling; an in-flight run is allowed to finish. */
	dispose(): Promise<void> | null {
		this.disposed = true;
		this.cancelTimer();
		return this.running;
	}
}
