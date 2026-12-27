'use strict';

const assert = require('node:assert/strict');
const https = require('node:https');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const NAMESPACE = 'unifi-protect.0';

/** Load main.js with a stub of the adapter base class, so no js-controller is needed */
function createAdapter() {
    const originalLoad = Module._load;
    Module._load = function (request, ...args) {
        if (request === '@iobroker/adapter-core') {
            return {
                Adapter: class {
                    on() {}
                },
            };
        }
        return originalLoad.call(this, request, ...args);
    };
    let adapter;
    try {
        adapter = require('./main.js')({});
    } finally {
        Module._load = originalLoad;
    }
    adapter.namespace = NAMESPACE;
    adapter.errors = [];
    adapter.log = { error: text => adapter.errors.push(text), warn() {}, info() {}, debug() {}, silly() {} };
    adapter.config = {
        protectip: 'localhost',
        protectport: 443,
        interval: 60,
        getMotions: true,
        motionTypes: { motion: true },
        statesFilter: { cameras: [], motions: ['start'] },
    };
    adapter.setTimeout = () => undefined;
    adapter.clearTimeout = () => {};
    return adapter;
}

/** Answer every https request with the given status code */
function answerWith(statusCode, headers = {}, body = '') {
    https.request = (options, callback) => {
        const req = new EventEmitter();
        req.write = () => {};
        req.setTimeout = () => {};
        req.end = () =>
            setImmediate(() => {
                const res = new EventEmitter();
                Object.assign(res, { statusCode, headers, resume() {} });
                callback(res);
                res.emit('data', body);
                res.emit('end');
            });
        return req;
    };
}

