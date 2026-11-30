import { stripVTControlCharacters } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type JsPackageManager, type PackageJson, versions } from 'storybook/internal/common';

import { blocker, clearPublishedPeerDependenciesCache } from './block-peer-dependencies.ts';

const target = versions['@storybook/sveltekit'];

type Scenario = {
  /** `null` makes reading them throw */
  dependencies: Record<string, string> | null;
  /** Published peer ranges per `name@version`, or a registry that never answers */
  published: Record<string, Record<string, string>> | 'hang';
  /** Installed package.json files per directory, `/repo` being the project root */
  installed: Record<string, Record<string, PackageJson>>;
  packageJsonPaths: string[];
};

const sveltekitProject = (): Scenario => ({
  dependencies: {
    storybook: '^10.3.3',
    '@storybook/sveltekit': '^10.3.3',
    '@sveltejs/kit': '^2.0.0',
    vite: '^6.0.0',
  },
  published: {
    [`@storybook/sveltekit@${target}`]: {
      '@sveltejs/kit': '^3.0.0',
      storybook: `^${target}`,
      svelte: '^5.0.0',
      typescript: '^5.9.0',
      vite: '^8.0.0',
    },
  },
  installed: {
    '/repo': {
      // Still the version being upgraded from: its peers must not be the ones checked
      '@storybook/sveltekit': {
        name: '@storybook/sveltekit',
        version: '10.3.3',
        peerDependencies: { '@sveltejs/kit': '^2.0.0', vite: '^5.0.0 || ^6.0.0' },
      },
      '@sveltejs/kit': { name: '@sveltejs/kit', version: '3.1.0' },
      svelte: { name: 'svelte', version: '5.59.2' },
      // Hoisted for another package, not declared by the project
      typescript: { name: 'typescript', version: '4.9.5' },
      vite: { name: 'vite', version: '6.4.3' },
    },
  },
  packageJsonPaths: ['/repo/package.json'],
});

let scenario: Scenario;
let packageManager: JsPackageManager;
let lookupTimeout: AbortController;

const check = () =>
  blocker.check({
    packageManager,
    mainConfig: { stories: [] },
    mainConfigPath: '.storybook/main.ts',
    configDir: '.storybook',
    storiesPaths: [],
  });

