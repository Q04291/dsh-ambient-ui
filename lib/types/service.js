/**
 * dsh-ambient-ui Host service: the `ambient` RPC domain.
 *
 * Resolves the DeepSeek API key through the DSH credentials seam
 * (`ctx.credentials`, ref `DEEPSEEK_API_KEY`) and queries the official
 * Get User Balance endpoint, caching the result so the browser readout can
 * poll without spamming the provider. Session token pressure is read from
 * the token-meter service (`ctx.tokenMeter`) and degrades to zeros when the
 * service is absent from the profile.
 *
 * @module dsh-ambient-ui/service
 */
import { Service } from '@deepseek-ai/cordis';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
/** DeepSeek API base URL. */
export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
/** Default credential reference for the DeepSeek API key. */
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY';
/** Default provider query pacing. */
export const DEFAULT_REFRESH_INTERVAL_SECONDS = 30;
/** SSRF/length guard for the base URL override. */
const MAX_BASE_URL_LENGTH = 256;
/** Provider request timeout. */
const QUERY_TIMEOUT_MS = 10_000;
/** Parse a base URL into a safe `{ origin, pathPrefix }` pair. */
function parseBaseUrl(raw) {
    let url;
    try {
        url = new URL(raw);
    }
    catch {
        throw new Error(`invalid base URL "${raw}"`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`unsupported base URL protocol "${url.protocol}"`);
    }
    if (raw.length > MAX_BASE_URL_LENGTH)
        throw new Error('base URL too long');
    return { origin: url.origin, prefix: url.pathname.replace(/\/+$/, '') };
}
/** Narrow an unknown provider entry to a well-formed currency bucket. */
function isBalanceInfo(value) {
    if (typeof value !== 'object' || value === null)
        return false;
    const entry = value;
    return typeof entry.currency === 'string'
        && typeof entry.total_balance === 'string'
        && typeof entry.granted_balance === 'string'
        && typeof entry.topped_up_balance === 'string';
}
/** Sum one currency bucket into a number. */
function totalOf(balance) {
    const value = Number(balance.total_balance);
    return Number.isFinite(value) ? value : 0;
}
/** Format a provider error into a compact stable code. */
function errorCode(error) {
    if (error instanceof Error && error.message.length > 0)
        return error.message.slice(0, 120);
    return String(error).slice(0, 120);
}
/** The ambient service: balance probe + session token read. */
export class AmbientService extends Service {
    apiKeyEnv;
    baseUrl;
    refreshIntervalMs;
    cached;
    cachedAt = 0;
    inflight;
    constructor(ctx, config = {}) {
        super(ctx, 'ambient');
        this.apiKeyEnv = credentialRef(config.apiKeyEnv ?? DEFAULT_API_KEY_ENV);
        this.baseUrl = parseBaseUrl(config.baseUrl ?? DEFAULT_BASE_URL);
        this.refreshIntervalMs = Math.max(0, (config.refreshIntervalSeconds ?? DEFAULT_REFRESH_INTERVAL_SECONDS) * 1_000);
    }
    /**
     * RPC: most recent balance view. The cached view — including an error
     * view — is reused for the whole refresh window, so a missing credential
     * or a failing provider is not re-queried on every browser poll.
     */
    async view() {
        const cached = this.cached;
        if (cached !== undefined && this.refreshIntervalMs > 0 && Date.now() - this.cachedAt < this.refreshIntervalMs) {
            return cached;
        }
        return this.queryOnce();
    }
    /**
     * RPC: force a fresh provider query (bypasses the cache window). A query
     * already in flight is joined instead of duplicated: its result is by
     * definition fresher than the cache, and joining also stops a slow older
     * response from overwriting a newer cached view.
     */
    async refresh() {
        return this.queryOnce();
    }
    /** Single-flight provider query; the result becomes the cached view. */
    queryOnce() {
        if (this.inflight !== undefined)
            return this.inflight;
        this.inflight = this.query().then((view) => {
            this.cached = view;
            this.cachedAt = Date.now();
            return view;
        }).finally(() => {
            this.inflight = undefined;
        });
        return this.inflight;
    }
    /** RPC: current session token pressure via the token-meter service. */
    tokens(session) {
        const meter = this.ctx.get('tokenMeter');
        if (meter === undefined)
            return { ok: false, error: 'token-meter-unavailable' };
        try {
            const measurement = meter.measure(session);
            return {
                ok: true,
                totalTokens: measurement.totalTokens,
                surfaceTokens: measurement.surfaceTokens,
            };
        }
        catch (error) {
            return { ok: false, error: errorCode(error) };
        }
    }
    /** Query the provider, tolerating every failure into a view with an error field. */
    async query() {
        const now = Date.now();
        const credentials = this.ctx.get('credentials');
        try {
            const resolved = credentials === undefined ? undefined : await credentials.resolve(this.apiKeyEnv);
            if (resolved?.value === undefined || resolved.value.length === 0) {
                return { fetchedAt: now, available: false, balances: [], error: 'missing-credential' };
            }
            const response = await fetch(`${this.baseUrl.origin}${this.baseUrl.prefix}/user/balance`, {
                headers: { authorization: `Bearer ${resolved.value}` },
                signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
            });
            if (!response.ok) {
                return { fetchedAt: now, available: false, balances: [], error: `http-${response.status}` };
            }
            const body = (await response.json());
            const balances = Array.isArray(body.balance_infos) ? body.balance_infos.filter(isBalanceInfo) : [];
            let total;
            let currency;
            if (balances.length === 1) {
                total = totalOf(balances[0]);
                currency = balances[0].currency;
            }
            else if (balances.length > 1) {
                const distinct = new Set(balances.map((b) => b.currency));
                if (distinct.size === 1) {
                    currency = balances[0].currency;
                    total = balances.reduce((sum, b) => sum + totalOf(b), 0);
                }
            }
            return {
                fetchedAt: now,
                available: body.is_available !== false,
                balances,
                ...(total === undefined ? {} : { total }),
                ...(currency === undefined ? {} : { currency }),
            };
        }
        catch (error) {
            return { fetchedAt: now, available: false, balances: [], error: errorCode(error) };
        }
    }
}
