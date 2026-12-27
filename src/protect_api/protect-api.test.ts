import assert from 'node:assert/strict';
import { MockAdapter } from '../../test/mock-adapter';
import { ProtectApi } from './protect-api';

function createApi(protectport: number | string): ProtectApi {
    const mock = new MockAdapter();
    Object.assign(mock.config, { protectip: 'nvr.local', protectport });
    return new ProtectApi(mock.asAdapter);
}

describe('ProtectApi', () => {
    // the old configuration dialog stored the port as a string
    for (const port of [8443, '8443']) {
        it(`uses the configured port ${JSON.stringify(port)} for all requests`, async () => {
            const api = createApi(port);
            const urls: string[] = [];
            Object.assign(api, {
                fetch: (url: string) => {
                    urls.push(url);
                    return Promise.resolve(urls.length === 1 ? { headers: new Headers() } : null);
                },
            });
            assert.equal(await api.login(), false);
            api.unload();

            assert.deepEqual(urls, ['https://nvr.local:8443', 'https://nvr.local:8443/api/auth/login']);
            assert.equal(api.bootstrapUrl(), 'https://nvr.local:8443/proxy/protect/api/bootstrap');
            assert.equal(api.updatesUrl(), 'wss://nvr.local:8443/proxy/protect/ws/updates');
        });
    }

    it('uses the default port if none is configured', () => {
        const api = createApi('');
        api.unload();
        assert.equal(api.authUrl(), 'https://nvr.local/api/auth/login');
    });
});
