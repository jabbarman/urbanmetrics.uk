import type { Feature, FeatureCollection, MultiPolygon, Polygon } from "geojson";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import proj4 from "proj4";

import { midlandsGeographyScope } from "@/server/datasets/geography-scopes";

export const MIDLANDS_LSOA_BOUNDARY_URL =
  "https://open-geography-portalx-ons.hub.arcgis.com/api/download/v1/items/68515293204e43ca8ab56fa13ae8a547/geojson?layers=0";
export const MIDLANDS_LSOA_LOOKUP_URL =
  "https://open-geography-portalx-ons.hub.arcgis.com/api/download/v1/items/0352e811ec2c4fc5917f39aea2d1b8a3/csv?layers=0";

const OSGB36_BNG = "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +towgs84=446.448,-125.157,542.06,0.1502,0.2470,0.8421,-20.4894 +units=m +no_defs";

type LsoaBoundaryProperties = {
  LSOA21CD?: string;
  LSOA21NM?: string;
};

export type MidlandsLsoaLookupRow = {
  LSOA21CD: string;
  LSOA21NM: string;
  LAD22CD: string;
  LAD22NM: string;
  RGN22CD: string;
  RGN22NM: string;
};

export type MidlandsLsoaReferenceFeatureProperties = {
  areaId: string;
  areaName: string;
  localAuthorityCode: string;
  localAuthorityName: string;
  regionCode: string;
  regionName: string;
  centroid: { lon: number; lat: number };
};

export type MidlandsLsoaReferenceGeography = {
  geographyId: "midlands-lsoa-2021";
  geographyLabel: "LSOA 2021";
  scopeId: "midlands";
  sourceUrls: { boundary: string; lookup: string };
  boundaryVintage: "December 2021";
  expectedAreaCount: number;
  areaIdChecksum: string;
  geojson: FeatureCollection<Polygon | MultiPolygon, MidlandsLsoaReferenceFeatureProperties>;
  expectedAreaIds: string[];
};

function reprojectPosition([eastings, northings]: number[]) {
  return proj4(OSGB36_BNG, "WGS84", [eastings, northings]) as [number, number];
}

function reprojectGeometry(geometry: Polygon | MultiPolygon): Polygon | MultiPolygon {
  if (geometry.type === "Polygon") {
    return { ...geometry, coordinates: geometry.coordinates.map((ring) => ring.map(reprojectPosition)) };
  }
  return { ...geometry, coordinates: geometry.coordinates.map((polygon) => polygon.map((ring) => ring.map(reprojectPosition))) };
}

function centroid(geometry: Polygon | MultiPolygon) {
  const coordinates = geometry.type === "Polygon" ? geometry.coordinates.flat(1) : geometry.coordinates.flat(2);
  const total = coordinates.reduce((result, coordinate) => ({ lon: result.lon + coordinate[0], lat: result.lat + coordinate[1] }), { lon: 0, lat: 0 });
  return { lon: total.lon / coordinates.length, lat: total.lat / coordinates.length };
}

