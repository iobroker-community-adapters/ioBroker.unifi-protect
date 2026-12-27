import assert from 'node:assert/strict';
import { answerWith, MockAdapter, NAMESPACE, restoreRequests } from '../../test/mock-adapter';
import { Cameras } from './cameras';
import { ControllerClient } from './controller-client';
import { ImageStore } from './images';
import { StateStore } from './states';

function createCameras(): { mock: MockAdapter; cameras: Cameras } {
    const mock = new MockAdapter();
    mock.config.statesFilter.cameras = ['name'];
    const adapter = mock.asAdapter;
    const client = new ControllerClient(adapter);
    return { mock, cameras: new Cameras(adapter, client, new StateStore(adapter), new ImageStore(adapter, client)) };
}

function answerWithCameras(...ids: string[]): void {
    answerWith(200, {}, JSON.stringify(ids.map(id => ({ id, name: `Camera ${id}` }))));
}

describe('cameras', () => {
    afterEach(restoreRequests);

    it('get their objects as soon as the controller is reachable', async () => {
        const { mock, cameras } = createCameras();
        answerWith(502);
        await cameras.update();
        assert.equal(mock.objects.size, 0);

        answerWithCameras('cam1');
        await cameras.update();
        assert.ok(mock.objects.has('cameras.cam1.name'));
        assert.ok(mock.objects.has('cameras.cam1.manualSnapshot'));
        assert.equal(mock.states.get('cameras.cam1.name'), 'Camera cam1');
    });

    it('get their objects if they are added later', async () => {
        const { mock, cameras } = createCameras();
        answerWithCameras('cam1');
        await cameras.update();
        answerWithCameras('cam1', 'cam2');
        await cameras.update();
        assert.ok(mock.objects.has('cameras.cam2.name'));
        assert.ok(mock.objects.has('cameras.cam2.manualSnapshot'));
    });

    it('acknowledge a changed setting only if the controller has accepted it', async () => {
        const { mock, cameras } = createCameras();
        const id = `${NAMESPACE}.cameras.cam1.name`;
        answerWith(500);
        await cameras.changeSetting(id, 'Garage');
        assert.deepEqual(mock.foreignStates, []);
        answerWith(200);
        await cameras.changeSetting(id, 'Garage');
        assert.deepEqual(mock.foreignStates, [[id, 'Garage', true]]);
    });
});