describe('peerDependencies blocker', () => {
  beforeEach(() => {
    clearPublishedPeerDependenciesCache();
    // What `npx storybook@<version> upgrade` passes on
    vi.stubEnv('STORYBOOK_VERSION_SPECIFIER', `storybook@${target}`);
    lookupTimeout = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => lookupTimeout.signal);
    scenario = sveltekitProject();
    packageManager = {
      get packageJsonPaths() {
        return scenario.packageJsonPaths;
      },
      getAllDependencies: vi.fn(() => {
        if (!scenario.dependencies) {
          throw new Error('EACCES');
        }
        return scenario.dependencies;
      }),
      getPublishedPeerDependencies: vi.fn((name: string, version: string) =>
        scenario.published === 'hang'
          ? new Promise(() => {})
          : Promise.resolve(scenario.published[`${name}@${version}`] ?? null)
      ),
      getModulePackageJSON: vi.fn(
        async (name: string, cwd = '/repo') => scenario.installed[cwd]?.[name] ?? null
      ),
    } as unknown as JsPackageManager;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('blocks on peers the project pins below what the version being installed requires', async () => {
    const result = await check();

    expect(result).toEqual([
      {
        packageName: '@storybook/sveltekit',
        packageVersion: target,
        peerName: 'vite',
        peerRange: '^8.0.0',
        installedVersion: '6.4.3',
      },
    ]);
    expect(result && blocker.log(result).title).toBe('Unsupported peer dependency versions');
    expect(
      result && stripVTControlCharacters(blocker.log(result).message).replace(target, '<target>')
    ).toMatchInlineSnapshot(`
      "The installed versions of these peer dependencies are outside the range Storybook supports:

      - @storybook/sveltekit@<target> requires vite@^8.0.0, but 6.4.3 is installed

      Upgrade these dependencies to a version in the required range first, then upgrade Storybook."
    `);
  });

  it('also reports a peer the dependenciesVersions blocker reports', async () => {
    scenario.installed['/repo']['@sveltejs/kit'] = { name: '@sveltejs/kit', version: '2.52.2' };

    expect(await check()).toEqual([
      expect.objectContaining({ peerName: '@sveltejs/kit', installedVersion: '2.52.2' }),
      expect.objectContaining({ peerName: 'vite' }),
    ]);
  });

  it('does not block when the peers are in range', async () => {
    scenario.installed['/repo'].vite = { name: 'vite', version: '8.0.3' };

    expect(await check()).toBe(false);
  });

  it('blocks on a TypeScript version the version being installed no longer supports', async () => {
    scenario.dependencies!.typescript = '~5.4.0';
    scenario.installed['/repo'].typescript = { name: 'typescript', version: '5.4.5' };
    scenario.installed['/repo'].vite = { name: 'vite', version: '8.0.3' };

    expect(await check()).toEqual([
      expect.objectContaining({ peerName: 'typescript', installedVersion: '5.4.5' }),
    ]);
  });

  it("checks the framework's renderer and builder, even when the project doesn't declare them", async () => {
    await check();

    expect(vi.mocked(packageManager.getPublishedPeerDependencies).mock.calls).toEqual([
      ['@storybook/sveltekit', target, { signal: expect.any(AbortSignal) }],
      ['@storybook/svelte', versions['@storybook/svelte'], { signal: expect.any(AbortSignal) }],
      [
        '@storybook/builder-vite',
        versions['@storybook/builder-vite'],
        { signal: expect.any(AbortSignal) },
      ],
    ]);
  });

  it('reports a renderer peer the project declares', async () => {
    scenario.dependencies = { '@storybook/react-vite': '^10.3.3', '@types/react': '^17.0.0' };
    scenario.published = {
      [`@storybook/react@${versions['@storybook/react']}`]: {
        '@types/react': '^18.0.0 || ^19.0.0',
      },
    };
    scenario.installed['/repo']['@types/react'] = { name: '@types/react', version: '17.0.80' };

    expect(await check()).toEqual([
      expect.objectContaining({ packageName: '@storybook/react', peerName: '@types/react' }),
    ]);
  });

  it("doesn't check another framework standing in as the renderer", async () => {
    scenario.dependencies = { '@storybook/angular-vite': '^10.3.3' };

    await check();

    expect(
      vi.mocked(packageManager.getPublishedPeerDependencies).mock.calls.map(([name]) => name)
    ).toEqual(['@storybook/angular-vite', '@storybook/builder-vite']);
  });

  it("resolves a renderer's peers from its framework when the renderer isn't found", async () => {
    scenario.dependencies = { '@storybook/react-vite': '^10.3.3', '@types/react': '^17.0.0' };
    scenario.packageJsonPaths = ['/repo/apps/web/package.json', '/repo/package.json'];
    scenario.published = {
      [`@storybook/react@${versions['@storybook/react']}`]: {
        '@types/react': '^18.0.0 || ^19.0.0',
      },
    };
    scenario.installed = {
      // pnpm links the framework and its peers into the child package only
      '/repo/apps/web': {
        '@storybook/react-vite': { name: '@storybook/react-vite', version: '10.3.3' },
        '@types/react': { name: '@types/react', version: '17.0.80' },
      },
      // Hoisted at the root for a sibling workspace
      '/repo': { '@types/react': { name: '@types/react', version: '19.1.0' } },
    };

    expect(await check()).toEqual([
      expect.objectContaining({ peerName: '@types/react', installedVersion: '17.0.80' }),
    ]);
  });

  it('reports a peer shared by a framework and its renderer once', async () => {
    (scenario.published as Record<string, Record<string, string>>)[
      `@storybook/svelte@${versions['@storybook/svelte']}`
    ] = {
      svelte: '^5.0.0',
      vite: '^8.0.0',
    };

    expect(await check()).toEqual([expect.objectContaining({ peerName: 'vite' })]);
  });

  it('resolves peers from the workspace package where the framework is installed', async () => {
    scenario.packageJsonPaths = ['/repo/apps/web/package.json', '/repo/package.json'];
    scenario.installed['/repo/apps/web'] = {
      '@storybook/sveltekit': { name: '@storybook/sveltekit', version: '10.3.3' },
      vite: { name: 'vite', version: '8.0.3' },
    };
    // Hoisted at the root for a sibling workspace
    scenario.installed['/repo'] = { vite: { name: 'vite', version: '6.4.3' } };

    expect(await check()).toBe(false);
  });

  it('looks up each published version once across projects', async () => {
    await Promise.all([check(), check()]);

    expect(packageManager.getPublishedPeerDependencies).toHaveBeenCalledTimes(3);
  });

  it('does not block when the registry lookup times out', async () => {
    scenario.published = 'hang';

    const result = check();
    lookupTimeout.abort();

    expect(await result).toBe(false);
  });

  it('does not block when the registry lookup fails', async () => {
    scenario.published = {};

    expect(await check()).toBe(false);
  });

  it('does not block when the version being installed has no peers', async () => {
    scenario.published = { [`@storybook/sveltekit@${target}`]: {} };

    expect(await check()).toBe(false);
  });

  it('does not block when upgrading to a pkg.pr.new build', async () => {
    vi.stubEnv('STORYBOOK_VERSION_SPECIFIER', 'https://pkg.pr.new/storybook@37863');

    expect(await check()).toBe(false);
    expect(packageManager.getPublishedPeerDependencies).not.toHaveBeenCalled();
  });

  it('checks a registry release when the project is on a pkg.pr.new build', async () => {
    scenario.dependencies!.storybook = 'https://pkg.pr.new/storybook@37863';

    expect(await check()).toEqual([expect.objectContaining({ peerName: 'vite' })]);
  });

  it('does not block when reading the dependencies throws', async () => {
    scenario.dependencies = null;

    expect(await check()).toBe(false);
  });
});
