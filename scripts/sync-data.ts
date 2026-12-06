import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Feature, FeatureCollection, Geometry } from "geojson";

import { layerDefinitions } from "../src/server/datasets/catalog";
import { expectedAreaIdsByCompareGroup } from "../src/server/datasets/coverage";
import {
  compareAreaCoverage,
  formatCoverageIssues,
  hasCoverageIssues,
  selectLatestRecordsByArea,
  type RawRecord,
} from "../src/server/datasets/normalization";
import { fetchSourcePayload, type BcoDatasetMetadata } from "../src/server/datasets/source-adapters";
import { buildReferenceGeographyLookup, fetchSubIcbReferenceGeography } from "../src/server/datasets/reference-geographies";
import { fetchMidlandsLsoaReferenceGeographyWithFallback } from "../src/server/datasets/midlands-reference-geography";
import { fetchMidlandsImdValues } from "../src/server/datasets/midlands-imd";
import { fetchMidlandsFuelPovertyValues } from "../src/server/datasets/midlands-fuel-poverty";
import { buildMidlandsFuelPovertyLayer, buildMidlandsImdLayer } from "../src/server/datasets/midlands-generated-layers";
import { buildTalkingTherapiesTherapyTypeContext } from "../src/server/datasets/talking-therapies-therapy-types";
import { evaluateFreshness, formatValue, mean, median, quantileBreaks, sourceDateSortWeight } from "../src/server/datasets/utils";
import type { GeneratedFeatureProperties, GeneratedLayer, GeneratedReferenceJoinedLayer, GeneratedStatus, LayerDefinition } from "../src/server/datasets/types";

const dataGeneratedDir = path.join(process.cwd(), "data", "generated");
const publicGeneratedDir = path.join(process.cwd(), "public", "generated");
const sourceCacheDir = path.join(process.cwd(), "data", "source-cache");
const referenceGeographiesDir = path.join(dataGeneratedDir, "reference-geographies");
const publicReferenceGeographiesDir = path.join(publicGeneratedDir, "reference-geographies");
const supportingDataDir = path.join(dataGeneratedDir, "supporting");
const publicSupportingDataDir = path.join(publicGeneratedDir, "supporting");

