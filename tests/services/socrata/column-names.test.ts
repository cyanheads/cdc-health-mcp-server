/**
 * @fileoverview Publisher column labels from the views document through both metadata surfaces.
 * @module tests/services/socrata/column-names
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { datasetDetailResource } from '@/mcp-server/resources/definitions/dataset-detail.resource.js';
import { getDatasetSchema } from '@/mcp-server/tools/definitions/get-dataset-schema.tool.js';
import { initSocrataService } from '@/services/socrata/socrata-service.js';
import {
  contentText,
  readBack,
  renderedCells,
  renderMarkdown,
} from '../../helpers/markdown-render.js';

afterEach(() => vi.restoreAllMocks());

it('keeps SoQL identifiers and publisher labels together through a schema window and resource read', async () => {
  const columns = [
    { fieldName: 'm1', dataTypeName: 'number', name: 'Current week' },
    { fieldName: 'm3', dataTypeName: 'number', name: 'Cumulative YTD | *current*' },
    { fieldName: 'year', dataTypeName: 'number', name: 'Year' },
    { fieldName: 'other', dataTypeName: 'text', name: null },
    { fieldName: 'note', dataTypeName: 'text', name: '  ' },
    { fieldName: 'flag', dataTypeName: 'text' },
    { fieldName: 'units', dataTypeName: 'text', name: 'Rate\r\nper 100,000' },
  ];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    Response.json(
      String(url).includes('/api/views/') ? { name: 'Weekly counts', columns } : [{ count: '12' }],
    ),
  );
  initSocrataService();
  const input = { datasetId: 'x9gk-5huc' };
  const page = await runToolContract(getDatasetSchema, {
    ...input,
    column_limit: 2,
    column_offset: 1,
  });
  expect(page.structuredContent).toMatchObject({
    columns: [
      { fieldName: 'm3', name: 'Cumulative YTD | *current*', dataType: 'number' },
      { fieldName: 'year', name: 'Year', dataType: 'number' },
    ],
    nextOffset: 3,
    totalCount: 7,
  });
  const html = renderMarkdown(contentText(page));
  expect(renderedCells(html).map(readBack)).toContain('Cumulative YTD | *current*');
  expect(html).not.toContain('<em>current</em>');
  const last = await runToolContract(getDatasetSchema, { ...input, column_offset: 6 });
  expect(last.structuredContent).toMatchObject({
    columns: [{ fieldName: 'units', name: 'Rate\r\nper 100,000' }],
  });
  const lastCells = renderedCells(renderMarkdown(contentText(last))).map(readBack);
  expect(lastCells).toContain('"Rate\\r\\nper 100,000"');
  const detail = await datasetDetailResource.handler(
    datasetDetailResource.params!.parse(input),
    createMockContext({ errors: datasetDetailResource.errors }),
  );
  expect(detail).toEqual(
    expect.objectContaining({
      columns: [
        { fieldName: 'm1', dataType: 'number', name: 'Current week' },
        { fieldName: 'm3', dataType: 'number', name: 'Cumulative YTD | *current*' },
        { fieldName: 'year', dataType: 'number', name: 'Year' },
        { fieldName: 'other', dataType: 'text' },
        { fieldName: 'note', dataType: 'text' },
        { fieldName: 'flag', dataType: 'text' },
        { fieldName: 'units', dataType: 'text', name: 'Rate\r\nper 100,000' },
      ],
    }),
  );
});
