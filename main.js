'use strict';

/*
 * Created with @iobroker/create-adapter v1.21.0
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require('@iobroker/adapter-core');
const https = require('node:https');
const Stream = require('node:stream').Transform;
const fs = require('node:fs');
const ProtectApi = require('./protect_api/protect-api');
const ProtectUpdateEvents = require('./protect_api/protect-update-events');

// UniFi OS sessions expire after 2 hours, renew a bit earlier
const TOKEN_RENEW_INTERVAL = 100 * 60 * 1000;

// End login requests without any answer, otherwise the polling would wait for them forever
const LOGIN_TIMEOUT = 30 * 1000;

class UnifiProtect extends utils.Adapter {
    /**
     * @param {Partial<ioBroker.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        // @ts-expect-error the options may be undefined
        super({
            ...options,
            name: 'unifi-protect',
        });

        this.isUnifiOS = false;
        this.csrfToken = null;
        this.cookies = null;
        this.camerasDone = true;
        this.motionsDone = true;
        this.gotToken = false;

        this.writeables = [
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

        // true if the images must be stored in vis.0 too
        this.hasVis = false;
        this.cameraSubscribleStates = ['lastMotionEvent.thumbnail'];

        this.paths = {
            login: '/api/auth',
            loginUnifiOS: '/api/auth/login',
            bootstrap: '/api/bootstrap',
            bootstrapUnifiOS: '/proxy/protect/api/bootstrap',
            events: '/api/events',
            eventsUnifiOS: '/proxy/protect/api/events',
            cameras: '/api/cameras/',
            camerasUnifiOS: '/proxy/protect/api/cameras/',
            thumb: '/api/thumbnails/',
            thumbUnifiOS: '/proxy/protect/api/thumbnails/',
            thumbSmallUnifiOS: '/proxy/protect/api/events/{0}/thumbnail',
            heatmap: '/api/heatmaps/',
            heatmapUnifiOS: '/proxy/protect/api/heatmaps/',
        };

        this.on('ready', this.onReady.bind(this));
        //this.on("objectChange", this.onObjectChange.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        try {
            await this.fixStateTypes();
        } catch (error) {
            this.log.warn(`Cannot correct the types of the states: ${error}`);
        }
        try {
            const vis = await this.getForeignObjectAsync('vis.0');
            this.hasVis = vis?.type === 'meta';
        } catch (error) {
            this.log.warn(`Cannot check if vis is installed: ${error}`);
        }
        try {
            await this.updateData(true);
        } catch (error) {
            this.log.error(`[onReady: <updateData>] ${error}`);
        }
        if (this.isUnifiOS) {
            this.api = new ProtectApi(this.config, this.log);
            this.events = new ProtectUpdateEvents(this);
        }
    }

    /**
     * Versions before 2.0.0 created a state with the type "object" if its first value was null, e.g. the end of a
     * running motion. The adapter never writes objects, so every later value was reported as wrong in the log.
     */
    async fixStateTypes() {
        const objects = await this.getAdapterObjectsAsync();
        for (const [id, obj] of Object.entries(objects)) {
            if (obj?.type === 'state' && obj.common?.type === 'object') {
                await this.extendForeignObjectAsync(id, { common: { type: 'mixed' } });
            }
        }
    }

    async errorHandling(codePart, error) {
        this.log.error(`[${codePart}] error: ${error.message}, stack: ${error.stack}`);
        if (this.supportsFeature && this.supportsFeature('PLUGINS')) {
            const sentryInstance = this.getPluginInstance('sentry');
            if (sentryInstance) {
                sentryInstance.getSentryObject().captureException(error);
            }
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback
     */
    onUnload(callback) {
        try {
            if (this.timer) {
                this.clearTimeout(this.timer);
            }
            if (this.api) {
                this.api.unload();
            }
            if (this.events) {
                this.events.unload();
            }
            this.log.info('cleaned everything up...');
            callback();
        } catch {
            callback();
        }
    }

    // /**
    //  * Is called if a subscribed object changes
    //  * @param {string} id
    //  * @param {ioBroker.Object | null | undefined} obj
    //  */
    // onObjectChange(id, obj) {
    // 	if (obj) {
    // 		// The object was changed
    // 		this.log.silly(`object ${id} changed: ${JSON.stringify(obj)}`);
    // 	} else {
    // 		// The object was deleted
    // 		this.log.silly(`object ${id} deleted`);
    // 	}
    // }

    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id
     * @param {ioBroker.State | null | undefined} state
     */
    onStateChange(id, state) {
        if (state) {
            // The state was changed
            this.log.silly(`state ${id} changed: ${state.val} (ack = ${state.ack})`);

            const idSplitted = id.split('.');
            if (
                id.includes(`${this.namespace}.cameras.`) &&
                idSplitted[idSplitted.length - 2] === 'lastMotionEvent' &&
                idSplitted[idSplitted.length - 1] === 'thumbnail' &&
                this.config.downloadLastMotionThumb
            ) {
                const camId = id.replace(`${this.namespace}.cameras.`, '').replace('.lastMotionEvent.thumbnail', '');

                if (this.config.takeSnapshotForLastMotion) {
                    // this.getForeignState(id.replace(`.lastMotion.thumbnail`, '.host'), (err, host) => {
                    // 	if (!err && host && host.val) {
                    // 		this.getSnapshotFromCam(host.val, `/unifi-protect/lastMotion/${camId}_snapshot.jpg`, (res) => { }, true);
                    // 	}
                    // });

                    this.setTimeout(
                        () => {
                            this.getSnapshot(
                                camId,
                                `/lastMotion/${camId}_snapshot.jpg`,
                                () => {},
                                this.config.takeSnapshotForLastMotionWidth || 640,
                                true,
                            );
                        },
                        this.config.takeSnapshotForLastMotionDelay * 1000 || 0,
                    );
                }

                this.log.debug(`update lastMotion thumbnail for cam ${camId}`);
                this.getThumbnail(
                    state.val,
                    `/lastMotion/${camId}.jpg`,
                    () => {},
                    30,
                    this.config.downloadLastMotionThumbWidth || 640,
                    true,
                );
            } else {
                for (let i = 0; i < this.writeables.length; i++) {
                    if (id.match(this.writeables[i])) {
                        this.changeSetting(id, state.val);
                        continue;
                    }
                }

                if (id.includes(`${this.namespace}.cameras.`) && id.includes(`.manualSnapshot`)) {
                    const camId = id.replace(`${this.namespace}.cameras.`, '').replace('.manualSnapshot', '');

                    const snapshotPath = `/manual/${camId}/${new Date().getTime().toString()}.jpg`;
                    this.getSnapshot(
                        camId,
                        snapshotPath,
                        path => {
                            if (path) {
                                this.setStateAsync(
                                    id.replace(`.manualSnapshot`, `.manualSnapshotUrl`),
                                    this.getImageUrl(path),
                                    true,
                                );
                            }
                        },
                        this.config.takeSnapshotManualWidth || 640,
                        true,
                    );
                }
            }
        } else {
            // The state was deleted
            this.log.silly(`state ${id} deleted`);
        }
    }

    async renewToken(force = false) {
        if ((!this.apiAuthBearerToken && !this.isUnifiOS) || (!this.csrfToken && this.isUnifiOS) || force) {
            const opt = await this.determineEndpointStyle().catch(() => {
                this.log.error("Couldn't determine Endpoint Style.");
            });
            if (typeof opt === 'undefined') {
                return;
            }
            this.isUnifiOS = opt.isUnifiOS;
            this.csrfToken = opt.csrfToken;
            this.apiAuthBearerToken = await this.login().catch(() => {
                this.log.error("Couldn't login.");
            });
            this.gotToken = true;
            this.tokenTime = Date.now();
        }
    }

    updateCookie(cookie) {
        if (cookie) {
            this.cookies = cookie;
            this.csrfToken = JSON.parse(Buffer.from(cookie.split('.')[1], 'base64').toString('ascii')).csrfToken;
        }
    }

    async updateData(onReady = false) {
        if (this.config.protectip != '127.0.0.1') {
            // The UniFi OS session expires after 2 hours. Renew it proactively
            // instead of waiting for a 401/403 that is logged as an error.
            const tokenExpiring = this.tokenTime && Date.now() - this.tokenTime > TOKEN_RENEW_INTERVAL;
            await this.renewToken(!!tokenExpiring);
            if (this.camerasDone && this.gotToken) {
                this.getCameraList(onReady);
            }
            if (this.motionsDone && this.gotToken) {
                this.getMotionEvents(onReady);
            }
        }
        if (this.api) {
            // Never let a failed refresh end the adapter (unhandled rejection -> UNCAUGHT_EXCEPTION -> restart loop).
            this.api.refreshDevices().catch(e => this.log.warn(`refreshDevices: ${e && e.message}`));
        }
        this.timer = this.setTimeout(() => this.updateData(), this.config.interval * 1000);
    }

    determineEndpointStyle() {
        return new Promise((resolve, reject) => {
            const options = {
                hostname: this.config.protectip,
                port: this.config.protectport,
                resolveWithFullResponse: true,
                rejectUnauthorized: false,
            };
            const req = https.request(options, res => {
                // the body is not needed, but the socket is only released if it was read
                res.resume();
                if (res.statusCode === 302 && res.headers['location'] === '/manage') {
                    resolve({
                        isUnifiOS: false,
                        csrfToken: null,
                        cookies: null,
                    });
                } else if (res.statusCode === 200) {
                    if (res.headers['x-csrf-token']) {
                        resolve({
                            isUnifiOS: true,
                            csrfToken: res.headers['x-csrf-token'],
                        });
                    } else {
                        resolve({
                            isUnifiOS: true,
                            csrfToken: null,
                            cookies: null,
                        });
                    }
                } else {
                    this.log.error(`failed to detect UniFiOS status: Status Code: ${res.statusCode}`);
                    reject();
                }
            });

            req.setTimeout(LOGIN_TIMEOUT, () => req.destroy(new Error('Timeout')));

            req.on('error', e => {
                this.log.error(`determineEndpointStyle ${JSON.stringify(e)}`);
                reject();
            });
            req.end();
        });
    }

    login() {
        return new Promise((resolve, reject) => {
            const data = JSON.stringify({
                username: this.config.username,
                password: this.config.password,
            });
            let headers = {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(data, 'utf8'),
            };
            if (this.isUnifiOS) {
                headers = {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Length': Buffer.byteLength(data, 'utf8'),
                    'X-CSRF-Token': this.csrfToken,
                };
            }
            const options = {
                hostname: this.config.protectip,
                port: this.config.protectport,
                path: this.isUnifiOS ? this.paths.loginUnifiOS : this.paths.login,
                method: 'POST',
                rejectUnauthorized: false,
                resolveWithFullResponse: true,
                headers: headers,
            };

            const req = https.request(options, res => {
                res.resume();
                if (res.statusCode == 200) {
                    if (this.isUnifiOS) {
                        this.updateCookie(
                            typeof res.headers['set-cookie'] !== 'undefined'
                                ? res.headers['set-cookie'][0].replace(/(;.*)/i, '')
                                : reject(),
                        );
                    }
                    resolve(res.headers['authorization']);
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('getApiAuthBearerToken: Unifi Protect reported authorization failure');
                    reject();
                } else {
                    this.log.error(`login: Status Code: ${res.statusCode}`);
                    reject();
                }
            });

            req.setTimeout(LOGIN_TIMEOUT, () => req.destroy(new Error('Timeout')));

            req.on('error', e => {
                this.log.error(`login ${JSON.stringify(e)}`);
                if (e['code'] == 'ECONNRESET') {
                    this.renewToken(true);
                }
                reject();
            });
            req.write(data);
            req.end();
        });
    }

    // 		this.apiAccessKey = await this.getApiAccessKey();
    getApiAccessKey() {
        return new Promise((resolve, reject) => {
            const options = {
                hostname: this.config.protectip,
                port: this.config.protectport,
                path: `/api/auth/access-key`,
                method: 'POST',
                rejectUnauthorized: false,
                headers: {
                    Authorization: `Bearer ${this.apiAuthBearerToken}`,
                },
            };

            const req = https.request(options, res => {
                let data = '';
                res.on('data', d => {
                    data += d;
                });
                res.on('end', () => {
                    if (res.statusCode == 200) {
                        resolve(JSON.parse(data).accessKey);
                    } else if (res.statusCode == 401 || res.statusCode == 403) {
                        this.log.error('getApiAccessKey: Unifi Protect reported authorization failure');
                        this.renewToken(true);
                        reject();
                    }
                });
            });

            req.on('error', e => {
                this.log.error(e.toString());
                reject();
            });
            req.end();
        });
    }

    getCameraList(onReady) {
        const options = {
            hostname: this.config.protectip,
            port: this.config.protectport,
            path: this.isUnifiOS ? this.paths.camerasUnifiOS : this.paths.cameras,
            method: 'GET',
            rejectUnauthorized: false,
            resolveWithFullResponse: true,
            headers: {},
        };

        if (this.isUnifiOS) {
            options.headers = {
                'X-CSRF-Token': this.csrfToken,
                Cookie: this.cookies,
            };
        } else {
            options.headers = {
                Authorization: `Bearer ${this.apiAuthBearerToken}`,
            };
        }

        const req = https.request(options, res => {
            let data = '';
            this.camerasDone = false;
            res.on('data', d => {
                data += d;
            });
            res.on('end', () => {
                if (res.statusCode == 200) {
                    if (this.isUnifiOS) {
                        this.updateCookie(
                            typeof res.headers['set-cookie'] !== 'undefined'
                                ? res.headers['set-cookie'][0].replace(/(;.*)/i, '')
                                : this.log.silly('Couldnt update cookie'),
                        );
                    }
                    const cameras = JSON.parse(data);
                    this.createOwnDevice('cameras', 'Cameras');
                    let stateArray = [];

                    cameras.forEach(camera => {
                        this.createOwnChannel(`cameras.${camera.id}`, camera.name);
                        Object.entries(camera).forEach(([key, value]) => {
                            stateArray = this.createOwnState(
                                `cameras.${camera.id}.${key}`,
                                value,
                                key,
                                stateArray,
                                this.config.statesFilter['cameras'],
                                onReady,
                            );
                        });

                        const channelFilter = this.config.statesFilter['cameras'].filter(x =>
                            x.includes('lastMotionEvent'),
                        );
                        if (channelFilter.length > 0) {
                            this.getLastMotionEventForCam(camera.id, camera.lastMotion, onReady);
                        }

                        if (onReady) {
                            const thumbnailUrlId = `cameras.${camera.id}.lastMotionEvent.thumbnailUrl`;
                            if (this.config.downloadLastMotionThumb) {
                                this.setObjectNotExists(
                                    thumbnailUrlId,
                                    {
                                        type: 'state',
                                        common: {
                                            name: 'thumbnailUrl',
                                            type: 'string',
                                            read: true,
                                            write: false,
                                            role: 'value',
                                        },
                                        native: {},
                                    },
                                    () => {
                                        this.setState(
                                            thumbnailUrlId,
                                            this.getImageUrl(`/lastMotion/${camera.id}.jpg`),
                                            true,
                                        );
                                    },
                                );
                            } else {
                                this.delObject(thumbnailUrlId);
                            }

                            const snapshotUrl = `cameras.${camera.id}.lastMotionEvent.snapshotUrl`;
                            if (this.config.takeSnapshotForLastMotion) {
                                this.setObjectNotExists(
                                    snapshotUrl,
                                    {
                                        type: 'state',
                                        common: {
                                            name: 'thumbnailUrl',
                                            type: 'string',
                                            read: true,
                                            write: false,
                                            role: 'value',
                                        },
                                        native: {},
                                    },
                                    () => {
                                        this.setState(
                                            snapshotUrl,
                                            this.getImageUrl(`/lastMotion/${camera.id}_snapshot.jpg`),
                                            true,
                                        );
                                    },
                                );
                            } else {
                                this.delObject(snapshotUrl);
                            }

                            for (const sub of this.cameraSubscribleStates) {
                                this.subscribeStates(`cameras.${camera.id}.${sub}`);
                            }

                            // Create Button to take a snapshot
                            const manualSnapshotBtnId = `cameras.${camera.id}.manualSnapshot`;
                            this.setObjectNotExists(
                                manualSnapshotBtnId,
                                {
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
                                },
                                () => {
                                    this.subscribeStates(manualSnapshotBtnId);
                                },
                            );

                            const manualSnapshotURL = `cameras.${camera.id}.manualSnapshotUrl`;
                            this.setObjectNotExists(manualSnapshotURL, {
                                type: 'state',
                                common: {
                                    name: 'manual snapshot url',
                                    type: 'string',
                                    read: true,
                                    write: false,
                                    role: 'value',
                                },
                                native: {},
                            });

                            this.createCameraRealTimeStates(camera.id);
                        }
                    });

                    this.processStateChanges(stateArray, this, () => {
                        this.camerasDone = true;
                    });
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('getCameraList: Unifi Protect reported authorization failure');
                    this.camerasDone = true;
                    this.renewToken(true);
                } else {
                    this.camerasDone = true;
                    this.log.error(`getCameraList: Status Code: ${res.statusCode}`);
                }
            });
        });

        req.on('error', e => {
            this.camerasDone = true;
            this.log.error(`getCameraList ${JSON.stringify(e)}`);
            if (e['code'] == 'ECONNRESET') {
                this.renewToken(true);
            }
        });
        req.end();
    }

    getLastMotionEventForCam(cameraId, lastMotitionTimestamp, onReady) {
        const eventStart = lastMotitionTimestamp - 10 * 1000;
        const eventEnd = lastMotitionTimestamp + 10 * 1000;

        const options = {
            hostname: this.config.protectip,
            port: this.config.protectport,
            path: this.isUnifiOS
                ? `${this.paths.eventsUnifiOS}?limit=1&camera=${cameraId}&types=${Object.keys(this.config.motionTypes)
                      .filter(key => this.config.motionTypes[key] === true)
                      .join('&types=')}`
                : `${
                      this.paths.events
                  }?type=motion&orderDirection=DESC&camera=${cameraId}&end=${eventEnd}&start=${eventStart}`,
            method: 'GET',
            rejectUnauthorized: false,
            resolveWithFullResponse: true,
            headers: {},
        };

        if (this.isUnifiOS) {
            options.headers = {
                'X-CSRF-Token': this.csrfToken,
                Cookie: this.cookies,
            };
        } else {
            options.headers = {
                Authorization: `Bearer ${this.apiAuthBearerToken}`,
            };
        }

        const req = https.request(options, res => {
            let data = '';
            res.on('data', d => {
                data += d;
            });
            res.on('end', () => {
                if (res.statusCode == 200) {
                    if (this.isUnifiOS) {
                        this.updateCookie(
                            typeof res.headers['set-cookie'] !== 'undefined'
                                ? res.headers['set-cookie'][0].replace(/(;.*)/i, '')
                                : this.log.silly('Couldnt update cookie'),
                        );
                    }
                    const motionEvents = JSON.parse(data);

                    if (motionEvents.length > 0) {
                        let stateArray = [];
                        Object.entries(motionEvents[0]).forEach(([key, value]) => {
                            stateArray = this.createOwnState(
                                `cameras.${cameraId}.lastMotionEvent.${key}`,
                                value,
                                key,
                                stateArray,
                                this.config.statesFilter['cameras'],
                                onReady,
                            );
                        });
                        this.processStateChanges(stateArray, this, () => {
                            this.motionsDone = true;
                        });
                    }
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('getMotionEvents: Unifi Protect reported authorization failure');
                    this.motionsDone = true;
                    this.renewToken(true);
                } else {
                    this.motionsDone = true;
                    this.log.error(`Status Code: ${res.statusCode}`);
                }
            });
        });

        req.on('error', e => {
            this.log.error(`getMotionEvents ${JSON.stringify(e)}`);
            if (e['code'] == 'ECONNRESET') {
                this.renewToken(true);
            }
            this.motionsDone = true;
        });
        req.end();
    }

    getMotionEvents(onReady) {
        this.motionsDone = false;
        const now = Date.now();
        const eventStart = now - (this.config.getMotions ? this.config.secMotions : this.config.interval + 10) * 1000;
        const eventEnd = now + 10 * 1000;

        const options = {
            hostname: this.config.protectip,
            port: this.config.protectport,
            path: this.isUnifiOS
                ? `${this.paths.eventsUnifiOS}?end=${eventEnd}&start=${eventStart}&types=${Object.keys(
                      this.config.motionTypes,
                  )
                      .filter(key => this.config.motionTypes[key] === true)
                      .join('&types=')}`
                : `${this.paths.events}?type=motion&end=${eventEnd}&start=${eventStart}`,
            method: 'GET',
            rejectUnauthorized: false,
            resolveWithFullResponse: true,
            headers: {},
        };

        if (this.isUnifiOS) {
            options.headers = {
                'X-CSRF-Token': this.csrfToken,
                Cookie: this.cookies,
            };
        } else {
            options.headers = {
                Authorization: `Bearer ${this.apiAuthBearerToken}`,
            };
        }

        const req = https.request(options, res => {
            let data = '';
            res.on('data', d => {
                data += d;
            });
            res.on('end', () => {
                if (res.statusCode == 200) {
                    if (this.isUnifiOS) {
                        this.updateCookie(
                            typeof res.headers['set-cookie'] !== 'undefined'
                                ? res.headers['set-cookie'][0].replace(/(;.*)/i, '')
                                : this.log.silly('Couldnt update cookie'),
                        );
                    }
                    const motionEvents = JSON.parse(data);
                    this.createOwnDevice('motions', 'Motion Events');

                    const cameras = {};
                    const newMotionEvents = [];
                    motionEvents
                        .slice()
                        .reverse()
                        .forEach(motionEvent => {
                            if (!cameras[motionEvent.camera]) {
                                cameras[motionEvent.camera] = 0;
                            }
                            if (cameras[motionEvent.camera] < this.config.numMotions) {
                                newMotionEvents.push(motionEvent);
                                cameras[motionEvent.camera] = cameras[motionEvent.camera] + 1;
                            }
                        });
                    newMotionEvents.reverse();

                    this.deleteOldMotionEvents(newMotionEvents);
                    this.addMotionEvents(newMotionEvents, onReady);
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('getMotionEvents: Unifi Protect reported authorization failure');
                    this.motionsDone = true;
                    this.renewToken(true);
                } else {
                    this.motionsDone = true;
                    this.log.error(`Status Code: ${res.statusCode}`);
                }
            });
        });

        req.on('error', e => {
            this.log.error(`getMotionEvents ${JSON.stringify(e)}`);
            if (e['code'] == 'ECONNRESET') {
                this.renewToken(true);
            }
            this.motionsDone = true;
        });
        req.end();
    }

    /**
     * Get the URL of a stored image. Existing vis views and scripts rely on the URL in vis.0, so it stays the same
     * if vis is installed.
     *
     * @param {string} path path of the image in the storage of this instance, starts with "/"
     */
    getImageUrl(path) {
        return this.hasVis ? `/vis.0/unifi-protect${path}` : `/${this.namespace}${path}`;
    }

    /**
     * Store an image in the storage of this instance and additionally in vis.0 if vis is installed
     *
     * @param {string} path path of the image in the storage of this instance, starts with "/"
     * @param {Buffer} data content of the image
     * @returns {Promise<string | null>} the path or null if there is no image under the URL of this path
     */
    async storeImage(path, data) {
        // The js-controller itself logs an error if it cannot write the file
        const write = (id, file) =>
            this.writeFileAsync(id, file, data).then(
                () => true,
                () => false,
            );
        let stored = await write(this.namespace, path);
        if (this.hasVis) {
            stored = await write('vis.0', `/unifi-protect${path}`);
        }
        if (stored) {
            this.log.debug(`[storeImage] image stored successfully -> ${this.getImageUrl(path)}`);
        }
        return stored ? path : null;
    }

    async getThumbnail(thumb, path, callback, retries = 5, width = 640, visCompatible = false, base64 = false) {
        const height = width / 1.8;
        const options = {
            hostname: this.config.protectip,
            port: this.config.protectport,
            path: '',
            method: 'GET',
            rejectUnauthorized: false,
            headers: {},
        };

        if (this.isUnifiOS) {
            options.headers = {
                'X-CSRF-Token': this.csrfToken,
                Cookie: this.cookies,
            };
            if (thumb.startsWith('e-')) {
                options.path = `${this.paths.thumbUnifiOS}${thumb}?h=${height}&w=${width}`;
            } else {
                options.path = this.paths.thumbSmallUnifiOS.replace('{0}', thumb);
            }
        } else {
            options.headers = {
                Authorization: `Bearer ${this.apiAuthBearerToken}`,
            };
            const apiAccessKey = await this.getApiAccessKey();
            options.path = `${this.paths.thumb}${thumb}?accessKey=${apiAccessKey}&h=${height}&w=${width}`;
        }

        const req = https.request(options, res => {
            const data = new Stream();
            res.on('data', d => {
                data.push(d);
            });
            res.on('end', () => {
                if (res.statusCode == 200) {
                    if (visCompatible) {
                        this.storeImage(path, data.read()).then(callback);
                    } else {
                        if (base64) {
                            const jpgDataUrlPrefix = `data:${res.headers['content-type']};base64,`;
                            const imageBuffer = Buffer.from(data.read());
                            const imageBase64 = imageBuffer.toString('base64');
                            const base64ImgString = jpgDataUrlPrefix + imageBase64;

                            callback(base64ImgString);
                        } else {
                            fs.writeFileSync(path, data.read());
                            this.log.debug(`[getThumbnail] thumb stored successfully -> ${path}`);
                            callback(path);
                        }
                    }
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('getThumbnail: Unifi Protect reported authorization failure');
                    this.renewToken(true);
                    if (retries > 0) {
                        this.setTimeout(() => {
                            this.getThumbnail(thumb, path, callback, retries - 1, width, visCompatible, base64);
                        }, 1000);
                    } else {
                        this.log.debug(`[getThumbnail] max. retries reached for ${thumb}`);
                        callback(null);
                    }
                } else {
                    if (!visCompatible) {
                        if (res.statusCode !== 404) {
                            this.log.error(`[getThumbnail]: Status Code: ${res.statusCode}`);
                        }
                    } else {
                        // if refresh interval is very low -> protect needs time to save the image -> supress error message
                        if (res.statusCode !== 404) {
                            this.log.error(`[getThumbnail]: Status Code: ${res.statusCode}`);
                        }
                    }

                    if (retries > 0) {
                        this.setTimeout(() => {
                            this.getThumbnail(thumb, path, callback, retries - 1, width, visCompatible, base64);
                        }, 1000);
                    } else {
                        this.log.debug(`[getThumbnail] max. retries reached for ${thumb}`);
                        callback(null);
                    }
                }
            });
        });

        req.on('error', e => {
            this.log.error(`getThumbnail ${JSON.stringify(e)}`);
            if (e['code'] == 'ECONNRESET') {
                this.renewToken(true);
            }
        });
        req.end();
    }

    async getSnapshot(camera, path, callback, width = 640, visCompatible = false, base64 = false) {
        const ts = Date.now() * 1000;
        const height = width / 1.8;
        const options = {
            hostname: this.config.protectip,
            port: this.config.protectport,
            path: '',
            method: 'GET',
            rejectUnauthorized: false,
            headers: {},
        };

        if (this.isUnifiOS) {
            options.headers = {
                'X-CSRF-Token': this.csrfToken,
                Cookie: this.cookies,
            };
            options.path = `/proxy/protect/api/cameras/${camera}/snapshot?ts=${ts}&h=${height}&w=${width}`;
        } else {
            options.headers = {
                Authorization: `Bearer ${this.apiAuthBearerToken}`,
            };
            const apiAccessKey = await this.getApiAccessKey();
            options.path = `/api/cameras/${camera}/snapshot?accessKey=${apiAccessKey}&ts=${ts}`;
        }

        const req = https.request(options, res => {
            const data = new Stream();
            res.on('data', d => {
                data.push(d);
            });
            res.on('end', () => {
                if (res.statusCode == 200) {
                    if (visCompatible) {
                        this.storeImage(path, data.read()).then(callback);
                    } else {
                        if (base64) {
                            const jpgDataUrlPrefix = 'data:image/png;base64,';
                            const imageBuffer = Buffer.from(data.read());
                            const imageBase64 = imageBuffer.toString('base64');
                            const base64ImgString = jpgDataUrlPrefix + imageBase64;

                            callback(base64ImgString);
                        } else {
                            fs.writeFileSync(path, data.read());
                            this.log.debug(`[getSnapshot] thumb stored successfully -> ${path}`);
                            callback(path);
                        }
                    }
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('[getSnapshot]: Unifi Protect reported authorization failure');
                    this.renewToken(true);
                } else {
                    this.log.error(`[getSnapshot] Status Code: ${res.statusCode}`);
                }
            });
        });

        req.on('error', e => {
            this.log.error(`[getSnapshot] ${JSON.stringify(e)}`);
            if (e['code'] == 'ECONNRESET') {
                this.renewToken(true);
            }
        });
        req.end();
    }

    async getSnapshotFromCam(ip, path, callback, visCompatible = false) {
        const options = {
            hostname: ip,
            path: '/snap.jpeg',
            method: 'GET',
            rejectUnauthorized: false,
            headers: {},
        };

        const req = https.request(options, res => {
            const data = new Stream();
            res.on('data', d => {
                data.push(d);
            });
            res.on('end', () => {
                if (res.statusCode == 200) {
                    if (visCompatible) {
                        this.storeImage(path, data.read()).then(callback);
                    } else {
                        fs.writeFileSync(path, data.read());
                        this.log.debug(`[getSnapshotFromCam] thumb stored successfully -> ${path}`);
                        callback(path);
                    }
                } else if (res.statusCode == 401 || res.statusCode == 403) {
                    this.log.error('[getSnapshotFromCam]: Unifi Protect reported authorization failure');
                    this.renewToken(true);
                } else {
                    this.log.error(`[getSnapshotFromCam] Status Code: ${res.statusCode}`);
                }
            });
        });

        req.end();
    }

    changeSetting(state, val) {
        const found = state.match(/cameras\.(?<cameraid>[a-z0-9]+)\.(?<parent>[a-z]+)\.(?<setting>[a-z]+)/i);
        const found_root = state.match(/cameras\.(?<cameraid>[a-z0-9]+)\.(?<setting>[a-z]+)$/i);
        let parent = '';
        let setting = '';
        let cameraid = '';
        let data = '';

        if (found != null && found.groups !== undefined) {
            parent = found.groups.parent;
            setting = found.groups.setting;
            cameraid = found.groups.cameraid;
            data = JSON.stringify({
                [parent]: {
                    [setting]: val,
                },
            });
        } else if (found_root != null && found_root.groups !== undefined) {
            setting = found_root.groups.setting;
            cameraid = found_root.groups.cameraid;
            parent = cameraid;
            data = JSON.stringify({
                [setting]: val,
            });
        } else {
            return;
        }

        const options = {
            hostname: this.config.protectip,
            port: this.config.protectport,
            path: (this.isUnifiOS ? this.paths.camerasUnifiOS : this.paths.cameras) + cameraid,
            method: 'PATCH',
            rejectUnauthorized: false,
            resolveWithFullResponse: true,
            headers: {},
        };

        if (this.isUnifiOS) {
            options.headers = {
                'X-CSRF-Token': this.csrfToken,
                Cookie: this.cookies,
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(data, 'utf8'),
            };
        } else {
            options.headers = {
                Authorization: `Bearer ${this.apiAuthBearerToken}`,
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(data, 'utf8'),
            };
        }

        const req = https.request(options, res => {
            if (res.statusCode == 200) {
                this.log.debug(`Camera setting ${parent}.${setting} set to ${val}`);
            } else {
                this.log.error(`Status Code: ${res.statusCode}`);
            }
        });

        req.on('error', e => {
            this.log.error(`changeSetting ${JSON.stringify(e)}`);
            if (e['code'] == 'ECONNRESET') {
                this.renewToken(true);
            }
        });
        req.write(data);
        req.end();
    }

    processStateChanges(stateArray, that, callback) {
        if (!stateArray || stateArray.length === 0) {
            if (typeof callback === 'function') {
                callback();
            }

            // clear the array
            stateArray = [];
        } else {
            const newState = stateArray.shift();
            that.getState(newState.name, function (err, oldState) {
                if (oldState === null || newState.val != oldState.val) {
                    that.setState(newState.name, { ack: true, val: newState.val }, function () {
                        that.setTimeout(that.processStateChanges, 0, stateArray, that, callback);
                    });
                } else {
                    that.setTimeout(that.processStateChanges, 0, stateArray, that, callback);
                }
            });
        }
    }

    /**
     * Function to create a state and set its value
     * only if it hasn't been set to this value before
     */
    createOwnState(name, value, desc, stateArray, statesFilter, onReady) {
        if (typeof desc === 'undefined') {
            desc = name;
        }

        if (Array.isArray(value) && typeof value[0] === 'object' && typeof value[0].id !== 'undefined') {
            const channelName = name.split('.').slice(2).join('.');

            if (statesFilter) {
                const channelFilter = statesFilter.filter(x => x.includes(channelName));

                if (channelFilter.length > 0) {
                    // this.log.debug(`creating channel '${channelName}'`);
                    if (onReady) {
                        this.createOwnChannel(name);
                    }

                    for (let i = 0; i < value.length; i++) {
                        const id = value[i].id;
                        Object.entries(value[i]).forEach(([key, val]) => {
                            stateArray = this.createOwnState(
                                `${name}.${id}.${key}`,
                                val,
                                key,
                                stateArray,
                                statesFilter,
                                onReady,
                            );
                        });
                    }
                    return stateArray;
                }
                if (onReady) {
                    this.delObject(name, { recursive: true });
                }
                return stateArray;
            }
        }

        if (typeof value === 'object' && value !== null) {
            let channelName = name.split('.').slice(2).join('.');
            const channelNameSplitted = channelName.split('.');

            if (!isNaN(channelNameSplitted[1])) {
                channelName = channelNameSplitted.filter(f => isNaN(f)).join('.');
            }

            if (statesFilter) {
                const channelFilter = statesFilter.filter(x => x.includes(channelName));

                if (channelFilter.length > 0) {
                    // this.log.debug(`creating channel '${channelName}'`);
                    if (onReady) {
                        this.createOwnChannel(name);
                    }
                    Object.entries(value).forEach(([key, value]) => {
                        stateArray = this.createOwnState(
                            `${name}.${key}`,
                            value,
                            key,
                            stateArray,
                            statesFilter,
                            onReady,
                        );
                    });
                    return stateArray;
                }
                if (onReady) {
                    this.delObject(name, { recursive: true });
                }
                return stateArray;
            }
        }

        // remove cam id and device
        let idForFilter = name.split('.').slice(2).join('.');
        const idForFilterSplitted = idForFilter.split('.');

        if (!isNaN(idForFilterSplitted[1]) || !isNaN(idForFilterSplitted[2])) {
            // if we have an array - number on pos 1, e.g. 'channels.0.bitrate' transform to 'channels.bitrate' for statesFilter
            idForFilter = idForFilterSplitted.filter(f => isNaN(f)).join('.');
        }

        // filter states
        if (
            statesFilter &&
            (statesFilter.includes(idForFilter) ||
                (name.includes('cameras') &&
                    name.includes('lastMotionEvent') &&
                    this.config.statesFilter['cameras'].includes(idForFilter))) // lastMotion -> also add to cameras
        ) {
            if (Array.isArray(value)) {
                value = value.toString();
            }

            if (onReady) {
                let write = false;
                for (let i = 0; i < this.writeables.length; i++) {
                    if (name.match(this.writeables[i])) {
                        write = true;

                        // only subscribe on writeable states on first run
                        this.subscribeStates(name);

                        continue;
                    }
                }

                let common = {
                    name: desc.toString(),
                    type: value === null ? 'mixed' : typeof value,
                    read: true,
                    write: write,
                };

                if (name.match('recordingSettings.mode') != null) {
                    common = {
                        name: desc.toString(),
                        type: value === null ? 'mixed' : typeof value,
                        read: true,
                        write: true,
                        states: {
                            always: 'always',
                            never: 'never',
                            detections: 'detections',
                        },
                    };
                }

                // @ts-expect-error the type is only known at runtime
                this.setObjectNotExists(name, {
                    type: 'state',
                    common: common,
                    native: { id: name },
                });
            }

            if (typeof value !== 'undefined') {
                stateArray.push({ name: name, val: value });
            }
        } else {
            if (onReady) {
                this.delObject(name, () => {});
            }
        }

        return stateArray;
    }

    /**
     * Function to create a channel
     */
    createOwnChannel(name, desc) {
        if (typeof desc === 'undefined') {
            desc = name;
        }

        this.setObjectNotExists(name, {
            type: 'channel',
            common: {
                name: desc.toString(),
            },
            native: {},
        });
    }

    /**
     * Function to create a device
     */
    createOwnDevice(name, desc) {
        if (typeof desc === 'undefined') {
            desc = name;
        }

        this.setObjectNotExists(name, {
            type: 'device',
            common: {
                name: desc.toString(),
            },
            native: {},
        });
    }

    async createCameraRealTimeStates(cameraId) {
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents`, {
            type: 'channel',
            common: {
                name: 'realTimeEvents',
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.motion`, {
            type: 'channel',
            common: {
                name: 'motion',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.motion.timestamp`, {
            type: 'state',
            common: {
                name: 'timestamp',
                type: 'number',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.motion.raw`, {
            type: 'state',
            common: {
                name: 'raw',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.motion.snapshot`, {
            type: 'state',
            common: {
                name: 'snapshotUrl',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });

        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect`, {
            type: 'channel',
            common: {
                name: 'smartDetect',
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.eventId`, {
            type: 'state',
            common: {
                name: 'eventId',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.raw`, {
            type: 'state',
            common: {
                name: 'raw',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.score`, {
            type: 'state',
            common: {
                name: 'score',
                type: 'number',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.detectTypes`, {
            type: 'state',
            common: {
                name: 'detectTypes',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.timestamp`, {
            type: 'state',
            common: {
                name: 'timestamp',
                type: 'number',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.snapshot`, {
            type: 'state',
            common: {
                name: 'snapshotUrl',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.thumbnail`, {
            type: 'state',
            common: {
                name: 'snapshotUrl',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
        await this.setObjectNotExistsAsync(`cameras.${cameraId}.realTimeEvents.smartDetect.thumbnail_small`, {
            type: 'state',
            common: {
                name: 'snapshotUrl',
                type: 'string',
                role: 'value',
                read: true,
                write: true,
            },
            native: {},
        });
    }

    addMotionEvents(motionEvents, onReady) {
        try {
            let stateArray = [];
            const debounce = 300;

            motionEvents.forEach(async motionEvent => {
                if (!this.config.getMotions) {
                    return;
                }

                if (onReady) {
                    this.createOwnChannel(`motions.${motionEvent.id}`, motionEvent.score);
                }

                Object.entries(motionEvent).forEach(([key, value]) => {
                    if (this.config.getMotions) {
                        stateArray = this.createOwnState(
                            `motions.${motionEvent.id}.${key}`,
                            value,
                            key,
                            stateArray,
                            this.config.statesFilter['motions'],
                            true,
                        );
                    }
                });

                // The images are about 100 KB each, so store them only if the thumbnail is selected in the settings
                if (this.config.statesFilter['motions'].includes('thumbnail')) {
                    const counter = motionEvents.indexOf(motionEvent) + 1;

                    this.setTimeout(() => {
                        this.getThumbnailBase64(
                            `motions.${motionEvent.id}.thumbnail_image`,
                            motionEvent.thumbnail,
                            false,
                            () => {
                                // thumbnail small is only ready when thumbnail is ready
                                this.getThumbnailBase64(
                                    `motions.${motionEvent.id}.thumbnail_image_small`,
                                    motionEvent.id,
                                    false,
                                    undefined,
                                );
                            },
                        );
                    }, counter * debounce);
                }

                this.addMotionEventsCameraName(`motions.${motionEvent.id}.camera_name`, motionEvent.camera);
            });
            if (motionEvents.length > 0) {
                Object.entries(motionEvents[motionEvents.length - 1]).forEach(([key, value]) => {
                    stateArray = this.createOwnState(
                        `motions.lastMotion.${key}`,
                        value,
                        key,
                        stateArray,
                        this.config.statesFilter['motions'],
                        true,
                    );
                });

                if (this.config.downloadLastMotionThumb) {
                    this.getState(`motions.lastMotion.thumbnail_image`, (err, thumbState) => {
                        if (thumbState && thumbState.val && thumbState.lc) {
                            if (
                                thumbState.lc < motionEvents[motionEvents.length - 1].end ||
                                thumbState.lc < motionEvents[motionEvents.length - 1].timestamp ||
                                onReady
                            ) {
                                this.getThumbnailBase64(
                                    `motions.lastMotion.thumbnail_image`,
                                    motionEvents[motionEvents.length - 1].thumbnail,
                                    true,
                                    () => {
                                        // thumbnail small is only ready when thumbnail is ready
                                        this.getThumbnailBase64(
                                            `motions.lastMotion.thumbnail_image_small`,
                                            motionEvents[motionEvents.length - 1].id,
                                            true,
                                            undefined,
                                        );
                                    },
                                );
                            } else {
                                this.getState(`motions.lastMotion.end`, (err, endState) => {
                                    if (endState && endState.val && endState.lc) {
                                        if (
                                            thumbState.ts < endState.lc ||
                                            thumbState.ts < motionEvents[motionEvents.length - 1].timestamp
                                        ) {
                                            this.getThumbnailBase64(
                                                `motions.lastMotion.thumbnail_image`,
                                                motionEvents[motionEvents.length - 1].thumbnail,
                                                true,
                                                () => {
                                                    // thumbnail small is only ready when thumbnail is ready
                                                    this.getThumbnailBase64(
                                                        `motions.lastMotion.thumbnail_image_small`,
                                                        motionEvents[motionEvents.length - 1].id,
                                                        true,
                                                        undefined,
                                                    );
                                                },
                                            );
                                        }
                                    }
                                });
                            }
                        } else {
                            this.getThumbnailBase64(
                                `motions.lastMotion.thumbnail_image`,
                                motionEvents[motionEvents.length - 1].thumbnail,
                                true,
                                () => {
                                    // thumbnail small is only ready when thumbnail is ready
                                    this.getThumbnailBase64(
                                        `motions.lastMotion.thumbnail_image_small`,
                                        motionEvents[motionEvents.length - 1].id,
                                        true,
                                        undefined,
                                    );
                                },
                            );
                        }
                    });
                }

                this.addMotionEventsCameraName(
                    'motions.lastMotion.camera_name',
                    motionEvents[motionEvents.length - 1].camera,
                );
            }

            this.processStateChanges(stateArray, this, () => {
                this.motionsDone = true;
            });
        } catch (error) {
            this.log.error(`[addMotionEvents] error: ${error.message}, stack: ${error.stack}`);
        }
    }

    addMotionEventsCameraName(stateId, cameraId) {
        this.getState(`cameras.${cameraId}.name`, (error, cameraName) => {
            if (cameraName && cameraName.val) {
                this.setObjectNotExists(
                    stateId,
                    {
                        type: 'state',
                        common: {
                            name: 'camera name',
                            type: 'string',
                            read: true,
                            write: false,
                            role: 'value',
                        },
                        native: {},
                    },
                    () => {
                        this.setState(stateId, cameraName, true);
                    },
                );
            }
        });
    }

    getThumbnailBase64(stateId, eventId, force, callback) {
        if (!eventId) {
            // not every event has a thumbnail
            return;
        }
        try {
            this.setObjectNotExists(
                stateId,
                {
                    type: 'state',
                    common: {
                        name: 'motion small thumbnail image',
                        type: 'string',
                        read: true,
                        write: false,
                        role: 'value',
                    },
                    native: {},
                },
                () => {
                    this.getState(stateId, (err, state) => {
                        if (force || !state || state === null || (state && (!state.val || state.val === null))) {
                            this.log.debug(
                                `[getThumbnailBase64] download ${eventId.startsWith('e-') ? 'thumbnail' : 'small thumbnail'} for event '${eventId}' (stateId: '${stateId}')`,
                            );

                            this.getThumbnail(
                                eventId,
                                undefined,
                                base64ImgString => {
                                    const result = base64ImgString;

                                    this.log.silly(
                                        `[getThumbnailBase64] ${eventId.startsWith('e-') ? 'thumbnail' : 'small thumbnail'} downloaded for event '${eventId}' (stateId: '${stateId}')`,
                                    );
                                    this.setState(stateId, result, true);

                                    if (callback) {
                                        callback(result);
                                    }
                                },
                                60,
                                this.config.downloadLastMotionThumbWidth || 640,
                                false,
                                true,
                            );
                        } else {
                            this.log.silly(
                                `[getThumbnailBase64] eventId: ${eventId}: ${eventId.startsWith('e-') ? 'thumbnail' : 'small thumbnail'} still downloaded for '${stateId}'`,
                            );
                        }
                    });
                },
            );
        } catch (error) {
            this.log.error(
                `[getThumbnailBase64] stateId: ${stateId}, eventId: ${eventId}, error: ${error.message}, stack: ${error.stack}`,
            );
        }
    }

    deleteOldMotionEvents(motionEvents) {
        const prefix = `${this.namespace}.motions.`;
        const currentIds = new Set(motionEvents.map(motionEvent => motionEvent.id));
        currentIds.add('lastMotion');

        const deleteOld = (err, objects) => {
            for (const obj of objects || []) {
                // Event IDs are hex strings on old and UUIDs (with dashes) on current Protect versions
                if (obj._id.startsWith(prefix) && !currentIds.has(obj._id.slice(prefix.length).split('.')[0])) {
                    this.delForeignObject(obj._id, { recursive: true });
                }
            }
        };

        this.getStatesOf('motions', deleteOld);
        this.getChannelsOf('motions', deleteOld);
    }

    /**
     * Some message was sent to this instance over message box. Used by email, pushover, text2speech, ...
     * Using this method requires "common.message" property to be set to true in io-package.json
     *
     * @param {ioBroker.Message} obj
     */
    onMessage(obj) {
        if (typeof obj === 'object' && obj.message) {
            const json = JSON.parse(JSON.stringify(obj.message));
            if (obj.command === 'getThumbnail') {
                if (obj.callback) {
                    this.getThumbnail(json.thumbnail, json.path, thumb => {
                        this.sendTo(obj.from, obj.command, thumb, obj.callback);
                    });
                }
            } else if (obj.command === 'getSnapshot') {
                if (obj.callback) {
                    this.getSnapshot(json.cameraid, json.path, snap => {
                        this.sendTo(obj.from, obj.command, snap, obj.callback);
                    });
                }
            }
        }
    }
}

// @ts-expect-error parent is deprecated, but used by the compact mode check
if (module.parent) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<ioBroker.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new UnifiProtect(options);
} else {
    // otherwise start the instance directly
    new UnifiProtect();
}
