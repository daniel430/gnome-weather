// -*- Mode: js; indent-tabs-mode: nil; c-basic-offset: 4; tab-width: 4 -*-
//
// Copyright (c) 2012 Giovanni Campagna <scampa.giovanni@gmail.com>
//               2014 Saurabh Patel <srp201201051@gmail.com>
//
// Gnome Weather is free software; you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by the
// Free Software Foundation; either version 2 of the License, or (at your
// option) any later version.
//
// Gnome Weather is distributed in the hope that it will be useful, but
// WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
// for more details.
//
// You should have received a copy of the GNU General Public License along
// with Gnome Weather; if not, write to the Free Software Foundation,
// Inc., 51 Franklin St, Fifth Floor, Boston, MA  02110-1301  USA

import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GWeather from 'gi://GWeather?version=4.0';
import Gio from 'gi://Gio';

import * as Util from '../misc/util.js';
import {LocationRow} from './locationRow.js';
import {LocationSearchEntry, MIN_ONLINE_QUERY_LENGTH} from './entry.js';
import {MainWindow} from './window.js';
import {WeatherApplication} from './application.js';
import {WorldModel} from '../shared/world.js';

type ListBoxRowWithInfo = Gtk.ListBoxRow & {
    _info?: GWeather.Info;
};

export class WorldContentView extends Gtk.Popover {
    private _searchListView: Gtk.ListView;
    private _searchListScrollWindow: Gtk.ScrolledWindow;
    private _searchResultsPage: Gtk.Box;
    private _searchStatusBox: Gtk.Box;
    private _searchStatusSpinner: Gtk.Spinner;
    private _searchStatusLabel: Gtk.Label;
    private _searchContentStack: Gtk.Stack;
    private _searchLoadingBox: Gtk.Box;
    private _searchLoadingSpinner: Gtk.Spinner;
    private _searchEmptyBox: Gtk.Box;
    private _searchEmptyIcon: Gtk.Image;
    private _searchEmptyTitle: Gtk.Label;
    private _searchEmptySubtitle: Gtk.Label;
    private _searchOnlineRetryButton: Gtk.Button;
    private _window?: MainWindow;
    private _listboxScrollWindow: Gtk.ScrolledWindow;
    private _listbox: Gtk.ListBox;
    private _locationEntry: LocationSearchEntry;
    private _stackPopover: Gtk.Stack;

    public model: WorldModel;

    static {
        GObject.registerClass(this);
    }

    public constructor(
        application: WeatherApplication,
        window?: MainWindow,
        {
            align,
            ...params
        }: {
            align?: Gtk.Align;
            params?: Partial<Gtk.Popover.ConstructorProps>;
        } = {}
    ) {
        super({
            ...params,
            hexpand: false,
            halign: align,
            vexpand: false,
            hasArrow: false,
        });

        this.add_css_class('weather-popover');
        this.add_css_class('menu');

        this.update_property([Gtk.AccessibleProperty.LABEL], [_('World view')]);
        const builder = new Gtk.Builder();
        builder.add_from_resource('/org/gnome/Weather/places-popover.ui');

        const box: Gtk.Box = builder.get_object('popoverBox');
        this.set_child(box);

        this._searchListView = builder.get_object('search-list-view');
        this._searchListScrollWindow = builder.get_object(
            'search-list-scroll-window'
        );
        this._searchResultsPage = builder.get_object('search-results-page');
        this._searchStatusBox = builder.get_object('search-status-box');
        this._searchStatusSpinner = builder.get_object('search-status-spinner');
        this._searchStatusLabel = builder.get_object('search-status-label');
        this._searchContentStack = builder.get_object('search-content-stack');
        this._searchLoadingBox = builder.get_object('search-loading-box');
        this._searchLoadingSpinner = builder.get_object(
            'search-loading-spinner'
        );
        this._searchEmptyBox = builder.get_object('search-empty-box');
        this._searchEmptyIcon = builder.get_object('search-empty-icon');
        this._searchEmptyTitle = builder.get_object('search-empty-title');
        this._searchEmptySubtitle = builder.get_object('search-empty-subtitle');
        this._searchOnlineRetryButton = builder.get_object(
            'search-online-retry-button'
        );

        this.model = application.model;
        this._window = window;

        this._listboxScrollWindow = builder.get_object(
            'locations-list-scroll-window'
        );
        this._listbox = builder.get_object('locations-list-box');
        this._listbox.bind_model(
            this.model as unknown as Gio.ListModel<GWeather.Info>,
            info => {
                return this.buildLocation(this.model, info);
            }
        );

        this._locationEntry = builder.get_object('location-entry');

        this._locationEntry.setListView(this._searchListView);
        this._locationEntry.connect('search-state-changed', () => {
            this.updateSearchState();
        });
        this._searchOnlineRetryButton.connect('clicked', () => {
            this._locationEntry.triggerOnlineSearch();
        });
        this._locationEntry.connect(
            'notify::location',
            (entry: LocationSearchEntry) => {
                const location = entry.location;
                entry.text = '';

                this.locationChanged(location);

                this._stackPopover.set_visible_child(this._listboxScrollWindow);

                // Defer the popdown to allow the stack to re-render
                imports.mainloop.idle_add(() => {
                    this.popdown();
                    return false;
                });
            }
        );

        this.connect('show', () => {
            this._locationEntry.grab_focus();
        });

        this.connect('closed', () => {
            this.collapseAllRows();
        });

        this._listbox.connect('row-activated', (_, row: ListBoxRowWithInfo) => {
            if (row._info) this.model.setSelectedLocation(row._info);

            // Defer the popdown to allow the stack to re-render
            imports.mainloop.idle_add(() => {
                this.popdown();
                return false;
            });
        });

        this.model.connect(
            'selected-location-changed',
            (_, info: GWeather.Info) => {
                this._window?.showInfo(info);
            }
        );

        this._stackPopover = builder.get_object('popover-stack');
        this._stackPopover.set_visible_child(this._listboxScrollWindow);
    }

