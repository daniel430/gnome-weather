import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';

import * as Util from '../misc/util.js';

export class LocationRow extends Gtk.Box {
    declare private _label: Gtk.Label;
    declare private _countryLabel: Gtk.Label;
    declare private _infoIcon: Gtk.Image;
    declare private _mapButton: Gtk.Button;
    declare private _locationIcon: Gtk.Image;
    declare private _currentIcon: Gtk.Image;
    declare private _removeButton: Gtk.Button;

    private _coordinates?: [number, number];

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
                    'infoIcon',
                    'mapButton',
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
        detailsTooltip,
        coordinates,
    }: {
        name: string;
        countryName: string;
        isSelected?: boolean;
        isCurrentLocation?: boolean;
        isRemovable?: boolean;
        detailsTooltip?: string;
        coordinates?: [number, number];
    }) {
        super({widthRequest: 320});

        const mapTooltip = Util.getOpenInMapsTooltip();
        this._mapButton.tooltip_text = mapTooltip;
        this._mapButton.update_property(
            [Gtk.AccessibleProperty.LABEL],
            [mapTooltip]
        );

        this.name = name;
        this.countryName = countryName;
        this.isSelected = isSelected;
        this.isCurrentLocation = isCurrentLocation;
        this.isRemovable = isRemovable;
        this.detailsTooltip = detailsTooltip;
        this.coordinates = coordinates;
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

    public set detailsTooltip(tooltip: string | undefined) {
        const text = tooltip?.trim() ?? '';
        const hasTooltip = Boolean(text);
        this._infoIcon.tooltip_text = text;
        this._infoIcon.has_tooltip = hasTooltip;
        this._infoIcon.visible = hasTooltip;
    }

    public set coordinates(coords: [number, number] | undefined) {
        this._coordinates =
            coords && Number.isFinite(coords[0]) && Number.isFinite(coords[1])
                ? coords
                : undefined;
        this._mapButton.visible = this._coordinates !== undefined;
    }

    public _onMapClicked(): void {
        if (!this._coordinates) return;
        const [lat, lon] = this._coordinates;
        Util.openLocationInMap(lat, lon);
    }

    public _onRemoveClicked(): void {
        this.emit('remove');
    }
}