describe('adapter', () => {
    const originalRequest = https.request;
    afterEach(() => {
        https.request = originalRequest;
    });

    describe('deleteOldMotionEvents', () => {
        const uuidOld = 'c122f742-0000-4000-8000-000000000001';
        const uuidNew = '8670b058-0000-4000-8000-000000000002';

        it('deletes events with a UUID or a hex ID and keeps the current ones and lastMotion', () => {
            const adapter = createAdapter();
            const ids = [
                `${uuidOld}.thumbnail_image`,
                '61481552023aaaaa700119e0.start',
                `${uuidNew}.thumbnail_image`,
                'lastMotion.start',
            ];
            const deleted = [];
            adapter.getStatesOf = (parent, callback) =>
                callback(
                    null,
                    ids.map(id => ({ _id: `${NAMESPACE}.motions.${id}` })),
                );
            adapter.getChannelsOf = (parent, callback) =>
                callback(null, [
                    { _id: `${NAMESPACE}.motions.${uuidOld}` },
                    { _id: `${NAMESPACE}.motions.${uuidNew}` },
                ]);
            adapter.delForeignObject = id => deleted.push(id.slice(`${NAMESPACE}.motions.`.length));

            adapter.deleteOldMotionEvents([{ id: uuidNew }]);

            assert.deepEqual(deleted, [`${uuidOld}.thumbnail_image`, '61481552023aaaaa700119e0.start', uuidOld]);
        });

        it('ignores an error or a missing list', () => {
            const adapter = createAdapter();
            adapter.getStatesOf = (parent, callback) => callback(new Error('DB closed'));
            adapter.getChannelsOf = (parent, callback) => callback(null, undefined);
            adapter.delForeignObject = () => assert.fail('nothing to delete');
            adapter.deleteOldMotionEvents([]);
        });
    });

    describe('images of motion events', () => {
        const event = { id: 'event1', camera: 'cam1', start: 1, thumbnail: 'e-event1' };

        for (const selected of [true, false]) {
            it(`are ${selected ? '' : 'not '}stored if the thumbnail is ${selected ? '' : 'not '}selected`, () => {
                const adapter = createAdapter();
                const images = [];
                adapter.config.statesFilter.motions = selected ? ['start', 'thumbnail'] : ['start'];
                adapter.createOwnState = (id, value, desc, states) => states;
                adapter.addMotionEventsCameraName = () => {};
                adapter.setTimeout = callback => callback();
                adapter.getThumbnailBase64 = id => images.push(id);
                adapter.addMotionEvents([event], false);
                assert.deepEqual(images, selected ? ['motions.event1.thumbnail_image'] : []);
            });
        }

        it('are skipped if the event has no thumbnail', () => {
            const adapter = createAdapter();
            adapter.setObjectNotExists = () => assert.fail('no object expected');
            adapter.getThumbnailBase64('motions.event1.thumbnail_image', null, false, undefined);
        });
    });

    describe('fixStateTypes', () => {
        it('corrects only states with the type "object"', async () => {
            const adapter = createAdapter();
            const changed = [];
            adapter.getAdapterObjectsAsync = async () => ({
                [`${NAMESPACE}.motions.lastMotion.end`]: { type: 'state', common: { type: 'object' } },
                [`${NAMESPACE}.motions.lastMotion.start`]: { type: 'state', common: { type: 'number' } },
                [`${NAMESPACE}.realTimeEvents.lastMotion.raw`]: { type: 'state', common: { type: 'json' } },
                [`${NAMESPACE}.motions.lastMotion`]: { type: 'channel', common: {} },
            });
            adapter.extendForeignObjectAsync = async (id, obj) => changed.push([id, obj]);
            await adapter.fixStateTypes();
            assert.deepEqual(changed, [[`${NAMESPACE}.motions.lastMotion.end`, { common: { type: 'mixed' } }]]);
        });
    });

    describe('storing images', () => {
        const write = async (hasVis, fails) => {
            const adapter = createAdapter();
            const files = [];
            adapter.isUnifiOS = true;
            adapter.hasVis = hasVis;
            adapter.writeFileAsync = async (id, path, data) => {
                if (fails?.includes(id)) {
                    throw new Error('disk full');
                }
                files.push([id, path, data.toString()]);
            };
            answerWith(200, {}, 'jpeg');
            const result = await new Promise(resolve =>
                adapter.getSnapshot('cam1', '/lastMotion/cam1.jpg', resolve, 640, true),
            );
            return { adapter, files, result };
        };

        it('uses only the own storage without vis', async () => {
            const { adapter, files, result } = await write(false);
            assert.deepEqual(files, [[NAMESPACE, '/lastMotion/cam1.jpg', 'jpeg']]);
            assert.equal(adapter.getImageUrl(result), `/${NAMESPACE}/lastMotion/cam1.jpg`);
        });

        it('additionally uses vis.0 with the same URL as before if vis is installed', async () => {
            const { adapter, files, result } = await write(true);
            assert.deepEqual(files, [
                [NAMESPACE, '/lastMotion/cam1.jpg', 'jpeg'],
                ['vis.0', '/unifi-protect/lastMotion/cam1.jpg', 'jpeg'],
            ]);
            assert.equal(adapter.getImageUrl(result), '/vis.0/unifi-protect/lastMotion/cam1.jpg');
        });

        it('still stores the image in vis.0 if the own storage fails', async () => {
            const { files, result } = await write(true, [NAMESPACE]);
            assert.deepEqual(files, [['vis.0', '/unifi-protect/lastMotion/cam1.jpg', 'jpeg']]);
            assert.equal(result, '/lastMotion/cam1.jpg');
        });

        it('returns no path if there is no image under the URL', async () => {
            assert.equal((await write(false, [NAMESPACE])).result, null);
            assert.equal((await write(true, ['vis.0'])).result, null);
        });
    });

    describe('errors of the controller', () => {
        it('login() rejects on 502 instead of waiting forever', async () => {
            const adapter = createAdapter();
            answerWith(502);
            await assert.rejects(adapter.login());
        });

        it('determineEndpointStyle() rejects on 502 instead of waiting forever', async () => {
            const adapter = createAdapter();
            answerWith(502);
            await assert.rejects(adapter.determineEndpointStyle());
        });

        it('updateData() schedules the next run after a failed login', async () => {
            const adapter = createAdapter();
            let scheduled = 0;
            adapter.setTimeout = () => ++scheduled;
            answerWith(502);
            await adapter.updateData();
            assert.equal(scheduled, 1);
        });

        it('getCameraList() is possible again after a 502', async () => {
            const adapter = createAdapter();
            answerWith(502);
            adapter.getCameraList(false);
            await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
            assert.equal(adapter.camerasDone, true);
            assert.deepEqual(adapter.errors, ['getCameraList: Status Code: 502']);
        });
    });
});
