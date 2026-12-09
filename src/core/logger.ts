export type LogLevel = "error" | "warn" | "info" | "debug";

export interface Logger {
	error(msg: string, ...args: unknown[]): void;
	warn(msg: string, ...args: unknown[]): void;
	info(msg: string, ...args: unknown[]): void;
	debug(msg: string, ...args: unknown[]): void;
}

const ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/** Console logger with a runtime-adjustable level. */
export class ConsoleLogger implements Logger {
	constructor(public level: LogLevel = "info", private prefix = "[bookstack-sync]") {}

	private on(l: LogLevel): boolean {
		return ORDER[l] <= ORDER[this.level];
	}
	error(msg: string, ...args: unknown[]): void {
		if (this.on("error")) console.error(`${this.prefix} ${msg}`, ...args);
	}
	warn(msg: string, ...args: unknown[]): void {
		if (this.on("warn")) console.warn(`${this.prefix} ${msg}`, ...args);
	}
	info(msg: string, ...args: unknown[]): void {
		if (this.on("info")) console.debug(`${this.prefix} ${msg}`, ...args);
	}
	debug(msg: string, ...args: unknown[]): void {
		if (this.on("debug")) console.debug(`${this.prefix} ${msg}`, ...args);
	}
}

export const silentLogger: Logger = {
	error() {},
	warn() {},
	info() {},
	debug() {},
};
