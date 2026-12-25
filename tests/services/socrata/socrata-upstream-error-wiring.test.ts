/**
 * @fileoverview Runs each of the six Socrata definitions through the production error path
 * against the real SocrataService, so a request that never yields a readable body reaches the
 * caller as the declared retryable `upstream_error` with its recovery hint. The failure classes
 * themselves are tabled at the service seam in `socrata-service-failures.test.ts`; this file
 * proves only the wiring.
 * @module tests/services/socrata/socrata-upstream-error-wiring
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { datasetDetailResource } from '@/mcp-server/resources/definitions/dataset-detail.resource.js';
import { datasetsResource } from '@/mcp-server/resources/definitions/datasets.resource.js';
import { discoverDatasets } from '@/mcp-server/tools/definitions/discover-datasets.tool.js';
import { getDatasetSchema } from '@/mcp-server/tools/definitions/get-dataset-schema.tool.js';
import { listCatalogVocabulary } from '@/mcp-server/tools/definitions/list-catalog-vocabulary.tool.js';
import { queryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { initSocrataService } from '@/services/socrata/socrata-service.js';
import { type ContractError, contractError } from '../../helpers/contract-error.js';
import { contentText } from '../../helpers/contract-text.js';
import { readBack, renderMarkdown } from '../../helpers/markdown-render.js';
import { readResourceError } from '../../helpers/resource-read.js';

type Failure = { name: string; install: () => void };

/** One failure from each side of the transport: before any response, and a 2xx body that is not JSON. */
const FAILURES: Failure[] = [
  {
    name: 'a network failure',
    install: () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    },
  },
  {
    name: 'an HTML 200',
    install: () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response('<html><body>Service maintenance</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      );
    },
  },
];

type Surface = {
  name: string;
  recovery: string | undefined;
  read: () => Promise<ContractError | Awaited<ReturnType<typeof readResourceError>>>;
};

const recoveryOf = (errors: readonly { reason: string; recovery: string }[] | undefined) =>
  errors?.find((e) => e.reason === 'upstream_error')?.recovery;

const SURFACES: Surface[] = [
  {
    name: 'cdc_discover_datasets',
    recovery: recoveryOf(discoverDatasets.errors),
    read: () => contractError(discoverDatasets, { query: 'influenza' }),
  },
  {
    name: 'cdc_get_dataset_schema',
    recovery: recoveryOf(getDatasetSchema.errors),
    read: () => contractError(getDatasetSchema, { datasetId: 'bi63-dtpu' }),
  },
  {
    name: 'cdc_list_catalog_vocabulary',
    recovery: recoveryOf(listCatalogVocabulary.errors),
    read: () => contractError(listCatalogVocabulary, {}),
  },
  {
    name: 'cdc_query_dataset',
    recovery: recoveryOf(queryDataset.errors),
    read: () => contractError(queryDataset, { datasetId: 'bi63-dtpu' }),
  },
  {
    name: 'cdc://datasets',
    recovery: recoveryOf(datasetsResource.errors),
    read: () => readResourceError(datasetsResource, 'cdc://datasets'),
  },
  {
    name: 'cdc://datasets/{datasetId}',
    recovery: recoveryOf(datasetDetailResource.errors),
    read: () => readResourceError(datasetDetailResource, 'cdc://datasets/bi63-dtpu'),
  },
];

const CASES = SURFACES.flatMap((surface) => FAILURES.map((failure) => ({ ...surface, failure })));

describe('Socrata definitions — upstream_error wiring', () => {
  beforeAll(() => {
    initSocrataService();
  });

  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unmocked fetch'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(CASES)(
    '$name answers $failure.name as retryable upstream_error with its recovery',
    async ({ failure, read, recovery }) => {
      failure.install();
      const err = await read();

      expect(recovery).toBeDefined();
      expect(err.data).toMatchObject({
        reason: 'upstream_error',
        retryable: true,
        recovery: { hint: recovery },
      });
    },
  );

  it('tells a cdc_query_dataset caller whose request ran out of time how to answer sooner', async () => {
    /**
     * Only the clock the service reads; the tool pipeline's own scheduling stays real. The clock
     * starts a second ahead so the shared service's request spacing, measured from the previous
     * test's request, has already elapsed.
     */
    vi.useFakeTimers({ now: Date.now() + 1_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { promise: sent, resolve: markSent } = Promise.withResolvers<void>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<never>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          markSent();
        }),
    );
    const pending = runToolContract(queryDataset, { datasetId: 'bi63-dtpu' });
    // The pipeline reaches the request on its own schedule; the deadline runs from there.
    await sent;
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;

    const err = (result.structuredContent as { error: ContractError }).error;
    expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
    expect(err.message).toContain('within 20 seconds');
    expect(err.message).toContain('A narrower where or select, or a smaller limit, answers sooner');
    const text = contentText(result);
    expect(text).toContain('A narrower where or select, or a smaller limit, answers sooner');
  });

  it('wires HTML 403 with caller text to invalid_query on query and discover, keeping JSON 403 access_denied', async () => {
    const html403 =
      '<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>';
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(html403, { status: 403, headers: { 'Content-Type': 'text/html' } }),
    );

    const queryResult = await runToolContract(queryDataset, {
      datasetId: 'ijqb-a7ye',
      where: "geography='Utah' AND 1=1",
    });
    const queryErr = (queryResult.structuredContent as { error: ContractError }).error;
    expect(queryErr.data).toMatchObject({ reason: 'invalid_query' });
    expect(queryErr.message).toMatch(/refused the wording/i);
    expect(contentText(queryResult)).toMatch(/refused the wording/i);

    const discoverResult = await runToolContract(discoverDatasets, { query: '<script>' });
    const discoverErr = (discoverResult.structuredContent as { error: ContractError }).error;
    expect(discoverErr.data).toMatchObject({ reason: 'invalid_query' });
    expect(contentText(discoverResult)).toMatch(/refused the wording/i);

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ error: true, message: 'no row or column access to non-tabular tables' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const deniedResult = await runToolContract(queryDataset, {
      datasetId: 'cnd2-a6zw',
      where: "geography='Utah'",
    });
    const deniedErr = (deniedResult.structuredContent as { error: ContractError }).error;
    expect(deniedErr.data).toMatchObject({ reason: 'access_denied' });
  });

  it('renders the grouped-without-select count(*) suggestion as a code span with no stray emphasis', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            errorCode: 'query.soql.column-not-in-group-bys',
            data: { column: 'vaccine' },
            message: "Column 'vaccine' is not in group by",
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    const result = await runToolContract(queryDataset, {
      datasetId: 'ijqb-a7ye',
      group: 'geography',
    });
    const err = (result.structuredContent as { error: ContractError }).error;
    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain('select="geography, count(*) as count"');

    const html = renderMarkdown(contentText(result));
    expect(html).not.toContain('<em>');
    const codes = [...html.matchAll(/<code>([\s\S]*?)<\/code>/g)].map((m) => readBack(m[1] ?? ''));
    expect(codes).toContain('geography, count(*) as count');
  });
});
