/**
 * @fileoverview Entry-point wiring for `createApp()` in `src/index.ts`.
 * @module tests/index
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const createAppMock = vi.hoisted(() =>
  vi.fn<(options: Record<string, unknown>) => Promise<void>>(async () => undefined),
);

vi.mock('@cyanheads/mcp-ts-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core')>();
  return {
    ...actual,
    createApp: createAppMock,
  };
});

describe('src/index entry point', () => {
  afterEach(() => {
    createAppMock.mockClear();
  });

  it('wires createApp() with identity, stateless sessionMode, and opt-in usage reporting', async () => {
    await import('@/index.js');

    expect(createAppMock).toHaveBeenCalledTimes(1);
    const options = createAppMock.mock.calls[0]?.[0];
    expect(options).toMatchObject({
      name: 'cdc-health-mcp-server',
      title: 'cdc-health-mcp-server',
      skills: 'skills',
      sessionMode: 'stateless',
      usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
      landing: { requireAuth: false },
    });
  });
});
