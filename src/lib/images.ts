import { isUnauthorized, type ControllerClient } from './controller-client';

const DEFAULT_WIDTH = 640;
const RETRY_DELAY = 1000;
/** Protect needs up to a minute until the thumbnail of a new event is ready */
const NEW_THUMBNAIL_RETRIES = 60;

export interface DownloadedImage {
    data: Buffer;
    contentType: string;
}

export function toDataUrl(image: DownloadedImage): string {
    return `data:${image.contentType};base64,${image.data.toString('base64')}`;
}

/** Downloads the snapshots of the cameras and the thumbnails of the events, and stores them */
export class ImageStore {
    /** true if the images must be stored in vis.0 too */
    hasVis = false;

    constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly client: ControllerClient,
    ) {}

    async init(): Promise<void> {
        const vis = await this.adapter.getForeignObjectAsync('vis.0');
        this.hasVis = vis?.type === 'meta';
    }

    /**
     * Get the URL of a stored image. Existing vis views and scripts rely on the URL in vis.0, so it stays the same
     * if vis is installed.
     *
     * @param path path of the image in the storage of this instance, starts with "/"
     */
    getUrl(path: string): string {
        return this.hasVis ? `/vis.0/unifi-protect${path}` : `/${this.adapter.namespace}${path}`;
    }

    /**
     * Store an image in the storage of this instance and additionally in vis.0 if vis is installed
     *
     * @param path path of the image in the storage of this instance, starts with "/"
     * @param data content of the image
     * @returns true if there is an image under the URL of this path
     */
    async store(path: string, data: Buffer): Promise<boolean> {
        // The js-controller itself logs an error if it cannot write the file
        const write = (id: string, file: string): Promise<boolean> =>
            this.adapter.writeFileAsync(id, file, data).then(
                () => true,
                () => false,
            );
        let stored = await write(this.adapter.namespace, path);
        if (this.hasVis) {
            stored = await write('vis.0', `/unifi-protect${path}`);
        }
        if (stored) {
            this.adapter.log.debug(`[storeImage] image stored successfully -> ${this.getUrl(path)}`);
        }
        return stored;
    }

    /**
     * Download the thumbnail of an event
     *
     * @param id ID of the thumbnail (starts with "e-") or ID of the event for the small thumbnail
     * @param width width of the thumbnail, the small one has a fixed size
     * @param retries number of retries, one per second
     * @returns null if all retries failed, undefined if the controller cannot be reached
     */
    async downloadThumbnail(
        id: string,
        width: number = DEFAULT_WIDTH,
        retries = 5,
    ): Promise<DownloadedImage | null | undefined> {
        for (let left = retries; ; left--) {
            const path = await this.getThumbnailPath(id, width);
            const response = path ? await this.client.request('getThumbnail', { path }) : null;
            if (!response) {
                return undefined;
            }
            if (response.status === 200) {
                return { data: response.body, contentType: String(response.headers['content-type']) };
            }
            if (isUnauthorized(response)) {
                this.adapter.log.error('getThumbnail: Unifi Protect reported authorization failure');
                void this.client.renewToken(true);
            } else if (response.status !== 404) {
                // 404 is normal for a new event: Protect needs time to save the image
                this.adapter.log.error(`[getThumbnail]: Status Code: ${response.status}`);
            }
            if (left <= 0) {
                this.adapter.log.debug(`[getThumbnail] max. retries reached for ${id}`);
                return null;
            }
            await this.adapter.delay(RETRY_DELAY);
        }
    }

    /**
     * Take a snapshot
     *
     * @param cameraId ID of the camera
     * @param width width of the snapshot
     * @returns undefined if it failed, the reason is already logged
     */
    async downloadSnapshot(cameraId: string, width: number = DEFAULT_WIDTH): Promise<DownloadedImage | undefined> {
        const path = await this.getSnapshotPath(cameraId, width);
        const response = path ? await this.client.request('[getSnapshot]', { path }) : null;
        if (!response) {
            return undefined;
        }
        if (response.status === 200) {
            // Always this type, existing scripts may rely on it
            return { data: response.body, contentType: 'image/png' };
        }
        if (isUnauthorized(response)) {
            this.adapter.log.error('[getSnapshot]: Unifi Protect reported authorization failure');
            void this.client.renewToken(true);
        } else {
            this.adapter.log.error(`[getSnapshot] Status Code: ${response.status}`);
        }
        return undefined;
    }

    /**
     * Download a thumbnail and write it into a state
     *
     * @param stateId ID of the state, it is created if needed
     * @param thumbnailId see downloadThumbnail, not every event has a thumbnail
     * @param force download the thumbnail even if the state already contains one
     * @returns the written value (null if there is no image) or undefined if nothing was written
     */
    async updateThumbnailState(
        stateId: string,
        thumbnailId: string | null | undefined,
        force: boolean,
    ): Promise<string | null | undefined> {
        if (!thumbnailId) {
            return undefined;
        }
        const kind = thumbnailId.startsWith('e-') ? 'thumbnail' : 'small thumbnail';
        await this.adapter.setObjectNotExistsAsync(stateId, {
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
        if (!force && (await this.adapter.getStateAsync(stateId))?.val) {
            this.adapter.log.silly(`[updateThumbnailState] ${kind} of '${thumbnailId}' already exists in '${stateId}'`);
            return undefined;
        }

        this.adapter.log.debug(`[updateThumbnailState] download ${kind} of '${thumbnailId}' for '${stateId}'`);
        const image = await this.downloadThumbnail(
            thumbnailId,
            this.adapter.config.downloadLastMotionThumbWidth || DEFAULT_WIDTH,
            NEW_THUMBNAIL_RETRIES,
        );
        if (image === undefined) {
            return undefined;
        }
        const value = image && toDataUrl(image);
        await this.adapter.setStateAsync(stateId, value, true);
        return value;
    }

    private async getThumbnailPath(id: string, width: number): Promise<string | null> {
        const size = `h=${width / 1.8}&w=${width}`;
        if (this.client.isUnifiOS) {
            return id.startsWith('e-')
                ? `${this.client.paths.thumbnails}${id}?${size}`
                : `${this.client.paths.events}/${id}/thumbnail`;
        }
        const accessKey = await this.client.getApiAccessKey();
        return accessKey && `${this.client.paths.thumbnails}${id}?accessKey=${accessKey}&${size}`;
    }

    private async getSnapshotPath(cameraId: string, width: number): Promise<string | null> {
        const path = `${this.client.paths.cameras}${cameraId}/snapshot`;
        const ts = Date.now() * 1000;
        if (this.client.isUnifiOS) {
            return `${path}?ts=${ts}&h=${width / 1.8}&w=${width}`;
        }
        const accessKey = await this.client.getApiAccessKey();
        return accessKey && `${path}?accessKey=${accessKey}&ts=${ts}`;
    }
}
