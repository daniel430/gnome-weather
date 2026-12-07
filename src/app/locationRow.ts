import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import * as Util from '../misc/util.js';

export class LocationDetailsPopover extends Gtk.Popover {
    private titleLabel: Gtk.Label;
    private detailsLabel: Gtk.Label;
    private mapButton: Gtk.Button;
    private _coordinates?: [number, number];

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

        this.detailsLabel = new Gtk.Label({
            halign: Gtk.Align.START,
            wrap: true,
            max_width_chars: 36,
            xalign: 0,
        });
        this.detailsLabel.add_css_class('caption');
        this.detailsLabel.add_css_class('dim-label');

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
            halign: Gtk.Align.FILL,
            margin_top: 4,
            visible: false,
            child: mapBox,
        });
        this.mapButton.connect('clicked', () => {
            if (!this._coordinates) return;
            const [lat, lon] = this._coordinates;
            this.popdown();
            Util.openLocationInMap(lat, lon);
        });

        box.append(this.titleLabel);
        box.append(this.detailsLabel);
        box.append(this.mapButton);
        this.set_child(box);
    }

    public setDetails(details: Util.LocationDetailsParams | undefined): void {
        if (!details) {
            this.popdown();
            this.titleLabel.label = '';
            this.detailsLabel.label = '';
            this.detailsLabel.visible = false;
            this._coordinates = undefined;
            this.mapButton.visible = false;
            return;
        }

        this.titleLabel.label = details.name;
        const bodyText = Util.formatLocationDetailBody(details);
        this.detailsLabel.label = bodyText;
        this.detailsLabel.visible = Boolean(bodyText);

        if (
            details.latitude !== undefined &&
            details.longitude !== undefined &&
            Number.isFinite(details.latitude) &&
            Number.isFinite(details.longitude)
        ) {
            this._coordinates = [details.latitude, details.longitude];
            this.mapButton.visible = true;
        } else {
            this._coordinates = undefined;
            this.mapButton.visible = false;
        }
    }
}

export class LocationRow extends Gtk.Box {
    declare private _label: Gtk.Label;
    declare private _countryLabel: Gtk.Label;
    declare private _infoButton: Gtk.MenuButton;
    declare private _locationIcon: Gtk.Image;
    declare private _currentIcon: Gtk.Image;
    declare private _removeButton: Gtk.Button;

    private _detailsPopover: LocationDetailsPopover;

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
                    'infoButton',
                    'locationIcon',
                    'currentIcon',
                    'removeButton',
                ],
                Signals: {
                    remove: {},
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
        details,
    }: {
        name: string;
        countryName: string;
        isSelected?: boolean;
        isCurrentLocation?: boolean;
        isRemovable?: boolean;
        details?: Util.LocationDetailsParams;
    }) {
        super({widthRequest: 320});

        this._detailsPopover = new LocationDetailsPopover();
        this._infoButton.set_popover(this._detailsPopover);

        const infoTooltip = Util.getLocationDetailsTooltipLabel();
        this._infoButton.tooltip_text = infoTooltip;
        this._infoButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [infoTooltip]
        );

        this.name = name;
        this.countryName = countryName;
        this.isSelected = isSelected;
        this.isCurrentLocation = isCurrentLocation;
        this.isRemovable = isRemovable;
        this.details = details;
    }

    public set name(name: string) {
        this._label.label = name;
    }

    public set countryName(name: string) {
        this._countryLabel.label = name;
    }

    public set isCurrentLocation(is: boolean) {
        this._locationIcon.visible = is;
    }

    public set isSelected(is: boolean) {
        this._currentIcon.visible = is;
    }

    public set isRemovable(is: boolean) {
        this._removeButton.visible = is;
    }

    public set details(details: Util.LocationDetailsParams | undefined) {
        this._detailsPopover.setDetails(details);
        this._infoButton.visible = details !== undefined;
    }

    public _onRemoveClicked(): void {
        this.emit('remove');
    }
}
