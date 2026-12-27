import { inflateSync } from 'node:zlib';

/** Every update packet consists of two frames (action and payload), each starts with this header */
const HEADER_SIZE = 8;
const HeaderOffset = { TYPE: 0, PAYLOAD_FORMAT: 1, DEFLATED: 2, PAYLOAD_SIZE: 4 };
const FrameType = { ACTION: 1, PAYLOAD: 2 };
const PayloadFormat = { JSON: 1, STRING: 2, BUFFER: 3 };

export interface UpdateAction {
    action: string;
    id: string;
    modelKey: string;
}

export interface UpdatePacket {
    action: UpdateAction;
    /** The content depends on the action, it may also be a string or a buffer */
    payload: unknown;
}

/** Decode a packet of the realtime update events API, returns null if it is invalid */
export function decodeUpdatePacket(log: ioBroker.Logger, packet: Buffer): UpdatePacket | null {
    let dataOffset: number;

    try {
        // The payload size of the first frame leads to the header of the second one
        dataOffset = packet.readUInt32BE(HeaderOffset.PAYLOAD_SIZE) + HEADER_SIZE;

        // Validate our packet size, just in case we have more or less data than we expect. If we do, we're done for now.
        const dataSize = packet.readUInt32BE(dataOffset + HeaderOffset.PAYLOAD_SIZE);
        if (packet.length !== dataOffset + HEADER_SIZE + dataSize) {
            throw new Error("Packet length doesn't match header information.");
        }
    } catch (error) {
        log.error(`Realtime update API: error decoding update packet: ${String(error)}.`);
        return null;
    }

    const action = decodeFrame(log, packet.subarray(0, dataOffset), FrameType.ACTION) as UpdateAction | null;
    const payload = decodeFrame(log, packet.subarray(dataOffset), FrameType.PAYLOAD);
    return action && payload ? { action, payload } : null;
}

function decodeFrame(log: ioBroker.Logger, frame: Buffer, expectedType: number): unknown {
    // This isn't the frame type we were expecting - we're done.
    if (frame.readUInt8(HeaderOffset.TYPE) !== expectedType) {
        return null;
    }

    const format = frame.readUInt8(HeaderOffset.PAYLOAD_FORMAT);
    const content = frame.subarray(HEADER_SIZE);
    const payload = frame.readUInt8(HeaderOffset.DEFLATED) ? inflateSync(content) : content;

    // If it's an action, it can only have one format.
    if (expectedType === FrameType.ACTION && format !== PayloadFormat.JSON) {
        return null;
    }

    switch (format) {
        case PayloadFormat.JSON:
            return JSON.parse(payload.toString());
        case PayloadFormat.STRING:
            return payload.toString('utf8');
        case PayloadFormat.BUFFER:
            return payload;
        default:
            log.error(`Unknown payload packet type received in the realtime update events API: ${format}.`);
            return null;
    }
}
