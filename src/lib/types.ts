/** The used attributes of a camera. The controller delivers many more, they depend on the version of Protect. */
export interface ProtectCamera {
    id: string;
    name: string;
    mac: string;
    host: string;
    type: string;
    modelKey: string;
    isManaged: boolean;
    lastMotion: number;
    [key: string]: unknown;
}

/** The used attributes of a motion event */
export interface ProtectEvent {
    id: string;
    /** ID of the camera */
    camera: string;
    type: string;
    start: number;
    /** null as long as the motion is running */
    end?: number | null;
    timestamp?: number;
    score?: number;
    /** ID of the thumbnail, starts with "e-". Not every event has one. */
    thumbnail?: string | null;
    smartDetectTypes?: string[];
    [key: string]: unknown;
}

/** Answer of the bootstrap request */
export interface ProtectBootstrap {
    lastUpdateId: string;
    nvr: { host: string; mac: string };
    cameras?: ProtectCamera[];
}
