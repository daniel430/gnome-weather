// -*- Mode: js; indent-tabs-mode: nil; c-basic-offset: 4; tab-width: 4 -*-
//
// Copyright (c) 2013 Giovanni Campagna <scampa.giovanni@gmail.com>
//
// Redistribution and use in source and binary forms, with or without
//  modification, are permitted provided that the following conditions are met:
//   * Redistributions of source code must retain the above copyright
//     notice, this list of conditions and the following disclaimer.
//   * Redistributions in binary form must reproduce the above copyright
//     notice, this list of conditions and the following disclaimer in the
//     documentation and/or other materials provided with the distribution.
//   * Neither the name of the GNOME Foundation nor the
//     names of its contributors may be used to endorse or promote products
//     derived from this software without specific prior written permission.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
// ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
// WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
// DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE FOR ANY
// DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
// (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
// LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
// ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
// SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GWeather from 'gi://GWeather';

import * as System from 'system';

function loadUI(
    resourcePath: string,
    objects: {[x: string]: GObject.Object}
): Gtk.Builder {
    const ui = new Gtk.Builder();

    if (objects) {
        for (const o in objects) ui.expose_object(o, objects[o]);
    }

    ui.add_from_resource(resourcePath);
    return ui;
}

function arrayEqual<T>(one: T[], two: T[]): boolean {
    if (one.length !== two.length) return false;

    return one.every((a, i) => a === two[i]);
}

function getSettings(schemaId: string): Gio.Settings {
    const schemaSource = Gio.SettingsSchemaSource.get_default();
    const schemaObj = schemaSource?.lookup(schemaId, true);

    if (!schemaObj) {
        log(`Missing GSettings schema ${schemaId}`);
        System.exit(1);
    }

    return new Gio.Settings({settings_schema: schemaObj});
}

function getWeatherConditions(info: GWeather.Info): string {
    let conditions = info.get_conditions();
    if (conditions == '-')
        // Not significant
        conditions = info.get_sky();
    return conditions;
}

function normalizeCasefoldAndUnaccent(str?: string | null): string {
    if (!str) return '';

    // The one and only!
    // Travelled all over gnome, from tracker to gnome-shell to gnome-control-center,
    // to seahorse, epiphany...
    //
    // Originally written by Aleksander Morgado <aleksander@gnu.org>

    const normalized =
        GLib.utf8_normalize(str, -1, GLib.NormalizeMode.NFKD) ?? '';
    const folded = GLib.utf8_casefold(normalized, -1);

    /* Combining diacritical mark?
     *  Basic range: [0x0300,0x036F]
     *  Supplement:  [0x1DC0,0x1DFF]
     *  For Symbols: [0x20D0,0x20FF]
     *  Half marks:  [0xFE20,0xFE2F]
     */
    return folded
        .replace(
            /[\u0300-\u036f]|[\u1dc0-\u1dff]|[\u20d0-\u20ff]|[\ufe20-\ufe2f]/g,
            ''
        )
        .trim();
}

function getTemperature(info: GWeather.Info): string {
    const [ok1] = info.get_value_temp_min(GWeather.TemperatureUnit.DEFAULT);
    const [ok2] = info.get_value_temp_max(GWeather.TemperatureUnit.DEFAULT);

    if (ok1 && ok2) {
        /* TRANSLATORS: this is the temperature string, minimum and maximum.
           The two values are already formatted, so it would be something like
           "7 °C / 19 °C" */
        return _('%s / %s').format(info.get_temp_min(), info.get_temp_max());
    } else {
        return info.get_temp_summary();
    }
}

function getEnabledProviders(): number {
    return (
        GWeather.Provider.METAR |
        GWeather.Provider.MET_NO |
        GWeather.Provider.OWM
    );
}

function easeOutCubic(value: number): number {
    const t = value - 1;
    return t * t * t + 1;
}

function getNight(date: GLib.DateTime): GLib.DateTime {
    return GLib.DateTime.new_local(
        date.get_year(),
        date.get_month(),
        date.get_day_of_month(),
        2,
        0,
        0
    );
}

