import {
  type JsPackageManager,
  builderPackages,
  frameworkPackages,
  rendererPackages,
  versions,
} from 'storybook/internal/common';
import { logger } from 'storybook/internal/node-logger';

import semver from 'semver';

import {
  type UnmetPeerDependency,
  findStorybookPackage,
  findUnmetPeerDependencies,
  getUnmetPeerDependenciesSummary,
} from '../doctor/getUnmetPeerDependencies.ts';
import { conditionalVersionsMap, minimalVersionsMap } from './block-dependencies-versions.ts';
import { createBlocker } from './types.ts';

/** A slower registry lookup doesn't block */
const LOOKUP_TIMEOUT_MS = 15_000;

const isCheckedPackage = (name: string) =>
  Object.hasOwn(versions, name) &&
  (Object.hasOwn(frameworkPackages, name) ||
    Object.hasOwn(rendererPackages, name) ||
    Object.hasOwn(builderPackages, name));

/** The minimum the `dependenciesVersions` blocker enforces, if any */
const getEnforcedMinimum = (name: string): string | undefined => {
  if (Object.hasOwn(minimalVersionsMap, name)) {
    return minimalVersionsMap[name as keyof typeof minimalVersionsMap];
  }
  if (Object.hasOwn(conditionalVersionsMap, name)) {
    return conditionalVersionsMap[name as keyof typeof conditionalVersionsMap].minimumVersion;
  }
  return undefined;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    lookup = Promise.race([
      packageManager.getPublishedPeerDependencies(packageName, version),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          logger.debug(`Timed out fetching the peer dependencies of ${key}`);
          resolve(null);
        }, LOOKUP_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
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

      const unmet = await Promise.all(
        Object.keys(projectDependencies)
          .filter(isCheckedPackage)
          .map(async (packageName): Promise<UnmetPeerDependency[]> => {
            const targetVersion = versions[packageName as keyof typeof versions];
            const peerDependencies = await getPublishedPeerDependencies(
              packageManager,
              packageName,
              targetVersion
            );
            if (!peerDependencies) {
              return [];
            }
            // The old version's location, so peers resolve where the new one will be installed
            const found = await findStorybookPackage(packageManager, packageName);

            return findUnmetPeerDependencies({
              packageManager,
              packageName,
              packageVersion: targetVersion,
              peerDependencies,
              cwd: found?.cwd,
              skipPeer: (peerName) => !Object.hasOwn(projectDependencies, peerName),
            });
          })
      );

      const seen = new Set<string>();
      const reported = unmet.flat().filter(({ peerName, peerRange, installedVersion }) => {
        // Left to `dependenciesVersions` when its minimum alone is enough for this peer
        const minimum = getEnforcedMinimum(peerName);
        if (
          minimum &&
          semver.lt(installedVersion, minimum) &&
          semver.satisfies(minimum, peerRange)
        ) {
          return false;
        }
        // A peer shared by a framework and its renderer (e.g. `vite`) is reported once
        const key = `${peerName}@${peerRange}@${installedVersion}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });

      return reported.length > 0 && reported;
    } catch (error) {
      logger.debug(`Could not check the peer dependencies to upgrade to: ${String(error)}`);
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
