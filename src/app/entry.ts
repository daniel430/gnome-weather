import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GWeather from 'gi://GWeather';

import * as Util from '../misc/util.js';
import {LocationRow} from './locationRow.js';
import {
    NominatimSearchBackend,
    OnlineSearchHandle,
    SearchResult,
} from './onlineSearch.js';

export type OnlineSearchStatus = 'idle' | 'loading' | 'success' | 'error';

export const MIN_ONLINE_QUERY_LENGTH = 2;
const ONLINE_DEBOUNCE_MS = 450;
const EXACT_COORD_DUPLICATE_KM = 5;
const NAME_COORD_DUPLICATE_KM = 15;

function* locationChildren(
    location: GWeather.Location
): Generator<GWeather.Location> {
    let child = location.next_child(null);

    while (child != null) {
        yield child;
        child = location.next_child(child);
    }
}

function getAllCitiesAndWeatherStations(): GWeather.Location[] {
    const locations = new Set<GWeather.Location>();
    const world = GWeather.Location.get_world();

    if (world) {
        for (const region of locationChildren(world)) {
            for (const country of locationChildren(region)) {
                for (const location of locationChildren(country)) {
                    const level = location.get_level();
                    if (level === GWeather.LocationLevel.ADM1) {
                        for (const cityOrStation of locationChildren(
                            location
                        )) {
                            const level = cityOrStation.get_level();

                            if (level === GWeather.LocationLevel.CITY) {
                                locations.add(cityOrStation);
                            } else if (
                                level === GWeather.LocationLevel.WEATHER_STATION
                            ) {
                                locations.add(cityOrStation);
                            }
                        }
                    } else if (level === GWeather.LocationLevel.CITY) {
                        locations.add(location);
                    } else if (
                        level === GWeather.LocationLevel.WEATHER_STATION
                    ) {
                        locations.add(location);
                    }
                }
            }
        }
    }

    return [...locations.values()];
}

class LocationListModel extends GObject.Object {
    private list: GWeather.Location[];
    private duplicateNames: Set<string>;

    static {
        GObject.registerClass(
            {
                Implements: [Gio.ListModel],
            },
            this
        );
    }

    public constructor() {
        super();

        this.list = [];
        this.duplicateNames = new Set();
    }

    public load(): void {
        const items = getAllCitiesAndWeatherStations();
        const seen = new Set<string>();
        const duplicates = new Set<string>();
        for (const item of items) {
            const norm = Util.normalizeCasefoldAndUnaccent(item.get_name());
            if (!norm) continue;
            if (seen.has(norm)) duplicates.add(norm);
            else seen.add(norm);
        }

        this.duplicateNames = duplicates;
        this.list.push(...items);

        // @ts-expect-error ts-for-gir interface stuff
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        this.items_changed(0, 0, this.list.length);
    }

    public isDuplicateName(nameNorm: string): boolean {
        return this.duplicateNames.has(nameNorm);
    }

    public vfunc_get_item_type(): GObject.GType {
        return GWeather.Location.$gtype;
    }

    public vfunc_get_n_items(): number {
        return this.list.length;
    }

    public vfunc_get_item(n: number): GWeather.Location | null {
        return this.list[n] ?? null;
    }
}

const locationListModel = new LocationListModel();
imports.mainloop.idle_add(() => {
    try {
        locationListModel.load();
    } catch (error) {
        console.error(error);
    }

    return false;
});

// Avoid the overhead of closures and Gtk.StringFilter

class LocationFilter extends Gtk.Filter {
    private itemMap: WeakMap<GWeather.Location, string>;
    private filter?: string;
    private filterNormalized?: string;

    static {
        GObject.registerClass(this);
    }

    public constructor() {
        super();

        this.itemMap = new WeakMap();
    }

    public setFilterString(filter: string): void {
        const normalized = Util.normalizeCasefoldAndUnaccent(filter);
        if (filter !== this.filter || normalized !== this.filterNormalized) {
            this.filter = filter;
            this.filterNormalized = normalized;
            this.changed(Gtk.FilterChange.DIFFERENT);
        }
    }

