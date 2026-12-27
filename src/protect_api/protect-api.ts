import https from 'node:https';
import { inspect } from 'node:util';
import type { RequestInit, Response } from 'node-fetch' with { 'resolution-mode': 'import' };
import WebSocket from 'ws';
import type { ProtectBootstrap, ProtectCamera } from '../lib/types';
import * as settings from './settings';

const INSPECT_OPTIONS = { colors: true, depth: null, sorted: true };

/** Session, camera list and websocket of the realtime events. It is only used with UniFi OS. */
export class ProtectApi {
    updatesWebsocket: WebSocket | null = null;
    /** true if the messages of the current websocket are processed */
    updatesWebsocketConfigured = false;
    /** Set by ProtectUpdateEvents to attach its message handler */
    onUpdatesWebsocketCreated: (() => void) | null = null;

    private readonly config: ioBroker.AdapterConfig;
    private readonly log: ioBroker.Logger;
    private cameras: ProtectCamera[] | null = null;
    /** Last answer of the bootstrap request */
    private bootstrap: ProtectBootstrap | null = null;
    private loggedIn = false;
    private loginAge = 0;
    private headers = new Headers();
    private httpsAgent: https.Agent | undefined;
    private apiErrorCount = 0;
    private apiLastSuccess = 0;
    private heartbeatTimer: ioBroker.Timeout | undefined;
    private pingTimer: ioBroker.Interval | undefined;
    private reconnectTimer: ioBroker.Timeout | undefined;
    private unloading = false;

    constructor(private readonly adapter: ioBroker.Adapter) {
        this.config = adapter.config;
        this.log = adapter.log;
        this.clearLoginCredentials();
    }

