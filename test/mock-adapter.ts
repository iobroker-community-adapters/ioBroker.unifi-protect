import { EventEmitter } from 'node:events';
import https from 'node:https';

export const NAMESPACE = 'unifi-protect.0';

/** Adapter with objects, states and files in memory, so the tests need no js-controller */
export class MockAdapter {
    namespace = NAMESPACE;
    config = {
        protectip: 'localhost',
        protectport: 443,
        username: 'user',
        password: 'pass',
        interval: 60,
        getMotions: true,
        numMotions: 10,
        secMotions: 3600,
        motionTypes: { motion: true },
        statesFilter: { cameras: [], motions: ['start'] },
    } as unknown as ioBroker.AdapterConfig;

    objects = new Map<string, ioBroker.SettableObject>();
    states = new Map<string, unknown>();
    /** Storage, path and content of all written files */
    files: [string, string, string][] = [];
    /** Storages without any space left */
    brokenStorages: string[] = [];
    foreignStates: [string, unknown, boolean][] = [];
    deleted: string[] = [];
    errors: string[] = [];
    timers = 0;

    log = {
        level: 'silly',
        error: (text: string) => void this.errors.push(text),
        warn: () => {},
        info: () => {},
        debug: () => {},
        silly: () => {},
    } as ioBroker.Logger;

    on(): void {}
    subscribeStates(): void {}
    clearTimeout(): void {}
    clearInterval(): void {}
    setInterval(): undefined {}
    /** Only count the timers, override this to run them */
    setTimeout(_callback: () => void): undefined {
        this.timers++;
    }

    setObjectNotExistsAsync(id: string, obj: ioBroker.SettableObject): Promise<void> {
        if (!this.objects.has(id)) {
            this.objects.set(id, obj);
        }
        return Promise.resolve();
    }
    delObjectAsync(id: string): Promise<void> {
        this.objects.delete(id);
        return Promise.resolve();
    }
    delForeignObjectAsync(id: string): Promise<void> {
        this.deleted.push(id);
        return Promise.resolve();
    }
    private list(type: string): Promise<{ _id: string }[]> {
        const ids = [...this.objects].filter(([, obj]) => obj.type === type).map(([id]) => id);
        return Promise.resolve(ids.map(id => ({ _id: `${NAMESPACE}.${id}` })));
    }
    getStatesOfAsync(_parent: string): Promise<{ _id: string }[] | undefined> {
        return this.list('state');
    }
    getChannelsOfAsync(_parent: string): Promise<{ _id: string }[] | undefined> {
        return this.list('channel');
    }

    setStateAsync(id: string, state: unknown): Promise<void> {
        const isObject = typeof state === 'object' && state !== null && 'val' in state;
        this.states.set(id, isObject ? state.val : state);
        return Promise.resolve();
    }
    setForeignStateAsync(id: string, val: unknown, ack: boolean): Promise<void> {
        this.foreignStates.push([id, val, ack]);
        return Promise.resolve();
    }
    getStateAsync(id: string): Promise<{ val: unknown } | null> {
        return Promise.resolve(this.states.has(id) ? { val: this.states.get(id) } : null);
    }

    writeFileAsync(id: string, path: string, data: Buffer): Promise<void> {
        if (this.brokenStorages.includes(id)) {
            return Promise.reject(new Error('disk full'));
        }
        this.files.push([id, path, data.toString()]);
        return Promise.resolve();
    }

    /** The modules only use the methods above */
    get asAdapter(): ioBroker.Adapter {
        return this as unknown as ioBroker.Adapter;
    }
}

/** Answer every https request with the given status code */
export function answerWith(statusCode: number, headers: Record<string, string> = {}, body = ''): void {
    const request = (_options: unknown, callback: (res: EventEmitter) => void): EventEmitter =>
        Object.assign(new EventEmitter(), {
            setTimeout: () => {},
            end: () =>
                setImmediate(() => {
                    const res = Object.assign(new EventEmitter(), { statusCode, headers });
                    callback(res);
                    res.emit('data', Buffer.from(body));
                    res.emit('end');
                }),
        });
    https.request = request as unknown as typeof https.request;
}

const originalRequest = https.request;
export function restoreRequests(): void {
    https.request = originalRequest;
}

/** Wait for the tasks that run in the background */
export async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}