    public vfunc_match(item: GWeather.Location): boolean {
        if (!this.filterNormalized) return false;

        let string = this.itemMap.get(item);
        if (string === undefined) {
            string = Util.normalizeCasefoldAndUnaccent(item.get_name());
            if (string) this.itemMap.set(item, string);
        }

        return string.includes(this.filterNormalized);
    }
}

export class LocationSearchEntry extends Adw.Bin {
    private _text: string;
    private _location?: GWeather.Location;

    private entry: Gtk.SearchEntry;
    private listView?: Gtk.ListView;
    private filter: LocationFilter;
    private localFilterModel: Gtk.FilterListModel;
    private onlineResultsStore: Gio.ListStore;
    private model: Gtk.SingleSelection;
    private factory: Gtk.SignalListItemFactory;
    private onlineProvider: NominatimSearchBackend;
    private debounceTimeoutId?: number;
    private activeSearchHandle?: OnlineSearchHandle;
    private activeSearchId: number;
    private activeOnlineQuery?: string;
    private pendingAutoQuery?: string;
    private _searchStatus: OnlineSearchStatus;
    private _onlineSearchedQuery?: string;
    private boundRows: Map<LocationRow, GWeather.Location | SearchResult>;

    static {
        GObject.registerClass(
            {
                Properties: {
                    text: GObject.ParamSpec.string(
                        'text',
                        'text',
                        'text',
                        GObject.ParamFlags.READWRITE,
                        ''
                    ),
                    'placeholder-text': GObject.ParamSpec.string(
                        'placeholder-text',
                        'placeholder-text',
                        'placeholder-text',
                        GObject.ParamFlags.READWRITE,
                        ''
                    ),
                    location: GObject.ParamSpec.object(
                        'location',
                        'location',
                        'location',
                        GObject.ParamFlags.READWRITE,
                        GWeather.Location.$gtype
                    ),
                },
                Signals: {
                    'search-updated': {param_types: [GObject.String.$gtype]},
                    'search-state-changed': {},
                },
            },
            this
        );
    }

    public constructor() {
        super();

        this._text = '';
        this._searchStatus = 'idle';
        this.activeSearchId = 0;
        this.onlineProvider = new NominatimSearchBackend();
        this.boundRows = new Map();

        this.entry = new Gtk.SearchEntry({
            hexpand: true,
        });

        this.filter = new LocationFilter();
        this.localFilterModel = new Gtk.FilterListModel({
            model: locationListModel as unknown as Gio.ListModel,
            filter: this.filter,
            incremental: true,
        });

        this.onlineResultsStore = new Gio.ListStore({
            item_type: SearchResult.$gtype,
        });

        const listModels = new Gio.ListStore({
            item_type: Gio.ListModel.$gtype,
        });
        listModels.append(this.localFilterModel);
        listModels.append(this.onlineResultsStore);

        const combinedModel = new Gtk.FlattenListModel({
            model: listModels,
        });

        this.model = new Gtk.SingleSelection({
            selected: GLib.MAXUINT32,
            autoselect: false,
            model: combinedModel,
        });

        this.factory = new Gtk.SignalListItemFactory();

        this.set_child(this.entry);

        this.bind_property(
            'placeholder-text',
            this.entry,
            'placeholder-text',
            GObject.BindingFlags.DEFAULT
        );
        this.bind_property(
            'text',
            this.entry,
            'text',
            GObject.BindingFlags.BIDIRECTIONAL
        );

        this.entry.connect('search-changed', source => {
            this.handleSearchChanged(source.text);
        });

        this.entry.connect('activate', () => {
            this.triggerOnlineSearch();
        });

        this.localFilterModel.connect('notify::pending', () => {
            if (this.localFilterModel.get_pending() === 0) {
                this.refreshBoundRows();
                const pendingQuery = this.pendingAutoQuery;
                this.pendingAutoQuery = undefined;
                if (pendingQuery && pendingQuery === this.entry.text.trim()) {
                    this.evaluateAutoOnlineSearch(pendingQuery);
                } else {
                    this.emit('search-state-changed');
                }
            }
        });

        this.model.connect('items-changed', () => {
            this.emit('search-state-changed');
        });

        this.model.connect('notify::selected', ({selectedItem}) => {
            if (selectedItem instanceof SearchResult) {
                this.location = selectedItem.toGWeatherLocation();
            } else if (selectedItem instanceof GWeather.Location) {
                this.location = selectedItem;
            }
        });

        this.factory.connect('setup', (_, item: Gtk.ListItem) => {
            const row = new LocationRow({name: '', countryName: ''});
            row.connect('expanded-changed', () => {
                if (!row.expanded) return;
                for (const boundRow of this.boundRows.keys()) {
                    if (boundRow !== row) {
                        boundRow.expanded = false;
                    }
                }
            });
            item.set_child(row);
        });

        this.factory.connect('bind', (_, {child, item}: Gtk.ListItem) => {
            if (!(child instanceof LocationRow)) return;

            if (
                item instanceof SearchResult ||
                item instanceof GWeather.Location
            ) {
                this.boundRows.set(child, item);
            } else {
                this.boundRows.delete(child);
            }
            this.bindRow(child, item);
        });

        this.factory.connect('unbind', (_, {child}: Gtk.ListItem) => {
            if (!(child instanceof LocationRow)) return;

            this.boundRows.delete(child);
            child.expanded = false;
            child.isSelected = false;
            child.isCurrentLocation = false;
            child.details = undefined;
        });
    }