    private async acquireToken(): Promise<boolean> {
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

    async login(): Promise<boolean> {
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

    async bootstrapProtect(): Promise<boolean> {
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
        let data: ProtectBootstrap | null;

        try {
            data = (await response.json()) as ProtectBootstrap | null;
        } catch {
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
        const firstRun = !this.bootstrap;
        this.bootstrap = data;

        if (firstRun) {
            this.log.info(
                `${this.config.protectip}: Connected to the Protect controller API (address: ${data.nvr.host} mac: ${data.nvr.mac}).`,
            );
        }

        // Capture the bootstrap if we're debugging.
        this.log.silly(inspect(this.bootstrap, INSPECT_OPTIONS));

        // We're good. Now connect to the event listener API.
        return this.launchUpdatesListener();
    }

    private async launchUpdatesListener(): Promise<boolean> {
        // If we already have a listener, we're already all set.
        if (this.updatesWebsocket) {
            return true;
        }

        // Log us in if needed.
        if (!(await this.login())) {
            return false;
        }

        // Check again after the await: a parallel call may have connected in the meantime, or the adapter is stopping.
        if (this.unloading || !this.bootstrap) {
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

            this.updatesWebsocket = ws;

            // Setup our heartbeat to ensure we can revive our connection if needed.
            // A pong to our own ping counts as a sign of life.
            for (const event of ['message', 'open', 'ping', 'pong']) {
                ws.on(event, () => this.heartbeat());
            }

            // Ping the controller ourselves, so the connection is not dropped during quiet periods without any events.
            this.adapter.clearInterval(this.pingTimer);
            this.pingTimer = this.adapter.setInterval(() => {
                if (this.updatesWebsocket === ws && ws.readyState === WebSocket.OPEN) {
                    try {
                        ws.ping();
                    } catch {
                        /* ignore, the heartbeat timer will handle it */
                    }
                }
            }, settings.PROTECT_EVENTS_PING_INTERVAL * 1000);

            ws.on('close', () => {
                // Ignore events of an old websocket, they must not tear down a newer connection.
                if (this.updatesWebsocket === ws) {
                    this.disconnect();
                }
            });

            ws.on('error', error => {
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
            this.onUpdatesWebsocketCreated?.();

            this.log.info(`${this.config.protectip}: Connected to the UniFi realtime update events API.`);
        } catch (error) {
            this.log.error(
                `${this.config.protectip}: Error connecting to the realtime update events API: ${String(error)}`,
            );
        }

        return true;
    }

    /** Read the current camera list and make sure that the websocket is connected */
    async refreshDevices(): Promise<boolean> {
        if (!(await this.bootstrapProtect()) || !this.bootstrap) {
            return false;
        }

        this.log.silly(inspect(this.bootstrap, INSPECT_OPTIONS));

        const oldCameras = this.cameras ?? [];
        const newCameras = this.bootstrap.cameras ?? [];

        // Notify the user about any new devices that we've discovered.
        for (const camera of newCameras) {
            // We only want to discover managed devices.
            if (camera.isManaged && !oldCameras.some(({ mac }) => mac === camera.mac)) {
                this.log.info(
                    `${this.config.protectip}: Discovered ${camera.modelKey}: ${this.getDeviceName(camera, true)}.`,
                );
                this.log.silly(inspect(camera, INSPECT_OPTIONS));
            }
        }

        // Notify the user about any devices that have disappeared.
        for (const camera of oldCameras) {
            if (!newCameras.some(({ mac }) => mac === camera.mac)) {
                this.log.debug(`${this.getFullName(camera)}: Detected ${camera.modelKey} removal.`);
                this.log.silly(inspect(camera, INSPECT_OPTIONS));
            }
        }

        this.cameras = newCameras;
        return true;
    }

    /** The connection is alive, reconnect if there is no further sign of life */
    private heartbeat(): void {
        this.adapter.clearTimeout(this.heartbeatTimer);

        // We use terminate() to immediately destroy the connection, instead of close(), which waits for the close timer.
        this.heartbeatTimer = this.adapter.setTimeout(() => {
            this.log.debug(
                `${this.config.protectip}: No sign of life from the realtime update events API, reconnecting.`,
            );
            this.disconnect();
        }, settings.PROTECT_EVENTS_HEARTBEAT_INTERVAL * 1000);
    }

    /** Send a request, returns null after any error, which is already logged */
    private async fetch(url: string, options: RequestInit): Promise<Response | null> {
        // node-fetch is an ES module, which cannot be loaded with a static import from this CommonJS build
        const { default: fetch, FetchError } = await import('node-fetch');
        const controller = new AbortController();

        // Ensure API responsiveness and guard against hung connections.
        const timeout = this.adapter.setTimeout(() => {
            controller.abort();
        }, 1000 * settings.PROTECT_API_TIMEOUT);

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

            const response = await fetch(url, {
                ...options,
                agent: this.httpsAgent,
                headers: this.headers,
                signal: controller.signal,
            });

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
            if (!response.ok) {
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
                        this.log.error(error.message);
                }
            } else {
                this.log.error(
                    `${this.config.protectip}: Controller API connection terminated because it was taking too long. This error can usually be safely ignored. Error: ${String(error)}`,
                );
            }

            return null;
        } finally {
            // Clear out our response timeout if needed.
            this.adapter.clearTimeout(timeout);
        }
    }

    /** Camera [Camera Type] (address: IP address mac: MAC address) */
    private getDeviceName(camera: ProtectCamera, withAddress = false): string {
        return `${camera.name} [${camera.type}]${withAddress ? ` (address: ${camera.host} mac: ${camera.mac})` : ''}`;
    }

    /** NVR Camera [Camera Type] */
    private getFullName(camera: ProtectCamera | undefined): string {
        return this.config.protectip + (camera ? ` ${this.getDeviceName(camera)}` : '');
    }

    getFullNameById(cameraId: string): string {
        // Events may arrive before the camera list
        return this.cameras
            ? this.getFullName(this.cameras.find(({ id }) => id === cameraId))
            : 'Not initialized properly';
    }

    /** Address of the controller with the configured port. The polling uses the same port. */
    private host(): string {
        return this.config.protectport ? `${this.config.protectip}:${this.config.protectport}` : this.config.protectip;
    }

    bootstrapUrl(): string {
        return `https://${this.host()}/proxy/protect/api/bootstrap`;
    }

    authUrl(): string {
        return `https://${this.host()}/api/auth/login`;
    }

    updatesUrl(): string {
        return `wss://${this.host()}/proxy/protect/ws/updates`;
    }

    private clearLoginCredentials(): void {
        this.log.debug(`${this.config.protectip}: Clearing Login Credentials!`);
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
        this.httpsAgent?.destroy();
        this.httpsAgent = new https.Agent({ rejectUnauthorized: false });
    }

    private disconnect(): void {
        this.log.debug(`${this.config.protectip}: Disconnecting websocket!`);
        const ws = this.updatesWebsocket;
        this.updatesWebsocket = null;
        this.updatesWebsocketConfigured = false;
        this.adapter.clearTimeout(this.heartbeatTimer);
        this.adapter.clearInterval(this.pingTimer);
        ws?.terminate();

        // Reconnect shortly after an established connection was lost instead of waiting for the next polling cycle.
        // Only if a websocket existed, so an unreachable controller does not cause a reconnect loop.
        if (ws && !this.unloading && !this.reconnectTimer) {
            this.reconnectTimer = this.adapter.setTimeout(() => {
                this.reconnectTimer = undefined;
                if (!this.unloading && !this.updatesWebsocket) {
                    this.refreshDevices().catch(e =>
                        this.log.debug(`${this.config.protectip}: Reconnect failed: ${e}`),
                    );
                }
            }, settings.PROTECT_EVENTS_RECONNECT_DELAY * 1000);
        }
    }

    unload(): void {
        this.unloading = true;
        this.adapter.clearTimeout(this.reconnectTimer);
        this.clearLoginCredentials();
    }
}
