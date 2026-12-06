import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCsvDownloadRecords, discoverLatestTalkingTherapiesUrls } from "@/server/datasets/source-adapters";
import type { LayerDefinition } from "@/server/datasets/types";

vi.mock("@/server/datasets/reference-geographies", () => ({
  normalizeNhsGeographyLookupValue: (value: string) => value.trim().replace(/\s+/g, " ").toUpperCase(),
  fetchSubIcbReferenceGeography: vi.fn(async () => ({
    schemaVersion: 1,
    generatedAt: "2026-03-15T00:00:00.000Z",
    geography: {
      id: "sub-icb",
      title: "Sub Integrated Care Board Locations",
      sourceUrl: "https://example.com/sub-icb.geojson",
      codeField: "SICBL26CD",
      nameField: "SICBL26NM",
    },
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
          properties: {
            areaId: "E38000001",
            areaName: "NHS Birmingham and Solihull ICB - 15E",
            centroid: { lon: -1.9, lat: 52.5 },
          },
        },
      ],
    },
  })),
  buildReferenceGeographyLookup: vi.fn(() => ({
    schemaVersion: 1,
    generatedAt: "2026-03-15T00:00:00.000Z",
    geographyId: "sub-icb",
    lookupField: "areaName",
    items: [
      {
        lookupValue: "NHS Birmingham and Solihull ICB - 15E",
        normalizedLookupValue: "NHS BIRMINGHAM AND SOLIHULL ICB - 15E",
        areaId: "E38000001",
        areaName: "NHS Birmingham and Solihull ICB - 15E",
      },
    ],
  })),
}));

const layerDefinition = {
  id: "nhs-talking-therapies-wait-time",
  title: "Talking Therapies Mean Wait",
  shortLabel: "Therapy wait",
  description: "Mean wait in days for people accessing NHS Talking Therapies services.",
  interpretation: {
    summary: "Shows mean wait in days.",
    higherValuesMean: "Higher values mean longer waits.",
    rankingTitle: "Areas with the longest waits",
  },
  compareGroup: "sub-icb",
  geographyLabel: "Sub Integrated Care Board",
  geographyVintage: "Sub ICB 2026",
  unit: "days",
  precision: 1,
  cadenceLabel: "Monthly",
  freshnessPolicy: { kind: "maxAgeDays", days: 60 },
  palette: ["#ffffff"],
  source: {
    kind: "csv_download",
    provider: "NHS England",
    publisher: "NHS England",
    publicationUrl: "https://example.com/publication",
    fileUrl: "https://example.com/file.csv",
    fileFormat: "csv",
    datasetTitle: "Talking Therapies monthly activity and performance",
    updateFrequency: "MONTHLY",
    geographyId: "sub-icb",
    geographyField: "GROUP_TYPE",
    geographyValue: "SubICB",
    areaNameField: "ORG_NAME1",
    sourceDateField: "REPORTING_PERIOD_END",
    valueField: "MEASURE_VALUE_SUPPRESSED",
    suppressedValues: ["*"],
    measureIdField: "MEASURE_ID",
    measureId: "M048",
    licence: "OGL",
    caveat: "Test caveat",
  },
  fields: {
    areaId: "areaId",
    areaName: "areaName",
    value: "value",
    date: "sourceDate",
    geometry: "geometry",
    centroid: "centroid",
    localAuthorityName: "localAuthorityName",
    localAuthorityCode: "localAuthorityCode",
  },
} satisfies LayerDefinition;

function withSeries(scenario: string) {
  return {
    ...layerDefinition,
    source: {
      ...layerDefinition.source,
      latestPublicationSeriesUrl: `https://example.com/${scenario}/series`,
      publicationUrl: `https://example.com/${scenario}/pinned`,
      fileUrl: `https://example.com/${scenario}/pinned.csv`,
    },
  };
}

const csvText = [
  "REPORTING_PERIOD_END,GROUP_TYPE,ORG_NAME1,MEASURE_ID,MEASURE_VALUE_SUPPRESSED",
  "2026-09-30,SubICB,NHS Birmingham and Solihull ICB - 15E,M048,61.7",
  "2026-09-30,SubICB,NHS Birmingham and Solihull ICB - 15E,M053,73",
].join("\n");
const seriesMarkup = '<ul data-uipath="ps.series.publications-list.latest"><li><a href="release">Latest</a></li></ul>';
const releaseFileName = "nhstalkingtherapies_month_oct_2026_activity_performance.csv";
const releaseMarkup = `<a href="${releaseFileName}">CSV</a>`;

