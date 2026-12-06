import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GWeather from 'gi://GWeather?version=4.0';
import Soup from 'gi://Soup?version=3.0';

enum OnlinePlaceType {
    UNKNOWN,
    TOWN,
    SUBURB,
    STATE,
    COUNTRY,
    BUILDING,
    STREET,
    POSTAL_CODE,
    AIRPORT,
    RAILWAY_STATION,
    BUS_STOP,
    MOTORWAY,
    DRAINAGE,
    LAND_FEATURE,
    POINT_OF_INTEREST,
    CONTINENT,
    TIME_ZONE,
    OCEAN,
    SEA,
    SCHOOL,
    PLACE_OF_WORSHIP,
    RESTAURANT,
    BAR,
    LIGHT_RAIL_STATION,
}

const EXCLUDED_PLACE_TYPES = new Set<OnlinePlaceType>([
    OnlinePlaceType.BUILDING,
    OnlinePlaceType.STREET,
    OnlinePlaceType.POSTAL_CODE,
    OnlinePlaceType.COUNTRY,
    OnlinePlaceType.AIRPORT,
    OnlinePlaceType.RAILWAY_STATION,
    OnlinePlaceType.BUS_STOP,
    OnlinePlaceType.MOTORWAY,
    OnlinePlaceType.DRAINAGE,
    OnlinePlaceType.LAND_FEATURE,
    OnlinePlaceType.POINT_OF_INTEREST,
    OnlinePlaceType.CONTINENT,
    OnlinePlaceType.TIME_ZONE,
    OnlinePlaceType.OCEAN,
    OnlinePlaceType.SEA,
    OnlinePlaceType.SCHOOL,
    OnlinePlaceType.PLACE_OF_WORSHIP,
    OnlinePlaceType.RESTAURANT,
    OnlinePlaceType.BAR,
    OnlinePlaceType.LIGHT_RAIL_STATION,
]);

const MAX_ONLINE_RESULTS = 5;
const REQUEST_ANSWER_COUNT = 8;
const SOUP_TIMEOUT_SECONDS = 4;
const SOUP_GUARD_TIMEOUT_MS = 4500;
const NOMINATIM_SEARCH_URL = 'https://nominatim.gnome.org/search';
const EARTH_RADIUS_KM = 6371;
const DUPLICATE_DISTANCE_KM = 5;

export class TimeoutSearchError extends Error {
    public constructor() {
        super('Online location search timed out');
        this.name = 'TimeoutSearchError';
    }
}

export function normalizeSearchText(text: string | null | undefined): string {
    if (!text) return '';

    const normalized =
        GLib.utf8_normalize(text, -1, GLib.NormalizeMode.NFKD) ?? '';
    const folded = GLib.utf8_casefold(normalized, -1);

    return folded
        .replace(
            /[\u0300-\u036f]|[\u1dc0-\u1dff]|[\u20d0-\u20ff]|[\ufe20-\ufe2f]/g,
            ''
        )
        .trim();
}

export function distanceKm(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
): number {
    const toRad = (deg: number): number => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) *
            Math.cos(toRad(lat2)) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return EARTH_RADIUS_KM * c;
}

export class SearchResult extends GObject.Object {
    public readonly name: string;
    public readonly countryName: string;
    public readonly latitude: number;
    public readonly longitude: number;
    public readonly isOnline: boolean;
    private readonly gweatherLocation?: GWeather.Location;

    static {
        GObject.registerClass(this);
    }

    public constructor(params: {
        name: string;
        countryName: string;
        latitude: number;
        longitude: number;
        isOnline: boolean;
        gweatherLocation?: GWeather.Location;
    }) {
        super();

        this.name = params.name;
        this.countryName = params.countryName;
        this.latitude = params.latitude;
        this.longitude = params.longitude;
        this.isOnline = params.isOnline;
        this.gweatherLocation = params.gweatherLocation;
    }

    public toGWeatherLocation(): GWeather.Location {
        if (this.gweatherLocation) return this.gweatherLocation;

        return GWeather.Location.new_detached(
            this.name,
            null,
            this.latitude,
            this.longitude
        );
    }
}

export interface OnlineSearchCallbacks {
    onSuccess(results: SearchResult[]): void;
    onError(error: Error): void;
}

export interface OnlineSearchHandle {
    cancel(): void;
}

