import type { ControllerClient } from './controller-client';
import type { ImageStore } from './images';
import type { StateStore, StateUpdate } from './states';
import { runInBackground } from './tools';
import type { ProtectEvent } from './types';

/** Delay between the downloads of the thumbnails of several events in ms */
const DOWNLOAD_DELAY = 300;

/** Query of the event types that are selected in the settings */
export function getEventTypesQuery(config: ioBroker.AdapterConfig): string {
    const types = Object.keys(config.motionTypes).filter(type => config.motionTypes[type] === true);
    return `types=${types.join('&types=')}`;
}

/** The newest events of every camera in the original order (the newest is the last one) */
export function limitEventsPerCamera(events: ProtectEvent[], limit: number): ProtectEvent[] {
    const counts = new Map<string, number>();
    return events
        .toReversed()
        .filter(({ camera }) => {
            const count = counts.get(camera) ?? 0;
            counts.set(camera, count + 1);
            return count < limit;
        })
        .reverse();
}

/** The motion events under "motions" */
export class MotionEvents {
    /** false while the last update is still running */
    done = true;
    /** true until the controller has delivered the events for the first time */
    private isFirstRun = true;

    constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly client: ControllerClient,
        private readonly states: StateStore,
        private readonly images: ImageStore,
    ) {}

    /** Read the events from the controller */
    async update(): Promise<void> {
        this.done = false;
        try {
            const { config } = this.adapter;
            const now = Date.now();
            const start = now - (config.getMotions ? config.secMotions : config.interval + 10) * 1000;
            const end = now + 10 * 1000;

            const events = await this.client.requestList<ProtectEvent>('getMotionEvents', '', {
                path: this.client.isUnifiOS
                    ? `${this.client.paths.events}?end=${end}&start=${start}&${getEventTypesQuery(config)}`
                    : `${this.client.paths.events}?type=motion&end=${end}&start=${start}`,
            });
            if (events) {
                this.states.createDevice('motions', 'Motion Events');
                const currentEvents = limitEventsPerCamera(events, config.numMotions);
                await this.deleteOldEvents(currentEvents);
                await this.addEvents(currentEvents, this.isFirstRun);
                this.isFirstRun = false;
            }
        } finally {
            this.done = true;
        }
    }

    async addEvents(events: ProtectEvent[], isFirstRun: boolean): Promise<void> {
        const filter = this.adapter.config.statesFilter.motions;
        const updates: StateUpdate[] = [];

        if (this.adapter.config.getMotions) {
            events.forEach((event, index) => {
                const id = `motions.${event.id}`;
                if (isFirstRun) {
                    this.states.createChannel(id, String(event.score ?? id));
                }
                this.collect(id, event, updates);

                // The images are about 100 KB each, so store them only if the thumbnail is selected in the settings
                if (filter.includes('thumbnail')) {
                    this.adapter.setTimeout(
                        () =>
                            runInBackground(this.adapter, 'updateThumbnails', this.updateThumbnails(id, event, false)),
                        (index + 1) * DOWNLOAD_DELAY,
                    );
                }
                runInBackground(this.adapter, 'updateCameraName', this.updateCameraName(id, event.camera));
            });
        }

        const last = events.at(-1);
        if (last) {
            this.collect('motions.lastMotion', last, updates);
            if (this.adapter.config.downloadLastMotionThumb) {
                runInBackground(this.adapter, 'updateLastThumbnails', this.updateLastThumbnails(last, isFirstRun));
            }
            runInBackground(this.adapter, 'updateCameraName', this.updateCameraName('motions.lastMotion', last.camera));
        }

        await this.states.write(updates);
    }

    /** Delete the events that the controller did not deliver anymore */
    async deleteOldEvents(events: ProtectEvent[]): Promise<void> {
        const prefix = `${this.adapter.namespace}.motions.`;
        const currentIds = new Set(['lastMotion', ...events.map(event => event.id)]);

        const objects = [
            ...((await this.adapter.getStatesOfAsync('motions')) || []),
            ...((await this.adapter.getChannelsOfAsync('motions')) || []),
        ];
        // Event IDs are hex strings on old and UUIDs (with dashes) on current Protect versions
        const oldIds = objects
            .map(({ _id }) => _id)
            .filter(id => id.startsWith(prefix) && !currentIds.has(id.slice(prefix.length).split('.')[0]));
        await Promise.all(
            oldIds.map(id =>
                this.adapter.delForeignObjectAsync(id, { recursive: true }).catch(() => {
                    // already deleted together with its channel
                }),
            ),
        );
    }

    private collect(id: string, event: ProtectEvent, updates: StateUpdate[]): void {
        const filter = this.adapter.config.statesFilter.motions;
        for (const [key, value] of Object.entries(event)) {
            // New events appear all the time, so the objects are managed with every update
            this.states.collect(`${id}.${key}`, value, key, updates, filter, true);
        }
    }

    private async updateThumbnails(id: string, event: ProtectEvent, force: boolean): Promise<void> {
        const image = await this.images.updateThumbnailState(`${id}.thumbnail_image`, event.thumbnail, force);
        // The small thumbnail is only ready when the thumbnail is ready
        if (image !== undefined) {
            await this.images.updateThumbnailState(`${id}.thumbnail_image_small`, event.id, force);
        }
    }

    /** Update the thumbnails of the last motion if they are older than the event */
    private async updateLastThumbnails(last: ProtectEvent, isFirstRun: boolean): Promise<void> {
        const id = 'motions.lastMotion';
        const thumbnail = await this.adapter.getStateAsync(`${id}.thumbnail_image`);
        if (thumbnail?.val && thumbnail.lc && !isFirstRun) {
            const timestamp = last.timestamp ?? 0;
            if (thumbnail.lc >= (last.end ?? 0) && thumbnail.lc >= timestamp) {
                const end = await this.adapter.getStateAsync(`${id}.end`);
                if (!end?.val || !end.lc || (thumbnail.ts >= end.lc && thumbnail.ts >= timestamp)) {
                    return;
                }
            }
        }
        await this.updateThumbnails(id, last, true);
    }

    private async updateCameraName(id: string, cameraId: string): Promise<void> {
        const name = await this.adapter.getStateAsync(`cameras.${cameraId}.name`);
        if (name?.val) {
            await this.adapter.setObjectNotExistsAsync(`${id}.camera_name`, {
                type: 'state',
                common: { name: 'camera name', type: 'string', read: true, write: false, role: 'value' },
                native: {},
            });
            await this.adapter.setStateAsync(`${id}.camera_name`, name, true);
        }
    }
}
