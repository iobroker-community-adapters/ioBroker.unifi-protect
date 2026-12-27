import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MockAdapter } from '../../test/mock-adapter';
import type { ImageStore } from '../lib/images';
import type { ProtectApi } from './protect-api';
import { ProtectUpdateEvents } from './protect-update-events';

function frame(type: number, content: unknown): Buffer {
    const data = Buffer.from(JSON.stringify(content));
    const header = Buffer.alloc(8);
    header[0] = type;
    header[1] = 1; // JSON
    header.writeUInt32BE(data.length, 4);
    return Buffer.concat([header, data]);
}

/** Send the payloads as camera updates and return the written values of isMotionDetected */
function receive(cameraStates: string[], payloads: unknown[]): unknown[] {
    const mock = new MockAdapter();
    mock.config.statesFilter.cameras = cameraStates;
    const written: unknown[] = [];
    mock.setStateAsync = (id, ...args: unknown[]) => {
        if (id.endsWith('.isMotionDetected')) {
            written.push([id, ...args]);
        }
        return Promise.resolve();
    };
    const updatesWebsocket = new EventEmitter();
    const api = { updatesWebsocket, getFullNameById: (id: string) => id } as unknown as ProtectApi;
    new ProtectUpdateEvents(mock.asAdapter, api, {} as ImageStore).configureUpdatesListener();

    for (const payload of payloads) {
        const action = { action: 'update', id: 'cam1', modelKey: 'camera' };
        updatesWebsocket.emit('message', Buffer.concat([frame(1, action), frame(2, payload)]));
    }
    assert.deepEqual(mock.errors, []);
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
