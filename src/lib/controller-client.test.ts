import assert from 'node:assert/strict';
import { answerWith, MockAdapter, restoreRequests } from '../../test/mock-adapter';
import { Cameras } from './cameras';
import { ControllerClient } from './controller-client';
import { ImageStore } from './images';
import { StateStore } from './states';

describe('errors of the controller', () => {
    afterEach(restoreRequests);

    it('login() rejects on 502 instead of waiting forever', async () => {
        answerWith(502);
        await assert.rejects(new ControllerClient(new MockAdapter().asAdapter).login());
    });

    it('determineEndpointStyle() rejects on 502 instead of waiting forever', async () => {
        answerWith(502);
        await assert.rejects(new ControllerClient(new MockAdapter().asAdapter).determineEndpointStyle());
    });

    it('the cameras can be updated again after a 502', async () => {
        const mock = new MockAdapter();
        const adapter = mock.asAdapter;
        const client = new ControllerClient(adapter);
        const cameras = new Cameras(adapter, client, new StateStore(adapter), new ImageStore(adapter, client));
        answerWith(502);
        await cameras.update(false);
        assert.equal(cameras.done, true);
        assert.deepEqual(mock.errors, ['getCameraList: Status Code: 502']);
    });
});