function assertString(value: unknown, fieldName: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected string field '${fieldName}'.`);
  }

  return value;
}

function assertNumber(value: unknown, fieldName: string) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`Expected numeric field '${fieldName}'.`);
  }

  return value;
}

function centroidFrom(record: RawRecord, definition: LayerDefinition) {
  const centroid = record[definition.fields.centroid] as { lon?: number; lat?: number } | undefined;

  if (!centroid || typeof centroid.lon !== "number" || typeof centroid.lat !== "number") {
    throw new Error(`Missing centroid for dataset '${definition.id}'.`);
  }

  return { lon: centroid.lon, lat: centroid.lat };
}

function geometryFrom(record: RawRecord, definition: LayerDefinition) {
  const geometryWrapper = record[definition.fields.geometry] as { geometry?: Geometry } | undefined;

  if (!geometryWrapper?.geometry) {
    throw new Error(`Missing geometry for dataset '${definition.id}'.`);
  }

  return geometryWrapper.geometry;
}

function buildLayer(
  definition: LayerDefinition,
  metadata: BcoDatasetMetadata,
  allRecords: RawRecord[],
  resolvedSource?: { publicationUrl: string; fileUrl: string },
): GeneratedLayer {
  const expectedAreaIds = expectedAreaIdsByCompareGroup[definition.compareGroup as keyof typeof expectedAreaIdsByCompareGroup];
  const records = selectLatestRecordsByArea(allRecords, definition, expectedAreaIds);
  if (expectedAreaIds) {
    const coverage = compareAreaCoverage(
      expectedAreaIds,
      records.map((record) => assertString(record[definition.fields.areaId], definition.fields.areaId)),
    );

    if (hasCoverageIssues(coverage)) {
      throw new Error(`${definition.id}: ${formatCoverageIssues(definition.compareGroup, coverage)}`);
    }
  }

  const values: number[] = [];
  const features: Array<Feature<Geometry, GeneratedFeatureProperties>> = [];

  for (const record of records) {
    const value = assertNumber(record[definition.fields.value], definition.fields.value);
    const areaId = assertString(record[definition.fields.areaId], definition.fields.areaId);
    const areaName = assertString(record[definition.fields.areaName], definition.fields.areaName);
    const localAuthorityName = assertString(
      record[definition.fields.localAuthorityName],
      definition.fields.localAuthorityName,
    );
    const localAuthorityCode = assertString(
      record[definition.fields.localAuthorityCode],
      definition.fields.localAuthorityCode,
    );
    const sourceDate = assertString(record[definition.fields.date], definition.fields.date);
    const centroid = centroidFrom(record, definition);
    const geometry = geometryFrom(record, definition);

    values.push(value);

    features.push({
      type: "Feature",
      geometry,
      properties: {
        areaId,
        areaName,
        localAuthorityName,
        localAuthorityCode,
        value,
        formattedValue: formatValue(value, definition.unit, definition.precision),
        valueLabel: definition.shortLabel,
        sourceDate,
        centroid,
      },
    });
  }

  if (values.length === 0) {
    throw new Error(`No valid records were normalized for layer '${definition.id}'.`);
  }

  const sortedByValue = [...features].sort((left, right) => left.properties.value - right.properties.value);
  const topAreas = [...sortedByValue]
    .slice(-5)
    .reverse()
    .map((feature) => ({
      areaId: feature.properties.areaId,
      areaName: feature.properties.areaName,
      value: feature.properties.value,
    }));
  const bottomAreas = sortedByValue.slice(0, 5).map((feature) => ({
    areaId: feature.properties.areaId,
    areaName: feature.properties.areaName,
    value: feature.properties.value,
  }));

  const latestSourceDate = records
    .map((record) => assertString(record[definition.fields.date], definition.fields.date))
    .sort((left, right) => sourceDateSortWeight(right) - sourceDateSortWeight(left))[0];

  const geojson: FeatureCollection<Geometry, GeneratedFeatureProperties> = {
    type: "FeatureCollection",
    features,
  };

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    layer: {
      id: definition.id,
      title: definition.title,
      shortLabel: definition.shortLabel,
      description: definition.description,
      interpretation: definition.interpretation,
      compareGroup: definition.compareGroup,
      geographyLabel: definition.geographyLabel,
      geographyVintage: definition.geographyVintage,
      unit: definition.unit,
      precision: definition.precision,
      cadenceLabel: definition.cadenceLabel,
      freshnessPolicy: definition.freshnessPolicy,
      palette: definition.palette,
      legendBreaks: quantileBreaks(values, definition.palette.length),
      source: {
        ...definition.source,
        ...resolvedSource,
        datasetTitle: metadata.metas.default.title,
        dataProcessedAt: metadata.metas.default.data_processed,
        updateFrequency: metadata.metas.default.update_frequency,
        recordsFetched: records.length,
        latestSourceDate,
        fetchedAt: new Date().toISOString(),
      },
      summary: {
        min: Math.min(...values),
        max: Math.max(...values),
        mean: mean(values),
        median: median(values),
        topAreas,
        bottomAreas,
      },
    },
    geojson,
  };
}

async function ensureDirectories() {
  await Promise.all([
    mkdir(path.join(dataGeneratedDir, "layers"), { recursive: true }),
    mkdir(referenceGeographiesDir, { recursive: true }),
    mkdir(supportingDataDir, { recursive: true }),
    mkdir(path.join(publicGeneratedDir, "layers"), { recursive: true }),
    mkdir(publicReferenceGeographiesDir, { recursive: true }),
    mkdir(publicSupportingDataDir, { recursive: true }),
    mkdir(sourceCacheDir, { recursive: true }),
  ]);
}

async function writeJson(filePath: string, value: unknown) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function main() {
  await ensureDirectories();

  const subIcbReferenceGeography = await fetchSubIcbReferenceGeography();
  const { reference: midlandsLsoaReferenceGeography, fallbackWarning: midlandsReferenceWarning } =
    await fetchMidlandsLsoaReferenceGeographyWithFallback("urbanmetrics-uk-data-sync/0.1", referenceGeographiesDir);
  if (midlandsReferenceWarning) console.warn(midlandsReferenceWarning);
  const { geojson: midlandsGeojson, ...midlandsLsoaLookup } = midlandsLsoaReferenceGeography;
  const subIcbLookup = buildReferenceGeographyLookup(
    subIcbReferenceGeography.geography.id,
    "areaName",
    subIcbReferenceGeography.geojson.features,
  );

  await Promise.all([
    writeJson(path.join(referenceGeographiesDir, "sub-icb.geojson"), subIcbReferenceGeography.geojson),
    writeJson(path.join(referenceGeographiesDir, "sub-icb.lookup.json"), subIcbLookup),
    writeJson(path.join(publicReferenceGeographiesDir, "sub-icb.geojson"), subIcbReferenceGeography.geojson),
    writeJson(path.join(publicReferenceGeographiesDir, "sub-icb.lookup.json"), subIcbLookup),
    ...(!midlandsReferenceWarning ? [
      writeJson(path.join(referenceGeographiesDir, "midlands-lsoa-2021.geojson"), midlandsGeojson),
      writeJson(path.join(referenceGeographiesDir, "midlands-lsoa-2021.lookup.json"), midlandsLsoaLookup),
    ] : []),
    writeJson(path.join(publicReferenceGeographiesDir, "midlands-lsoa-2021.geojson"), midlandsGeojson),
    writeJson(path.join(publicReferenceGeographiesDir, "midlands-lsoa-2021.lookup.json"), midlandsLsoaLookup),
  ]);

  const midlandsLayers: GeneratedReferenceJoinedLayer[] = [];
  const midlandsRefreshFailures = new Map<string, string>();
  const refreshMidlandsLayer = async (id: string, build: () => Promise<GeneratedReferenceJoinedLayer>) => {
    try {
      const layer = await build();
      midlandsLayers.push(layer);
      await Promise.all([
        writeJson(path.join(dataGeneratedDir, "layers", `${id}.json`), layer),
        writeJson(path.join(publicGeneratedDir, "layers", `${id}.json`), layer),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        const fallback = JSON.parse(await readFile(path.join(dataGeneratedDir, "layers", `${id}.json`), "utf8")) as GeneratedReferenceJoinedLayer;
        midlandsLayers.push(fallback);
        midlandsRefreshFailures.set(id, message);
        console.warn(`${id}: refresh failed; preserving the last successful artifact. ${message}`);
      } catch {
        throw new Error(`${id}: refresh failed and no last successful artifact is available. ${message}`);
      }
    }
  };
  await refreshMidlandsLayer("midlands-imd-2025", async () =>
    buildMidlandsImdLayer(midlandsLsoaReferenceGeography, await fetchMidlandsImdValues(midlandsLsoaReferenceGeography, "urbanmetrics-uk-data-sync/0.1")),
  );
  await refreshMidlandsLayer("midlands-fuel-poverty-2024", async () =>
    buildMidlandsFuelPovertyLayer(midlandsLsoaReferenceGeography, await fetchMidlandsFuelPovertyValues(midlandsLsoaReferenceGeography, "urbanmetrics-uk-data-sync/0.1")),
  );

  const talkingTherapiesTherapyTypeContext = await buildTalkingTherapiesTherapyTypeContext(
    sourceCacheDir,
    "urbanmetrics-uk-data-sync/0.1",
  );

  await Promise.all([
    writeJson(
      path.join(supportingDataDir, "talking-therapies-therapy-types.json"),
      talkingTherapiesTherapyTypeContext,
    ),
    writeJson(
      path.join(publicSupportingDataDir, "talking-therapies-therapy-types.json"),
      talkingTherapiesTherapyTypeContext,
    ),
  ]);

  const generatedLayers: GeneratedLayer[] = [];
  const refreshFailures = new Map<string, string>();
  const refreshWarnings = new Map<string, string>();

  for (const definition of layerDefinitions) {
    try {
      const sourcePayload = await fetchSourcePayload(definition, "urbanmetrics-uk-data-sync/0.1");

      const generated = buildLayer(
        definition,
        sourcePayload.metadata,
        sourcePayload.records,
        sourcePayload.resolvedSource,
      );
      const layerOutput = path.join(dataGeneratedDir, "layers", `${definition.id}.json`);
      const fallbackWarning = sourcePayload.resolvedSource?.fallbackWarning;
      if (fallbackWarning) {
        const previous = await readFile(layerOutput, "utf8").then(
          (contents) => JSON.parse(contents) as GeneratedLayer,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return null;
          },
        );
        if (previous &&
          sourceDateSortWeight(previous.layer.source.latestSourceDate) > sourceDateSortWeight(generated.layer.source.latestSourceDate)) {
          const warning = `Automatic NHS release discovery was blocked. Retained the newer ${previous.layer.source.latestSourceDate} artifact instead of publishing the pinned ${generated.layer.source.latestSourceDate} CSV.`;
          refreshWarnings.set(definition.id, warning);
          console.warn(`${definition.id}: ${warning}`);
          generatedLayers.push(previous);
          continue;
        }
        refreshWarnings.set(definition.id, fallbackWarning);
        console.warn(`${definition.id}: ${fallbackWarning}`);
      }

      await writeJson(path.join(sourceCacheDir, `${sourcePayload.cacheKey}.json`), {
        fetchedAt: new Date().toISOString(),
        metadata: sourcePayload.metadata,
        records: sourcePayload.records,
      });
      generatedLayers.push(generated);

      const publicLayerOutput = path.join(publicGeneratedDir, "layers", `${definition.id}.json`);
      await Promise.all([writeJson(layerOutput, generated), writeJson(publicLayerOutput, generated)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fallbackPath = path.join(dataGeneratedDir, "layers", `${definition.id}.json`);

      try {
        const fallback = JSON.parse(await readFile(fallbackPath, "utf8")) as GeneratedLayer;
        generatedLayers.push(fallback);
        refreshFailures.set(definition.id, message);
        console.warn(`${definition.id}: refresh failed; preserving the last successful artifact. ${message}`);
      } catch {
        throw new Error(`${definition.id}: refresh failed and no last successful artifact is available. ${message}`);
      }
    }
  }

  const catalog = [...generatedLayers, ...midlandsLayers].map((layer) => layer.layer);
  const status: GeneratedStatus = {
    generatedAt: new Date().toISOString(),
    layers: [...generatedLayers, ...midlandsLayers].map((layer) => {
      const refreshFailure = refreshFailures.get(layer.layer.id) ?? midlandsRefreshFailures.get(layer.layer.id);
      const refreshWarning = refreshWarnings.get(layer.layer.id) ??
        (layer.layer.compareGroup === "midlands-lsoa-2021" ? midlandsReferenceWarning : null);
      if (refreshFailure) {
        return {
          id: layer.layer.id,
          title: layer.layer.title,
          status: layer.layer.freshnessPolicy.kind === "maxAgeDays" ? "stale" : "warning",
          dataProcessedAt: layer.layer.source.dataProcessedAt,
          latestSourceDate: layer.layer.source.latestSourceDate,
          updateFrequency: layer.layer.source.updateFrequency,
          recordsFetched: layer.layer.source.recordsFetched,
          message: `Using the last successful artifact because refresh validation failed: ${refreshFailure}${refreshWarning ? ` ${refreshWarning}` : ""}`,
        } as const;
      }

      const freshness = evaluateFreshness(layer.layer.freshnessPolicy, layer.layer.source.latestSourceDate);
      return {
        id: layer.layer.id,
        title: layer.layer.title,
        status: refreshWarning && freshness.status === "ok" ? "warning" : freshness.status,
        dataProcessedAt: layer.layer.source.dataProcessedAt,
        latestSourceDate: layer.layer.source.latestSourceDate,
        updateFrequency: layer.layer.source.updateFrequency,
        recordsFetched: layer.layer.source.recordsFetched,
        message: refreshWarning ? `${freshness.message} ${refreshWarning}` : freshness.message,
      };
    }),
  };

  await Promise.all([
    writeJson(path.join(dataGeneratedDir, "catalog.json"), catalog),
    writeJson(path.join(publicGeneratedDir, "catalog.json"), catalog),
    writeJson(path.join(dataGeneratedDir, "status.json"), status),
    writeJson(path.join(publicGeneratedDir, "status.json"), status),
  ]);

  console.log(`Generated ${generatedLayers.length} layers.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
