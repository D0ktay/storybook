import { stripVTControlCharacters } from 'node:util';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { JsPackageManager, PackageJson } from 'storybook/internal/common';

import { blocker, clearPublishedPeerDependenciesCache } from './block-peer-dependencies.ts';

vi.mock('storybook/internal/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('storybook/internal/common')>()),
  versions: {
    storybook: '11.0.0',
    '@storybook/sveltekit': '11.0.0',
    '@storybook/angular-vite': '11.0.0',
    '@storybook/svelte': '11.0.0',
    '@storybook/react-vite': '11.0.0',
    '@storybook/addon-docs': '11.0.0',
  },
}));

const checkOptions = ({
  dependencies,
  published,
  installed,
}: {
  dependencies: Record<string, string>;
  published: Record<string, Record<string, string> | null>;
  installed: Record<string, PackageJson>;
}) => ({
  packageManager: {
    getAllDependencies: () => dependencies,
    getPublishedPeerDependencies: vi.fn(
      async (name: string, version: string) => published[`${name}@${version}`] ?? null
    ),
    getModulePackageJSON: async (name: string) => installed[name] ?? null,
  } as unknown as JsPackageManager,
  mainConfig: { stories: [] },
  mainConfigPath: '.storybook/main.ts',
  configDir: '.storybook',
  storiesPaths: [],
});

const sveltekitProject = {
  dependencies: {
    storybook: '^10.3.3',
    '@storybook/sveltekit': '^10.3.3',
    '@sveltejs/kit': '^2.0.0',
    vite: '^6.0.0',
  },
  published: {
    '@storybook/sveltekit@11.0.0': {
      '@sveltejs/kit': '^3.0.0',
      storybook: '^11.0.0',
      svelte: '^5.0.0',
      typescript: '^5.9.0',
      vite: '^8.0.0',
    },
  },
  installed: {
    // Still the version being upgraded from: its peers must not be the ones checked
    '@storybook/sveltekit': {
      name: '@storybook/sveltekit',
      version: '10.3.3',
      peerDependencies: { '@sveltejs/kit': '^2.0.0', vite: '^5.0.0 || ^6.0.0' },
    },
    '@sveltejs/kit': { name: '@sveltejs/kit', version: '2.52.2' },
    svelte: { name: 'svelte', version: '5.59.2' },
    // Hoisted for another package, not declared by the project
    typescript: { name: 'typescript', version: '4.9.5' },
    vite: { name: 'vite', version: '6.4.3' },
  },
};