export interface OnlineLocationProvider {
    search(query: string, callbacks: OnlineSearchCallbacks): OnlineSearchHandle;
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

function resolveNominatimPlaceType(
    category: string,
    type: string,
    addressType: string,
    placeRank: number
): OnlinePlaceType {
    if (addressType === 'country') return OnlinePlaceType.COUNTRY;
    if (addressType === 'state' || addressType === 'region')
        return OnlinePlaceType.STATE;
    if (
        addressType === 'city' ||
        addressType === 'town' ||
        addressType === 'village' ||
        addressType === 'hamlet' ||
        addressType === 'municipality'
    ) {
        return OnlinePlaceType.TOWN;
    }
    if (
        addressType === 'suburb' ||
        addressType === 'neighbourhood' ||
        addressType === 'quarter'
    ) {
        return OnlinePlaceType.SUBURB;
    }
    if (addressType === 'road' || addressType === 'street')
        return OnlinePlaceType.STREET;
    if (addressType === 'building' || addressType === 'house')
        return OnlinePlaceType.BUILDING;
    if (addressType === 'postcode') return OnlinePlaceType.POSTAL_CODE;

    if (category === 'place') {
        if (
            type === 'house' ||
            type === 'building' ||
            type === 'residential' ||
            type === 'plaza' ||
            type === 'office'
        ) {
            return OnlinePlaceType.BUILDING;
        }
        if (
            type === 'town' ||
            type === 'city' ||
            type === 'hamlet' ||
            type === 'isolated_dwelling' ||
            type === 'village'
        ) {
            return OnlinePlaceType.TOWN;
        }
        if (type === 'suburb' || type === 'neighbourhood') {
            return OnlinePlaceType.SUBURB;
        }
        if (type === 'state' || type === 'region') {
            return OnlinePlaceType.STATE;
        }
        if (type === 'country') return OnlinePlaceType.COUNTRY;
        if (type === 'continent') return OnlinePlaceType.CONTINENT;
        if (type === 'sea') return OnlinePlaceType.SEA;
        if (type === 'ocean') return OnlinePlaceType.OCEAN;
        if (type === 'lake' || type === 'bay' || type === 'river') {
            return OnlinePlaceType.DRAINAGE;
        }
        if (
            type === 'farm' ||
            type === 'forest' ||
            type === 'valey' ||
            type === 'park' ||
            type === 'hill'
        ) {
            return OnlinePlaceType.LAND_FEATURE;
        }
    } else if (category === 'highway') {
        if (type === 'motorway') return OnlinePlaceType.MOTORWAY;
        if (type === 'bus_stop') return OnlinePlaceType.BUS_STOP;
        return OnlinePlaceType.STREET;
    } else if (category === 'railway') {
        if (type === 'station' || type === 'halt') {
            return OnlinePlaceType.RAILWAY_STATION;
        }
        if (type === 'tram_stop') {
            return OnlinePlaceType.LIGHT_RAIL_STATION;
        }
    } else if (category === 'waterway') {
        return OnlinePlaceType.DRAINAGE;
    } else if (category === 'boundary' && type === 'administrative') {
        if (placeRank === 28) return OnlinePlaceType.BUILDING;
        if (placeRank === 16) return OnlinePlaceType.TOWN;
        if (placeRank === 10 || placeRank === 8) {
            return OnlinePlaceType.STATE;
        }
        if (placeRank === 4) return OnlinePlaceType.COUNTRY;
    } else if (category === 'amenity') {
        if (type === 'school') return OnlinePlaceType.SCHOOL;
        if (type === 'place_of_worship') {
            return OnlinePlaceType.PLACE_OF_WORSHIP;
        }
        if (type === 'restaurant') return OnlinePlaceType.RESTAURANT;
        if (type === 'bar' || type === 'pub') {
            return OnlinePlaceType.BAR;
        }
    } else if (category === 'aeroway' && type === 'aerodrome') {
        return OnlinePlaceType.AIRPORT;
    }

    return OnlinePlaceType.UNKNOWN;
}

function buildSearchResult(params: {
    placeType: OnlinePlaceType;
    explicitName: string;
    displayName: string;
    town: string;
    state: string;
    country: string;
    latitude: number;
    longitude: number;
}): SearchResult | null {
    if (EXCLUDED_PLACE_TYPES.has(params.placeType)) return null;
    if (
        !Number.isFinite(params.latitude) ||
        !Number.isFinite(params.longitude)
    ) {
        return null;
    }

    const displayParts = params.displayName
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    const firstDisplayPart = displayParts[0] ?? '';

    const name =
        params.explicitName ||
        (params.placeType === OnlinePlaceType.TOWN
            ? params.town || firstDisplayPart
            : firstDisplayPart || params.town);
    if (!name) return null;

    const subtitleParts: string[] = [];
    const pushUniquePart = (part: string): void => {
        if (
            part &&
            normalizeSearchText(part) !== normalizeSearchText(name) &&
            !subtitleParts.some(
                existing =>
                    normalizeSearchText(existing) === normalizeSearchText(part)
            )
        ) {
            subtitleParts.push(part);
        }
    };

    if (params.placeType === OnlinePlaceType.SUBURB) {
        pushUniquePart(params.town);
    }

    if (params.state) {
        pushUniquePart(params.state);
        pushUniquePart(params.country);
    } else if (displayParts.length > 1) {
        for (const part of displayParts.slice(1)) {
            pushUniquePart(part);
        }
        pushUniquePart(params.country);
    } else {
        pushUniquePart(params.country);
    }

    return new SearchResult({
        name,
        countryName: subtitleParts.join(', '),
        latitude: params.latitude,
        longitude: params.longitude,
        isOnline: true,
    });
}

function nominatimItemToSearchResult(item: unknown): SearchResult | null {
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
    const placeType = resolveNominatimPlaceType(
        category,
        type,
        addressType,
        placeRank
    );

    const address = isRecord(item['address']) ? item['address'] : undefined;
    const town = address
        ? readString(address, 'city') ||
          readString(address, 'town') ||
          readString(address, 'village')
        : '';
    const state = address ? readString(address, 'state') : '';
    const country = address ? readString(address, 'country') : '';
    const explicitName = readString(item, 'name');
    const displayName = readString(item, 'display_name');

    return buildSearchResult({
        placeType,
        explicitName,
        displayName,
        town,
        state,
        country,
        latitude,
        longitude,
    });
}

function deduplicateOnlineResults(results: SearchResult[]): SearchResult[] {
    const unique: SearchResult[] = [];

    for (const candidate of results) {
        const candidateNorm = normalizeSearchText(candidate.name);
        const candidateCountryNorm = normalizeSearchText(candidate.countryName);

        const isDuplicate = unique.some(existing => {
            const sameLabel =
                normalizeSearchText(existing.name) === candidateNorm &&
                normalizeSearchText(existing.countryName) ===
                    candidateCountryNorm;
            if (sameLabel) return true;

            return (
                distanceKm(
                    existing.latitude,
                    existing.longitude,
                    candidate.latitude,
                    candidate.longitude
                ) < DUPLICATE_DISTANCE_KM &&
                normalizeSearchText(existing.name) === candidateNorm
            );
        });

        if (!isDuplicate) unique.push(candidate);
        if (unique.length >= MAX_ONLINE_RESULTS) break;
    }

    return unique;
}

export class NominatimSearchBackend implements OnlineLocationProvider {
    private soupSession?: Soup.Session;

