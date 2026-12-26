'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const ProtectUpdateEvents = require('./protect_api/protect-update-events');

function frame(type, content) {
    const data = Buffer.from(JSON.stringify(content));
    const header = Buffer.alloc(8);
    header[0] = type;
    header[1] = 1; // JSON
    header.writeUInt32BE(data.length, 4);
    return Buffer.concat([header, data]);
}

/** Send the payloads as camera updates and return the written values of isMotionDetected */
function receive(cameraStates, payloads) {
    const updatesWebsocket = new EventEmitter();
    const written = [];
    const log = { error: text => assert.fail(text), warn() {}, info() {}, debug() {}, silly() {} };
    const events = Object.create(ProtectUpdateEvents.prototype);
    Object.assign(events, {
        lastMotion: {},
        config: { statesFilter: { cameras: cameraStates, motions: [] } },
        log,
        protectApi: { updatesWebsocket, getFullNameById: id => id },
        protect: {
            setState: (id, val, ack) => id.endsWith('.isMotionDetected') && written.push([id, val, ack]),
        },
    });
    events.configureUpdatesListener();
    for (const payload of payloads) {
        const action = { action: 'update', id: 'cam1', modelKey: 'camera' };
        updatesWebsocket.emit('message', Buffer.concat([frame(1, action), frame(2, payload)]));
    }
    return written;
}

describe('realtime events', () => {
    const payloads = [{ isMotionDetected: true, lastMotion: 1 }, { upSince: 1 }, { isMotionDetected: false }];

    it('update isMotionDetected at the start and at the end of a motion', () => {
        assert.deepEqual(receive(['isMotionDetected'], payloads), [
            ['cameras.cam1.isMotionDetected', true, true],
            ['cameras.cam1.isMotionDetected', false, true],
        ]);
    });

    it('do not write isMotionDetected if it is not selected', () => {
        assert.deepEqual(receive(['name'], payloads), []);
    });
});
