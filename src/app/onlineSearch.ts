import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GWeather from 'gi://GWeather?version=4.0';
import Soup from 'gi://Soup?version=3.0';

import * as Util from '../misc/util.js';

const EXCLUDED_ADDRESS_TYPES = new Set([
    'country',
    'road',
    'street',
    'building',
    'house',
    'postcode',
]);

const EXCLUDED_PLACE_SUBTYPES = new Set([
    'house',
    'building',
    'residential',
    'plaza',
    'office',
    'country',
    'continent',
    'sea',
    'ocean',
    'lake',
    'bay',
    'river',
    'farm',
    'forest',
    'valey',
    'park',
    'hill',
]);

const EXCLUDED_RAILWAY_TYPES = new Set(['station', 'halt', 'tram_stop']);

const EXCLUDED_AMENITY_TYPES = new Set([
    'school',
    'place_of_worship',
    'restaurant',
    'bar',
    'pub',
]);

const TOWN_TYPES = new Set([
    'city',
    'town',
    'village',
    'hamlet',
    'municipality',
    'isolated_dwelling',
]);

const SUBURB_TYPES = new Set(['suburb', 'neighbourhood', 'quarter']);

const MAX_ONLINE_RESULTS = 8;
const REQUEST_ANSWER_COUNT = 10;
const MAX_CACHE_ENTRIES = 30;
const SOUP_TIMEOUT_SECONDS = 4;
const SOUP_GUARD_TIMEOUT_MS = 4500;
const NOMINATIM_SEARCH_URL = 'https://nominatim.gnome.org/search';
const DUPLICATE_DISTANCE_KM = 5;
const MIN_NEAR_CITY_DISTANCE_KM = 2;

const textDecoder = new TextDecoder();

export class SearchResult extends GObject.Object {
    public readonly name: string;
    public readonly countryName: string;
    public readonly regionSubtitleNorm: string;
    public readonly nearestCity?: string;
    public readonly detailsTooltip: string;
    public readonly latitude: number;
    public readonly longitude: number;

    static {
        GObject.registerClass(this);
    }

    public constructor(params: {
        name: string;
        countryName: string;
        regionSubtitleNorm?: string;
        nearestCity?: string;
        detailsTooltip?: string;
        latitude: number;
        longitude: number;
    }) {
        super();

        this.name = params.name;
        this.countryName = params.countryName;
        this.regionSubtitleNorm =
            params.regionSubtitleNorm ??
            Util.normalizeCasefoldAndUnaccent(params.countryName);
        this.nearestCity = params.nearestCity;
        this.detailsTooltip = params.detailsTooltip ?? '';
        this.latitude = params.latitude;
        this.longitude = params.longitude;
    }

    public toGWeatherLocation(): GWeather.Location {
        return GWeather.Location.new_detached(
            this.name,
            null,
            this.latitude,
            this.longitude
        );
    }
}

// Direct GIO/GLib callbacks avoid Promise microtask stalls under GJS's mainloop setup in main.ts.
export interface OnlineSearchCallbacks {
    onSuccess(results: SearchResult[]): void;
    onError(error: Error): void;
}

export interface OnlineSearchHandle {
    cancel(): void;
}

