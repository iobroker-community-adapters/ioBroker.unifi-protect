import assert from 'node:assert/strict';
import { MockAdapter, NAMESPACE } from '../../test/mock-adapter';
import { ControllerClient } from './controller-client';
import { ImageStore } from './images';

const PATH = '/lastMotion/cam1.jpg';

function createStore(hasVis: boolean, brokenStorages: string[] = []): { mock: MockAdapter; images: ImageStore } {
    const mock = new MockAdapter();
    mock.brokenStorages = brokenStorages;
    const images = new ImageStore(mock.asAdapter, new ControllerClient(mock.asAdapter));
    images.hasVis = hasVis;
    return { mock, images };
}

describe('storing images', () => {
    const data = Buffer.from('jpeg');

    it('uses only the own storage without vis', async () => {
        const { mock, images } = createStore(false);
        assert.equal(await images.store(PATH, data), true);
        assert.deepEqual(mock.files, [[NAMESPACE, PATH, 'jpeg']]);
        assert.equal(images.getUrl(PATH), `/${NAMESPACE}/lastMotion/cam1.jpg`);
    });

    it('additionally uses vis.0 with the same URL as before if vis is installed', async () => {
        const { mock, images } = createStore(true);
        assert.equal(await images.store(PATH, data), true);
        assert.deepEqual(mock.files, [
            [NAMESPACE, PATH, 'jpeg'],
            ['vis.0', '/unifi-protect/lastMotion/cam1.jpg', 'jpeg'],
        ]);
        assert.equal(images.getUrl(PATH), '/vis.0/unifi-protect/lastMotion/cam1.jpg');
    });

    it('still stores the image in vis.0 if the own storage fails', async () => {
        const { mock, images } = createStore(true, [NAMESPACE]);
        assert.equal(await images.store(PATH, data), true);
        assert.deepEqual(mock.files, [['vis.0', '/unifi-protect/lastMotion/cam1.jpg', 'jpeg']]);
    });

    it('fails if there is no image under the URL', async () => {
        assert.equal(await createStore(false, [NAMESPACE]).images.store(PATH, data), false);
        assert.equal(await createStore(true, ['vis.0']).images.store(PATH, data), false);
    });

    it('skips events without a thumbnail', async () => {
        const { mock, images } = createStore(false);
        assert.equal(await images.updateThumbnailState('motions.event1.thumbnail_image', null, false), undefined);
        assert.equal(mock.objects.size, 0);
    });
});