function getMorning(date: GLib.DateTime): GLib.DateTime {
    return GLib.DateTime.new_local(
        date.get_year(),
        date.get_month(),
        date.get_day_of_month(),
        7,
        0,
        0
    );
}

function getDay(date: GLib.DateTime): GLib.DateTime {
    return GLib.DateTime.new_local(
        date.get_year(),
        date.get_month(),
        date.get_day_of_month(),
        12,
        0,
        0
    );
}

function getAfternoon(date: GLib.DateTime): GLib.DateTime {
    return GLib.DateTime.new_local(
        date.get_year(),
        date.get_month(),
        date.get_day_of_month(),
        17,
        0,
        0
    );
}

function getEvening(date: GLib.DateTime): GLib.DateTime {
    return GLib.DateTime.new_local(
        date.get_year(),
        date.get_month(),
        date.get_day_of_month(),
        22,
        0,
        0
    );
}

function getDateTime(info: GWeather.Info): GLib.DateTime {
    const [, date] = info.get_value_update();
    return GLib.DateTime.new_from_unix_local(date);
}

function getTemp(info: GWeather.Info): number {
    const [, temp] = info.get_value_temp(GWeather.TemperatureUnit.DEFAULT);
    return temp;
}

function formatTemperature(value: number): string {
    return `${Math.round(value).toFixed(0)}°`;
}

function getTempString(info: GWeather.Info): string {
    try {
        const [, temp] = info.get_value_temp(GWeather.TemperatureUnit.DEFAULT);
        return formatTemperature(temp);
    } catch {
        return '';
    }
}

// Detached locations without a weather station code are serialized with an empty
// station code by libgweather, causing deserialize() to return parent = null on restart.
function normalizeLocation(location: GWeather.Location): GWeather.Location {
    if (
        location.get_level() === GWeather.LocationLevel.DETACHED &&
        !location.get_parent() &&
        location.has_coords()
    ) {
        const name = location.get_name();
        if (name) {
            const [lat, lon] = location.get_coords();
            return GWeather.Location.new_detached(name, null, lat, lon);
        }
    }

    return location;
}

const EARTH_RADIUS_KM = 6371;
const MIN_NEAR_CITY_DISTANCE_KM = 2;

export interface LocationContext {
    adm1?: string;
    country?: string;
    countryCode?: string;
    nearestCity?: string;
    nearestDistanceKm?: number;
}

export interface LocationDetailsParams {
    name: string;
    region?: string;
    country?: string;
    nearestCity?: string;
    nearestDistanceKm?: number;
    stationCode?: string;
    latitude?: number;
    longitude?: number;
}

export interface LocationDetailEntry {
    label: string;
    value: string;
    numeric?: boolean;
}

export interface DisambiguationSibling {
    nameNorm: string;
    regionSubtitleNorm: string;
    nearestCity?: string;
    coords?: [number, number];
}