interface ParsedOnlineCandidate {
    name: string;
    nameNorm: string;
    baseSubtitle: string;
    baseSubtitleNorm: string;
    nearestCity?: string;
    detailsTooltip: string;
    latitude: number;
    longitude: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string {
    const val = record[key];
    return typeof val === 'string' ? val.trim() : '';
}

function readCoordinate(
    record: Record<string, unknown>,
    key: string
): number | null {
    const val = record[key];
    const parsed =
        typeof val === 'number'
            ? val
            : typeof val === 'string'
              ? Number.parseFloat(val)
              : Number.NaN;
    return Number.isFinite(parsed) ? parsed : null;
}

function getAcceptLanguageParam(): string {
    for (const lang of GLib.get_language_names()) {
        if (!lang || lang === 'C' || lang.startsWith('C.') || lang === 'POSIX')
            continue;
        const cleaned = lang.split('.')[0]?.split('@')[0]?.replace(/_/g, '-');
        if (cleaned) return cleaned;
    }
    return '';
}

function isExcludedNominatimPlace(
    category: string,
    type: string,
    addressType: string,
    placeRank: number
): boolean {
    if (EXCLUDED_ADDRESS_TYPES.has(addressType)) return true;
    if (category === 'place') return EXCLUDED_PLACE_SUBTYPES.has(type);
    if (category === 'highway' || category === 'waterway') return true;
    if (category === 'railway') return EXCLUDED_RAILWAY_TYPES.has(type);
    if (category === 'boundary' && type === 'administrative') {
        return placeRank === 28 || placeRank === 4;
    }
    if (category === 'amenity') return EXCLUDED_AMENITY_TYPES.has(type);
    return category === 'aeroway' && type === 'aerodrome';
}

function nominatimItemToCandidate(item: unknown): ParsedOnlineCandidate | null {
    if (!isRecord(item)) return null;

    const latitude = readCoordinate(item, 'lat');
    const longitude = readCoordinate(item, 'lon');
    if (latitude === null || longitude === null) return null;

    const category = readString(item, 'category');
    const type = readString(item, 'type');
    const addressType = readString(item, 'addresstype');
    const rawRank = item['place_rank'];
    const placeRank =
        typeof rawRank === 'number'
            ? rawRank
            : typeof rawRank === 'string'
              ? Number.parseInt(rawRank, 10) || 0
              : 0;

    if (isExcludedNominatimPlace(category, type, addressType, placeRank)) {
        return null;
    }

    const address = isRecord(item['address']) ? item['address'] : undefined;
    const town = address
        ? readString(address, 'city') ||
          readString(address, 'town') ||
          readString(address, 'village')
        : '';
    const state = address ? readString(address, 'state') : '';
    const country = address ? readString(address, 'country') : '';
    const countryCode = address ? readString(address, 'country_code') : '';
    const explicitName = readString(item, 'name');
    const displayParts = readString(item, 'display_name')
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    const firstDisplayPart = displayParts[0] ?? '';

    const isTown =
        TOWN_TYPES.has(addressType) ||
        (category === 'place' && TOWN_TYPES.has(type)) ||
        (category === 'boundary' &&
            type === 'administrative' &&
            placeRank === 16);
    const isSuburb =
        SUBURB_TYPES.has(addressType) ||
        (category === 'place' && SUBURB_TYPES.has(type));

    const name =
        explicitName ||
        (isTown ? town || firstDisplayPart : firstDisplayPart || town);
    if (!name) return null;

    const normalizedName = Util.normalizeCasefoldAndUnaccent(name);
    const context = Util.getLocationContext(
        latitude,
        longitude,
        countryCode,
        country
    );
    const effectiveState = state || context.adm1 || '';
    const effectiveCountry = country || context.country || '';
    const nearestCity =
        context.nearestCity &&
        Util.normalizeCasefoldAndUnaccent(context.nearestCity) !==
            normalizedName &&
        (context.nearestDistanceKm === undefined ||
            context.nearestDistanceKm >= MIN_NEAR_CITY_DISTANCE_KM)
            ? context.nearestCity
            : undefined;

    const subtitleParts: string[] = [];
    const subtitleNorms: string[] = [];
    const pushUniquePart = (part: string): void => {
        const partNorm = Util.normalizeCasefoldAndUnaccent(part);
        if (
            part &&
            partNorm !== normalizedName &&
            !subtitleNorms.includes(partNorm)
        ) {
            subtitleParts.push(part);
            subtitleNorms.push(partNorm);
        }
    };

    if (isSuburb) pushUniquePart(town);

    if (effectiveState) {
        pushUniquePart(effectiveState);
        pushUniquePart(effectiveCountry);
    } else if (displayParts.length > 1) {
        // Simplified GeoNames entries from nominatim.gnome.org omit address.state
        // (e.g. "Berlin, NH, United States"), so preserve trailing display_name parts.
        for (const part of displayParts.slice(1)) pushUniquePart(part);
        pushUniquePart(effectiveCountry);
    } else {
        pushUniquePart(effectiveCountry);
    }

    const baseSubtitle = subtitleParts.join(', ');
    const detailsTooltip = Util.formatLocationDetails({
        name,
        region: effectiveState || undefined,
        country: effectiveCountry || undefined,
        nearestCity,
        nearestDistanceKm: context.nearestDistanceKm,
        latitude,
        longitude,
    });

    return {
        name,
        nameNorm: normalizedName,
        baseSubtitle,
        baseSubtitleNorm: Util.normalizeCasefoldAndUnaccent(baseSubtitle),
        nearestCity,
        detailsTooltip,
        latitude,
        longitude,
    };
}

function deduplicateAndDisambiguateResults(
    candidates: ParsedOnlineCandidate[]
): SearchResult[] {
    const unique: ParsedOnlineCandidate[] = [];

    for (const candidate of candidates) {
        // Only treat entries as duplicates when they have the same name and are physically close;
        // distinct same-name cities in the same country must all be preserved.
        const isDuplicate = unique.some(
            existing =>
                existing.nameNorm === candidate.nameNorm &&
                Util.distanceKm(
                    existing.latitude,
                    existing.longitude,
                    candidate.latitude,
                    candidate.longitude
                ) < DUPLICATE_DISTANCE_KM
        );

        if (!isDuplicate) unique.push(candidate);
        if (unique.length >= MAX_ONLINE_RESULTS) break;
    }

    const groups = new Map<string, ParsedOnlineCandidate[]>();
    for (const item of unique) {
        const key = `${item.nameNorm}\0${item.baseSubtitleNorm}`;
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
    }

    return unique.map(item => {
        const key = `${item.nameNorm}\0${item.baseSubtitleNorm}`;
        const group = groups.get(key);
        let countryName = item.baseSubtitle;

        if (group && group.length > 1) {
            const ownNearNorm = Util.normalizeCasefoldAndUnaccent(
                item.nearestCity
            );
            const nearCollides =
                !item.nearestCity ||
                group.some(
                    other =>
                        other !== item &&
                        Util.normalizeCasefoldAndUnaccent(other.nearestCity) ===
                            ownNearNorm
                );
            const hint =
                item.nearestCity && !nearCollides
                    ? Util.formatNearCity(item.nearestCity)
                    : Util.formatShortCoordinates(
                          item.latitude,
                          item.longitude
                      );
            countryName = countryName ? `${hint}, ${countryName}` : hint;
        }

        return new SearchResult({
            name: item.name,
            countryName,
            regionSubtitleNorm: item.baseSubtitleNorm,
            nearestCity: item.nearestCity,
            detailsTooltip: item.detailsTooltip,
            latitude: item.latitude,
            longitude: item.longitude,
        });
    });
}

// Query nominatim.gnome.org directly via Soup.Session: GeocodeGlib overwrites `name`
// with the first `address` component (`country`) and drops `display_name` when
// GeoNames responses omit `city`/`town`.
export class NominatimSearchBackend {
    private soupSession?: Soup.Session;
    private cache = new Map<string, SearchResult[]>();