describe("source adapters", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("builds normalized records from a CSV download source", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        text: async () =>
          [
            "REPORTING_PERIOD_START,REPORTING_PERIOD_END,GROUP_TYPE,ORG_CODE1,ORG_NAME1,MEASURE_ID,MEASURE_NAME,MEASURE_VALUE_SUPPRESSED",
            "2026-01-01,2026-01-31,SubICB,15E,NHS Birmingham and Solihull ICB - 15E,M048,Mean_WaitAccessingServices,20.4",
            "2026-01-01,2026-01-31,SubICB,15E,NHS Birmingham and Solihull ICB - 15E,M044,Count_WaitingForTreatmentOver18weeks,310",
          ].join("\n"),
      })),
    );

    const payload = await buildCsvDownloadRecords(layerDefinition, "test-agent/1.0");

    expect(payload.records).toHaveLength(1);
    expect(payload.records[0]).toMatchObject({
      areaId: "E38000001",
      areaName: "NHS Birmingham and Solihull ICB - 15E",
      value: 20.4,
      sourceDate: "2026-01-31",
      localAuthorityName: "Sub Integrated Care Board",
      localAuthorityCode: "E38000001",
    });
    expect(payload.metadata.metas.default.title).toBe("Talking Therapies monthly activity and performance");
  });

  it.each(["series", "release"])(
    "uses a visible, shared pinned CSV fallback when the %s page returns 403",
    async (blockedPage) => {
      const scenario = `403-${blockedPage}`;
      const wait = withSeries(scenario);
      const access = { ...wait, source: { ...wait.source, measureId: "M053" } };
      const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith(`/${blockedPage}`)) return new Response(null, { status: 403 });
        if (url.endsWith("/series")) return new Response(seriesMarkup);
        if (url === wait.source.fileUrl) return new Response(csvText);
        throw new Error(`Unexpected fetch: ${url}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const payloads = await Promise.all([wait, access].map((layer) => buildCsvDownloadRecords(layer, "test-agent/1.0")));

      for (const payload of payloads) {
        expect(payload.resolvedSource).toEqual({
          fileUrl: wait.source.fileUrl,
          publicationUrl: wait.source.publicationUrl,
          fallbackWarning: expect.stringContaining(`Request failed (403) for https://example.com/${scenario}/${blockedPage}`),
        });
      }
      expect(payloads[0].records[0]).toMatchObject({ sourceDate: "2026-09-30", value: 61.7 });
      expect(payloads[1].records[0]).toMatchObject({ sourceDate: "2026-09-30", value: 73 });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        wait.source.latestPublicationSeriesUrl,
        ...(blockedPage === "release" ? [`https://example.com/${scenario}/release`] : []),
        wait.source.fileUrl,
      ]);
    },
  );

  it("still prefers the discovered release and does not flag a fallback", async () => {
    const layer = withSeries("healthy");
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/series")) return new Response(seriesMarkup);
      if (url.endsWith("/release")) return new Response(releaseMarkup);
      if (url.endsWith(releaseFileName)) return new Response(csvText.replaceAll("2026-09-30", "2026-10-31"));
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const payload = await buildCsvDownloadRecords(layer, "test-agent/1.0");
    expect(payload.resolvedSource).toEqual({
      publicationUrl: "https://example.com/healthy/release",
      fileUrl: `https://example.com/healthy/${releaseFileName}`,
    });
    expect(payload.records[0].sourceDate).toBe("2026-10-31");
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain(layer.source.fileUrl);
  });

  it.each([
    ["500 discovery error", "series", 500, "Request failed (500)"],
    ["changed release markup", "release", 200, "Could not discover the monthly activity and performance CSV"],
    ["403 CSV error", releaseFileName, 403, "Request failed (403)"],
    ["invalid CSV value", releaseFileName, 200, "Expected numeric value"],
  ] as const)("does not use the pinned file for a %s", async (scenario, failurePage, status, message) => {
    const layer = withSeries(scenario.replaceAll(" ", "-"));
    const fetchMock = vi.fn(async (url: string) => {
      const page = url.split("/").at(-1);
      if (page === failurePage) {
        return new Response(status === 200 ? (page === "release" ? "<html />" : csvText.replace("61.7", "invalid")) : null, { status });
      }
      if (page === "series") return new Response(seriesMarkup);
      if (page === "release") return new Response(releaseMarkup);
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(buildCsvDownloadRecords(layer, "test-agent/1.0")).rejects.toThrow(message);
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain(layer.source.fileUrl);
  });

  it("discovers the latest published Talking Therapies activity file", () => {
    const seriesUrl =
      "https://digital.nhs.uk/data-and-information/publications/statistical/nhs-talking-therapies-monthly-statistics-including-employment-advisors";
    const result = discoverLatestTalkingTherapiesUrls(
      seriesUrl,
      `<ul data-uipath="ps.series.publications-list.latest"><li><a href="/data-and-information/publications/statistical/nhs-talking-therapies-monthly-statistics-including-employment-advisors/performance-may-2026">Latest</a></li></ul>`,
      `<a href="https://files.digital.nhs.uk/50/96081C/nhstalkingtherapies_month_may_2026_activity_performance.csv">CSV</a>`,
    );

    expect(result).toEqual({
      publicationUrl: `${seriesUrl}/performance-may-2026`,
      fileUrl: "https://files.digital.nhs.uk/50/96081C/nhstalkingtherapies_month_may_2026_activity_performance.csv",
    });
  });

  it("fails visibly when the latest publication markup changes", () => {
    expect(() => discoverLatestTalkingTherapiesUrls("https://example.com/series", "<html />", "<html />")).toThrow(
      "Could not discover the latest published Talking Therapies release",
    );
  });
});
