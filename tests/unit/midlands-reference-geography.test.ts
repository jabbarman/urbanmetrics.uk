import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildMidlandsLsoaReferenceGeography,
  fetchMidlandsLsoaReferenceGeographyWithFallback,
  MIDLANDS_LSOA_BOUNDARY_URL,
  MIDLANDS_LSOA_LOOKUP_URL,
} from "@/server/datasets/midlands-reference-geography";

const polygon = {
  type: "Polygon" as const,
  coordinates: [
    [
      [400000, 300000],
      [401000, 300000],
      [401000, 301000],
      [400000, 300000],
    ],
  ],
};

const rows = [
  { LSOA21CD: "E01000001", LSOA21NM: "Midlands 001A", LAD22CD: "E06000001", LAD22NM: "Midlands Council", RGN22CD: "E12000004", RGN22NM: "East Midlands" },
  { LSOA21CD: "E01000002", LSOA21NM: "Elsewhere 001A", LAD22CD: "E06000002", LAD22NM: "Elsewhere Council", RGN22CD: "E12000007", RGN22NM: "London" },
];

describe("Midlands LSOA reference geography", () => {
  it("filters to the approved regions and preserves lookup context", () => {
    const reference = buildMidlandsLsoaReferenceGeography(
      { type: "FeatureCollection", features: [{ type: "Feature", geometry: polygon, properties: { LSOA21CD: "E01000001", LSOA21NM: "Midlands 001A" } }] },
      rows,
    );

    expect(reference.expectedAreaIds).toEqual(["E01000001"]);
    expect(reference.geojson.features[0].properties).toMatchObject({ areaName: "Midlands 001A", regionName: "East Midlands" });
    expect(reference.geojson.features[0].geometry.coordinates[0][0][0]).toBeGreaterThan(-3);
    expect(reference.geojson.features[0].geometry.coordinates[0][0][0]).toBeLessThan(1);
  });

  it("rejects a lookup area that does not have a boundary", () => {
    expect(() => buildMidlandsLsoaReferenceGeography({ type: "FeatureCollection", features: [] }, rows)).toThrow("missing 1 areas");
  });

  it("rejects duplicate scoped lookup codes", () => {
    expect(() => buildMidlandsLsoaReferenceGeography(
      { type: "FeatureCollection", features: [{ type: "Feature", geometry: polygon, properties: { LSOA21CD: "E01000001" } }] },
      [...rows, { ...rows[0] }],
    )).toThrow("Duplicate LSOA lookup code");
  });
});

describe("Midlands LSOA download fallback", () => {
  const cacheDirectory = path.join(process.cwd(), "data", "generated", "reference-geographies");

  afterEach(() => vi.unstubAllGlobals());

  function simulateBoundaryOutage() {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === MIDLANDS_LSOA_BOUNDARY_URL) return new Response(null, { status: 403 });
      if (url === MIDLANDS_LSOA_LOOKUP_URL) return new Response("");
      throw new Error(`Unexpected URL: ${url}`);
    }));
  }

  it("can continue from the validated committed pair if the boundary download returns 403", async () => {
    simulateBoundaryOutage();
    const { reference, fallbackWarning } = await fetchMidlandsLsoaReferenceGeographyWithFallback("test", cacheDirectory);
    expect(reference.expectedAreaCount).toBe(6421);
    expect(reference.geojson.features).toHaveLength(reference.expectedAreaCount);
    expect(fallbackWarning).toContain("Using validated cached Midlands LSOA boundaries");
    expect(fallbackWarning).toContain("Request failed (403)");
  });

  it("reports the upstream failure and rejects a mismatched cached boundary", async () => {
    simulateBoundaryOutage();
    const invalidCache = await mkdtemp(path.join(tmpdir(), "midlands-reference-test-"));
    try {
      const lookupName = "midlands-lsoa-2021.lookup.json";
      const geographyName = "midlands-lsoa-2021.geojson";
      const lookup = await readFile(path.join(cacheDirectory, lookupName), "utf8");
      const geojson = JSON.parse(await readFile(path.join(cacheDirectory, geographyName), "utf8"));
      geojson.features[0].properties.areaId = geojson.features[1].properties.areaId;
      await Promise.all([
        writeFile(path.join(invalidCache, lookupName), lookup),
        writeFile(path.join(invalidCache, geographyName), JSON.stringify(geojson)),
      ]);
      await expect(fetchMidlandsLsoaReferenceGeographyWithFallback("test", invalidCache))
        .rejects.toThrow(/Request failed \(403\).*cache could not be used.*invalid or duplicated/);
    } finally {
      await rm(invalidCache, { force: true, recursive: true });
    }
  });

  it("does not hide a malformed successful download behind the cache", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === MIDLANDS_LSOA_BOUNDARY_URL) return Response.json({ type: "FeatureCollection", features: [] });
      if (url === MIDLANDS_LSOA_LOOKUP_URL) return new Response([
        "LSOA21CD,LSOA21NM,LAD22CD,LAD22NM,RGN22CD,RGN22NM",
        "E01000001,Midlands 001A,E06000001,Midlands Council,E12000004,East Midlands",
      ].join("\n"));
      throw new Error(`Unexpected URL: ${url}`);
    }));
    await expect(fetchMidlandsLsoaReferenceGeographyWithFallback("test", cacheDirectory))
      .rejects.toThrow("Midlands LSOA boundary coverage missing 1 areas");
  });
});