    public search(
        query: string,
        callbacks: OnlineSearchCallbacks
    ): OnlineSearchHandle {
        const trimmed = query.trim();
        if (!trimmed) {
            callbacks.onSuccess([]);
            return {cancel: (): void => undefined};
        }

        const acceptLanguage = getAcceptLanguageParam();
        const cacheKey = `${acceptLanguage}:${Util.normalizeCasefoldAndUnaccent(trimmed)}`;
        const cached = this.cache.get(cacheKey);
        if (cached) {
            this.cache.delete(cacheKey);
            this.cache.set(cacheKey, cached);
            callbacks.onSuccess(cached);
            return {cancel: (): void => undefined};
        }

        let cancelled = false;
        let settled = false;
        let timeoutId: number | undefined;
        const cancellable = new Gio.Cancellable();

        const clearTimer = (): void => {
            if (timeoutId !== undefined) {
                GLib.source_remove(timeoutId);
                timeoutId = undefined;
            }
        };

        const completeSuccess = (results: SearchResult[]): void => {
            if (cancelled || settled) return;
            settled = true;
            clearTimer();
            this.storeInCache(cacheKey, results);
            callbacks.onSuccess(results);
        };

        const completeError = (error: Error): void => {
            if (cancelled || settled) return;
            settled = true;
            clearTimer();
            callbacks.onError(error);
        };

        const session = this.getSoupSession();
        const url =
            `${NOMINATIM_SEARCH_URL}?q=${encodeURIComponent(trimmed)}` +
            `&format=jsonv2&limit=${REQUEST_ANSWER_COUNT}&addressdetails=1` +
            (acceptLanguage
                ? `&accept-language=${encodeURIComponent(acceptLanguage)}`
                : '');
        const message = Soup.Message.new('GET', url);

        // Guard against stalled DNS/TLS phases that libsoup's socket timeout may not bound.
        timeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            SOUP_GUARD_TIMEOUT_MS,
            () => {
                timeoutId = undefined;
                if (cancelled || settled) return GLib.SOURCE_REMOVE;
                cancellable.cancel();
                completeError(new Error('Online location search timed out'));
                return GLib.SOURCE_REMOVE;
            }
        );

