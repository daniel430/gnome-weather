import GeocodeGlib from 'gi://GeocodeGlib?version=2.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import GWeather from 'gi://GWeather?version=4.0';

const ACCEPTED_PLACE_TYPES = new Set<GeocodeGlib.PlaceType>([
    GeocodeGlib.PlaceType.TOWN,
    GeocodeGlib.PlaceType.SUBURB,
    GeocodeGlib.PlaceType.LOCAL_ADMINISTRATIVE_AREA,
    GeocodeGlib.PlaceType.ISLAND,
    GeocodeGlib.PlaceType.COUNTY,
]);

const MAX_ONLINE_RESULTS = 5;
const REQUEST_ANSWER_COUNT = 8;
const EARTH_RADIUS_KM = 6371;
const DUPLICATE_DISTANCE_KM = 5;

export class CancelledSearchError extends Error {
    public constructor() {
        super('Online location search cancelled');
        this.name = 'CancelledSearchError';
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

function placeToSearchResult(place: GeocodeGlib.Place): SearchResult | null {
    const placeType = place.get_place_type();
    if (!ACCEPTED_PLACE_TYPES.has(placeType)) return null;

    const location = place.get_location();
    if (!location) return null;

    const latitude = location.get_latitude();
    const longitude = location.get_longitude();
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

    const rawPlaceName = place.get_name()?.split(',')[0]?.trim() ?? '';
    const town = place.get_town()?.trim() ?? '';
    const state = place.get_state()?.trim() ?? '';
    const country = place.get_country()?.trim() ?? '';

    const name =
        placeType === GeocodeGlib.PlaceType.TOWN
            ? town || rawPlaceName
            : rawPlaceName || town;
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

    if (placeType === GeocodeGlib.PlaceType.SUBURB) {
        pushUniquePart(town);
    }
    pushUniquePart(state);
    pushUniquePart(country);

    return new SearchResult({
        name,
        countryName: subtitleParts.join(', '),
        latitude,
        longitude,
        isOnline: true,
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
    public search(
        query: string,
        cancellable: Gio.Cancellable
    ): Promise<SearchResult[]> {
        const trimmed = query.trim();
        if (!trimmed) return Promise.resolve([]);

        if (cancellable.is_cancelled()) {
            return Promise.reject(new CancelledSearchError());
        }

        const forward = GeocodeGlib.Forward.new_for_string(trimmed);
        forward.set_answer_count(REQUEST_ANSWER_COUNT);

        return new Promise<SearchResult[]>((resolve, reject) => {
            forward.search_async(
                cancellable,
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

                        resolve(deduplicateOnlineResults(mapped));
                    } catch (error: unknown) {
                        if (
                            cancellable.is_cancelled() ||
                            isCancelledGError(error)
                        ) {
                            reject(new CancelledSearchError());
                            return;
                        }

                        if (
                            error instanceof GLib.Error &&
                            error.matches(
                                GeocodeGlib.error_quark(),
                                GeocodeGlib.Error.NO_MATCHES
                            )
                        ) {
                            resolve([]);
                            return;
                        }

                        reject(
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
