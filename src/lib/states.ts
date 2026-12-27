/** These states are written back to the camera if the user changes them */
const WRITABLE_STATES = [
    'name',
    'isRtspEnabled',
    'chimeDuration',
    'ledSettings.isEnabled',
    'osdSettings.isNameEnabled',
    'osdSettings.isDebugEnabled',
    'osdSettings.isLogoEnabled',
    'osdSettings.isDateEnabled',
    'recordingSettings.mode',
];

export interface StateUpdate {
    id: string;
    val: ioBroker.StateValue;
}

/** Is the state one of the camera settings that can be changed by the user? */
export function isWritableState(id: string): boolean {
    return WRITABLE_STATES.some(part => id.includes(part));
}

function isNumeric(part: string | undefined): boolean {
    return part !== undefined && !isNaN(Number(part));
}

/** Remove the index of arrays, e.g. "channels.0.bitrate" is selected as "channels.bitrate" */
function removeIndexes(id: string): string {
    return id
        .split('.')
        .filter(part => !isNumeric(part))
        .join('.');
}

/** Creates the objects for the data of the controller and writes the changed values */
export class StateStore {
    /** Objects that are being created or deleted */
    private objectTasks: Promise<unknown>[] = [];

    constructor(private readonly adapter: ioBroker.Adapter) {}

    createDevice(id: string, name: string): void {
        this.create(id, { type: 'device', common: { name }, native: {} });
    }

    createChannel(id: string, name: string = id): void {
        this.create(id, { type: 'channel', common: { name }, native: {} });
    }

    create(id: string, obj: ioBroker.SettableObject): void {
        this.track(this.adapter.setObjectNotExistsAsync(id, obj));
    }

    /** Create a state and set its value after that */
    createWithValue(id: string, common: ioBroker.StateCommon, val: string): void {
        this.track(
            this.adapter
                .setObjectNotExistsAsync(id, { type: 'state', common, native: {} })
                .then(() => this.adapter.setStateAsync(id, val, true)),
        );
    }

    delete(id: string, recursive = false): void {
        this.track(this.adapter.delObjectAsync(id, recursive ? { recursive } : undefined));
    }

    /**
     * Collect the values of an attribute and, if it is an object or an array, of all attributes below
     *
     * @param id ID of the state or channel: device, ID of the camera or event, path of the attribute
     * @param value value from the controller
     * @param key name of the attribute
     * @param updates the values are added to this list
     * @param filter the selected states, everything else is ignored
     * @param manageObjects create the objects of the selected states and delete all others
     */
    collect(
        id: string,
        value: unknown,
        key: string,
        updates: StateUpdate[],
        filter: string[],
        manageObjects: boolean,
    ): void {
        // remove the device and the ID of the camera or event
        const path = id.split('.').slice(2).join('.');
        const parts = path.split('.');

        if (typeof value === 'object' && value !== null) {
            // Lists of objects with an own ID, e.g. the channels of a camera
            const isIdList = Array.isArray(value) && (value[0] as { id?: unknown } | undefined)?.id !== undefined;
            const channel = !isIdList && isNumeric(parts[1]) ? removeIndexes(path) : path;

            if (!filter.some(selected => selected.includes(channel))) {
                if (manageObjects) {
                    this.delete(id, true);
                }
                return;
            }
            if (manageObjects) {
                this.createChannel(id);
            }
            if (isIdList) {
                for (const item of value as { id: unknown }[]) {
                    for (const [childKey, child] of Object.entries(item)) {
                        this.collect(
                            `${id}.${String(item.id)}.${childKey}`,
                            child,
                            childKey,
                            updates,
                            filter,
                            manageObjects,
                        );
                    }
                }
            } else {
                for (const [childKey, child] of Object.entries(value)) {
                    this.collect(`${id}.${childKey}`, child, childKey, updates, filter, manageObjects);
                }
            }
            return;
        }

        const state = isNumeric(parts[1]) || isNumeric(parts[2]) ? removeIndexes(path) : path;
        if (!filter.includes(state)) {
            if (manageObjects) {
                this.delete(id);
            }
            return;
        }

        if (manageObjects) {
            this.createDataState(id, key, value);
        }
        if (value !== undefined) {
            updates.push({ id, val: value as ioBroker.StateValue });
        }
    }

    /** Write the values that have changed */
    async write(updates: StateUpdate[]): Promise<void> {
        await this.objectsReady();
        for (const { id, val } of updates) {
            const oldState = await this.adapter.getStateAsync(id);
            // The type may differ, e.g. if the user has written the value as a string
            if (!oldState || val != oldState.val) {
                await this.adapter.setStateAsync(id, { val, ack: true });
            }
        }
    }

    /** Wait until the objects exist, otherwise the js-controller complains about states without an object */
    async objectsReady(): Promise<void> {
        await Promise.all(this.objectTasks.splice(0));
    }

    private createDataState(id: string, name: string, value: unknown): void {
        const write = isWritableState(id);
        if (write) {
            this.adapter.subscribeStates(id);
        }
        // Existing installations have no role here, so it is left out for new objects too
        const common = {
            name,
            type: value === null ? 'mixed' : typeof value,
            read: true,
            write,
        } as ioBroker.StateCommon;
        if (id.includes('recordingSettings.mode')) {
            common.states = { always: 'always', never: 'never', detections: 'detections' };
        }
        this.create(id, { type: 'state', common, native: { id } });
    }

    private track(task: Promise<unknown>): void {
        // One failed object must not prevent all others
        this.objectTasks.push(
            task.catch((error: unknown) => this.adapter.log.debug(`Cannot change an object: ${String(error)}`)),
        );
    }
}
