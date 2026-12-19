import {
  AfterViewInit,
  Component,
  ElementRef,
  Inject,
  OnDestroy,
  PLATFORM_ID,
  ViewChild,
  effect,
  model,
  signal,
  untracked,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import type * as Leaflet from 'leaflet';

interface NominatimResult {
  display_name: string;
  lat: string;
  lon: string;
}

/** Map view used before a pin is placed (Spain). */
const DEFAULT_CENTER: [number, number] = [40.2, -3.7];
const DEFAULT_ZOOM = 5;
/** Zoom used when jumping to a pin, close enough to see the street. */
const PIN_ZOOM = 16;
const NOMINATIM = 'https://nominatim.openstreetmap.org';

/**
 * Venue name + map to drop the exact pin (OpenStreetMap / Leaflet, no API key).
 * Usage: <app-location-picker [(location)]="location" [(latitude)]="latitude" [(longitude)]="longitude" />
 *
 * Address search uses Nominatim with plain fetch (not HttpClient) so the auth
 * interceptor never sends the user's JWT to a third party.
 */
@Component({
  selector: 'app-location-picker',
  imports: [MatFormFieldModule, MatInputModule],
  templateUrl: './location-picker.html',
  styleUrl: './location-picker.css',
})
export class LocationPicker implements AfterViewInit, OnDestroy {
  location = model<string>('');
  latitude = model<number | null>(null);
  longitude = model<number | null>(null);

  @ViewChild('mapEl') private mapEl!: ElementRef<HTMLDivElement>;

  readonly results = signal<NominatimResult[]>([]);
  readonly searching = signal(false);
  readonly searchError = signal('');

  private L?: typeof Leaflet;
  private map?: Leaflet.Map;
  private marker?: Leaflet.Marker;
  private resizeObserver?: ResizeObserver;
  private readonly mapReady = signal(false);
  private readonly isBrowser: boolean;

  constructor(@Inject(PLATFORM_ID) platformId: Object) {
    this.isBrowser = isPlatformBrowser(platformId);

    // Keeps the marker in sync with the coordinates, also when the parent loads them later (edit forms)
    effect(() => {
      const lat = this.latitude();
      const lng = this.longitude();
      if (!this.mapReady()) return;
      untracked(() => this.syncMarker(lat, lng));
    });
  }

  async ngAfterViewInit() {
    // Leaflet needs `window`, so it is only loaded in the browser (not during SSR)
    if (!this.isBrowser) return;
    const mod: any = await import('leaflet');
    const L: typeof Leaflet = mod.default ?? mod;
    this.L = L;

    this.map = L.map(this.mapEl.nativeElement, { center: DEFAULT_CENTER, zoom: DEFAULT_ZOOM });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors',
    }).addTo(this.map);

    this.map.on('click', (e: Leaflet.LeafletMouseEvent) => this.dropPin(e.latlng.lat, e.latlng.lng));

    // The map is often created inside a dialog that is still animating, so redraw whenever its size changes
    this.resizeObserver = new ResizeObserver(() => this.map?.invalidateSize());
    this.resizeObserver.observe(this.mapEl.nativeElement);

    this.mapReady.set(true);
  }

  ngOnDestroy() {
    this.resizeObserver?.disconnect();
    this.map?.remove();
  }

  hasPin(): boolean {
    return this.latitude() != null && this.longitude() != null;
  }

  onLocationInput(event: Event) {
    this.location.set((event.target as HTMLInputElement).value);
  }

  /** Enter in the venue field searches instead of submitting the whole event form. */
  onLocationEnter(event: Event) {
    event.preventDefault();
    this.search();
  }

  async search() {
    const query = this.location().trim();
    this.results.set([]);
    if (query.length < 3) {
      this.searchError.set('Type the venue or address first (at least 3 characters).');
      return;
    }

    this.searching.set(true);
    this.searchError.set('');
    try {
      const url = `${NOMINATIM}/search?format=jsonv2&limit=5&accept-language=en&q=${encodeURIComponent(query)}`;
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`Nominatim ${response.status}`);
      const places: NominatimResult[] = await response.json();

      if (places.length === 0) {
        this.searchError.set('No places found. Try adding the city, or click on the map to drop the pin.');
      } else if (places.length === 1) {
        this.choose(places[0]);
      } else {
        this.results.set(places);
      }
    } catch {
      this.searchError.set('Address search is not available right now. You can still click on the map.');
    } finally {
      this.searching.set(false);
    }
  }

  choose(place: NominatimResult) {
    this.results.set([]);
    this.setPoint(Number(place.lat), Number(place.lon));
  }

  clearPin() {
    this.latitude.set(null);
    this.longitude.set(null);
  }

  /** Click on the map / drag the marker. Fills the venue name from the address if it is still empty. */
  private dropPin(lat: number, lng: number) {
    this.results.set([]);
    this.searchError.set('');
    this.setPoint(lat, lng);
    if (!this.location().trim()) this.fillLocationFromPoint(lat, lng);
  }

  private setPoint(lat: number, lng: number) {
    // 6 decimals is ~10 cm, more than enough for a venue
    this.latitude.set(Math.round(lat * 1e6) / 1e6);
    this.longitude.set(Math.round(lng * 1e6) / 1e6);
  }

  private syncMarker(lat: number | null, lng: number | null) {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    if (lat == null || lng == null) {
      this.marker?.remove();
      this.marker = undefined;
      return;
    }

    if (!this.marker) {
      // divIcon avoids Leaflet's default marker images, which bundlers don't copy
      this.marker = L.marker([lat, lng], {
        draggable: true,
        keyboard: false,
        icon: L.divIcon({ className: 'location-pin', html: '<span></span>', iconSize: [30, 30], iconAnchor: [15, 36] }),
      }).addTo(map);
      this.marker.on('dragend', () => {
        const point = this.marker!.getLatLng();
        this.dropPin(point.lat, point.lng);
      });
    } else {
      this.marker.setLatLng([lat, lng]);
    }

    // Jump to the pin when it is off screen or the map is still zoomed out (search result, edit form)
    if (map.getZoom() < 12 || !map.getBounds().contains([lat, lng])) {
      map.setView([lat, lng], PIN_ZOOM);
    }
  }

  private async fillLocationFromPoint(lat: number, lng: number) {
    try {
      const url = `${NOMINATIM}/reverse?format=jsonv2&zoom=18&accept-language=en&lat=${lat}&lon=${lng}`;
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) return;
      const place: NominatimResult = await response.json();
      // Keep it short: "Venue, street, area" instead of the full address up to the country
      const short = place.display_name?.split(',').slice(0, 3).map((part) => part.trim()).join(', ');
      if (short && !this.location().trim()) this.location.set(short.slice(0, 200));
    } catch {
      // Not important: the organizer can type the name
    }
  }
}
