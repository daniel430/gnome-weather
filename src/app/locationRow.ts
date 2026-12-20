import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import * as Util from '../misc/util.js';

export class LocationDetailsBox extends Gtk.Box {
    private detailsGrid: Gtk.Grid;
    private mapButton: Gtk.Button;
    private _coordinates?: [number, number];

    static {
        GObject.registerClass(
            {
                Signals: {
                    'map-opened': {},
                },
            },
            this
        );
    }

    public constructor() {
        super({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
        });

        this.detailsGrid = new Gtk.Grid({
            column_spacing: 12,
            row_spacing: 4,
            visible: false,
        });

        const mapBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 6,
            halign: Gtk.Align.CENTER,
        });
        mapBox.append(
            new Gtk.Image({
                icon_name: 'mark-location-symbolic',
            })
        );
        mapBox.append(
            new Gtk.Label({
                label: Util.getOpenInMapsTooltip(),
            })
        );

        this.mapButton = new Gtk.Button({
            halign: Gtk.Align.START,
            margin_top: 2,
            visible: false,
            child: mapBox,
        });
        this.mapButton.add_css_class('open-map-button');
        this.mapButton.connect('clicked', () => {
            if (!this._coordinates) return;
            const [lat, lon] = this._coordinates;
            this.emit('map-opened');
            Util.openLocationInMap(lat, lon);
        });

        this.append(this.detailsGrid);
        this.append(this.mapButton);
    }

    public setDetails(
        details: Util.LocationDetailsParams | undefined,
        subtitle?: string
    ): boolean {
        let child = this.detailsGrid.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this.detailsGrid.remove(child);
            child = next;
        }

        if (!details) {
            this.detailsGrid.visible = false;
            this._coordinates = undefined;
            this.mapButton.visible = false;
            return false;
        }

        const rows = Util.getLocationDetailRows(details, subtitle);
        rows.forEach((entry, rowIndex) => {
            const keyLabel = new Gtk.Label({
                label: entry.label,
                halign: Gtk.Align.START,
                valign: Gtk.Align.START,
                xalign: 0,
            });
            keyLabel.add_css_class('caption');
            keyLabel.add_css_class('dim-label');

            const valueLabel = new Gtk.Label({
                label: entry.value,
                halign: Gtk.Align.START,
                valign: Gtk.Align.START,
                xalign: 0,
                wrap: true,
                max_width_chars: 26,
                selectable: true,
            });
            valueLabel.add_css_class('caption');
            if (entry.numeric) {
                valueLabel.add_css_class('numeric');
            }

            this.detailsGrid.attach(keyLabel, 0, rowIndex, 1, 1);
            this.detailsGrid.attach(valueLabel, 1, rowIndex, 1, 1);
        });
        this.detailsGrid.visible = rows.length > 0;

        let hasCoordinates = false;
        if (
            details.latitude !== undefined &&
            details.longitude !== undefined &&
            Number.isFinite(details.latitude) &&
            Number.isFinite(details.longitude)
        ) {
            this._coordinates = [details.latitude, details.longitude];
            this.mapButton.visible = true;
            hasCoordinates = true;
        } else {
            this._coordinates = undefined;
            this.mapButton.visible = false;
        }

        return rows.length > 0 || hasCoordinates;
    }

    public focusDefault(): void {
        let child = this.detailsGrid.get_first_child();
        while (child) {
            if (child instanceof Gtk.Label && child.selectable) {
                child.select_region(0, 0);
            }
            child = child.get_next_sibling();
        }

        if (this.mapButton.visible) {
            this.mapButton.grab_focus();
        }
    }
}

export class LocationDetailsPopover extends Gtk.Popover {
    private titleLabel: Gtk.Label;
    private detailsBox: LocationDetailsBox;
    private _focusIdleId = 0;

    static {
        GObject.registerClass(this);
    }

    public constructor() {
        super({
            has_arrow: true,
        });

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 6,
            margin_bottom: 6,
            margin_start: 6,
            margin_end: 6,
        });

        this.titleLabel = new Gtk.Label({
            halign: Gtk.Align.START,
            wrap: true,
            max_width_chars: 32,
            xalign: 0,
        });
        this.titleLabel.add_css_class('heading');

        this.detailsBox = new LocationDetailsBox();
        this.detailsBox.connect('map-opened', () => {
            this.popdown();
        });

        box.append(this.titleLabel);
        box.append(this.detailsBox);
        this.set_child(box);

        this.connect('show', () => {
            this.clearFocusIdle();
            this._focusIdleId = GLib.idle_add(
                GLib.PRIORITY_DEFAULT_IDLE,
                () => {
                    this._focusIdleId = 0;
                    if (this.visible) {
                        this.detailsBox.focusDefault();
                    }
                    return GLib.SOURCE_REMOVE;
                }
            );
        });

        this.connect('closed', () => {
            this.clearFocusIdle();
        });
    }

    public vfunc_unroot(): void {
        this.clearFocusIdle();
        super.vfunc_unroot();
    }

    private clearFocusIdle(): void {
        if (this._focusIdleId !== 0) {
            GLib.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
    }

    public setDetails(details: Util.LocationDetailsParams | undefined): void {
        if (!details) {
            this.popdown();
            this.titleLabel.label = '';
            this.detailsBox.setDetails(undefined);
            return;
        }

        this.titleLabel.label = details.name;
        this.detailsBox.setDetails(details);
    }
}