    public get text(): string {
        return this._text;
    }

    public set text(text) {
        this._text = text;

        this.notify('text');
    }

    public set location(location) {
        this._location = location;

        this.notify('location');
    }

    public get location(): GWeather.Location | undefined {
        return this._location;
    }

    public get searchStatus(): OnlineSearchStatus {
        return this._searchStatus;
    }

    public get resultCount(): number {
        return this.model.get_n_items();
    }

    public get isLocalFilterPending(): boolean {
        return this.localFilterModel.get_pending() > 0;
    }

    public get hasSearchedOnlineForCurrentQuery(): boolean {
        const trimmed = this.entry.text.trim();
        return (
            Boolean(trimmed) &&
            this._onlineSearchedQuery === trimmed &&
            this._searchStatus === 'success'
        );
    }

    public triggerOnlineSearch(): void {
        const query = this.entry.text.trim();
        if (query.length < MIN_ONLINE_QUERY_LENGTH) return;
        if (
            this._searchStatus === 'loading' &&
            this.activeOnlineQuery === query
        ) {
            return;
        }

        this.clearDebounceTimer();
        this.pendingAutoQuery = undefined;
        this.runOnlineSearch(query);
    }

    public setListView(listView: Gtk.ListView): void {
        if (this.listView) this.listView.set_model(null);

        this.listView = listView;
        listView.factory = this.factory;
        listView.model = this.model;
    }

    public vfunc_unroot(): void {
        this.clearDebounceTimer();
        this.cancelOnlineRequest();
        this.pendingAutoQuery = undefined;
        this.boundRows.clear();

        if (this.listView) this.listView.set_model(null);

        super.vfunc_unroot();
    }

