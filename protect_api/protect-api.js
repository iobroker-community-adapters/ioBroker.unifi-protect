'use strict';

const WebSocket = require('ws');
const https = require('node:https');
const settings = require('./settings');
// node-fetch is an ES module, so the default export is a property here
const { default: fetch, Headers, FetchError } = require('node-fetch');
const util = require('node:util');

class ProtectApi {
    // Initialize this instance with our login information.
    /**
     * @param {ioBroker.AdapterConfig} config
     * @param {ioBroker.Logger} log
     */
    constructor(config, log) {
        this.config = config;
        this.log = log;
        /** @type {any[] | null | undefined} */
        this.Cameras = null;
        /** @type {any} Last answer of the bootstrap request */
        this.bootstrap = null;
        /** @type {WebSocket | null} */
        this.updatesWebsocket = null;
        this.loginAge = 0;
        this.headers = new Headers();
        this.apiErrorCount = 0;
        this.apiLastSuccess = 0;
        this.updatesWebsocketConfigured = false;
        this.onUpdatesWebsocketCreated = null; // Set by ProtectUpdateEvents to attach its message handler.
        this.clearLoginCredentials();
    }

    async acquireToken() {
        //Log it
        this.log.info(`${this.config.protectip}: Start to acquire token.`);

        // We only need to acquire a token if we aren't already logged in, or we don't already have a token,
        // or don't know which device type we're on.
        if (this.loggedIn || this.headers.has('X-CSRF-Token') || this.headers.has('Authorization')) {
            return true;
        }

        // UniFi OS has cross-site request forgery protection built into it's web management UI.
        // We use this fact to fingerprint it by connecting directly to the supplied NVR address
        // and see ifing there's a CSRF token waiting for us.
        const response = await this.fetch(`https://${this.host()}`, { method: 'GET' });

        if (response != null) {
            this.log.info(
                `${this.config.protectip}: Response is not null during acquireToken. Get token from headers.`,
            );
            const csrfToken = response.headers.get('X-CSRF-Token');

            // We found a token.
            if (csrfToken) {
                this.headers.set('X-CSRF-Token', csrfToken);

                // UniFi OS has support for keepalive. Let's take advantage of that and reduce the workload on controllers.
                this.httpsAgent = new https.Agent({
                    keepAlive: true,
                    maxFreeSockets: 5,
                    maxSockets: 10,
                    rejectUnauthorized: false,
                    timeout: 60 * 1000,
                });
            }
            return true;
        }

        // Couldn't deduce what type of NVR device we were connecting to.
        return false;
    }

    async login() {
        const now = Date.now();

        // Is it time to renew our credentials?
        if (now > this.loginAge + settings.PROTECT_LOGIN_REFRESH_INTERVAL * 1000) {
            this.loggedIn = false;
            this.headers = new Headers();
            this.headers.set('Content-Type', 'application/json');
        }

        // If we're already logged in, and it's not time to renew our credentials, we're done.
        if (this.loggedIn) {
            return true;
        }

        // Make sure we have a token, or get one if needed.
        if (!(await this.acquireToken())) {
            return false;
        }

        // Log us in.
        const response = await this.fetch(this.authUrl(), {
            body: JSON.stringify({ password: this.config.password, username: this.config.username }),
            method: 'POST',
        });

        // fetch() returns null on errors (502, timeout, throttling, 401/403) - retry later instead of crashing.
        if (response == null || !response.ok) {
            return false;
        }

        // We're logged in.
        this.loggedIn = true;
        this.loginAge = now;

        // Configure headers.
        const csrfToken = response.headers.get('X-CSRF-Token');
        const cookie = response.headers.get('Set-Cookie');

        if (csrfToken && cookie) {
            this.headers.set('Cookie', cookie);
            this.headers.set('X-CSRF-Token', csrfToken);
            return true;
        }

        // Clear out our login credentials and reset for another try.
        this.clearLoginCredentials();

        return false;
    }

