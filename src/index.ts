#!/usr/bin/env node
/**
 * @fileoverview cdc-health-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { config } from '@cyanheads/mcp-ts-core/config';
import { getServerConfig } from '@/config/server-config.js';
import { analyzeHealthTrend } from '@/mcp-server/prompts/definitions/analyze-health-trend.prompt.js';
import { datasetDetailResource } from '@/mcp-server/resources/definitions/dataset-detail.resource.js';
import { datasetsResource } from '@/mcp-server/resources/definitions/datasets.resource.js';
import { serverTools } from '@/mcp-server/tools/server-tools.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { initSocrataService } from '@/services/socrata/socrata-service.js';
import { initWonderService } from '@/services/wonder/wonder-service.js';

await createApp({
  name: 'cdc-health-mcp-server',
  title: 'cdc-health-mcp-server',
  instructions: `Use the cdc_* tools to access CDC public health data. Most tools query the CDC Open Data portal (~1,080 datasets) via the Socrata SODA API: search the catalog, inspect dataset schemas, and run SoQL queries across vaccinations, behavioral risk, surveillance, and other domains. Datasets are addressed by four-by-four IDs (e.g. bi63-dtpu); the catalog is heterogeneous, so the workflow is discover → inspect schema → query. The category and tags filters on cdc_discover_datasets are matched against the catalog's own controlled vocabulary, so a value it does not carry matches nothing — cdc_list_catalog_vocabulary lists both vocabularies with their entry counts. Socrata values come back as strings (geo columns as GeoJSON objects), and a column like "year" may be numeric in one dataset and text in another — match WHERE literals to the actual dataType from the schema. Separately, cdc_query_wonder queries CDC WONDER — a different CDC system — for national mortality statistics (deaths, population, crude and age-adjusted rates with their 95% confidence intervals), broken out by year, month, age, sex, race, Hispanic origin, or underlying cause and filtered by ICD-10 cause; its database input selects one of five mortality databases (final and provisional, underlying-cause and multiple-cause) covering 1999 through the current year. It is national-only, and CDC rejects requests made less than 15 seconds apart, so consecutive calls are spaced automatically. Where this server stages tables — cdc_dataframe_describe and cdc_dataframe_query are listed — a cdc_query_wonder call at offset 0 that leaves rows past its page (100 rows unless limit is set) stages the whole table and names it in stagedTable, and cdc_dataframe_query ranks, compares, or pages it with SQL without another WONDER request; without them, an omitted limit returns up to 10,000 rows in one call. The cdc-health-guide skill (skill://cdc-health-guide/SKILL.md) carries the gates for comparing death rates across groups and years, race beside Hispanic origin, the provisional database's partial year and withheld causes, finding a peak month, splicing databases, and reading stratified Socrata tables.`,
  tools: serverTools(config.canvas.providerType),
  resources: [datasetsResource, datasetDetailResource],
  prompts: [analyzeHealthTrend],
  skills: 'skills',

  /**
   * No handler reads session state and none calls `ctx.requestInput`, so the
   * session store buys nothing. Declaring it here makes the posture travel with
   * the code rather than with the launch environment; `MCP_SESSION_MODE` still
   * wins when it carries a meaningful value.
   */
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },

  landing: { requireAuth: false },
  setup(core) {
    // Parsed here, after createApp() has loaded .env, so a bad value fails startup.
    getServerConfig();
    initSocrataService();
    initWonderService();
    setCanvas(core.canvas);
  },
});