describe('peerDependencies blocker', () => {
  beforeEach(() => {
    clearPublishedPeerDependenciesCache();
  });

  it('blocks on peers the project pins below what the version being installed requires', async () => {
    const result = await blocker.check(
      checkOptions({
        ...sveltekitProject,
        installed: {
          ...sveltekitProject.installed,
          '@sveltejs/kit': { name: '@sveltejs/kit', version: '3.1.0' },
        },
      })
    );

    expect(result).toEqual([
      {
        packageName: '@storybook/sveltekit',
        packageVersion: '11.0.0',
        peerName: 'vite',
        peerRange: '^8.0.0',
        installedVersion: '6.4.3',
      },
    ]);
    expect(result && blocker.log(result).title).toBe('Unsupported peer dependency versions');
    expect(result && stripVTControlCharacters(blocker.log(result).message)).toMatchInlineSnapshot(`
      "The installed versions of these peer dependencies are outside the range Storybook supports:

      - @storybook/sveltekit@11.0.0 requires vite@^8.0.0, but 6.4.3 is installed

      Upgrade these dependencies to a version in the required range first, then upgrade Storybook."
    `);
  });

  it('leaves peers below a minimum the dependenciesVersions blocker enforces to it', async () => {
    const result = await blocker.check(checkOptions(sveltekitProject));

    // @sveltejs/kit 2 is reported by the dependenciesVersions blocker with its migration steps
    expect(result).toEqual([expect.objectContaining({ peerName: 'vite' })]);
  });

  it('reports a peer whose required range is above the minimum dependenciesVersions enforces', async () => {
    const result = await blocker.check(
      checkOptions({
        ...sveltekitProject,
        installed: {
          ...sveltekitProject.installed,
          '@sveltejs/kit': { name: '@sveltejs/kit', version: '3.1.0' },
          // Below the 6.3.0 minimum, which alone would not satisfy ^8.0.0
          vite: { name: 'vite', version: '5.4.0' },
        },
      })
    );

    expect(result).toEqual([
      expect.objectContaining({ peerName: 'vite', peerRange: '^8.0.0', installedVersion: '5.4.0' }),
    ]);
  });

  it('resolves peers from the workspace package where the framework is installed', async () => {
    const copies: Record<string, Record<string, PackageJson>> = {
      '/repo/apps/web': {
        '@storybook/sveltekit': { name: '@storybook/sveltekit', version: '10.3.3' },
        vite: { name: 'vite', version: '8.0.3' },
      },
      // Hoisted for a sibling workspace
      '/repo': { vite: { name: 'vite', version: '6.4.3' } },
    };
    const options = checkOptions(sveltekitProject);
    Object.assign(options.packageManager, {
      packageJsonPaths: ['/repo/apps/web/package.json', '/repo/package.json'],
      getModulePackageJSON: async (name: string, cwd?: string) =>
        copies[cwd ?? '/repo']?.[name] ?? null,
    });

    expect(await blocker.check(options)).toBe(false);
  });

  it('blocks on a TypeScript version the version being installed no longer supports', async () => {
    const result = await blocker.check(
      checkOptions({
        dependencies: { '@storybook/react-vite': '^10.3.3', typescript: '~5.4.0' },
        published: {
          '@storybook/react-vite@11.0.0': { typescript: '^5.9.0 || ^6.0.0 || ^7.0.0' },
        },
        installed: { typescript: { name: 'typescript', version: '5.4.5' } },
      })
    );

    expect(result).toEqual([
      expect.objectContaining({ peerName: 'typescript', installedVersion: '5.4.5' }),
    ]);
  });

  it('reports a peer shared by a framework and its renderer once', async () => {
    const result = await blocker.check(
      checkOptions({
        ...sveltekitProject,
        dependencies: { ...sveltekitProject.dependencies, '@storybook/svelte': '^10.3.3' },
        published: {
          ...sveltekitProject.published,
          '@storybook/svelte@11.0.0': { svelte: '^5.0.0', vite: '^8.0.0' },
        },
      })
    );

    expect(result).toEqual([expect.objectContaining({ peerName: 'vite' })]);
  });

  it('looks up each published version once across projects', async () => {
    const first = checkOptions(sveltekitProject);
    const second = checkOptions(sveltekitProject);

    await Promise.all([blocker.check(first), blocker.check(second)]);

    expect(vi.mocked(first.packageManager.getPublishedPeerDependencies)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(second.packageManager.getPublishedPeerDependencies)).not.toHaveBeenCalled();
  });

  it('does not block when the registry lookup times out', async () => {
    vi.useFakeTimers();
    try {
      const options = checkOptions(sveltekitProject);
      vi.mocked(options.packageManager.getPublishedPeerDependencies).mockReturnValue(
        new Promise(() => {})
      );

      const result = blocker.check(options);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(await result).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not block when the version being installed has no peers', async () => {
    const result = await blocker.check(
      checkOptions({ ...sveltekitProject, published: { '@storybook/sveltekit@11.0.0': {} } })
    );

    expect(result).toBe(false);
  });

  it('does not block when the peers are in range', async () => {
    const result = await blocker.check(
      checkOptions({
        ...sveltekitProject,
        installed: {
          ...sveltekitProject.installed,
          '@sveltejs/kit': { name: '@sveltejs/kit', version: '3.1.0' },
          vite: { name: 'vite', version: '8.0.3' },
        },
      })
    );

    expect(result).toBe(false);
  });

  it('only looks up frameworks, renderers and builders', async () => {
    const options = checkOptions({
      ...sveltekitProject,
      dependencies: { ...sveltekitProject.dependencies, '@storybook/addon-docs': '^10.3.3' },
    });

    await blocker.check(options);

    expect(vi.mocked(options.packageManager.getPublishedPeerDependencies).mock.calls).toEqual([
      ['@storybook/sveltekit', '11.0.0'],
    ]);
  });

  it('does not block when the registry lookup fails', async () => {
    const result = await blocker.check(checkOptions({ ...sveltekitProject, published: {} }));

    expect(result).toBe(false);
  });

  it('does not block when reading the dependencies throws', async () => {
    const options = checkOptions(sveltekitProject);
    options.packageManager.getAllDependencies = () => {
      throw new Error('EACCES');
    };

    expect(await blocker.check(options)).toBe(false);
  });
});
