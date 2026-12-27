import { Adapter, type AdapterOptions } from '@iobroker/adapter-core';
import { writeFile } from 'node:fs/promises';
import { Cameras } from './lib/cameras';
import { ControllerClient } from './lib/controller-client';
import { ImageStore, type DownloadedImage } from './lib/images';
import { MotionEvents } from './lib/motions';
import { isWritableState, StateStore } from './lib/states';
import { runInBackground } from './lib/tools';
import { ProtectApi } from './protect_api/protect-api';
import { ProtectUpdateEvents } from './protect_api/protect-update-events';

/** Retries for the thumbnail of a new event, Protect needs time to save it */
const LAST_MOTION_RETRIES = 30;

export class UnifiProtect extends Adapter {
    private readonly client = new ControllerClient(this);
    private readonly states = new StateStore(this);
    private readonly images = new ImageStore(this, this.client);
    private readonly cameras = new Cameras(this, this.client, this.states, this.images);
    private readonly motions = new MotionEvents(this, this.client, this.states, this.images);
    /** Realtime connection, only available with UniFi OS */
    private api: ProtectApi | undefined;
    private events: ProtectUpdateEvents | undefined;
    private pollTimer: ioBroker.Timeout | undefined;

    constructor(options: Partial<AdapterOptions> = {}) {
        super({ ...options, name: 'unifi-protect' });
        this.on('ready', () => runInBackground(this, 'onReady', this.onReady()));
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('message', obj => this.onMessage(obj));
        this.on('unload', callback => this.onUnload(callback));
    }

    /** Is called when databases are connected and adapter received configuration */
    private async onReady(): Promise<void> {
        try {
            await this.fixStateTypes();
        } catch (error) {
            this.log.warn(`Cannot correct the types of the states: ${String(error)}`);
        }
        try {
            await this.images.init();
        } catch (error) {
            this.log.warn(`Cannot check if vis is installed: ${String(error)}`);
        }
        await this.poll();
    }

    /** Is called when adapter shuts down - callback has to be called under any circumstances! */
    private onUnload(callback: () => void): void {
        try {
            this.clearTimeout(this.pollTimer);
            this.api?.unload();
            this.events?.unload();
            this.log.info('cleaned everything up...');
        } catch {
            // ignore errors while stopping
        }
        callback();
    }

