import fs from 'fs';
import path from 'path';
import type { ExtensionManifest } from '@sde-code/protocol';
import { createServiceIdentifier, IDatabaseService, ILogService } from '../../platform';

export interface InstalledExtension {
  id: string;
  rootDir: string;
  manifest: ExtensionManifest;
}

export interface IInstalledExtensions {
  /** The folder the marketplace installs into (userData/extensions). Until this is set, nothing is listed. */
  initialize(extensionsDir: string): void;
  /** Marketplace extensions that are installed and enabled. Read afresh on each call, so an install,
   * removal or toggle takes effect without a restart. */
  list(): InstalledExtension[];
}

export const IInstalledExtensions = createServiceIdentifier<IInstalledExtensions>('installedExtensions');

/**
 * Marketplace extensions, read as data only. They are deliberately kept out of ExtensionHostService:
 * that runs an extension's code (in a `vm` context, which is not a security boundary) and lets a
 * manifest name programs to launch. Anyone can publish to the marketplace, so only contributions that
 * are plain data — theme colours and snippet files — are taken from here.
 */
export class InstalledExtensions implements IInstalledExtensions {
  static readonly inject = [IDatabaseService, ILogService] as const;

  private extensionsDir: string | null = null;

  constructor(
    private readonly databaseService: IDatabaseService,
    private readonly logService: ILogService,
  ) {}

  initialize(extensionsDir: string): void {
    this.extensionsDir = extensionsDir;
  }

  list(): InstalledExtension[] {
    if (!this.extensionsDir) return [];

    const result: InstalledExtension[] = [];
    // The database says what is installed: uninstalling removes the row but leaves the files.
    for (const row of this.databaseService.getExtensions()) {
      if (row.source_type !== 'marketplace' || row.is_enabled === 0) continue;
      // The id is used as a folder name; one that isn't a plain name could reach outside the directory.
      if (row.id === '.' || row.id === '..' || /[/\\]/.test(row.id)) continue;

      const rootDir = path.join(this.extensionsDir, row.id);
      const manifestPath = path.join(rootDir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;

      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ExtensionManifest | null;
        if (manifest && typeof manifest === 'object') result.push({ id: row.id, rootDir, manifest });
      } catch (err) {
        this.logService.error(`Failed to parse manifest.json in ${rootDir}:`, err);
      }
    }
    return result;
  }
}
