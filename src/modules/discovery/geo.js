import ngeohash from 'ngeohash';

const EARTH_KM = 6371;

/** Haversine distance between two geohash cell centres. */
export function cellDistanceKm(a, b) {
  const p = ngeohash.decode(a);
  const q = ngeohash.decode(b);
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(q.latitude - p.latitude);
  const dLon = rad(q.longitude - p.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(p.latitude)) * Math.cos(rad(q.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}

/** Precision-3 geohash prefixes (~156 km cells) covering a radius around a cell. */
export function coveringPrefixes(cell, radiusKm) {
  const { latitude, longitude } = ngeohash.decode(cell);
  const dLat = radiusKm / 111;
  const dLon = radiusKm / (111 * Math.max(Math.cos((latitude * Math.PI) / 180), 0.01));
  return ngeohash.bboxes(latitude - dLat, longitude - dLon, latitude + dLat, longitude + dLon, 3);
}

const BANDS = [5, 10, 25, 50, 100, 200];

/**
 * Only coarse bands are ever returned (FR-DISC-05). Distances are measured between ~5 km
 * cell centres, so repeated queries cannot triangulate a position more finely than a cell.
 */
export function distanceBand(km) {
  if (km < 5) return 'Nearby';
  const band = BANDS.find((b) => km <= b);
  return band ? `Within ${band} km` : 'Far away';
}
