import {
  type JsPackageManager,
  builderPackages,
  builderRegistry,
  frameworkPackages,
  frameworkToBuilder,
  frameworkToRenderer,
  isPkgPrNewVersionSpecifier,
  rendererPackages,
  rendererRegistry,
  resolveStorybookVersionSpecifier,
  versions,
} from 'storybook/internal/common';

import {
  type UnmetPeerDependency,
  findStorybookPackage,
  findUnmetPeerDependencies,
  getUnmetPeerDependenciesSummary,
} from '../doctor/getUnmetPeerDependencies.ts';
import { createBlocker } from './types.ts';

/** Registry lookup timeout */
const LOOKUP_TIMEOUT_MS = 15_000;

const isCorePackage = (name: string | undefined): name is keyof typeof versions =>
  !!name && Object.hasOwn(versions, name);

type CheckedPackage = {
  name: keyof typeof versions;
  /** The framework that brings it in, when the project doesn't declare it */
  framework?: string;
};

/** Declared core frameworks, renderers and builders, plus each framework's renderer and builder */
const getCheckedPackages = (projectDependencies: Record<string, string>) => {
  const packages = new Map<string, CheckedPackage>();
  for (const name of Object.keys(projectDependencies)) {
    if (!isCorePackage(name)) {
      continue;
    }
    const isFramework = Object.hasOwn(frameworkPackages, name);
    if (
      isFramework ||
      Object.hasOwn(rendererPackages, name) ||
      Object.hasOwn(builderPackages, name)
    ) {
      packages.set(name, { name });
    }
    if (isFramework) {
      const framework = frameworkPackages[name];
      const renderer = rendererRegistry[frameworkToRenderer[framework]]?.packageName;
      const builder = builderRegistry[frameworkToBuilder[framework]]?.packageName;
      for (const dependency of [renderer, builder]) {
        // A renderer that is itself a framework (e.g. `@storybook/angular`) isn't a dependency
        if (
          isCorePackage(dependency) &&
          !Object.hasOwn(frameworkPackages, dependency) &&
          !packages.has(dependency)
        ) {
          packages.set(dependency, { name: dependency, framework: name });
        }
      }
    }
  }
  return [...packages.values()];
};

/** Peer ranges per `name@version`, shared by the projects of a monorepo. `null` on failure. */
const publishedPeerDependencies = new Map<string, Promise<Record<string, string> | null>>();

const getPublishedPeerDependencies = (
  packageManager: JsPackageManager,
  packageName: string,
  version: string
) => {
  const key = `${packageName}@${version}`;
  let lookup = publishedPeerDependencies.get(key);
  if (!lookup) {
    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    lookup = Promise.race([
      packageManager.getPublishedPeerDependencies(packageName, version, { signal }),
      // The signal stops the process, but a wrapper (e.g. `npm.cmd`) can keep the pipe open
      new Promise<null>((resolve) => signal.addEventListener('abort', () => resolve(null))),
    ]);
    publishedPeerDependencies.set(key, lookup);
  }
  return lookup;
};

/** @internal Only for tests */
export const clearPublishedPeerDependenciesCache = () => publishedPeerDependencies.clear();

/**
 * Blocks when a framework, renderer or builder, at the version being installed, requires a peer the
 * project pins out of range. Ranges come from the registry since the old version is still installed.
 */
export const blocker = createBlocker({
  id: 'peerDependencies',
  async check({ packageManager }) {
    try {
      const projectDependencies = packageManager.getAllDependencies();
      // A pkg.pr.new build isn't on the registry, so its ranges can't be read
      const target = resolveStorybookVersionSpecifier() ?? projectDependencies.storybook;
      if (isPkgPrNewVersionSpecifier(target)) {
        return false;
      }

      const unmet = await Promise.all(
        getCheckedPackages(projectDependencies).map(
          async ({ name: packageName, framework }): Promise<UnmetPeerDependency[]> => {
            const targetVersion = versions[packageName];
            const peerDependencies = await getPublishedPeerDependencies(
              packageManager,
              packageName,
              targetVersion
            );
            if (!peerDependencies) {
              return [];
            }
            // The old version's location, so peers resolve where the new one will be installed
            const found =
              (await findStorybookPackage(packageManager, packageName)) ??
              (framework ? await findStorybookPackage(packageManager, framework) : null);

            return findUnmetPeerDependencies({
              packageManager,
              packageName,
              packageVersion: targetVersion,
              peerDependencies,
              cwd: found?.cwd,
              skipPeer: (peerName) => !Object.hasOwn(projectDependencies, peerName),
            });
          }
        )
      );

      // A peer shared by a framework and its renderer (e.g. `vite`) is reported once
      const seen = new Set<string>();
      const reported = unmet.flat().filter(({ peerName, peerRange, installedVersion }) => {
        const key = `${peerName}@${peerRange}@${installedVersion}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });

      return reported.length > 0 && reported;
    } catch {
      return false;
    }
  },
  log(unmet: UnmetPeerDependency[]) {
    return {
      title: 'Unsupported peer dependency versions',
      message: getUnmetPeerDependenciesSummary(
        unmet,
        'Upgrade these dependencies to a version in the required range first, then upgrade Storybook.'
      ),
    };
  },
});
