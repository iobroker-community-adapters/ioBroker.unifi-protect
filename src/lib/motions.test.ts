import assert from 'node:assert/strict';
import { MockAdapter, NAMESPACE, settle } from '../../test/mock-adapter';
import { ControllerClient } from './controller-client';
import { ImageStore } from './images';
import { limitEventsPerCamera, MotionEvents } from './motions';
import { StateStore } from './states';
import type { ProtectEvent } from './types';

function createMotions(): { mock: MockAdapter; motions: MotionEvents; thumbnails: string[] } {
    const mock = new MockAdapter();
    mock.setTimeout = callback => callback() as undefined;
    mock.states.set('cameras.cam1.name', 'Garage');
    const client = new ControllerClient(mock.asAdapter);
    const images = new ImageStore(mock.asAdapter, client);
    const thumbnails: string[] = [];
    images.updateThumbnailState = id => {
        thumbnails.push(id);
        return Promise.resolve('data:');
    };
    return {
        mock,
        motions: new MotionEvents(mock.asAdapter, client, new StateStore(mock.asAdapter), images),
        thumbnails,
    };
}

function createEvent(id: string, start: number, camera = 'cam1'): ProtectEvent {
    return { id, camera, type: 'motion', start, score: 50, thumbnail: `e-${id}` };
}

describe('motion events', () => {
    describe('configuration', () => {
        for (const isFirstRun of [true, false]) {
            for (const getMotions of [true, false]) {
                for (const downloadLastMotionThumb of [true, false]) {
                    it(`history=${getMotions}, startup=${isFirstRun}, last thumbnail=${downloadLastMotionThumb}`, async () => {
                        const { mock, motions, thumbnails } = createMotions();
                        Object.assign(mock.config, { getMotions, downloadLastMotionThumb });
                        mock.config.statesFilter.motions = ['start', 'thumbnail'];

                        await motions.addEvents([createEvent('event1', 100), createEvent('event2', 200)], isFirstRun);
                        await settle();

                        for (const id of ['motions.event1', 'motions.event2']) {
                            assert.equal(mock.states.has(`${id}.start`), getMotions);
                            assert.equal(mock.states.has(`${id}.camera_name`), getMotions);
                            assert.equal(mock.objects.has(id), getMotions && isFirstRun);
                            assert.equal(thumbnails.includes(`${id}.thumbnail_image`), getMotions);
                            assert.equal(thumbnails.includes(`${id}.thumbnail_image_small`), getMotions);
                        }
                        assert.equal(mock.states.get('motions.lastMotion.start'), 200);
                        assert.equal(mock.states.get('motions.lastMotion.camera_name'), 'Garage');
                        assert.equal(
                            thumbnails.includes('motions.lastMotion.thumbnail_image'),
                            downloadLastMotionThumb,
                        );
                        assert.deepEqual(mock.errors, []);
                    });
                }
            }
        }

        it('an empty list creates no objects', async () => {
            const { mock, motions } = createMotions();
            await motions.addEvents([], true);
            await settle();
            assert.equal(mock.objects.size, 0);
        });
    });

    for (const selected of [true, false]) {
        it(`images are ${selected ? '' : 'not '}stored if the thumbnail is ${selected ? '' : 'not '}selected`, async () => {
            const { mock, motions, thumbnails } = createMotions();
            mock.config.statesFilter.motions = selected ? ['start', 'thumbnail'] : ['start'];
            await motions.addEvents([createEvent('event1', 100)], false);
            await settle();
            assert.deepEqual(
                thumbnails,
                selected ? ['motions.event1.thumbnail_image', 'motions.event1.thumbnail_image_small'] : [],
            );
        });
    }

    it('limits the number of events per camera and keeps the newest', () => {
        const events = [
            createEvent('a1', 1, 'a'),
            createEvent('b1', 2, 'b'),
            createEvent('a2', 3, 'a'),
            createEvent('a3', 4, 'a'),
        ];
        assert.deepEqual(
            limitEventsPerCamera(events, 2).map(({ id }) => id),
            ['b1', 'a2', 'a3'],
        );
    });

    describe('deleteOldEvents', () => {
        const uuidOld = 'c122f742-0000-4000-8000-000000000001';
        const uuidNew = '8670b058-0000-4000-8000-000000000002';

        it('deletes events with a UUID or a hex ID and keeps the current ones and lastMotion', async () => {
            const { mock, motions } = createMotions();
            for (const id of [
                `${uuidOld}.thumbnail_image`,
                '61481552023aaaaa700119e0.start',
                `${uuidNew}.thumbnail_image`,
                'lastMotion.start',
            ]) {
                mock.objects.set(`motions.${id}`, { type: 'state' } as ioBroker.SettableObject);
            }
            for (const id of [uuidOld, uuidNew]) {
                mock.objects.set(`motions.${id}`, { type: 'channel' } as ioBroker.SettableObject);
            }

            await motions.deleteOldEvents([createEvent(uuidNew, 1)]);

            assert.deepEqual(
                mock.deleted,
                [`${uuidOld}.thumbnail_image`, '61481552023aaaaa700119e0.start', uuidOld].map(
                    id => `${NAMESPACE}.motions.${id}`,
                ),
            );
        });

        it('ignores a missing list', async () => {
            const { mock, motions } = createMotions();
            mock.getStatesOfAsync = () => Promise.resolve(undefined);
            mock.getChannelsOfAsync = () => Promise.resolve(undefined);
            await motions.deleteOldEvents([]);
            assert.deepEqual(mock.deleted, []);
        });
    });
});
