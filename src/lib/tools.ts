/** Text of an error of a request. System errors contain the code and the address, but no own text in some cases. */
export function describeRequestError(error: unknown): string {
    return error instanceof Error && !('code' in error) ? error.message : JSON.stringify(error);
}

/** Run a task without waiting for it. Its error is logged, otherwise the unhandled rejection would end the adapter. */
export function runInBackground(adapter: ioBroker.Adapter, name: string, task: Promise<unknown>): void {
    task.catch((error: unknown) => {
        const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
        // Tasks that are still running while the adapter stops
        const level = text.includes('DB closed') ? 'debug' : 'error';
        adapter.log[level](`[${name}] ${text}`);
    });
}