function distanceKm(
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

function areRelatedLocationNames(aNorm: string, bNorm: string): boolean {
    if (!aNorm || !bNorm) return false;
    if (aNorm === bNorm) return true;

    return (
        aNorm.startsWith(`${bNorm} `) ||
        bNorm.startsWith(`${aNorm} `) ||
        aNorm.startsWith(`${bNorm},`) ||
        bNorm.startsWith(`${aNorm},`) ||
        aNorm.startsWith(`${bNorm}/`) ||
        bNorm.startsWith(`${aNorm}/`) ||
        aNorm.startsWith(`${bNorm}-`) ||
        bNorm.startsWith(`${aNorm}-`)
    );
}

function formatCoordinates(lat: number, lon: number): string {
    /* TRANSLATORS: Latitude in degrees north (%.4f is replaced with decimal degrees) */
    const latFormat = lat >= 0 ? _('%.4f° N') : _('%.4f° S');
    /* TRANSLATORS: Longitude in degrees east (%.4f is replaced with decimal degrees) */
    const lonFormat = lon >= 0 ? _('%.4f° E') : _('%.4f° W');
    const latStr = latFormat.format(Math.abs(lat));
    const lonStr = lonFormat.format(Math.abs(lon));

    return _('%s, %s').format(latStr, lonStr);
}

function formatNearCity(cityName: string): string {
    /* TRANSLATORS: Disambiguation hint showing a nearby reference city, e.g. "near Augsburg" */
    return _('near %s').format(cityName);
}

function getLocationDetailsTooltipLabel(): string {
    return _('Location details');
}

function getShowLocationDetailsTooltip(): string {
    return _('Show details');
}

function getHideLocationDetailsTooltip(): string {
    return _('Hide details');
}

function getRemoveLocationTooltip(): string {
    return _('Remove location');
}

function getCurrentLocationTooltip(): string {
    return _('Current location');
}

function getOpenInMapsTooltip(): string {
    return _('Open in Maps');
}

function getLocationHierarchy(location: GWeather.Location): {
    adm1?: string;
    country?: string;
    countryCode?: string;
} {
    let adm1: string | undefined;
    let country: string | undefined;
    let countryCode: string | undefined;

    let current = location.get_parent();
    while (current) {
        const level = current.get_level();
        if (level === GWeather.LocationLevel.ADM1 && !adm1) {
            adm1 = current.get_name() ?? undefined;
        } else if (level === GWeather.LocationLevel.COUNTRY) {
            country = current.get_name() ?? undefined;
            countryCode = current.get_country() ?? undefined;
            break;
        }
        current = current.get_parent();
    }

    return {adm1, country, countryCode};
}

function getLocationContext(
    lat: number,
    lon: number,
    expectedCountryCode?: string,
    expectedCountryName?: string
): LocationContext {
    const world = GWeather.Location.get_world();
    const nearest = world?.find_nearest_city(lat, lon) ?? null;
    if (!nearest) return {};

    const hierarchy = getLocationHierarchy(nearest);
    const nearestCode = (
        nearest.get_country() ??
        hierarchy.countryCode ??
        ''
    ).toUpperCase();
    const expectedCode = expectedCountryCode?.trim().toUpperCase() ?? '';

    // Avoid pulling a neighboring country's ADM1/city for border locations.
    if (expectedCode && nearestCode && expectedCode !== nearestCode) {
        return {};
    }
    if (!expectedCode && expectedCountryName && hierarchy.country) {
        if (
            normalizeCasefoldAndUnaccent(expectedCountryName) !==
            normalizeCasefoldAndUnaccent(hierarchy.country)
        ) {
            return {};
        }
    }

    const nearestCity =
        nearest.get_city_name() ?? nearest.get_name() ?? undefined;
    let nearestDistanceKm: number | undefined;
    if (nearest.has_coords()) {
        const [nLat, nLon] = nearest.get_coords();
        nearestDistanceKm = distanceKm(lat, lon, nLat, nLon);
    }

    return {
        adm1: hierarchy.adm1,
        country: hierarchy.country,
        countryCode: nearestCode || undefined,
        nearestCity,
        nearestDistanceKm,
    };
}

function getEffectiveHierarchy(location: GWeather.Location): {
    adm1?: string;
    country?: string;
} {
    let {adm1, country} = getLocationHierarchy(location);

    if (!country && location.has_coords()) {
        const [lat, lon] = location.get_coords();
        const context = getLocationContext(
            lat,
            lon,
            location.get_country() ?? undefined
        );
        adm1 = adm1 ?? context.adm1;
        country = context.country;
    }

    return {adm1, country};
}

function buildSubtitleParts(parts: (string | undefined)[]): string {
    const unique: string[] = [];
    const seen = new Set<string>();

    for (const part of parts) {
        const trimmed = part?.trim();
        if (!trimmed) continue;
        const norm = normalizeCasefoldAndUnaccent(trimmed);
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        unique.push(trimmed);
    }

    return unique.join(', ');
}

function getNameAndCountry(
    location: GWeather.Location,
    includeRegion = false
): [string] | [string, string] {
    const name = location.get_name() ?? '';
    const {adm1, country} = getEffectiveHierarchy(location);
    const nameNorm = normalizeCasefoldAndUnaccent(name);

    const subtitleParts: (string | undefined)[] = [];
    if (
        includeRegion &&
        adm1 &&
        normalizeCasefoldAndUnaccent(adm1) !== nameNorm
    ) {
        subtitleParts.push(adm1);
    }
    subtitleParts.push(country);

    const subtitle = buildSubtitleParts(subtitleParts);
    if (subtitle) return [name, subtitle];
    else return [name];
}

function getDistinctNearCity(
    location: GWeather.Location
): {nearestCity: string; nearestDistanceKm?: number} | undefined {
    if (!location.has_coords()) return undefined;

    const [lat, lon] = location.get_coords();
    const context = getLocationContext(
        lat,
        lon,
        location.get_country() ?? undefined
    );
    const locationNameNorm = normalizeCasefoldAndUnaccent(location.get_name());
    const nearestNorm = normalizeCasefoldAndUnaccent(context.nearestCity);

    if (
        context.nearestCity &&
        nearestNorm &&
        nearestNorm !== locationNameNorm &&
        (context.nearestDistanceKm === undefined ||
            context.nearestDistanceKm >= MIN_NEAR_CITY_DISTANCE_KM)
    ) {
        return {
            nearestCity: context.nearestCity,
            nearestDistanceKm: context.nearestDistanceKm,
        };
    }

    return undefined;
}

function getLocationDisplayForLocations(
    location: GWeather.Location,
    allLocations: GWeather.Location[],
    extraSiblings: DisambiguationSibling[] = []
): [string] | [string, string] {
    const name = location.get_name() ?? '';
    const nameNorm = normalizeCasefoldAndUnaccent(name);

    const sameNameLocations = allLocations.filter(
        other =>
            normalizeCasefoldAndUnaccent(other.get_name()) === nameNorm &&
            !other.equal(location)
    );
    const sameNameExtra = extraSiblings.filter(
        sibling => sibling.nameNorm === nameNorm
    );

    if (sameNameLocations.length === 0 && sameNameExtra.length === 0) {
        return getNameAndCountry(location, false);
    }

    const {adm1, country} = getEffectiveHierarchy(location);
    const regionalSubtitle = buildSubtitleParts([
        adm1 && normalizeCasefoldAndUnaccent(adm1) !== nameNorm
            ? adm1
            : undefined,
        country,
    ]);
    const regionalNorm = normalizeCasefoldAndUnaccent(regionalSubtitle);

    const collidingLocations = sameNameLocations.filter(other => {
        const [, otherSubtitle = ''] = getNameAndCountry(other, true);
        return normalizeCasefoldAndUnaccent(otherSubtitle) === regionalNorm;
    });
    const collidingExtra = sameNameExtra.filter(
        sibling => sibling.regionSubtitleNorm === regionalNorm
    );

    if (collidingLocations.length === 0 && collidingExtra.length === 0) {
        return regionalSubtitle ? [name, regionalSubtitle] : [name];
    }

    let hint: string | undefined;
    const ownNear = getDistinctNearCity(location);
    if (ownNear) {
        const ownNearNorm = normalizeCasefoldAndUnaccent(ownNear.nearestCity);
        const nearCollides =
            collidingLocations.some(
                other =>
                    normalizeCasefoldAndUnaccent(
                        getDistinctNearCity(other)?.nearestCity
                    ) === ownNearNorm
            ) ||
            collidingExtra.some(
                sibling =>
                    normalizeCasefoldAndUnaccent(sibling.nearestCity) ===
                    ownNearNorm
            );
        if (!nearCollides) {
            hint = formatNearCity(ownNear.nearestCity);
        }
    }

    const fullSubtitle = buildSubtitleParts([hint, regionalSubtitle]);
    return fullSubtitle ? [name, fullSubtitle] : [name];
}

function getLocationDetailRows(
    params: LocationDetailsParams,
    subtitle?: string
): LocationDetailEntry[] {
    const rows: LocationDetailEntry[] = [];
    const subtitleParts = new Set(
        normalizeCasefoldAndUnaccent(subtitle)
            .split(',')
            .map(part => part.trim())
            .filter(Boolean)
    );

    if (
        params.region &&
        normalizeCasefoldAndUnaccent(params.region) !==
            normalizeCasefoldAndUnaccent(params.name) &&
        !subtitleParts.has(normalizeCasefoldAndUnaccent(params.region))
    ) {
        rows.push({
            label: _('Region'),
            value: params.region,
        });
    }

    if (
        params.country &&
        !subtitleParts.has(normalizeCasefoldAndUnaccent(params.country))
    ) {
        rows.push({
            label: _('Country'),
            value: params.country,
        });
    }

    if (
        params.nearestCity &&
        normalizeCasefoldAndUnaccent(params.nearestCity) !==
            normalizeCasefoldAndUnaccent(params.name)
    ) {
        const hasDistance =
            params.nearestDistanceKm !== undefined &&
            Number.isFinite(params.nearestDistanceKm);
        const alreadyShown =
            !hasDistance &&
            subtitleParts.has(
                normalizeCasefoldAndUnaccent(formatNearCity(params.nearestCity))
            );

        if (!alreadyShown) {
            const value = hasDistance
                ? _('%s (%d km)').format(
                      params.nearestCity,
                      Math.round(params.nearestDistanceKm ?? 0)
                  )
                : params.nearestCity;

            rows.push({
                label: _('Near'),
                value,
            });
        }
    }

    if (params.stationCode) {
        rows.push({
            label: _('Weather station'),
            value: params.stationCode,
        });
    }

    if (
        params.latitude !== undefined &&
        params.longitude !== undefined &&
        Number.isFinite(params.latitude) &&
        Number.isFinite(params.longitude)
    ) {
        rows.push({
            label: _('Coordinates'),
            value: formatCoordinates(params.latitude, params.longitude),
            numeric: true,
        });
    }

    return rows;
}

function getLocationDetailsParams(
    location: GWeather.Location
): LocationDetailsParams {
    const name = location.get_name() ?? '';
    const {adm1, country} = getEffectiveHierarchy(location);
    const nearInfo = getDistinctNearCity(location);
    const stationCode = location.get_code()?.trim() || undefined;
    const coords = location.has_coords() ? location.get_coords() : undefined;

    return {
        name,
        region: adm1,
        country,
        nearestCity: nearInfo?.nearestCity,
        nearestDistanceKm: nearInfo?.nearestDistanceKm,
        stationCode,
        latitude: coords?.[0],
        longitude: coords?.[1],
    };
}

function launchUri(uri: string): void {
    Gio.AppInfo.launch_default_for_uri_async(
        uri,
        null,
        null,
        (_source: GObject.Object | null, res: Gio.AsyncResult): void => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(res);
            } catch (error) {
                console.error(error);
            }
        }
    );
}

