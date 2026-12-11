import {
  CatalogItemState,
  CatalogUpdateReason,
  type ControlPlaneComponents,
} from '@sardeenz/types';
import type { CatalogSnapshot } from './catalog-service.js';
import type { ImportedModules } from './module-store.js';

type RunnerCatalogView = ControlPlaneComponents['schemas']['RunnerCatalogView'];
type CatalogItem = ControlPlaneComponents['schemas']['CatalogItem'];
type CatalogItemStatus = ControlPlaneComponents['schemas']['CatalogItemStatus'];

// Merge the catalog snapshot with module-store contents + transient import states into the API view.
// The transient mirror is keyed by the destination SIF stem (`sifName`) — the path is the import
// resource — and is rebound to the entry's current catalog id, so an entry whose id changed on a
// refresh still presents the status of the file being written to its path.
export function buildCatalogView(
  snapshot: CatalogSnapshot,
  importedModules: ImportedModules,
  transientBySifName: Map<string, CatalogItemStatus>,
): RunnerCatalogView {
  const importedStems = new Set(importedModules.keys());
  const catalogStems = new Set(snapshot.entries.map((e) => e.sifName));

  const runners: CatalogItem[] = snapshot.entries.map((entry) => {
    const transient = transientBySifName.get(entry.sifName);
    const status: CatalogItemStatus = transient
      ? { ...transient, id: entry.id }
      : {
          id: entry.id,
          state: importedStems.has(entry.sifName)
            ? CatalogItemState.IMPORTED
            : CatalogItemState.NOT_IMPORTED,
        };
    const catalogDigest = entry.image.match(/@sha256:([a-fA-F0-9]{64})$/)?.[1]?.toLowerCase();
    const provenance = importedModules.get(entry.sifName);
    const importedDigest = provenance?.imageDigest;
    const importedShimSource = provenance?.shimSource;

    let updateAvailable = false;
    let updateReason: CatalogUpdateReason | undefined;
    if (status.state === CatalogItemState.IMPORTED) {
      if (catalogDigest === undefined || importedDigest !== catalogDigest) {
        updateAvailable = true;
        updateReason = CatalogUpdateReason.digest_changed;
      } else if (entry.shimSource !== undefined && importedShimSource !== undefined) {
        if (entry.shimSource !== importedShimSource) {
          updateAvailable = true;
          updateReason = CatalogUpdateReason.shim_source_advanced;
        }
      } else if (entry.shimSource !== undefined) {
        updateAvailable = true;
        updateReason = CatalogUpdateReason.unprovenanced;
      }
    }
    return {
      entry,
      status,
      updateAvailable,
      ...(updateReason !== undefined ? { updateReason } : {}),
      ...(entry.shimSource !== undefined ? { catalogShimSource: entry.shimSource } : {}),
      ...(importedShimSource !== undefined ? { importedShimSource } : {}),
    };
  });

  const unmanagedModules = [...importedStems].filter((stem) => !catalogStems.has(stem)).sort();

  return {
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
    runners,
    unmanagedModules,
    invalidEntries: snapshot.invalidEntries,
  };
}

// --- uninstall in-use guard --------------------------------------------------------------------
export interface ActiveRunnerInfo {
  runnerType: string;
}

// Conservative and SOUND: block uninstall if any running model uses the entry's runnerType.
//
// We cannot precisely map a running model to a specific SIF module today — a deploy records
// runnerType (and a free-form engineConfig) but not the resolved runtimeModule/sifName, and the
// sifName↔version relationship is a naming convention nothing enforces. Matching on runnerType
// alone therefore over-blocks (you must stop dependent models before uninstalling any version of
// that engine) but never deletes a SIF backing a live runner. Precise per-module guarding needs
// the resolved runtimeModule recorded on the model at deploy time (a future enhancement).
export function isModuleInUse(entry: { runnerType: string }, active: ActiveRunnerInfo[]): boolean {
  return active.some((a) => a.runnerType === entry.runnerType);
}
