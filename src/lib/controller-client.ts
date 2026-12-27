import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { describeRequestError } from './tools';

// UniFi OS sessions expire after 2 hours, renew a bit earlier
const TOKEN_RENEW_INTERVAL = 100 * 60 * 1000;

// End requests without any answer, otherwise the polling would wait for them forever
const REQUEST_TIMEOUT = 30 * 1000;

const PATHS = {
    unifiOS: {
        login: '/api/auth/login',
        cameras: '/proxy/protect/api/cameras/',
        events: '/proxy/protect/api/events',
        thumbnails: '/proxy/protect/api/thumbnails/',
    },
    // Controllers without UniFi OS, e.g. the first Cloud Key Gen2 firmware
    legacy: {
        login: '/api/auth',
        cameras: '/api/cameras/',
        events: '/api/events',
        thumbnails: '/api/thumbnails/',
    },
};

export interface RequestOptions {
    path?: string;
    method?: 'GET' | 'POST' | 'PATCH';
    headers?: OutgoingHttpHeaders;
    body?: string;
    /** Is called as soon as the controller answers */
    onResponse?: () => void;
}

export interface ControllerResponse {
    status: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
}

/** The controller does not accept the session (anymore) */
export function isUnauthorized(response: ControllerResponse): boolean {
    return response.status === 401 || response.status === 403;
}

/** Session and requests of the polling. The realtime events use their own session, see ProtectApi. */
export class ControllerClient {
    isUnifiOS = false;
    /** true after the first attempt to log in */
    gotToken = false;

    private csrfToken: string | null = null;
    private cookies: string | null = null;
    private bearerToken: string | undefined;
    private tokenTime = 0;

    constructor(private readonly adapter: ioBroker.Adapter) {}

    get paths(): (typeof PATHS)['legacy'] {
        return this.isUnifiOS ? PATHS.unifiOS : PATHS.legacy;
    }

    /** The UniFi OS session is renewed proactively instead of waiting for a 401/403 that is logged as an error */
    isTokenExpiring(): boolean {
        return !!this.tokenTime && Date.now() - this.tokenTime > TOKEN_RENEW_INTERVAL;
    }

    async renewToken(force = false): Promise<void> {
        if (!force && (this.isUnifiOS ? this.csrfToken : this.bearerToken)) {
            return;
        }
        try {
            await this.determineEndpointStyle();
        } catch {
            this.adapter.log.error("Couldn't determine Endpoint Style.");
            return;
        }
        try {
            this.bearerToken = await this.login();
        } catch {
            this.bearerToken = undefined;
            this.adapter.log.error("Couldn't login.");
        }
        this.gotToken = true;
        this.tokenTime = Date.now();
    }

    /** UniFi OS delivers a page under "/", older controllers redirect to "/manage" */
    async determineEndpointStyle(): Promise<void> {
        let response: ControllerResponse;
        try {
            response = await this.send({});
        } catch (error) {
            this.adapter.log.error(`determineEndpointStyle ${describeRequestError(error)}`);
            throw error;
        }

        if (response.status === 302 && response.headers.location === '/manage') {
            this.isUnifiOS = false;
            this.csrfToken = null;
        } else if (response.status === 200) {
            this.isUnifiOS = true;
            // Current versions send no token here, it comes with the cookie of the login
            this.csrfToken = (response.headers['x-csrf-token'] as string | undefined) || null;
        } else {
            this.adapter.log.error(`failed to detect UniFiOS status: Status Code: ${response.status}`);
            throw new Error('Unknown controller');
        }
    }

    /** Log in and return the bearer token. UniFi OS uses a cookie instead. */
    async login(): Promise<string | undefined> {
        const body = JSON.stringify({
            username: this.adapter.config.username,
            password: this.adapter.config.password,
        });
        let response: ControllerResponse;
        try {
            response = await this.send({
                path: this.paths.login,
                method: 'POST',
                headers: this.isUnifiOS ? { 'X-CSRF-Token': String(this.csrfToken) } : {},
                body,
            });
        } catch (error) {
            this.handleConnectionError('login', error);
            throw error;
        }

        if (response.status !== 200) {
            this.adapter.log.error(
                isUnauthorized(response)
                    ? 'getApiAuthBearerToken: Unifi Protect reported authorization failure'
                    : `login: Status Code: ${response.status}`,
            );
            throw new Error('Login failed');
        }
        if (this.isUnifiOS && !this.updateCookie(response.headers)) {
            throw new Error('No cookie');
        }
        return response.headers.authorization;
    }