    /** Is called if a subscribed state changes */
    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state) {
            this.log.silly(`state ${id} deleted`);
            return;
        }
        this.log.silly(`state ${id} changed: ${state.val} (ack = ${state.ack})`);

        const [, cameraId, name] = /\.cameras\.([^.]+)\.(.+)$/.exec(id) ?? [];
        if (name === 'lastMotionEvent.thumbnail' && this.config.downloadLastMotionThumb) {
            this.updateLastMotionImages(cameraId, state.val);
            return;
        }
        // Acknowledged values come from the controller, so they must not be sent back
        if (isWritableState(id) && !state.ack) {
            runInBackground(this, 'changeSetting', this.cameras.changeSetting(id, state.val));
        }
        if (name === 'manualSnapshot') {
            runInBackground(this, 'takeManualSnapshot', this.takeManualSnapshot(cameraId));
        }
    }

    /**
     * Some message was sent to this instance over message box.
     * User scripts call these commands with sendTo, see README.md.
     */
    private onMessage(obj: ioBroker.Message): void {
        if (typeof obj !== 'object' || !obj.message || !obj.callback) {
            return;
        }
        const { thumbnail, cameraid, path } = obj.message as { thumbnail: string; cameraid: string; path: string };
        const answer = async (image: DownloadedImage | null | undefined): Promise<void> => {
            // There was never an answer if the controller cannot be reached
            if (image !== undefined) {
                if (image) {
                    await writeFile(path, image.data);
                }
                this.sendTo(obj.from, obj.command, image && path, obj.callback);
            }
        };
        if (obj.command === 'getThumbnail') {
            runInBackground(this, 'getThumbnail', this.images.downloadThumbnail(thumbnail).then(answer));
        } else if (obj.command === 'getSnapshot') {
            runInBackground(this, 'getSnapshot', this.images.downloadSnapshot(cameraid).then(answer));
        }
    }

    /**
     * Versions before 2.0.0 created a state with the type "object" if its first value was null, e.g. the end of a
     * running motion. The adapter never writes objects, so every later value was reported as wrong in the log.
     */
    private async fixStateTypes(): Promise<void> {
        const objects = await this.getAdapterObjectsAsync();
        for (const [id, obj] of Object.entries(objects)) {
            if (obj?.type === 'state' && obj.common?.type === 'object') {
                await this.extendForeignObjectAsync(id, { common: { type: 'mixed' } });
            }
        }
    }

    /** Read the cameras and events from the controller and schedule the next run */
    private async poll(): Promise<void> {
        try {
            if (this.config.protectip !== '127.0.0.1') {
                await this.client.renewToken(this.client.isTokenExpiring());
                if (this.cameras.done && this.client.gotToken) {
                    runInBackground(this, 'getCameraList', this.updateCameras());
                }
                if (this.motions.done && this.client.gotToken) {
                    runInBackground(this, 'getMotionEvents', this.motions.update());
                }
            }
            if (this.api) {
                runInBackground(this, 'refreshDevices', this.api.refreshDevices());
            }
        } finally {
            this.pollTimer = this.setTimeout(
                () => runInBackground(this, 'poll', this.poll()),
                this.config.interval * 1000,
            );
        }
    }

    private async updateCameras(): Promise<void> {
        await this.cameras.update();
        // The realtime events are written into the objects of the cameras, so these must exist
        if (this.client.isUnifiOS && this.cameras.initialized && !this.api) {
            await this.startRealtimeEvents();
        }
    }

    private async startRealtimeEvents(): Promise<void> {
        this.api = new ProtectApi(this);
        this.events = new ProtectUpdateEvents(this, this.api, this.images);
        await this.events.init();
    }

    /** Store the thumbnail and, if selected, a snapshot for the last motion of a camera */
    private updateLastMotionImages(cameraId: string, thumbnailId: ioBroker.StateValue): void {
        if (this.config.takeSnapshotForLastMotion) {
            this.setTimeout(
                () => {
                    const snapshot = this.images.downloadSnapshot(
                        cameraId,
                        this.config.takeSnapshotForLastMotionWidth || undefined,
                    );
                    runInBackground(
                        this,
                        'getSnapshot',
                        snapshot.then(
                            image => image && this.images.store(`/lastMotion/${cameraId}_snapshot.jpg`, image.data),
                        ),
                    );
                },
                this.config.takeSnapshotForLastMotionDelay * 1000 || 0,
            );
        }

        // Not every event has a thumbnail
        if (typeof thumbnailId === 'string' && thumbnailId) {
            this.log.debug(`update lastMotion thumbnail for cam ${cameraId}`);
            const thumbnail = this.images.downloadThumbnail(
                thumbnailId,
                this.config.downloadLastMotionThumbWidth || undefined,
                LAST_MOTION_RETRIES,
            );
            runInBackground(
                this,
                'getThumbnail',
                thumbnail.then(image => image && this.images.store(`/lastMotion/${cameraId}.jpg`, image.data)),
            );
        }
    }

    private async takeManualSnapshot(cameraId: string): Promise<void> {
        const path = `/manual/${cameraId}/${Date.now()}.jpg`;
        const image = await this.images.downloadSnapshot(cameraId, this.config.takeSnapshotManualWidth || undefined);
        if (image && (await this.images.store(path, image.data))) {
            await this.setStateAsync(`cameras.${cameraId}.manualSnapshotUrl`, this.images.getUrl(path), true);
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new UnifiProtect(options);
} else {
    // otherwise start the instance directly
    (() => new UnifiProtect())();
}