function required(value: unknown, field: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required reference-geography field '${field}'.`);
  }
  return value;
}

/** Builds the approved scope and rejects lookup/boundary mismatch before layer joins occur. */
export function buildMidlandsLsoaReferenceGeography(
  boundaries: FeatureCollection<Polygon | MultiPolygon, LsoaBoundaryProperties>,
  lookupRows: MidlandsLsoaLookupRow[],
): MidlandsLsoaReferenceGeography {
  const scopeRows = lookupRows.filter((row) => midlandsGeographyScope.regionCodes.includes(row.RGN22CD as never));
  const byAreaId = new Map<string, MidlandsLsoaLookupRow>();

  for (const row of scopeRows) {
    const areaId = required(row.LSOA21CD, "LSOA21CD");
    if (byAreaId.has(areaId)) {
      throw new Error(`Duplicate LSOA lookup code '${areaId}'.`);
    }
    byAreaId.set(areaId, row);
  }

  const features: Array<Feature<Polygon | MultiPolygon, MidlandsLsoaReferenceFeatureProperties>> = [];
  const seenAreaIds = new Set<string>();
  for (const feature of boundaries.features) {
    const areaId = required(feature.properties?.LSOA21CD, "LSOA21CD");
    const row = byAreaId.get(areaId);
    if (!row) continue;
    if (seenAreaIds.has(areaId)) throw new Error(`Duplicate LSOA boundary code '${areaId}'.`);
    seenAreaIds.add(areaId);
    const geometry = reprojectGeometry(feature.geometry);
    features.push({
      type: "Feature",
      geometry,
      properties: {
        areaId,
        areaName: required(row.LSOA21NM, "LSOA21NM"),
        localAuthorityCode: required(row.LAD22CD, "LAD22CD"),
        localAuthorityName: required(row.LAD22NM, "LAD22NM"),
        regionCode: required(row.RGN22CD, "RGN22CD"),
        regionName: required(row.RGN22NM, "RGN22NM"),
        centroid: centroid(geometry),
      },
    });
  }

  const expectedAreaIds = [...byAreaId.keys()].sort();
  const missingBoundaryIds = expectedAreaIds.filter((areaId) => !seenAreaIds.has(areaId));
  if (missingBoundaryIds.length > 0) {
    throw new Error(`Midlands LSOA boundary coverage missing ${missingBoundaryIds.length} areas (${missingBoundaryIds.slice(0, 8).join(", ")}).`);
  }

  return {
    geographyId: "midlands-lsoa-2021",
    geographyLabel: "LSOA 2021",
    scopeId: midlandsGeographyScope.id,
    sourceUrls: { boundary: MIDLANDS_LSOA_BOUNDARY_URL, lookup: MIDLANDS_LSOA_LOOKUP_URL },
    boundaryVintage: "December 2021",
    expectedAreaCount: expectedAreaIds.length,
    areaIdChecksum: createHash("sha256").update(expectedAreaIds.join("\n")).digest("hex"),
    geojson: { type: "FeatureCollection", features },
    expectedAreaIds,
  };
}

function parseCsvLine(line: string) {
  const values: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') {
      if (inQuotes && line[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (character === "," && !inQuotes) {
      values.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  values.push(current);
  return values;
}

function parseLookupCsv(text: string): MidlandsLsoaLookupRow[] {
  const [headerLine, ...lines] = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  if (!headerLine) throw new Error("Midlands LSOA lookup is empty.");
  const headers = parseCsvLine(headerLine);
  const requiredHeaders = ["LSOA21CD", "LSOA21NM", "LAD22CD", "LAD22NM", "RGN22CD", "RGN22NM"];
  for (const header of requiredHeaders) {
    if (!headers.includes(header)) throw new Error(`Midlands LSOA lookup is missing '${header}'.`);
  }
  return lines.map((line) => Object.fromEntries(headers.map((header, index) => [header, parseCsvLine(line)[index] ?? ""])) as MidlandsLsoaLookupRow);
}

class MidlandsReferenceDownloadError extends Error {}

async function fetchReferenceDownload(url: string, accept: string, userAgent: string) {
  const response = await fetch(url, { headers: { Accept: accept, "User-Agent": userAgent } }).catch((error: unknown) => {
    throw new MidlandsReferenceDownloadError(`Request failed for ${url}: ${String(error)}`, { cause: error });
  });
  if (!response.ok) throw new MidlandsReferenceDownloadError(`Request failed (${response.status}) for ${url}`);
  return response;
}

export async function fetchMidlandsLsoaReferenceGeography(userAgent: string) {
  const [boundaryResponse, lookupResponse] = await Promise.all([
    fetchReferenceDownload(MIDLANDS_LSOA_BOUNDARY_URL, "application/geo+json, application/json", userAgent),
    fetchReferenceDownload(MIDLANDS_LSOA_LOOKUP_URL, "text/csv, text/plain", userAgent),
  ]);
  const [boundaries, lookupCsv] = await Promise.all([
    boundaryResponse.json() as Promise<FeatureCollection<Polygon | MultiPolygon, LsoaBoundaryProperties>>,
    lookupResponse.text(),
  ]);
  return buildMidlandsLsoaReferenceGeography(boundaries, parseLookupCsv(lookupCsv));
}

const approvedAreaCount = 6421;
const approvedAreaIdChecksum = "a15ba5f59b0e637bcae41e1872d5b0f2a0e2ee6cef057f38ec612d621f372818";

function validPosition(position: unknown): boolean {
  return Array.isArray(position) && position.length >= 2 &&
    Number.isFinite(position[0]) && Math.abs(position[0]) <= 180 &&
    Number.isFinite(position[1]) && Math.abs(position[1]) <= 90;
}

function validPolygon(coordinates: unknown): boolean {
  return Array.isArray(coordinates) && coordinates.length > 0 && coordinates.every((ring: unknown) =>
    Array.isArray(ring) && ring.length >= 4 && ring.every(validPosition) &&
    ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]);
}

async function readCachedMidlandsReference(directory: string): Promise<MidlandsLsoaReferenceGeography> {
  const [lookupText, geojsonText] = await Promise.all([
    readFile(path.join(directory, "midlands-lsoa-2021.lookup.json"), "utf8"),
    readFile(path.join(directory, "midlands-lsoa-2021.geojson"), "utf8"),
  ]);
  const lookup = JSON.parse(lookupText) as Omit<MidlandsLsoaReferenceGeography, "geojson">;
  const geojson = JSON.parse(geojsonText) as MidlandsLsoaReferenceGeography["geojson"];
  const ids = lookup.expectedAreaIds;
  if (lookup.geographyId !== "midlands-lsoa-2021" || lookup.geographyLabel !== "LSOA 2021" ||
    lookup.scopeId !== midlandsGeographyScope.id || lookup.boundaryVintage !== "December 2021" ||
    lookup.sourceUrls?.boundary !== MIDLANDS_LSOA_BOUNDARY_URL || lookup.sourceUrls?.lookup !== MIDLANDS_LSOA_LOOKUP_URL ||
    lookup.expectedAreaCount !== approvedAreaCount || lookup.areaIdChecksum !== approvedAreaIdChecksum ||
    !Array.isArray(ids) || ids.length !== approvedAreaCount || new Set(ids).size !== approvedAreaCount ||
    createHash("sha256").update(ids.join("\n")).digest("hex") !== approvedAreaIdChecksum) {
    throw new Error("Cached Midlands LSOA lookup does not match the approved geography.");
  }
  if (geojson.type !== "FeatureCollection" || !Array.isArray(geojson.features) || geojson.features.length !== approvedAreaCount) {
    throw new Error("Cached Midlands LSOA boundaries have invalid coverage.");
  }
  const remaining = new Set(ids);
  for (const feature of geojson.features) {
    const properties = feature?.properties;
    const geometry = feature?.geometry;
    if (feature?.type !== "Feature" || !properties || !remaining.delete(properties.areaId) ||
      !midlandsGeographyScope.regionCodes.includes(properties.regionCode as never) ||
      !properties.areaName || !properties.localAuthorityCode || !properties.localAuthorityName || !properties.regionName ||
      !validPosition([properties.centroid?.lon, properties.centroid?.lat]) ||
      !(geometry?.type === "Polygon" ? validPolygon(geometry.coordinates) :
        geometry?.type === "MultiPolygon" && Array.isArray(geometry.coordinates) &&
        geometry.coordinates.length > 0 && geometry.coordinates.every(validPolygon))) {
      throw new Error(`Cached Midlands LSOA boundary is invalid or duplicated: ${properties?.areaId ?? "unknown"}.`);
    }
  }
  return { ...lookup, geojson };
}

export async function fetchMidlandsLsoaReferenceGeographyWithFallback(userAgent: string, cacheDirectory: string) {
  try {
    return { reference: await fetchMidlandsLsoaReferenceGeography(userAgent), fallbackWarning: null };
  } catch (error) {
    if (!(error instanceof MidlandsReferenceDownloadError)) throw error;
    try {
      const reference = await readCachedMidlandsReference(cacheDirectory);
      return { reference, fallbackWarning: `Using validated cached Midlands LSOA boundaries and lookup: ${error.message}` };
    } catch (cacheError) {
      throw new Error(`${error.message}; Midlands LSOA cache could not be used: ${String(cacheError)}`, { cause: cacheError });
    }
  }
}