    public vfunc_unroot(): void {
        // @ts-expect-error ts-for-gir says undefined when it should be null
        this._listbox.bind_model(null, null);

        this._window = undefined;

        super.vfunc_unroot();
    }

    public refilter(): void {
        this._listbox.invalidate_filter();
    }

    private updateSearchState(): void {
        const trimmed = this._locationEntry.text.trim();
        if (!trimmed) {
            this._stackPopover.set_visible_child(this._listboxScrollWindow);
            this._searchLoadingSpinner.spinning = false;
            this._searchStatusSpinner.spinning = false;
            return;
        }

        this._stackPopover.set_visible_child(this._searchResultsPage);

        const count = this._locationEntry.resultCount;
        const status = this._locationEntry.searchStatus;
        const isPending = this._locationEntry.isLocalFilterPending;
        const hasSearchedOnline =
            this._locationEntry.hasSearchedOnlineForCurrentQuery;

        if (count > 0) {
            this._searchContentStack.set_visible_child(
                this._searchListScrollWindow
            );
            this._searchLoadingSpinner.spinning = false;

            if (status === 'loading') {
                this._searchStatusBox.visible = true;
                this._searchStatusSpinner.visible = true;
                this._searchStatusSpinner.spinning = true;
                this._searchStatusLabel.label = _('Searching online…');
            } else if (status === 'error') {
                this._searchStatusBox.visible = true;
                this._searchStatusSpinner.visible = false;
                this._searchStatusSpinner.spinning = false;
                this._searchStatusLabel.label = _('Online search unavailable');
            } else {
                this._searchStatusBox.visible = false;
                this._searchStatusSpinner.spinning = false;
            }
            return;
        }

        this._searchStatusBox.visible = false;
        this._searchStatusSpinner.spinning = false;

        if (status === 'loading') {
            this._searchContentStack.set_visible_child(this._searchLoadingBox);
            this._searchLoadingSpinner.spinning = true;
        } else if (isPending) {
            this._searchLoadingSpinner.spinning = false;
            this._searchContentStack.set_visible_child(
                this._searchListScrollWindow
            );
        } else if (status === 'error') {
            this._searchLoadingSpinner.spinning = false;
            this._searchContentStack.set_visible_child(this._searchEmptyBox);
            this._searchEmptyIcon.icon_name = 'network-offline-symbolic';
            this._searchEmptyTitle.label = _('Online search unavailable');
            this._searchEmptySubtitle.label = _(
                'Check your internet connection and try again.'
            );
            this._searchOnlineRetryButton.visible = true;
        } else {
            this._searchLoadingSpinner.spinning = false;
            this._searchContentStack.set_visible_child(this._searchEmptyBox);
            this._searchEmptyIcon.icon_name = 'edit-find-symbolic';
            this._searchEmptyTitle.label = _('No locations found');
            this._searchEmptySubtitle.label =
                trimmed.length < MIN_ONLINE_QUERY_LENGTH
                    ? _('Type at least two characters to search online.')
                    : _('Try a different search term.');
            this._searchOnlineRetryButton.visible =
                trimmed.length >= MIN_ONLINE_QUERY_LENGTH && !hasSearchedOnline;
        }
    }

    private locationChanged(location?: GWeather.Location): void {
        if (location) {
            const info = this.model.addNewLocation(location);
            this._window?.showInfo(info);
        }
    }

    private buildLocation(
        model: WorldModel,
        info: GWeather.Info
    ): ListBoxRowWithInfo | LocationRow {
        if (!info) return new LocationRow({name: '', countryName: ''});

        const location = info.location;
        const allLocations = model.getAll().map(item => item.location);

        const [name, countryName = ''] = Util.getLocationDisplayForLocations(
            location,
            allLocations
        );

        const isSelected = model.isSelectedLocation(info);
        const isCurrentLocation = model.isCurrentLocation(info);
        const grid = new LocationRow({
            name,
            countryName,
            isSelected,
            isCurrentLocation,
            isRemovable: !isSelected && !isCurrentLocation,
            reserveActionSpace: true,
            details: Util.getLocationDetailsParams(location),
        });

        grid.connect('remove', () => {
            model.removeLocation(info);
        });

        grid.connect('expanded-changed', () => {
            if (grid.expanded) {
                this.collapseAllRows(grid);
            }
        });

        const row: ListBoxRowWithInfo = new Gtk.ListBoxRow({child: grid});
        row._info = info;
        return row;
    }

    private collapseAllRows(exceptRow?: LocationRow): void {
        let child = this._listbox.get_first_child();
        while (child) {
            if (child instanceof Gtk.ListBoxRow) {
                const rowChild = child.get_child();
                if (rowChild instanceof LocationRow && rowChild !== exceptRow) {
                    rowChild.expanded = false;
                }
            }
            child = child.get_next_sibling();
        }
    }
}