function openLocationInMap(lat: number, lon: number): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const latStr = lat.toFixed(6);
    const lonStr = lon.toFixed(6);
    const geoUri = `geo:${latStr},${lonStr}`;
    const webUri = `https://www.openstreetmap.org/?mlat=${latStr}&mlon=${lonStr}#map=12/${latStr}/${lonStr}`;

    if (Gio.AppInfo.get_default_for_uri_scheme('geo') === null) {
        launchUri(webUri);
        return;
    }

    Gio.AppInfo.launch_default_for_uri_async(
        geoUri,
        null,
        null,
        (_source: GObject.Object | null, res: Gio.AsyncResult): void => {
            try {
                Gio.AppInfo.launch_default_for_uri_finish(res);
            } catch {
                launchUri(webUri);
            }
        }
    );
}

export {
    loadUI,
    formatTemperature,
    getDateTime,
    getTemp,
    getEvening,
    getAfternoon,
    getTempString,
    getNight,
    normalizeCasefoldAndUnaccent,
    arrayEqual,
    getSettings,
    getMorning,
    getTemperature,
    getDay,
    easeOutCubic,
    getEnabledProviders,
    getWeatherConditions,
    normalizeLocation,
    distanceKm,
    areRelatedLocationNames,
    formatCoordinates,
    formatNearCity,
    getLocationDetailsTooltipLabel,
    getShowLocationDetailsTooltip,
    getHideLocationDetailsTooltip,
    getRemoveLocationTooltip,
    getCurrentLocationTooltip,
    getOpenInMapsTooltip,
    getLocationContext,
    getNameAndCountry,
    getLocationDisplayForLocations,
    getLocationDetailRows,
    getLocationDetailsParams,
    openLocationInMap,
};
