/** Objects for the values of the realtime events */

type RealtimeType = 'string' | 'number' | 'json';

function state(name: string, type: RealtimeType): ioBroker.SettableStateObject {
    return {
        type: 'state',
        // "json" is no official type, but existing installations have it
        common: { name, type: type as ioBroker.CommonType, role: 'value', read: true, write: true },
        native: {},
    };
}

function channel(name: string): ioBroker.SettableChannelObject {
    return { type: 'channel', common: { name }, native: {} };
}

/** The last events of all cameras */
export const REALTIME_OBJECTS: Record<string, ioBroker.SettableObject> = {
    realTimeEvents: { type: 'device', common: { name: 'realTimeEvents' }, native: {} },
    'realTimeEvents.lastMotion': channel('lastMotion'),
    'realTimeEvents.lastMotion.camera': state('camera', 'string'),
    'realTimeEvents.lastMotion.timestamp': state('timestamp', 'number'),
    'realTimeEvents.lastMotion.raw': state('raw', 'json'),
    'realTimeEvents.lastRing': channel('lastRing'),
    'realTimeEvents.lastRing.doorbell': state('doorbell', 'string'),
    'realTimeEvents.lastRing.timestamp': state('timestamp', 'number'),
    'realTimeEvents.lastRing.raw': state('raw', 'json'),
    'realTimeEvents.lcdMessage': channel('lcdMessage'),
    'realTimeEvents.lcdMessage.doorbell': state('someId', 'string'),
    'realTimeEvents.lcdMessage.raw': state('raw', 'json'),
    'realTimeEvents.lcdMessage.resetAt': state('resetAt', 'number'),
    'realTimeEvents.lcdMessage.text': state('text', 'string'),
    'realTimeEvents.lcdMessage.type': state('type', 'string'),
    'realTimeEvents.smartDetectZone': channel('smartDetectZone'),
    'realTimeEvents.smartDetectZone.camera': state('camera', 'string'),
    'realTimeEvents.smartDetectZone.eventId': state('eventId', 'string'),
    'realTimeEvents.smartDetectZone.timestamp': state('timestamp', 'number'),
    'realTimeEvents.smartDetectZone.score': state('score', 'number'),
    'realTimeEvents.smartDetectZone.smartDetectTypes': state('smartDetectTypes', 'json'),
    'realTimeEvents.smartDetectZone.raw': state('raw', 'json'),
};

/** The last events of one camera, the IDs are relative to the camera */
export const CAMERA_REALTIME_OBJECTS: Record<string, ioBroker.SettableObject> = {
    realTimeEvents: channel('realTimeEvents'),
    'realTimeEvents.motion': channel('motion'),
    'realTimeEvents.motion.timestamp': state('timestamp', 'number'),
    'realTimeEvents.motion.raw': state('raw', 'string'),
    'realTimeEvents.motion.snapshot': state('snapshotUrl', 'string'),
    'realTimeEvents.smartDetect': channel('smartDetect'),
    'realTimeEvents.smartDetect.eventId': state('eventId', 'string'),
    'realTimeEvents.smartDetect.raw': state('raw', 'string'),
    'realTimeEvents.smartDetect.score': state('score', 'number'),
    'realTimeEvents.smartDetect.detectTypes': state('detectTypes', 'string'),
    'realTimeEvents.smartDetect.timestamp': state('timestamp', 'number'),
    'realTimeEvents.smartDetect.snapshot': state('snapshotUrl', 'string'),
    'realTimeEvents.smartDetect.thumbnail': state('snapshotUrl', 'string'),
    'realTimeEvents.smartDetect.thumbnail_small': state('snapshotUrl', 'string'),
};