    public search(
        query: string,
        callbacks: OnlineSearchCallbacks
    ): OnlineSearchHandle {
        const trimmed = query.trim();
        if (!trimmed) {
            callbacks.onSuccess([]);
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
            callbacks.onSuccess(results);
        };

        const completeError = (error: Error): void => {
            if (cancelled || settled) return;
            settled = true;
            clearTimer();
            callbacks.onError(error);
        };

        const session = this.getSoupSession();
        const acceptLanguage = getAcceptLanguageParam();
        const url =
            `${NOMINATIM_SEARCH_URL}?q=${encodeURIComponent(trimmed)}` +
            `&format=jsonv2&limit=${REQUEST_ANSWER_COUNT}&addressdetails=1` +
            (acceptLanguage
                ? `&accept-language=${encodeURIComponent(acceptLanguage)}`
                : '');
        const message = Soup.Message.new('GET', url);

        timeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            SOUP_GUARD_TIMEOUT_MS,
            () => {
                timeoutId = undefined;
                if (cancelled || settled) return GLib.SOURCE_REMOVE;
                cancellable.cancel();
                completeError(new TimeoutSearchError());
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
                    const text = new TextDecoder().decode(
                        rawData ?? new Uint8Array()
                    );
                    const parsed = JSON.parse(text) as unknown;
                    if (!Array.isArray(parsed)) {
                        completeSuccess([]);
                        return;
                    }

                    const items: unknown[] = parsed;
                    const mapped: SearchResult[] = [];
                    for (const item of items) {
                        const result = nominatimItemToSearchResult(item);
                        if (result) mapped.push(result);
                    }

                    completeSuccess(deduplicateOnlineResults(mapped));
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

    private getSoupSession(): Soup.Session {
        if (!this.soupSession) {
            this.soupSession = new Soup.Session({
                timeout: SOUP_TIMEOUT_SECONDS,
                user_agent: 'org.gnome.Weather',
            });
        }
        return this.soupSession;
    }
}
