import GeocodeGlib from 'gi://GeocodeGlib?version=2.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GWeather from 'gi://GWeather?version=4.0';
import Soup from 'gi://Soup?version=3.0';

const EXCLUDED_PLACE_TYPES = new Set<GeocodeGlib.PlaceType>([
    GeocodeGlib.PlaceType.BUILDING,
    GeocodeGlib.PlaceType.STREET,
    GeocodeGlib.PlaceType.POSTAL_CODE,
    GeocodeGlib.PlaceType.COUNTRY,
    GeocodeGlib.PlaceType.AIRPORT,
    GeocodeGlib.PlaceType.RAILWAY_STATION,
    GeocodeGlib.PlaceType.BUS_STOP,
    GeocodeGlib.PlaceType.MOTORWAY,
    GeocodeGlib.PlaceType.DRAINAGE,
    GeocodeGlib.PlaceType.LAND_FEATURE,
    GeocodeGlib.PlaceType.POINT_OF_INTEREST,
    GeocodeGlib.PlaceType.CONTINENT,
    GeocodeGlib.PlaceType.TIME_ZONE,
    GeocodeGlib.PlaceType.OCEAN,
    GeocodeGlib.PlaceType.SEA,
    GeocodeGlib.PlaceType.SCHOOL,
    GeocodeGlib.PlaceType.PLACE_OF_WORSHIP,
    GeocodeGlib.PlaceType.RESTAURANT,
    GeocodeGlib.PlaceType.BAR,
    GeocodeGlib.PlaceType.LIGHT_RAIL_STATION,
]);

const MAX_ONLINE_RESULTS = 5;
const REQUEST_ANSWER_COUNT = 8;
const GEOCODE_TIMEOUT_MS = 2000;
const SOUP_TIMEOUT_SECONDS = 3;
const SOUP_GUARD_TIMEOUT_MS = 3500;
const NOMINATIM_SEARCH_URL = 'https://nominatim.gnome.org/search';
const EARTH_RADIUS_KM = 6371;
const DUPLICATE_DISTANCE_KM = 5;

export class CancelledSearchError extends Error {
    public constructor() {
        super('Online location search cancelled');
        this.name = 'CancelledSearchError';
    }
}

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

export interface OnlineLocationProvider {
    search(
        query: string,
        cancellable: Gio.Cancellable
    ): Promise<SearchResult[]>;
}

function isCancelledGError(error: unknown): boolean {
    return (
        error instanceof GLib.Error &&
        error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED)
    );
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

function resolveNominatimPlaceType(
    category: string,
    type: string,
    placeRank: number
): GeocodeGlib.PlaceType {
    if (category === 'place') {
        if (
            type === 'house' ||
            type === 'building' ||
            type === 'residential' ||
            type === 'plaza' ||
            type === 'office'
        ) {
            return GeocodeGlib.PlaceType.BUILDING;
        }
        if (
            type === 'town' ||
            type === 'city' ||
            type === 'hamlet' ||
            type === 'isolated_dwelling' ||
            type === 'village'
        ) {
            return GeocodeGlib.PlaceType.TOWN;
        }
        if (type === 'suburb' || type === 'neighbourhood') {
            return GeocodeGlib.PlaceType.SUBURB;
        }
        if (type === 'state' || type === 'region') {
            return GeocodeGlib.PlaceType.STATE;
        }
        if (type === 'country') return GeocodeGlib.PlaceType.COUNTRY;
        if (type === 'continent') return GeocodeGlib.PlaceType.CONTINENT;
        if (type === 'sea') return GeocodeGlib.PlaceType.SEA;
        if (type === 'ocean') return GeocodeGlib.PlaceType.OCEAN;
        if (type === 'lake' || type === 'bay' || type === 'river') {
            return GeocodeGlib.PlaceType.DRAINAGE;
        }
        if (
            type === 'farm' ||
            type === 'forest' ||
            type === 'valey' ||
            type === 'park' ||
            type === 'hill'
        ) {
            return GeocodeGlib.PlaceType.LAND_FEATURE;
        }
    } else if (category === 'highway') {
        if (type === 'motorway') return GeocodeGlib.PlaceType.MOTORWAY;
        if (type === 'bus_stop') return GeocodeGlib.PlaceType.BUS_STOP;
        return GeocodeGlib.PlaceType.STREET;
    } else if (category === 'railway') {
        if (type === 'station' || type === 'halt') {
            return GeocodeGlib.PlaceType.RAILWAY_STATION;
        }
        if (type === 'tram_stop') {
            return GeocodeGlib.PlaceType.LIGHT_RAIL_STATION;
        }
    } else if (category === 'waterway') {
        return GeocodeGlib.PlaceType.DRAINAGE;
    } else if (category === 'boundary' && type === 'administrative') {
        if (placeRank === 28) return GeocodeGlib.PlaceType.BUILDING;
        if (placeRank === 16) return GeocodeGlib.PlaceType.TOWN;
        if (placeRank === 10 || placeRank === 8) {
            return GeocodeGlib.PlaceType.STATE;
        }
        if (placeRank === 4) return GeocodeGlib.PlaceType.COUNTRY;
    } else if (category === 'amenity') {
        if (type === 'school') return GeocodeGlib.PlaceType.SCHOOL;
        if (type === 'place_of_worship') {
            return GeocodeGlib.PlaceType.PLACE_OF_WORSHIP;
        }
        if (type === 'restaurant') return GeocodeGlib.PlaceType.RESTAURANT;
        if (type === 'bar' || type === 'pub') {
            return GeocodeGlib.PlaceType.BAR;
        }
    } else if (category === 'aeroway' && type === 'aerodrome') {
        return GeocodeGlib.PlaceType.AIRPORT;
    }

    return GeocodeGlib.PlaceType.UNKNOWN;
}

