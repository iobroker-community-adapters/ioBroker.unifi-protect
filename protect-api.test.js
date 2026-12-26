'use strict';

const assert = require('node:assert/strict');
const ProtectApi = require('./protect_api/protect-api');

function createApi(protectport) {
    const log = { error() {}, warn() {}, info() {}, debug() {}, silly() {} };
    // @ts-expect-error only the used settings are given
    return new ProtectApi({ protectip: 'nvr.local', protectport, username: 'user', password: 'pass' }, log);
}

describe('ProtectApi', () => {
    // the old configuration dialog stored the port as a string
    for (const port of [8443, '8443']) {
        it(`uses the configured port ${JSON.stringify(port)} for all requests`, async () => {
            const api = createApi(port);
            const urls = [];
            // @ts-expect-error a stub is enough here
            api.fetch = async url => {
                urls.push(url);
                return urls.length === 1 ? { headers: new Headers() } : null;
            };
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