    private handleSearchChanged(rawText: string): void {
        const trimmed = rawText.trim();

        this.clearDebounceTimer();
        this.cancelOnlineRequest();
        this.pendingAutoQuery = undefined;
        this._onlineSearchedQuery = undefined;
        this._searchStatus = 'idle';

        if (this.onlineResultsStore.get_n_items() > 0) {
            this.onlineResultsStore.remove_all();
            this.refreshBoundRows();
        }

        this.filter.setFilterString(trimmed);
        this.emit('search-updated', rawText);
        this.emit('search-state-changed');

        if (trimmed.length >= MIN_ONLINE_QUERY_LENGTH) {
            this.debounceTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                ONLINE_DEBOUNCE_MS,
                () => {
                    this.debounceTimeoutId = undefined;
                    this.evaluateAutoOnlineSearch(trimmed);
                    return GLib.SOURCE_REMOVE;
                }
            );
        }
    }

    private evaluateAutoOnlineSearch(query: string): void {
        if (this.entry.text.trim() !== query) return;

        if (this.localFilterModel.get_pending() > 0) {
            this.pendingAutoQuery = query;
            return;
        }

        if (!this.hasStrongLocalMatch(query)) {
            this.runOnlineSearch(query);
        }
    }

    // Skip automatic online lookups when a clear local city match already exists;
    // pressing Enter still triggers a manual online search.
    private hasStrongLocalMatch(query: string): boolean {
        const normalizedQuery = Util.normalizeCasefoldAndUnaccent(query);
        if (!normalizedQuery) return false;

        const count = this.localFilterModel.get_n_items();
        for (let i = 0; i < count; i++) {
            const item = this.localFilterModel.get_item(i);
            if (!(item instanceof GWeather.Location)) continue;
            if (item.get_level() !== GWeather.LocationLevel.CITY) continue;

            const normalizedName = Util.normalizeCasefoldAndUnaccent(
                item.get_name()
            );
            if (!normalizedName) continue;

            if (
                normalizedName === normalizedQuery ||
                normalizedName.startsWith(`${normalizedQuery} `) ||
                normalizedName.startsWith(`${normalizedQuery},`) ||
                normalizedName.startsWith(`${normalizedQuery}/`) ||
                normalizedName.startsWith(`${normalizedQuery}-`)
            ) {
                return true;
            }
        }

        return false;
    }

    private filterOutLocalDuplicates(
        onlineResults: SearchResult[]
    ): SearchResult[] {
        if (onlineResults.length === 0) return onlineResults;

        const localCount = this.localFilterModel.get_n_items();
        const localEntries: {
            nameNorm: string;
            countryNorm: string;
            coords?: [number, number];
        }[] = [];

        for (let i = 0; i < localCount; i++) {
            const item = this.localFilterModel.get_item(i);
            if (!(item instanceof GWeather.Location)) continue;

            const [localName, localCountry = ''] = Util.getNameAndCountry(item);
            localEntries.push({
                nameNorm: Util.normalizeCasefoldAndUnaccent(localName),
                countryNorm: Util.normalizeCasefoldAndUnaccent(localCountry),
                coords: item.has_coords() ? item.get_coords() : undefined,
            });
        }

        if (localEntries.length === 0) return onlineResults;

        return onlineResults.filter(candidate => {
            const candidateName = Util.normalizeCasefoldAndUnaccent(
                candidate.name
            );
            const candidateSubtitleNorm = Util.normalizeCasefoldAndUnaccent(
                candidate.countryName
            );

            return !localEntries.some(local => {
                if (local.coords) {
                    const [lat, lon] = local.coords;
                    const dist = Util.distanceKm(
                        lat,
                        lon,
                        candidate.latitude,
                        candidate.longitude
                    );

                    if (dist < EXACT_COORD_DUPLICATE_KM) return true;
                    if (
                        dist < NAME_COORD_DUPLICATE_KM &&
                        Util.areRelatedLocationNames(
                            local.nameNorm,
                            candidateName
                        )
                    ) {
                        return true;
                    }
                    return false;
                }

                return (
                    local.nameNorm === candidateName &&
                    Boolean(local.countryNorm) &&
                    candidateSubtitleNorm.includes(local.countryNorm)
                );
            });
        });
    }

    private getLocalMatchLocations(nameNorm: string): GWeather.Location[] {
        const count = this.localFilterModel.get_n_items();
        if (count > 100) return [];

        const matches: GWeather.Location[] = [];
        for (let i = 0; i < count; i++) {
            const item = this.localFilterModel.get_item(i);
            if (!(item instanceof GWeather.Location)) continue;
            if (
                Util.normalizeCasefoldAndUnaccent(item.get_name()) === nameNorm
            ) {
                matches.push(item);
            }
        }
        return matches;
    }

    private getOnlineSiblings(
        nameNorm: string,
        exclude?: SearchResult
    ): Util.DisambiguationSibling[] {
        const siblings: Util.DisambiguationSibling[] = [];
        const count = this.onlineResultsStore.get_n_items();
        for (let i = 0; i < count; i++) {
            const item = this.onlineResultsStore.get_item(i);
            if (!(item instanceof SearchResult) || item === exclude) continue;
            if (Util.normalizeCasefoldAndUnaccent(item.name) !== nameNorm) {
                continue;
            }
            siblings.push({
                nameNorm,
                regionSubtitleNorm: item.regionSubtitleNorm,
                nearestCity: item.nearestCity,
                coords: [item.latitude, item.longitude],
            });
        }
        return siblings;
    }

    private bindRow(row: LocationRow, item: unknown): void {
        if (item instanceof SearchResult) {
            const nameNorm = Util.normalizeCasefoldAndUnaccent(item.name);
            let countryName = item.countryName;

            // If online search returned a single hit in a region that also exists locally,
            // add a nearby-city or coordinate hint so both rows remain distinguishable.
            if (
                Util.normalizeCasefoldAndUnaccent(countryName) ===
                item.regionSubtitleNorm
            ) {
                const localCollisions = this.getLocalMatchLocations(
                    nameNorm
                ).filter(local => {
                    const [, localSubtitle = ''] = Util.getNameAndCountry(
                        local,
                        true
                    );
                    return (
                        Util.normalizeCasefoldAndUnaccent(localSubtitle) ===
                        item.regionSubtitleNorm
                    );
                });

                if (localCollisions.length > 0 && item.nearestCity) {
                    const hint = Util.formatNearCity(item.nearestCity);
                    countryName = countryName
                        ? `${hint}, ${countryName}`
                        : hint;
                }
            }

            row.name = item.name;
            row.countryName = countryName;
            row.details = item.details;
            return;
        }

        if (item instanceof GWeather.Location) {
            const nameNorm = Util.normalizeCasefoldAndUnaccent(item.get_name());
            const localMatches = this.getLocalMatchLocations(nameNorm);
            const extraSiblings = this.getOnlineSiblings(nameNorm);
            if (
                localMatches.length === 0 &&
                extraSiblings.length === 0 &&
                locationListModel.isDuplicateName(nameNorm)
            ) {
                extraSiblings.push({
                    nameNorm,
                    regionSubtitleNorm: '__database_duplicate__',
                });
            }

            const [name, countryName = ''] =
                Util.getLocationDisplayForLocations(
                    item,
                    localMatches,
                    extraSiblings
                );

            row.name = name;
            row.countryName = countryName;
            row.details = Util.getLocationDetailsParams(item);
            return;
        }

        row.name = '';
        row.countryName = '';
        row.details = undefined;
    }

    private refreshBoundRows(): void {
        for (const [row, item] of this.boundRows) {
            this.bindRow(row, item);
        }
    }

    private runOnlineSearch(query: string): void {
        this.cancelOnlineRequest();

        const searchId = ++this.activeSearchId;
        this.activeOnlineQuery = query;
        this._searchStatus = 'loading';
        this.emit('search-state-changed');

        // Cache hits invoke onSuccess synchronously before search() returns the handle.
        let synchronousDone = false;
        const handle = this.onlineProvider.search(query, {
            onSuccess: (results: SearchResult[]): void => {
                if (searchId !== this.activeSearchId) return;
                synchronousDone = true;
                this.activeSearchHandle = undefined;
                this.activeOnlineQuery = undefined;

                if (this.entry.text.trim() !== query) {
                    this._searchStatus = 'idle';
                    this.emit('search-state-changed');
                    return;
                }

                const deduped = this.filterOutLocalDuplicates(results);
                this._onlineSearchedQuery = query;
                this._searchStatus = 'success';
                this.onlineResultsStore.splice(
                    0,
                    this.onlineResultsStore.get_n_items(),
                    deduped
                );
                this.refreshBoundRows();
                this.emit('search-state-changed');
            },
            onError: (error: Error): void => {
                if (searchId !== this.activeSearchId) return;
                synchronousDone = true;
                this.activeSearchHandle = undefined;
                this.activeOnlineQuery = undefined;

                console.error(error);
                this._searchStatus = 'error';
                this.emit('search-state-changed');
            },
        });
        if (!synchronousDone && searchId === this.activeSearchId) {
            this.activeSearchHandle = handle;
        }
    }

    private clearDebounceTimer(): void {
        if (this.debounceTimeoutId !== undefined) {
            GLib.source_remove(this.debounceTimeoutId);
            this.debounceTimeoutId = undefined;
        }
    }

    private cancelOnlineRequest(): void {
        this.activeSearchId++;
        if (this.activeSearchHandle) {
            this.activeSearchHandle.cancel();
            this.activeSearchHandle = undefined;
        }
        this.activeOnlineQuery = undefined;
    }
}

LocationSearchEntry.set_layout_manager_type(Gtk.BinLayout.$gtype);