function buildSearchResult(params: {
    placeType: GeocodeGlib.PlaceType;
    fullName: string;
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

    const nameParts = params.fullName
        .split(',')
        .map(part => part.trim())
        .filter(Boolean);
    const rawPlaceName = nameParts[0] ?? '';

    const name =
        params.placeType === GeocodeGlib.PlaceType.TOWN
            ? params.town || rawPlaceName
            : rawPlaceName || params.town;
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

    if (params.placeType === GeocodeGlib.PlaceType.SUBURB) {
        pushUniquePart(params.town);
    }
    pushUniquePart(params.state);
    pushUniquePart(params.country);

    if (subtitleParts.length === 0 && nameParts.length > 1) {
        for (const part of nameParts.slice(1)) {
            pushUniquePart(part);
        }
    }

    return new SearchResult({
        name,
        countryName: subtitleParts.join(', '),
        latitude: params.latitude,
        longitude: params.longitude,
        isOnline: true,
    });
}

function placeToSearchResult(place: GeocodeGlib.Place): SearchResult | null {
    const location = place.get_location();
    if (!location) return null;

    return buildSearchResult({
        placeType: place.get_place_type(),
        fullName: place.get_name()?.trim() ?? '',
        town: place.get_town()?.trim() ?? '',
        state: place.get_state()?.trim() ?? '',
        country: place.get_country()?.trim() ?? '',
        latitude: location.get_latitude(),
        longitude: location.get_longitude(),
    });
}

function nominatimItemToSearchResult(item: unknown): SearchResult | null {
    if (!isRecord(item)) return null;

    const latitude = readCoordinate(item, 'lat');
    const longitude = readCoordinate(item, 'lon');
    if (latitude === null || longitude === null) return null;

    const category = readString(item, 'category');
    const type = readString(item, 'type');
    const rawRank = item['place_rank'];
    const placeRank =
        typeof rawRank === 'number'
            ? rawRank
            : typeof rawRank === 'string'
              ? Number.parseInt(rawRank, 10) || 0
              : 0;
    const placeType = resolveNominatimPlaceType(category, type, placeRank);

    const address = isRecord(item['address']) ? item['address'] : undefined;
    const town = address
        ? readString(address, 'city') ||
          readString(address, 'town') ||
          readString(address, 'village')
        : '';
    const state = address ? readString(address, 'state') : '';
    const country = address ? readString(address, 'country') : '';
    const fullName =
        readString(item, 'name') || readString(item, 'display_name');

    return buildSearchResult({
        placeType,
        fullName,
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

export class GeocodeGlibBackend implements OnlineLocationProvider {
    private soupSession?: Soup.Session;

    public async search(
        query: string,
        cancellable: Gio.Cancellable
    ): Promise<SearchResult[]> {
        const trimmed = query.trim();
        if (!trimmed) return [];

        if (cancellable.is_cancelled()) {
            throw new CancelledSearchError();
        }

        try {
            return await this.searchWithGeocodeGlib(trimmed, cancellable);
        } catch (error: unknown) {
            if (
                error instanceof CancelledSearchError ||
                cancellable.is_cancelled()
            ) {
                throw new CancelledSearchError();
            }

            console.warn(
                `GeocodeGlib search failed for "${trimmed}", falling back to HTTP:`,
                error
            );

            return await this.searchWithNominatimSoup(trimmed, cancellable);
        }
    }

    private searchWithGeocodeGlib(
        trimmedQuery: string,
        outerCancellable: Gio.Cancellable
    ): Promise<SearchResult[]> {
        const forward = GeocodeGlib.Forward.new_for_string(trimmedQuery);
        forward.set_answer_count(REQUEST_ANSWER_COUNT);

        const localCancellable = new Gio.Cancellable();

        return new Promise<SearchResult[]>((resolve, reject) => {
            let settled = false;
            let timeoutId: number | undefined;
            let cancelId: number | undefined;

            const cleanup = (): void => {
                if (timeoutId !== undefined) {
                    GLib.source_remove(timeoutId);
                    timeoutId = undefined;
                }
                if (cancelId !== undefined) {
                    outerCancellable.disconnect(cancelId);
                    cancelId = undefined;
                }
            };

            const finishResolve = (results: SearchResult[]): void => {
                if (settled) return;
                settled = true;
                try {
                    cleanup();
                } finally {
                    resolve(results);
                }
            };

            const finishReject = (error: Error): void => {
                if (settled) return;
                settled = true;
                try {
                    cleanup();
                } finally {
                    reject(error);
                }
            };

            const rawCancelId = outerCancellable.connect(() => {
                cancelId = undefined;
                localCancellable.cancel();
                finishReject(new CancelledSearchError());
            });
            if (!settled && rawCancelId > 0) {
                cancelId = rawCancelId;
            }

            timeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                GEOCODE_TIMEOUT_MS,
                () => {
                    timeoutId = undefined;
                    log(
                        `[WeatherOnlineSearch] GeocodeGlib timeout after ${GEOCODE_TIMEOUT_MS}ms for "${trimmedQuery}"`
                    );
                    finishReject(new TimeoutSearchError());
                    localCancellable.cancel();
                    return GLib.SOURCE_REMOVE;
                }
            );

            forward.search_async(
                localCancellable,
                (
                    _source: GeocodeGlib.Forward | null,
                    res: Gio.AsyncResult
                ): void => {
                    try {
                        const places = forward.search_finish(res) ?? [];
                        const mapped: SearchResult[] = [];

                        for (const place of places) {
                            const result = placeToSearchResult(place);
                            if (result) mapped.push(result);
                        }

                        const deduped = deduplicateOnlineResults(mapped);
                        log(
                            `[WeatherOnlineSearch] GeocodeGlib returned ${places.length} places, kept ${deduped.length} for "${trimmedQuery}"`
                        );
                        finishResolve(deduped);
                    } catch (error: unknown) {
                        if (outerCancellable.is_cancelled()) {
                            finishReject(new CancelledSearchError());
                            return;
                        }

                        if (
                            localCancellable.is_cancelled() ||
                            isCancelledGError(error)
                        ) {
                            finishReject(new TimeoutSearchError());
                            return;
                        }

                        if (
                            error instanceof GLib.Error &&
                            error.matches(
                                GeocodeGlib.error_quark(),
                                GeocodeGlib.Error.NO_MATCHES
                            )
                        ) {
                            log(
                                `[WeatherOnlineSearch] GeocodeGlib NO_MATCHES for "${trimmedQuery}"`
                            );
                            finishResolve([]);
                            return;
                        }

                        log(
                            `[WeatherOnlineSearch] GeocodeGlib error for "${trimmedQuery}": ${String(error)}`
                        );
                        finishReject(
                            error instanceof Error
                                ? error
                                : new Error(String(error))
                        );
                    }
                }
            );
        });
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

    private searchWithNominatimSoup(
        trimmedQuery: string,
        outerCancellable: Gio.Cancellable
    ): Promise<SearchResult[]> {
        if (outerCancellable.is_cancelled()) {
            return Promise.reject(new CancelledSearchError());
        }

        const session = this.getSoupSession();
        const url =
            `${NOMINATIM_SEARCH_URL}?q=${encodeURIComponent(trimmedQuery)}` +
            `&format=jsonv2&limit=${REQUEST_ANSWER_COUNT}&addressdetails=1`;
        const message = Soup.Message.new('GET', url);
        const localCancellable = new Gio.Cancellable();

        return new Promise<SearchResult[]>((resolve, reject) => {
            let settled = false;
            let timeoutId: number | undefined;
            let cancelId: number | undefined;

            const cleanup = (): void => {
                if (timeoutId !== undefined) {
                    GLib.source_remove(timeoutId);
                    timeoutId = undefined;
                }
                if (cancelId !== undefined) {
                    outerCancellable.disconnect(cancelId);
                    cancelId = undefined;
                }
            };

            const finishResolve = (results: SearchResult[]): void => {
                if (settled) return;
                settled = true;
                try {
                    cleanup();
                } finally {
                    resolve(results);
                }
            };

            const finishReject = (error: Error): void => {
                if (settled) return;
                settled = true;
                try {
                    cleanup();
                } finally {
                    reject(error);
                }
            };

            const rawCancelId = outerCancellable.connect(() => {
                cancelId = undefined;
                localCancellable.cancel();
                finishReject(new CancelledSearchError());
            });
            if (!settled && rawCancelId > 0) {
                cancelId = rawCancelId;
            }

            timeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                SOUP_GUARD_TIMEOUT_MS,
                () => {
                    timeoutId = undefined;
                    log(
                        `[WeatherOnlineSearch] Soup fallback timeout after ${SOUP_GUARD_TIMEOUT_MS}ms for "${trimmedQuery}"`
                    );
                    finishReject(new TimeoutSearchError());
                    localCancellable.cancel();
                    return GLib.SOURCE_REMOVE;
                }
            );

            session.send_and_read_async(
                message,
                GLib.PRIORITY_DEFAULT,
                localCancellable,
                (_source: Soup.Session | null, res: Gio.AsyncResult): void => {
                    try {
                        const bytes = session.send_and_read_finish(res);

                        if (message.get_status() !== Soup.Status.OK) {
                            const reason =
                                message.get_reason_phrase() ??
                                `HTTP ${Number(message.get_status())}`;
                            log(
                                `[WeatherOnlineSearch] Soup fallback HTTP error (${Number(message.get_status())}) for "${trimmedQuery}": ${reason}`
                            );
                            finishReject(
                                new Error(`Nominatim error: ${reason}`)
                            );
                            return;
                        }

                        const rawData = bytes?.get_data();
                        const text = new TextDecoder().decode(
                            rawData ?? new Uint8Array()
                        );
                        const parsed = JSON.parse(text) as unknown;
                        if (!Array.isArray(parsed)) {
                            finishResolve([]);
                            return;
                        }

                        const items: unknown[] = parsed;
                        const mapped: SearchResult[] = [];
                        for (const item of items) {
                            const result = nominatimItemToSearchResult(item);
                            if (result) mapped.push(result);
                        }

                        const deduped = deduplicateOnlineResults(mapped);
                        log(
                            `[WeatherOnlineSearch] Soup fallback returned ${items.length} items, kept ${deduped.length} for "${trimmedQuery}"`
                        );
                        finishResolve(deduped);
                    } catch (error: unknown) {
                        if (outerCancellable.is_cancelled()) {
                            finishReject(new CancelledSearchError());
                            return;
                        }

                        if (
                            localCancellable.is_cancelled() ||
                            isCancelledGError(error)
                        ) {
                            finishReject(new TimeoutSearchError());
                            return;
                        }

                        log(
                            `[WeatherOnlineSearch] Soup fallback error for "${trimmedQuery}": ${String(error)}`
                        );
                        finishReject(
                            error instanceof Error
                                ? error
                                : new Error(String(error))
                        );
                    }
                }
            );
        });
    }
}