    async bootstrapProtect() {
        // Log us in if needed.
        if (!(await this.login())) {
            return false;
        }

        const response = await this.fetch(this.bootstrapUrl(), { method: 'GET' });

        // fetch() returns null on errors (already logged there) - keep the last bootstrap and the realtime connection,
        // retry with the next refresh (login() renews the session every PROTECT_LOGIN_REFRESH_INTERVAL anyway).
        if (response == null) {
            return false;
        }

        if (!response.ok) {
            this.log.error(
                `${this.config.protectip}: Unable to retrieve NVR configuration information from UniFi Protect. Will retry again later.`,
            );

            // Clear out our login credentials and reset for another try.
            this.clearLoginCredentials();
            return false;
        }

        // Now let's get our NVR configuration information.
        /** @type {any} */
        let data = null;

        try {
            data = await response.json();
        } catch {
            data = null;
            this.log.error(
                `${this.config.protectip}: Unable to parse response from UniFi Protect. Will retry again later.`,
            );
            return false;
        }

        // Nothing usable returned - keep the last bootstrap and retry with the next refresh.
        if (data == null) {
            return false;
        }

        // No camera information returned.
        if (!data.cameras) {
            this.log.error(
                `${this.config.protectip}: Unable to retrieve camera information from UniFi Protect. Will retry again later.`,
            );

            // Clear out our login credentials and reset for another try.
            this.clearLoginCredentials();
            return false;
        }

        // On launch, let the user know we made it.
        const firstRun = this.bootstrap ? false : true;
        this.bootstrap = data;

        if (firstRun) {
            this.log.info(
                `${this.config.protectip}: Connected to the Protect controller API (address: ${data.nvr.host} mac: ${data.nvr.mac}).`,
            );
        }

        // Capture the bootstrap if we're debugging.
        this.log.silly(util.inspect(this.bootstrap, { colors: true, depth: null, sorted: true }));

        // Check for admin user privileges or role changes.
        //this.checkAdminUserStatus(firstRun);

        // We're good. Now connect to the event listener API.
        return this.launchUpdatesListener();
    }

    async launchUpdatesListener() {
        // If we already have a listener, we're already all set.
        if (this.updatesWebsocket) {
            return true;
        }

        // Log us in if needed.
        if (!(await this.login())) {
            return false;
        }

        // Check again after the await: a parallel call may have connected in the meantime, or the adapter is stopping.
        if (this.unloading) {
            return false;
        }
        if (this.updatesWebsocket) {
            return true;
        }

        const params = new URLSearchParams({ lastUpdateId: this.bootstrap.lastUpdateId });

        this.log.debug(`Update listener: ${this.updatesUrl()}?${params.toString()}`);

        try {
            const ws = new WebSocket(`${this.updatesUrl()}?${params.toString()}`, {
                headers: {
                    Cookie: this.headers.get('Cookie') || '',
                },
                rejectUnauthorized: false,
            });

            if (!ws) {
                this.log.error('Unable to connect to the realtime update events API. Will retry again later.');
                this.updatesWebsocket = null;
                this.updatesWebsocketConfigured = false;
                return false;
            }

            this.updatesWebsocket = ws;

            // Setup our heartbeat to ensure we can revive our connection if needed.
            this.updatesWebsocket.on('message', this.heartbeatUpdatesWebsocket.bind(this));
            this.updatesWebsocket.on('open', this.heartbeatUpdatesWebsocket.bind(this));
            this.updatesWebsocket.on('ping', this.heartbeatUpdatesWebsocket.bind(this));
            this.updatesWebsocket.on('pong', this.heartbeatUpdatesWebsocket.bind(this)); // A pong to our own ping counts as a sign of life.

            // Ping the controller ourselves, so the connection is not dropped during quiet periods without any events.
            if (this.updatesWebsocketPingTimer) {
                clearInterval(this.updatesWebsocketPingTimer);
            }
            this.updatesWebsocketPingTimer = setInterval(() => {
                if (this.updatesWebsocket === ws && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.ping();
                    } catch {
                        /* ignore, the heartbeat timer will handle it */
                    }
                }
            }, settings.PROTECT_EVENTS_PING_INTERVAL * 1000);

            this.updatesWebsocket.on('close', () => {
                // Ignore events of an old websocket, they must not tear down a newer connection.
                if (this.updatesWebsocket !== ws) {
                    return;
                }
                if (this.updatesWebsocketHeartbeatTimer) {
                    clearTimeout(this.updatesWebsocketHeartbeatTimer);
                }
                this.disconnect();
            });

            this.updatesWebsocket.on('error', error => {
                if (this.updatesWebsocket !== ws) {
                    return;
                }

                // If we're closing before fully established it's because we're shutting down the API - ignore it.
                if (error.message !== 'WebSocket was closed before the connection was established') {
                    this.log.error(`${this.config.protectip}: ${error}`);
                }

                this.disconnect();
            });

            // Attach the event processing right away, so no events are missed until the next checkTimer() run.
            if (this.onUpdatesWebsocketCreated) {
                this.onUpdatesWebsocketCreated();
            }

            this.log.info(`${this.config.protectip}: Connected to the UniFi realtime update events API.`);
        } catch (error) {
            this.log.error(`${this.config.protectip}: Error connecting to the realtime update events API: ${error}`);
        }

