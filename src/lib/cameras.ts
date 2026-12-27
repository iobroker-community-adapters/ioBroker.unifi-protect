import type { ControllerClient } from './controller-client';
import type { ImageStore } from './images';
import { getEventTypesQuery } from './motions';
import { CAMERA_REALTIME_OBJECTS } from './realtime-objects';
import type { StateStore, StateUpdate } from './states';
import { runInBackground } from './tools';
import type { ProtectCamera, ProtectEvent } from './types';

/** The cameras under "cameras" */
export class Cameras {
    /** false while the last update is still running */
    done = true;
    /** true as soon as the objects of the cameras exist */
    initialized = false;
    /** Cameras whose objects exist. New cameras can appear at any time, and the controller may be offline at the start. */
    private readonly knownCameras = new Set<string>();
    /** Cameras whose objects of the last event exist */
    private readonly knownLastEvents = new Set<string>();

    constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly client: ControllerClient,
        private readonly states: StateStore,
        private readonly images: ImageStore,
    ) {}

    /** Read all cameras from the controller */
    async update(): Promise<void> {
        const filter = this.adapter.config.statesFilter.cameras;
        try {
            const cameras = await this.client.requestList<ProtectCamera>('getCameraList', 'getCameraList: ', {
                path: this.client.paths.cameras,
                onResponse: () => {
                    this.done = false;
                },
            });
            if (!cameras) {
                return;
            }

            this.states.createDevice('cameras', 'Cameras');
            const updates: StateUpdate[] = [];
            for (const camera of cameras) {
                const id = `cameras.${camera.id}`;
                const isNew = !this.knownCameras.has(camera.id);
                this.states.createChannel(id, camera.name);
                for (const [key, value] of Object.entries(camera)) {
                    this.states.collect(`${id}.${key}`, value, key, updates, filter, isNew);
                }
                if (filter.some(state => state.includes('lastMotionEvent'))) {
                    runInBackground(this.adapter, 'updateLastEvent', this.updateLastEvent(camera));
                }
                if (isNew) {
                    this.createObjects(id, camera.id);
                    this.knownCameras.add(camera.id);
                }
            }
            await this.states.write(updates);
            this.initialized = true;
        } finally {
            this.done = true;
        }
    }

    /**
     * Write a changed setting back to the camera
     *
     * @param id ID of the state: "<namespace>.cameras.<ID of the camera>.<setting>" or "...<group>.<setting>"
     * @param val new value
     */
    async changeSetting(id: string, val: ioBroker.StateValue): Promise<void> {
        const match = /cameras\.([a-z0-9]+)\.(?:([a-z]+)\.)?([a-z]+)$/i.exec(id);
        if (!match) {
            return;
        }
        const [, cameraId, group, setting] = match;

        const response = await this.client.request('changeSetting', {
            path: this.client.paths.cameras + cameraId,
            method: 'PATCH',
            body: JSON.stringify(group ? { [group]: { [setting]: val } } : { [setting]: val }),
        });
        if (response?.status === 200) {
            this.adapter.log.debug(`Camera setting ${group ?? cameraId}.${setting} set to ${val}`);
            await this.adapter.setForeignStateAsync(id, val, true);
        } else if (response) {
            this.adapter.log.error(`Status Code: ${response.status}`);
        }
    }

    /** The last event of a camera, independent of the history under "motions" */
    private async updateLastEvent(camera: ProtectCamera): Promise<void> {
        const { config } = this.adapter;
        const start = camera.lastMotion - 10 * 1000;
        const end = camera.lastMotion + 10 * 1000;

        const events = await this.client.requestList<ProtectEvent>('getMotionEvents', '', {
            path: this.client.isUnifiOS
                ? `${this.client.paths.events}?limit=1&camera=${camera.id}&${getEventTypesQuery(config)}`
                : `${this.client.paths.events}?type=motion&orderDirection=DESC&camera=${camera.id}&end=${end}&start=${start}`,
        });
        if (events?.length) {
            const updates: StateUpdate[] = [];
            const isNew = !this.knownLastEvents.has(camera.id);
            for (const [key, value] of Object.entries(events[0])) {
                const id = `cameras.${camera.id}.lastMotionEvent.${key}`;
                this.states.collect(id, value, key, updates, config.statesFilter.cameras, isNew);
            }
            this.knownLastEvents.add(camera.id);
            await this.states.write(updates);
        }
    }

    /** Create the objects that do not come from the data of the controller */
    private createObjects(id: string, cameraId: string): void {
        const { downloadLastMotionThumb, takeSnapshotForLastMotion } = this.adapter.config;
        const urls = [
            { state: `${id}.lastMotionEvent.thumbnailUrl`, enabled: downloadLastMotionThumb, file: `${cameraId}.jpg` },
            {
                state: `${id}.lastMotionEvent.snapshotUrl`,
                enabled: takeSnapshotForLastMotion,
                file: `${cameraId}_snapshot.jpg`,
            },
        ];
        for (const { state, enabled, file } of urls) {
            if (enabled) {
                this.states.createWithValue(
                    state,
                    { name: 'thumbnailUrl', type: 'string', read: true, write: false, role: 'value' },
                    this.images.getUrl(`/lastMotion/${file}`),
                );
            } else {
                this.states.delete(state);
            }
        }
        this.adapter.subscribeStates(`${id}.lastMotionEvent.thumbnail`);

        // Button to take a snapshot
        this.states.create(`${id}.manualSnapshot`, {
            type: 'state',
            common: {
                name: 'take a manual snapshot',
                type: 'boolean',
                role: 'button',
                read: false,
                write: true,
                desc: 'Take a snapshot, its URL is written to manualSnapshotUrl',
            },
            native: {},
        });
        this.adapter.subscribeStates(`${id}.manualSnapshot`);
        this.states.create(`${id}.manualSnapshotUrl`, {
            type: 'state',
            common: { name: 'manual snapshot url', type: 'string', read: true, write: false, role: 'value' },
            native: {},
        });

        for (const [state, obj] of Object.entries(CAMERA_REALTIME_OBJECTS)) {
            this.states.create(`${id}.${state}`, obj);
        }
    }
}