    /**
     * Send a request with the current session
     *
     * @returns the response with any status or null if the connection failed, which is already logged
     */
    async request(name: string, options: RequestOptions): Promise<ControllerResponse | null> {
        try {
            return await this.send({ ...options, headers: { ...this.sessionHeaders(), ...options.headers } });
        } catch (error) {
            this.handleConnectionError(name, error);
            return null;
        }
    }

    /** Request a list of the controller, log all errors and renew the session if needed */
    async requestList<T>(name: string, statusPrefix: string, options: RequestOptions): Promise<T[] | null> {
        const response = await this.request(name, options);
        if (!response) {
            return null;
        }
        if (isUnauthorized(response)) {
            this.adapter.log.error(`${name}: Unifi Protect reported authorization failure`);
            void this.renewToken(true);
            return null;
        }
        if (response.status !== 200) {
            this.adapter.log.error(`${statusPrefix}Status Code: ${response.status}`);
            return null;
        }
        if (this.isUnifiOS && !this.updateCookie(response.headers)) {
            this.adapter.log.silly('Couldnt update cookie');
        }
        return JSON.parse(response.body.toString()) as T[];
    }

    /** Controllers without UniFi OS need an additional key for images */
    async getApiAccessKey(): Promise<string | null> {
        let response: ControllerResponse;
        try {
            response = await this.send({
                path: '/api/auth/access-key',
                method: 'POST',
                headers: this.sessionHeaders(),
            });
        } catch (error) {
            this.adapter.log.error(String(error));
            return null;
        }
        if (isUnauthorized(response)) {
            this.adapter.log.error('getApiAccessKey: Unifi Protect reported authorization failure');
            void this.renewToken(true);
        }
        return response.status === 200
            ? (JSON.parse(response.body.toString()) as { accessKey: string }).accessKey
            : null;
    }

    private sessionHeaders(): OutgoingHttpHeaders {
        return this.isUnifiOS
            ? { 'X-CSRF-Token': String(this.csrfToken), Cookie: String(this.cookies) }
            : { Authorization: `Bearer ${this.bearerToken}` };
    }

    /** Take over the session of a response, returns false if it contains none */
    private updateCookie(headers: IncomingHttpHeaders): boolean {
        const cookie = headers['set-cookie']?.[0].replace(/;.*/, '');
        if (!cookie) {
            return false;
        }
        // The cookie is a JSON web token that contains the CSRF token
        const payload = Buffer.from(cookie.split('.')[1], 'base64').toString('ascii');
        this.cookies = cookie;
        this.csrfToken = (JSON.parse(payload) as { csrfToken: string }).csrfToken;
        return true;
    }

    private handleConnectionError(name: string, error: unknown): void {
        this.adapter.log.error(`${name} ${describeRequestError(error)}`);
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') {
            void this.renewToken(true);
        }
    }

    private send({ path, method = 'GET', headers, body, onResponse }: RequestOptions): Promise<ControllerResponse> {
        return new Promise((resolve, reject) => {
            const req = https.request(
                {
                    hostname: this.adapter.config.protectip,
                    port: this.adapter.config.protectport,
                    path,
                    method,
                    rejectUnauthorized: false,
                    headers:
                        body === undefined
                            ? headers
                            : {
                                  ...headers,
                                  'Content-Type': 'application/json; charset=utf-8',
                                  'Content-Length': Buffer.byteLength(body, 'utf8'),
                              },
                },
                res => {
                    onResponse?.();
                    const chunks: Buffer[] = [];
                    res.on('data', (chunk: Buffer) => chunks.push(chunk));
                    res.on('error', reject);
                    res.on('end', () =>
                        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
                    );
                },
            );
            req.setTimeout(REQUEST_TIMEOUT, () => req.destroy(new Error('Timeout')));
            req.on('error', reject);
            req.end(body);
        });
    }
}