        return true;
    }

    async refreshDevices() {
        // Refresh the configuration from the NVR.
        if (!(await this.bootstrapProtect())) {
            return false;
        }

        this.log.silly(util.inspect(this.bootstrap, { colors: true, depth: null, sorted: true }));

        const newDeviceList = this.bootstrap.cameras ? this.bootstrap.cameras : undefined;

        // Notify the user about any new devices that we've discovered.
        if (newDeviceList) {
            for (const newDevice of newDeviceList) {
                // We already know about this device.
                if (this.Cameras != null && this.Cameras.some(x => x.mac === newDevice.mac)) {
                    continue;
                }

                // We only want to discover managed devices.
                if (!newDevice.isManaged) {
                    continue;
                }

                // We've discovered a new device.
                this.log.info(
                    `${this.config.protectip}: Discovered ${newDevice.modelKey}: ${this.getDeviceName(newDevice, newDevice.name, true)}.`,
                );

                this.log.silly(util.inspect(newDevice, { colors: true, depth: null, sorted: true }));
            }
        }

        // Notify the user about any devices that have disappeared.
        if (this.Cameras) {
            for (const existingDevice of this.Cameras) {
                // This device still is visible.
                if (newDeviceList != null && newDeviceList.some(x => x.mac === existingDevice.mac)) {
                    continue;
                }

                // We've had a device disappear.
                this.log.debug(`${this.getFullName(existingDevice)}: Detected ${existingDevice.modelKey} removal.`);

                this.log.silly(util.inspect(existingDevice, { colors: true, depth: null, sorted: true }));
            }
        }

        // Save the updated list of devices.
        this.Cameras = newDeviceList;
        return true;
    }

    heartbeatUpdatesWebsocket() {
        // Clear out our last timer and set a new one.
        if (this.updatesWebsocketHeartbeatTimer) {
            clearTimeout(this.updatesWebsocketHeartbeatTimer);
        }

        // We use terminate() to immediately destroy the connection, instead of close(), which waits for the close timer.
        this.updatesWebsocketHeartbeatTimer = setTimeout(() => {
            this.log.debug(
                `${this.config.protectip}: No sign of life from the realtime update events API, reconnecting.`,
            );
            this.disconnect();
        }, settings.PROTECT_EVENTS_HEARTBEAT_INTERVAL * 1000);
    }

    async fetch(url, options = { method: 'GET' }, logErrors = true, decodeResponse = true) {
        let response;

        const controller = new AbortController();

        // Ensure API responsiveness and guard against hung connections.
        const timeout = setTimeout(() => {
            controller.abort();
        }, 1000 * settings.PROTECT_API_TIMEOUT);

        options.agent = this.httpsAgent;
        options.headers = this.headers;
        options.signal = controller.signal;

        try {
            const now = Date.now();

            // Throttle this after PROTECT_API_ERROR_LIMIT attempts.
            if (this.apiErrorCount >= settings.PROTECT_API_ERROR_LIMIT) {
                // Let the user know we've got an API problem.
                if (this.apiErrorCount === settings.PROTECT_API_ERROR_LIMIT) {
                    this.log.info(
                        `${this.config.protectip}: Throttling API calls due to errors with the ${this.apiErrorCount} previous attempts. I'll retry again in ${settings.PROTECT_API_RETRY_INTERVAL / 60} minutes.`,
                    );
                    this.apiErrorCount++;
                    this.apiLastSuccess = now;
                    return null;
                }

                // Throttle our API calls.
                if (this.apiLastSuccess + settings.PROTECT_API_RETRY_INTERVAL * 1000 > now) {
                    return null;
                }

                // Inform the user that we're out of the penalty box and try again.
                this.log.info(
                    `${this.config.protectip}: Resuming connectivity to the UniFi Protect API after throttling for ${settings.PROTECT_API_RETRY_INTERVAL / 60} minutes.`,
                );
                this.apiErrorCount = 0;
            }

            response = await fetch(url, options);

            // In case of no response
            if (response == null) {
                this.log.error('Response is empty. Return null.');
                return null;
            }

            // The caller will sort through responses instead of us.
            if (!decodeResponse) {
                return response;
            }

            // Bad username and password.
            if (response.status === 401) {
                this.log.error('Invalid login credentials given. Please check your login and password.');
                this.apiErrorCount++;
                return null;
            }

            // Insufficient privileges.
            if (response.status === 403) {
                this.apiErrorCount++;
                this.log.error(
                    'Insufficient privileges for this user. Please check the roles assigned to this user and ensure it has sufficient privileges.',
                );
                return null;
            }

            // Some other unknown error occurred.
            if (response != null && !response.ok) {
                this.apiErrorCount++;
                this.log.error(`API access error: ${response.status} - ${response.statusText}`);
                return null;
            }

            this.apiLastSuccess = Date.now();
            this.apiErrorCount = 0;
            return response;
        } catch (error) {
            this.apiErrorCount++;

            if (error instanceof FetchError) {
                switch (error.code) {
                    case 'ECONNREFUSED':
                        this.log.error(`${this.config.protectip}: Controller API connection refused.`);
                        break;

                    case 'ECONNRESET':
                        this.log.error(`${this.config.protectip}: Controller API connection reset.`);
                        break;

                    case 'ENOTFOUND':
                        this.log.error(
                            `${this.config.protectip}: Hostname or IP address not found. Please ensure the address you configured for this UniFi Protect controller is correct.`,
                        );
                        break;

                    default:
                        if (logErrors) {
                            this.log.error(error.message);
                        }
                }
            } else {
                this.log.error(
                    `${this.config.protectip}: Controller API connection terminated because it was taking too long. This error can usually be safely ignored. Error: ${error}`,
                );
            }

            return null;
        } finally {
            // Clear out our response timeout if needed.
            clearTimeout(timeout);
        }
    }

    getDeviceName(camera, name = camera.name, cameraInfo = false) {
        // Validate our inputs.
        if (!camera) {
            return '';
        }

        // A completely enumerated device will appear as:
        // Camera [Camera Type] (address: IP address, mac: MAC address).
        return `${name} [${camera.type}]${cameraInfo ? ` (address: ${camera.host} mac: ${camera.mac})` : ''}`;
    }

    // Utility to generate a nicely formatted NVR and device string.
    getFullName(camera) {
        const cameraName = this.getDeviceName(camera);

        // Returns: NVR [NVR Type] Camera [Camera Type]
        return this.config.protectip + (cameraName.length > 0 ? ` ${cameraName}` : '');
    }

    getFullNameById(cameraid) {
        try {
            this.log.debug(`[getFullNameById][CAMERAID: ${cameraid}]`);
            if (this.Cameras == null) {
                return 'Not initialized properly';
            }
            const camera = this.Cameras.find(x => x.id === cameraid);
            const cameraName = this.getDeviceName(camera);

            // Returns: NVR [NVR Type] Camera [Camera Type]
            return this.config.protectip + (cameraName.length > 0 ? ` ${cameraName}` : '');
        } catch (error) {
            this.log.error(`[getFullNameById] <${error}>, [CAMERAID: ${cameraid}]`);
        }
    }

    /** Address of the controller with the configured port. The polling in main.js uses the same port. */
    host() {
        return this.config.protectport ? `${this.config.protectip}:${this.config.protectport}` : this.config.protectip;
    }

    bootstrapUrl() {
        return `https://${this.host()}/proxy/protect/api/bootstrap`;
    }

    authUrl() {
        return `https://${this.host()}/api/auth/login`;
    }

    updatesUrl() {
        return `wss://${this.host()}/proxy/protect/ws/updates`;
    }

    clearLoginCredentials() {
        this.log.debug(`${this.config.protectip}: Clearing Login Credentials!`);
        this.isAdminUser = false;
        this.loggedIn = false;
        this.loginAge = 0;

        // Shutdown any event listeners, if we have them.
        this.disconnect();

        // Initialize the headers we need.
        this.headers = new Headers();
        this.headers.set('Content-Type', 'application/json');

        // We want the initial agent to be connection-agnostic, except for certificate validate since Protect uses self-signed certificates.
        // and we want to disable TLS validation, at a minimum. We want to take advantage of the fact that it supports keepalives to reduce
        // workloads, but we deal with that elsewhere in acquireToken.
        if (this.httpsAgent) {
            this.httpsAgent.destroy();
        }
        this.httpsAgent = new https.Agent({ rejectUnauthorized: false });
    }

    disconnect() {
        this.log.debug(`${this.config.protectip}: Disconnecting websocket!`);
        const ws = this.updatesWebsocket;
        this.updatesWebsocket = null;
        this.updatesWebsocketConfigured = false;
        if (this.updatesWebsocketHeartbeatTimer) {
            clearTimeout(this.updatesWebsocketHeartbeatTimer);
        }
        if (this.updatesWebsocketPingTimer) {
            clearInterval(this.updatesWebsocketPingTimer);
        }
        this.updatesWebsocketPingTimer = null;
        if (ws) {
            ws.terminate();
        }

        // Reconnect shortly after an established connection was lost instead of waiting for the next polling cycle.
        // Only if a websocket existed, so an unreachable controller does not cause a reconnect loop.
        if (ws && !this.unloading && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                if (!this.unloading && !this.updatesWebsocket) {
                    this.refreshDevices().catch(e =>
                        this.log.debug(`${this.config.protectip}: Reconnect failed: ${e}`),
                    );
                }
            }, settings.PROTECT_EVENTS_RECONNECT_DELAY * 1000);
        }
    }

    unload() {
        this.unloading = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
        }
        this.clearLoginCredentials();
        if (this.updatesWebsocketHeartbeatTimer) {
            clearTimeout(this.updatesWebsocketHeartbeatTimer);
        }
    }
}

module.exports = ProtectApi;
