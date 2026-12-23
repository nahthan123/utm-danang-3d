import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { threeToWgs84, wgs84ToThree } from '../src/features/map3d/threeBuilders';
import { haversineDistanceMeters } from '../src/utils/coordinates';
import {
  DANANG_20KM2_BOUNDS,
  DaNangAddressDataset,
  isWithinDaNang20km2,
  normalizeVietnamese,
  reverseGeocodeLocal,
  searchDaNangPlaces,
} from '../src/services/map/daNangAddressService';

describe('Da Nang 20 km² Real OSM Address Service', () => {
  it('round-trips wgs84ToThree and threeToWgs84 accurately (< 0.05m error)', () => {
    const samples = [
      { lat: 16.0611, lon: 108.2275, alt: 0 }, // Cầu Rồng
      { lat: 16.038, lon: 108.206, alt: 45 }, // SW corner
      { lat: 16.078, lon: 108.2475, alt: 120 }, // NE corner
    ];
    for (const s of samples) {
      const p = wgs84ToThree(s.lat, s.lon, s.alt);
      const back = threeToWgs84(p.x, p.y, p.z);
      const errM = haversineDistanceMeters(s.lat, s.lon, back.latitude, back.longitude);
      expect(errM).toBeLessThan(0.05);
      expect(Math.abs(back.altitude_m - s.alt)).toBeLessThan(0.05);
    }
  });

  it('normalizes Vietnamese accents including đ/Đ', () => {
    expect(normalizeVietnamese('Cầu Rồng — Đường Bạch Đằng')).toBe('cau rong — duong bach dang');
    expect(normalizeVietnamese('  ĐÀ NẴNG  ')).toBe('da nang');
  });

  it('loads real 40 km² addresses.json covering North & South Da Nang strictly inside bounds', () => {
    const jsonPath = resolve(process.cwd(), 'public/models/danang_map/addresses.json');
    const dataset = JSON.parse(readFileSync(jsonPath, 'utf-8')) as DaNangAddressDataset;

    expect(dataset.source).toBe('OpenStreetMap');
    expect(dataset.places.length).toBeGreaterThanOrEqual(500);

    for (const p of dataset.places) {
      expect(isWithinDaNang20km2(p.lat, p.lon)).toBe(true);
      expect(p.lat).toBeGreaterThanOrEqual(DANANG_20KM2_BOUNDS.latMin);
      expect(p.lat).toBeLessThanOrEqual(DANANG_20KM2_BOUNDS.latMax);
      expect(p.lon).toBeGreaterThanOrEqual(DANANG_20KM2_BOUNDS.lonMin);
      expect(p.lon).toBeLessThanOrEqual(DANANG_20KM2_BOUNDS.lonMax);
    }

    // North / Central iconic landmarks & streets
    const cauRong = searchDaNangPlaces(dataset, 'cau rong', 5);
    expect(cauRong.length).toBeGreaterThan(0);
    expect(normalizeVietnamese(cauRong[0].name)).toContain('cau rong');

    const bachDang = searchDaNangPlaces(dataset, 'bach dang', 5);
    expect(bachDang.length).toBeGreaterThan(0);

    const nvl = searchDaNangPlaces(dataset, 'nguyen van linh', 5);
    expect(nvl.length).toBeGreaterThan(0);

    // South Da Nang (Asia Park / Tiên Sơn / 2 Tháng 9 / MM Mega Market)
    const southHit = searchDaNangPlaces(dataset, 'tien son', 5);
    expect(southHit.length).toBeGreaterThan(0);

    const rev = reverseGeocodeLocal(dataset, 16.0611, 108.2275);
    expect(rev.source).toBe('OSM_LOCAL');
    expect(rev.title.length).toBeGreaterThan(2);
    expect(normalizeVietnamese(rev.title + ' ' + rev.subtitle)).toMatch(/cau rong|bach dang|tran hung dao|da nang/);
  });
});