export class LocationRow extends Gtk.Box {
    declare private _label: Gtk.Label;
    declare private _countryLabel: Gtk.Label;
    declare private _detailsToggleButton: Gtk.ToggleButton;
    declare private _endSlotStack: Gtk.Stack;
    declare private _endSlotEmpty: Gtk.Box;
    declare private _locationIcon: Gtk.Image;
    declare private _removeButton: Gtk.Button;
    declare private _detailsRevealer: Gtk.Revealer;
    declare private _detailsContainer: Gtk.Box;

    private _detailsBox: LocationDetailsBox;
    private _countryName = '';
    private _details?: Util.LocationDetailsParams;
    private _isSelected = false;
    private _isRemovable = false;
    private _reserveActionSpace = false;
    private _hasDetails = false;
    private _expanded = false;
    private _scrollTickId = 0;
    private _scrollIdleId = 0;

    static {
        GObject.registerClass(
            {
                Template: GLib.Uri.resolve_relative(
                    import.meta.url,
                    './locationRow.ui',
                    0
                ),
                InternalChildren: [
                    'label',
                    'countryLabel',
                    'detailsToggleButton',
                    'endSlotStack',
                    'endSlotEmpty',
                    'locationIcon',
                    'removeButton',
                    'detailsRevealer',
                    'detailsContainer',
                ],
                Signals: {
                    remove: {},
                    'expanded-changed': {},
                },
            },
            this
        );
    }

    public constructor({
        name,
        countryName,
        isSelected = false,
        isCurrentLocation = false,
        isRemovable = false,
        reserveActionSpace = false,
        details,
    }: {
        name: string;
        countryName: string;
        isSelected?: boolean;
        isCurrentLocation?: boolean;
        isRemovable?: boolean;
        reserveActionSpace?: boolean;
        details?: Util.LocationDetailsParams;
    }) {
        super({widthRequest: 320});

        this.add_css_class('location-row');

        this._detailsBox = new LocationDetailsBox();
        this._detailsContainer.append(this._detailsBox);

        // Prevent clicks inside the expanded detail area from activating the row.
        const detailsClick = new Gtk.GestureClick();
        detailsClick.connect('pressed', () => {
            detailsClick.set_state(Gtk.EventSequenceState.CLAIMED);
        });
        this._detailsContainer.add_controller(detailsClick);

        const removeTooltip = Util.getRemoveLocationTooltip();
        this._removeButton.tooltip_text = removeTooltip;
        this._removeButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [removeTooltip]
        );

