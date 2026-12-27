import assert from 'node:assert/strict';
import Module from 'node:module';
import { answerWith, MockAdapter, NAMESPACE, restoreRequests } from '../test/mock-adapter';

/** The tested private methods */
interface TestedAdapter extends MockAdapter {
    getAdapterObjectsAsync(): Promise<Record<string, unknown>>;
    extendForeignObjectAsync(id: string, obj: unknown): Promise<void>;
    fixStateTypes(): Promise<void>;
    poll(): Promise<void>;
}

/** Load the adapter with a stub of the adapter base class */
function createAdapter(): TestedAdapter {
    const loader = Module as unknown as { _load: (request: string, ...args: unknown[]) => unknown };
    const originalLoad = loader._load;
    loader._load = function (request, ...args) {
        return request === '@iobroker/adapter-core'
            ? { Adapter: MockAdapter }
            : originalLoad.call(this, request, ...args);
    };
    try {
        const start = Module.createRequire(__filename)('./main') as (options: object) => TestedAdapter;
        return start({});
    } finally {
        loader._load = originalLoad;
    }
}

describe('adapter', () => {
    afterEach(restoreRequests);

    it('fixStateTypes() corrects only states with the type "object"', async () => {
        const adapter = createAdapter();
        const changed: unknown[] = [];
        adapter.getAdapterObjectsAsync = () =>
            Promise.resolve({
                [`${NAMESPACE}.motions.lastMotion.end`]: { type: 'state', common: { type: 'object' } },
                [`${NAMESPACE}.motions.lastMotion.start`]: { type: 'state', common: { type: 'number' } },
                [`${NAMESPACE}.realTimeEvents.lastMotion.raw`]: { type: 'state', common: { type: 'json' } },
                [`${NAMESPACE}.motions.lastMotion`]: { type: 'channel', common: {} },
            });
        adapter.extendForeignObjectAsync = (id, obj) => {
            changed.push([id, obj]);
            return Promise.resolve();
        };
        await adapter.fixStateTypes();
        assert.deepEqual(changed, [[`${NAMESPACE}.motions.lastMotion.end`, { common: { type: 'mixed' } }]]);
    });

    it('poll() schedules the next run after a failed login', async () => {
        const adapter = createAdapter();
        answerWith(502);
        await adapter.poll();
        assert.equal(adapter.timers, 1);
    });
});
