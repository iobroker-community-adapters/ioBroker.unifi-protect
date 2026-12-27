import { toDataUrl, type ImageStore } from '../lib/images';
import { REALTIME_OBJECTS } from '../lib/realtime-objects';
import { runInBackground } from '../lib/tools';
import type { ProtectEvent } from '../lib/types';
import type { ProtectApi } from './protect-api';
import { decodeUpdatePacket } from './protect-updates';

/** The used attributes of a camera update, only the changed ones are present */
interface CameraUpdate {
    id?: string;
    isMotionDetected?: boolean;
    lastMotion?: number;
    lastRing?: number;
    lcdMessage?: { type?: string; text?: string; resetAt?: number | null };
}

/** Writes the realtime events of the controller into states */
export class ProtectUpdateEvents {
    /** ID of the last event of every camera to skip duplicates */
    private readonly lastMotion: Record<string, string> = {};
    private readonly lastSmartDetect: Record<string, string> = {};
    private checkTimer: ioBroker.Timeout | undefined;

    constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly api: ProtectApi,
        private readonly images: ImageStore,
    ) {}

    async init(): Promise<void> {
        for (const [id, obj] of Object.entries(REALTIME_OBJECTS)) {
            await this.adapter.setObjectNotExistsAsync(id, obj);
        }
        // Process events of every new websocket immediately (the objects exist now).
        this.api.onUpdatesWebsocketCreated = () => this.configureUpdatesListener();
        this.check();
    }

    unload(): void {
        this.adapter.clearTimeout(this.checkTimer);
    }

    /** This needs to be called regularly because the connection can be shutdown and reopened */
    private check(): void {
        this.adapter.clearTimeout(this.checkTimer);
        this.configureUpdatesListener();
        this.checkTimer = this.adapter.setTimeout(() => this.check(), this.adapter.config.wsCheck * 1000);
    }

    /** Process the messages of the current websocket or open a new one if needed */
    configureUpdatesListener(): void {
        if (this.api.updatesWebsocketConfigured) {
            this.adapter.log.silly('Websocket: Updates Listener already configured, nothing to do.');
            return;
        }
        if (!this.api.updatesWebsocket) {
            this.adapter.log.debug('Websocket: Waiting for websocket to be open.');
            runInBackground(this.adapter, 'bootstrapProtect', this.api.bootstrapProtect());
            return;
        }
        this.api.updatesWebsocket.on('message', message => this.onMessage(message as Buffer));
        this.api.updatesWebsocketConfigured = true;
    }

    private onMessage(message: Buffer): void {
        const packet = decodeUpdatePacket(this.adapter.log, message);
        if (!packet) {
            this.adapter.log.error(
                `${this.adapter.config.protectip}: Unable to process message from the realtime update events API.`,
            );
            return;
        }

        const { action, id, modelKey } = packet.action;
        if (modelKey === 'camera' && action === 'update') {
            this.onCameraUpdate(id, packet.payload as CameraUpdate);
        } else if (modelKey === 'event' && action === 'add') {
            const event = packet.payload as ProtectEvent;
            // Normal motions are already part of the camera updates
            if (event.type === 'smartDetectZone') {
                this.onSmartDetect(event.camera, event);
            }
        }
    }

    /** Motions, doorbell rings and messages on the display of the doorbell */
    private onCameraUpdate(cameraId: string, update: CameraUpdate): void {
        // Both the start and the end of a motion are of interest here. Without this the state is only updated by polling,
        // and motions between two polls are missed. The state only exists if it is selected in the settings.
        if (
            typeof update.isMotionDetected === 'boolean' &&
            this.adapter.config.statesFilter.cameras.includes('isMotionDetected')
        ) {
            this.setState(`cameras.${cameraId}.isMotionDetected`, update.isMotionDetected);
        }
        if (update.isMotionDetected) {
            this.onMotion(cameraId, update);
        }
        if (update.lastRing) {
            this.adapter.log.debug(`Ring at ${update.lastRing} for ${cameraId}`);
            this.setState('realTimeEvents.lastRing.doorbell', cameraId);
            this.setState('realTimeEvents.lastRing.timestamp', update.lastRing);
            this.setState('realTimeEvents.lastRing.raw', JSON.stringify(update));
        }
        if (update.lcdMessage) {
            this.adapter.log.debug(`LcdMessage ${JSON.stringify(update.lcdMessage)} for ${cameraId}`);
            this.setState('realTimeEvents.lcdMessage.doorbell', cameraId);
            this.setState('realTimeEvents.lcdMessage.raw', JSON.stringify(update));
            if (update.lcdMessage.type) {
                this.setState('realTimeEvents.lcdMessage.type', update.lcdMessage.type);
                this.setState('realTimeEvents.lcdMessage.text', update.lcdMessage.text);
                this.setState('realTimeEvents.lcdMessage.resetAt', update.lcdMessage.resetAt);
            }
        }
    }

    private onMotion(cameraId: string, update: CameraUpdate): void {
        const cameraName = this.api.getFullNameById(cameraId);
        // Most updates have no ID
        if (update.id && this.lastMotion[cameraId] >= update.id) {
            this.adapter.log.debug(`${cameraName}: Skipping duplicate motion event.`);
            return;
        }
        this.adapter.log.debug(`Motion at ${update.lastMotion} for ${cameraName}`);
        if (update.id) {
            this.lastMotion[cameraId] = update.id;
        }

        const raw = JSON.stringify(update);
        this.setState('realTimeEvents.lastMotion.camera', cameraId);
        this.setState('realTimeEvents.lastMotion.timestamp', update.lastMotion);
        this.setState('realTimeEvents.lastMotion.raw', raw);

        const id = `cameras.${cameraId}.realTimeEvents.motion`;
        this.setState(`${id}.timestamp`, update.lastMotion);
        this.setState(`${id}.raw`, raw);
        this.scheduleSnapshot(cameraId, `${id}.snapshot`);
    }

    private onSmartDetect(cameraId: string, event: ProtectEvent): void {
        const cameraName = this.api.getFullNameById(cameraId);
        // Event ids are UUIDs on current Protect versions, so only skip exact duplicates.
        if (this.lastSmartDetect[cameraId] === event.id) {
            this.adapter.log.debug(`${cameraName}: Skipping duplicate smartDetectZone event.`);
            return;
        }
        this.adapter.log.debug(
            `smartDetectTypes: ${String(event.smartDetectTypes)} for ${cameraName} (eventId: ${event.id})`,
        );
        this.lastSmartDetect[cameraId] = event.id;

        const raw = JSON.stringify(event);
        const detectTypes = JSON.stringify(event.smartDetectTypes);
        this.setState('realTimeEvents.smartDetectZone.camera', cameraId);
        this.setState('realTimeEvents.smartDetectZone.timestamp', event.start);
        this.setState('realTimeEvents.smartDetectZone.score', event.score);
        this.setState('realTimeEvents.smartDetectZone.eventId', event.id);
        this.setState('realTimeEvents.smartDetectZone.raw', raw);
        this.setState('realTimeEvents.smartDetectZone.smartDetectTypes', detectTypes);

        const id = `cameras.${cameraId}.realTimeEvents.smartDetect`;
        this.setState(`${id}.timestamp`, event.start);
        this.setState(`${id}.score`, event.score);
        this.setState(`${id}.eventId`, event.id);
        this.setState(`${id}.detectTypes`, detectTypes);
        this.setState(`${id}.raw`, raw);
        this.scheduleSnapshot(cameraId, `${id}.snapshot`);
        if (this.adapter.config.downloadLastMotionThumb) {
            runInBackground(this.adapter, 'updateThumbnails', this.updateThumbnails(id, event.id));
        }
    }

    /** Take a snapshot for an event if it is selected in the settings */
    private scheduleSnapshot(cameraId: string, stateId: string): void {
        const { takeSnapshotForLastMotion, takeSnapshotForLastMotionDelay } = this.adapter.config;
        if (takeSnapshotForLastMotion) {
            this.adapter.setTimeout(
                () => runInBackground(this.adapter, 'takeSnapshot', this.takeSnapshot(cameraId, stateId)),
                takeSnapshotForLastMotionDelay * 1000 || 0,
            );
        }
    }

    private async takeSnapshot(cameraId: string, stateId: string): Promise<void> {
        const image = await this.images.downloadSnapshot(
            cameraId,
            this.adapter.config.takeSnapshotForLastMotionWidth || undefined,
        );
        if (!image) {
            return;
        }
        const value = toDataUrl(image);
        await this.adapter.setStateAsync(stateId, value, true);

        const lastMotionId = 'motions.lastMotion.snapshot';
        await this.adapter.setObjectNotExistsAsync(lastMotionId, {
            type: 'state',
            common: {
                name: 'motion small thumbnail image',
                type: 'string',
                read: true,
                write: false,
                role: 'value',
            },
            native: {},
        });
        await this.adapter.setStateAsync(lastMotionId, value, true);
    }

    /** Store the thumbnails of an event for the camera and for the last motion */
    private async updateThumbnails(id: string, eventId: string): Promise<void> {
        const thumbnail = await this.images.updateThumbnailState(`${id}.thumbnail`, `e-${eventId}`, true);
        if (thumbnail === undefined) {
            return;
        }
        await this.adapter.setStateAsync('motions.lastMotion.thumbnail_image', thumbnail, true);

        // The small thumbnail is only ready when the thumbnail is ready
        const smallThumbnail = await this.images.updateThumbnailState(`${id}.thumbnail_small`, eventId, true);
        if (smallThumbnail !== undefined) {
            await this.adapter.setStateAsync('motions.lastMotion.thumbnail_image_small', smallThumbnail, true);
        }
    }

    private setState(id: string, val: ioBroker.StateValue | undefined): void {
        runInBackground(this.adapter, id, this.adapter.setStateAsync(id, val as ioBroker.StateValue, true));
    }
}
