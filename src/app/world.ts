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

import GLib from 'gi://GLib';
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

const UNDO_TIMEOUT_SECONDS = 6;
const ROW_TRANSITION_MS = 150;

type ListBoxRowWithInfo = Gtk.ListBoxRow & {
    _info?: GWeather.Info;
    _locationRow?: LocationRow;
    _revealer?: Gtk.Revealer;
};

interface RemovedLocationUndo {
    name: string;
    location: GWeather.Location;
    wasSelected: boolean;
    infoListIndex: number;
}

interface PendingRowRemoval {
    info: GWeather.Info;
    name: string;
    location: GWeather.Location;
    wasSelected: boolean;
    infoListIndex: number;
    removedIndex: number;
    hadFocus: boolean;
    undoShown: boolean;
    revealer: Gtk.Revealer;
    notifyId: number;
    timeoutId: number;
}

interface PendingRowReveal {
    revealer: Gtk.Revealer;
    row: LocationRow;
    idleId: number;
}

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
    private _undoRevealer: Gtk.Revealer;
    private _undoLabel: Gtk.Label;
    private _undoButton: Gtk.Button;
    private _undoTimeoutId = 0;
    private _focusIdleId = 0;
    private _removedUndo?: RemovedLocationUndo;
    private _pendingRemoval?: PendingRowRemoval;
    private _animatingRestoreLocation?: GWeather.Location;
    private _pendingReveal?: PendingRowReveal;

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
            this.commitPendingRemoval();
            this.finishPendingReveal();
            this.collapseAllRows();
            this.dismissUndo();
            this.clearFocusIdle();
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

        this._undoRevealer = builder.get_object('undo-revealer');
        this._undoLabel = builder.get_object('undo-label');
        this._undoButton = builder.get_object('undo-button');
        this._undoButton.connect('clicked', () => {
            this.undoLastRemoval();
        });
    }

    public vfunc_unroot(): void {
        this.cancelPendingRemoval();
        this.finishPendingReveal();
        this.dismissUndo();
        this.clearFocusIdle();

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
            this._undoRevealer.reveal_child = Boolean(this._removedUndo);
            return;
        }

        this._undoRevealer.reveal_child = false;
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
            this.commitPendingRemoval();
            this.finishPendingReveal();
            this.dismissUndo();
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
            isRemovable: !isCurrentLocation,
            reserveActionSpace: true,
            details: Util.getLocationDetailsParams(location),
        });

        const shouldAnimateReveal = Boolean(
            this._animatingRestoreLocation &&
                location.equal(this._animatingRestoreLocation)
        );
        if (shouldAnimateReveal) {
            this._animatingRestoreLocation = undefined;
            grid.add_css_class('entering');
        }

        const revealer = new Gtk.Revealer({
            reveal_child: !shouldAnimateReveal,
            transition_type: Gtk.RevealerTransitionType.SLIDE_DOWN,
            transition_duration: ROW_TRANSITION_MS,
            child: grid,
        });

        const row: ListBoxRowWithInfo = new Gtk.ListBoxRow({child: revealer});
        row._info = info;
        row._locationRow = grid;
        row._revealer = revealer;

        if (shouldAnimateReveal) {
            this.finishPendingReveal();
            const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                if (this._pendingReveal?.revealer !== revealer) {
                    return GLib.SOURCE_REMOVE;
                }
                this._pendingReveal = undefined;
                grid.remove_css_class('entering');
                revealer.reveal_child = true;
                return GLib.SOURCE_REMOVE;
            });
            this._pendingReveal = {revealer, row: grid, idleId};
        }

        grid.connect('remove', () => {
            if (this._pendingRemoval?.info === info) return;

            const focusWidget = this.get_root()?.get_focus();
            const hadFocus = Boolean(
                focusWidget &&
                    (focusWidget === row || focusWidget.is_ancestor(row))
            );
            const removal: Omit<
                PendingRowRemoval,
                'revealer' | 'notifyId' | 'timeoutId'
            > = {
                info,
                name,
                location,
                wasSelected: isSelected,
                infoListIndex: model.getInfoListIndex(info),
                removedIndex: this.getRowIndex(row),
                hadFocus,
                undoShown: false,
            };

            // If another row is already collapsing, commit it first and then
            // remove this row immediately so neither click is dropped.
            if (this._pendingRemoval) {
                this.commitPendingRemoval();
                this.executeRemoval(removal);
                return;
            }

            row.activatable = false;
            row.selectable = false;
            row.sensitive = false;
            grid.add_css_class('removing');

            const notifyId = revealer.connect('notify::child-revealed', () => {
                if (!revealer.child_revealed) {
                    this.commitPendingRemoval();
                }
            });
            const timeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                ROW_TRANSITION_MS + 100,
                () => {
                    this.commitPendingRemoval();
                    return GLib.SOURCE_REMOVE;
                }
            );

            const showUndoImmediately = this.model.length > 1;
            this._pendingRemoval = {
                ...removal,
                undoShown: showUndoImmediately,
                revealer,
                notifyId,
                timeoutId,
            };
            if (showUndoImmediately) {
                this.showUndo(
                    name,
                    location,
                    isSelected,
                    removal.infoListIndex
                );
            }
            revealer.reveal_child = false;
        });

        grid.connect('expanded-changed', () => {
            if (grid.expanded) {
                this.collapseAllRows(grid);
            }
        });

        return row;
    }

    private executeRemoval(
        removal: Omit<PendingRowRemoval, 'revealer' | 'notifyId' | 'timeoutId'>
    ): void {
        this.finishPendingReveal();
        if (!this.model.removeLocation(removal.info)) {
            if (removal.undoShown) {
                this.dismissUndo();
            }
            return;
        }

        if (this.model.length === 0) {
            this.dismissUndo();
            this.popdown();
            this._window?.showRemovedLocationToast(
                removal.name,
                removal.location,
                removal.wasSelected,
                removal.infoListIndex
            );
            return;
        }

        if (!removal.undoShown) {
            this.showUndo(
                removal.name,
                removal.location,
                removal.wasSelected,
                removal.infoListIndex
            );
        }
        if (this.visible && removal.hadFocus && removal.removedIndex >= 0) {
            this.focusRowAtIndex(removal.removedIndex);
        }
    }

    private commitPendingRemoval(): void {
        const pending = this._pendingRemoval;
        if (!pending) return;

        this.cancelPendingRemoval();
        this.executeRemoval(pending);
    }

    private cancelPendingRemoval(): void {
        const pending = this._pendingRemoval;
        if (!pending) return;

        this._pendingRemoval = undefined;
        if (pending.notifyId !== 0) {
            pending.revealer.disconnect(pending.notifyId);
        }
        if (pending.timeoutId !== 0) {
            GLib.source_remove(pending.timeoutId);
        }
    }

    private finishPendingReveal(): void {
        const pending = this._pendingReveal;
        if (!pending) return;

        this._pendingReveal = undefined;
        if (pending.idleId !== 0) {
            GLib.source_remove(pending.idleId);
        }
        pending.row.remove_css_class('entering');
        pending.revealer.reveal_child = true;
    }

    private showUndo(
        name: string,
        location: GWeather.Location,
        wasSelected: boolean,
        infoListIndex: number
    ): void {
        this.clearUndoTimeout();
        this._removedUndo = {name, location, wasSelected, infoListIndex};
        /* TRANSLATORS: %s is replaced with the name of the removed location */
        this._undoLabel.label = _('Removed “%s”').format(name);
        this._undoRevealer.reveal_child = true;
        this._undoTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            UNDO_TIMEOUT_SECONDS,
            () => {
                this._undoTimeoutId = 0;
                this.dismissUndo();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    private undoLastRemoval(): void {
        const pending = this._removedUndo;
        if (!pending) return;

        const isSamePendingRemoval = Boolean(
            this._pendingRemoval &&
                this._pendingRemoval.location.equal(pending.location)
        );
        this.dismissUndo();
        this.commitPendingRemoval();
        if (isSamePendingRemoval) {
            this.dismissUndo();
        }
        this.finishPendingReveal();

        this._animatingRestoreLocation = Util.normalizeLocation(
            pending.location
        );
        try {
            this.model.restoreLocation(
                pending.location,
                pending.wasSelected,
                pending.infoListIndex
            );
        } finally {
            this._animatingRestoreLocation = undefined;
        }
    }

    private dismissUndo(): void {
        this.clearUndoTimeout();
        this._removedUndo = undefined;
        this._undoRevealer.reveal_child = false;
    }

    private clearUndoTimeout(): void {
        if (this._undoTimeoutId !== 0) {
            GLib.source_remove(this._undoTimeoutId);
            this._undoTimeoutId = 0;
        }
    }

    private clearFocusIdle(): void {
        if (this._focusIdleId !== 0) {
            GLib.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
    }

    private getRowIndex(targetRow: Gtk.ListBoxRow): number {
        let index = 0;
        let child = this._listbox.get_first_child();
        while (child) {
            if (child === targetRow) return index;
            if (child instanceof Gtk.ListBoxRow) {
                index++;
            }
            child = child.get_next_sibling();
        }
        return -1;
    }

    private focusRowAtIndex(index: number): void {
        this.clearFocusIdle();
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusIdleId = 0;
            const rows: Gtk.ListBoxRow[] = [];
            let child = this._listbox.get_first_child();
            while (child) {
                if (child instanceof Gtk.ListBoxRow) {
                    rows.push(child);
                }
                child = child.get_next_sibling();
            }

            if (rows.length > 0) {
                const target = rows[Math.min(index, rows.length - 1)];
                target.grab_focus();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    private collapseAllRows(exceptRow?: LocationRow): void {
        let child = this._listbox.get_first_child();
        while (child) {
            if (child instanceof Gtk.ListBoxRow) {
                const row: ListBoxRowWithInfo = child;
                const rowChild = row._locationRow;
                if (rowChild && rowChild !== exceptRow) {
                    rowChild.expanded = false;
                }
            }
            child = child.get_next_sibling();
        }
    }
}