        const currentLocationTooltip = Util.getCurrentLocationTooltip();
        this._locationIcon.tooltip_text = currentLocationTooltip;
        this._locationIcon.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [currentLocationTooltip]
        );

        this.syncDetailsToggleAccessibility();

        this.name = name;
        this.countryName = countryName;
        this.isSelected = isSelected;
        this.isCurrentLocation = isCurrentLocation;
        this._isRemovable = isRemovable;
        this._reserveActionSpace = reserveActionSpace;
        this.updateEndSlot();
        this.details = details;
    }

    public set name(name: string) {
        this._label.label = name;
    }

    public set countryName(name: string) {
        this._countryName = name;
        this._countryLabel.label = name;
        if (this._details !== undefined) {
            this.refreshDetails();
        }
    }

    public set isCurrentLocation(is: boolean) {
        this._locationIcon.visible = is;
    }

    public set isSelected(is: boolean) {
        this._isSelected = is;
        this.syncRowStateClass('active-location', is);
    }

    public set isRemovable(is: boolean) {
        this._isRemovable = is;
        this.updateEndSlot();
    }

    public set reserveActionSpace(reserve: boolean) {
        this._reserveActionSpace = reserve;
        this.updateEndSlot();
    }

    public get expanded(): boolean {
        return this._expanded;
    }

    public set expanded(expanded: boolean) {
        const next = expanded && this._hasDetails;
        if (this._expanded === next) return;

        this._expanded = next;
        this._detailsRevealer.reveal_child = next;
        this.syncRowStateClass('expanded-location', next);
        this.syncDetailsToggleAccessibility();

        if (this._detailsToggleButton.active !== next) {
            this._detailsToggleButton.active = next;
        }

        if (next) {
            this.scheduleScrollIntoView();
        } else {
            this.stopScrollTracking();
        }
    }

    private syncDetailsToggleAccessibility(): void {
        const label = this._expanded
            ? Util.getHideLocationDetailsTooltip()
            : Util.getShowLocationDetailsTooltip();
        this._detailsToggleButton.tooltip_text = label;
        this._detailsToggleButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [label]
        );
        this._detailsToggleButton.update_state(
            [Gtk.AccessibleState.EXPANDED],
            [this._expanded]
        );
    }

    public set details(details: Util.LocationDetailsParams | undefined) {
        this._details = details;
        this.refreshDetails();
    }

    private refreshDetails(): void {
        const hasDetails = this._detailsBox.setDetails(
            this._details,
            this._countryName
        );
        this._hasDetails = hasDetails;
        this._detailsToggleButton.visible = hasDetails;
        if (!hasDetails) {
            this.expanded = false;
        }
    }

    public vfunc_root(): void {
        super.vfunc_root();
        this.syncRowStateClass('active-location', this._isSelected);
        this.syncRowStateClass('expanded-location', this._expanded);
    }

    public vfunc_unroot(): void {
        this.stopScrollTracking();
        super.vfunc_unroot();
    }

    private getRowContainer(): Gtk.Widget | null {
        const listBoxRow = this.get_ancestor(Gtk.ListBoxRow.$gtype);
        if (listBoxRow instanceof Gtk.ListBoxRow) {
            return listBoxRow;
        }
        return this.get_parent();
    }

    private syncRowStateClass(className: string, active: boolean): void {
        const container = this.getRowContainer();
        if (active) {
            this.add_css_class(className);
            container?.add_css_class(className);
        } else {
            this.remove_css_class(className);
            container?.remove_css_class(className);
        }
    }

    private stopScrollTracking(): void {
        if (this._scrollTickId !== 0) {
            this.remove_tick_callback(this._scrollTickId);
            this._scrollTickId = 0;
        }
        if (this._scrollIdleId !== 0) {
            GLib.source_remove(this._scrollIdleId);
            this._scrollIdleId = 0;
        }
    }

    private scheduleScrollIntoView(): void {
        this.stopScrollTracking();

        const scheduleFinalPass = (): void => {
            if (this._scrollIdleId !== 0) return;
            this._scrollIdleId = GLib.idle_add(
                GLib.PRIORITY_DEFAULT_IDLE,
                () => {
                    this._scrollIdleId = 0;
                    if (this._expanded) {
                        this.scrollIntoView();
                    }
                    return GLib.SOURCE_REMOVE;
                }
            );
        };

        if (this._detailsRevealer.child_revealed) {
            scheduleFinalPass();
            return;
        }

        this._scrollTickId = this.add_tick_callback(() => {
            if (!this._expanded || !this.get_root()) {
                this._scrollTickId = 0;
                return GLib.SOURCE_REMOVE;
            }

            this.scrollIntoView();

            if (this._detailsRevealer.child_revealed) {
                this._scrollTickId = 0;
                scheduleFinalPass();
                return GLib.SOURCE_REMOVE;
            }

            return GLib.SOURCE_CONTINUE;
        });
    }

    private scrollIntoView(): void {
        const scrollWindow = this.get_ancestor(Gtk.ScrolledWindow.$gtype);
        if (!(scrollWindow instanceof Gtk.ScrolledWindow)) return;

        const viewport = scrollWindow.get_child();
        const vadj = scrollWindow.vadjustment;
        if (!viewport || !vadj) return;

        const container = this.getRowContainer();
        const rowWidget =
            container && container !== viewport ? container : this;

        const [ok, bounds] = rowWidget.compute_bounds(viewport);
        if (!ok) return;

        const viewHeight =
            vadj.page_size > 0 ? vadj.page_size : viewport.get_height();
        if (viewHeight <= 0) return;

        const top = bounds.get_y();
        const bottom = top + bounds.get_height();
        const maxScroll = Math.max(vadj.lower, vadj.upper - vadj.page_size);

        if (top < 0) {
            vadj.value = Math.max(vadj.lower, vadj.value + top);
        } else if (bottom > viewHeight) {
            const maxDelta = Math.max(0, top);
            const delta = Math.min(bottom - viewHeight, maxDelta);
            if (delta > 0.5) {
                vadj.value = Math.min(maxScroll, vadj.value + delta);
            }
        }
    }

    private updateEndSlot(): void {
        const shouldShowSlot = this._reserveActionSpace || this._isRemovable;
        this._endSlotStack.visible = shouldShowSlot;
        if (!shouldShowSlot) return;

        if (this._isRemovable) {
            this._endSlotStack.set_visible_child(this._removeButton);
        } else {
            this._endSlotStack.set_visible_child(this._endSlotEmpty);
        }
    }

    public _onDetailsToggled(): void {
        const active = this._detailsToggleButton.active;
        if (this._expanded === active) return;

        this.expanded = active;
        this.emit('expanded-changed');
    }

    public _onRemoveClicked(): void {
        this.emit('remove');
    }
}