        session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (_source: Soup.Session | null, res: Gio.AsyncResult): void => {
                clearTimer();
                if (cancelled || settled) return;

                try {
                    const bytes = session.send_and_read_finish(res);

                    if (message.get_status() !== Soup.Status.OK) {
                        const reasonPhrase =
                            message.get_reason_phrase() ??
                            `HTTP ${Number(message.get_status())}`;
                        completeError(
                            new Error(`Nominatim error: ${reasonPhrase}`)
                        );
                        return;
                    }

                    const rawData = bytes?.get_data();
                    const text = textDecoder.decode(
                        rawData ?? new Uint8Array()
                    );
                    const parsed = JSON.parse(text) as unknown;
                    if (!Array.isArray(parsed)) {
                        completeSuccess([]);
                        return;
                    }

                    const items: unknown[] = parsed;
                    const mapped: ParsedOnlineCandidate[] = [];
                    for (const item of items) {
                        const result = nominatimItemToCandidate(item);
                        if (result) mapped.push(result);
                    }

                    completeSuccess(deduplicateAndDisambiguateResults(mapped));
                } catch (error: unknown) {
                    if (cancelled || settled) return;
                    completeError(
                        error instanceof Error
                            ? error
                            : new Error(String(error))
                    );
                }
            }
        );

        return {
            cancel: (): void => {
                cancelled = true;
                clearTimer();
                cancellable.cancel();
            },
        };
    }

    private storeInCache(key: string, results: SearchResult[]): void {
        if (this.cache.has(key)) this.cache.delete(key);
        else if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) this.cache.delete(oldestKey);
        }
        this.cache.set(key, results);
    }

    private getSoupSession(): Soup.Session {
        if (!this.soupSession) {
            const appId = pkg.name ?? 'org.gnome.Weather';
            this.soupSession = new Soup.Session({
                timeout: SOUP_TIMEOUT_SECONDS,
                user_agent:
                    `${appId} ` +
                    '(https://gitlab.gnome.org/GNOME/gnome-weather/-/raw/master/gnome-weather.doap)',
            });
        }
        return this.soupSession;
    }
}
