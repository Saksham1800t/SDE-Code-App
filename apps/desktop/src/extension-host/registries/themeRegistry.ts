import type { ThemeVariables } from '@sde-code/sdk';
import type { ExtensionManifest } from '@sde-code/protocol';
import { createServiceIdentifier } from '../../platform';
import { IExtensionHostService } from '../runtime';
import { IInstalledExtensions } from './installedExtensions';

export interface ThemeInfo {
  id: string;
  extensionId: string;
  variables: ThemeVariables;
}

export interface IThemeRegistry {
  list(): ThemeInfo[];
}

export const IThemeRegistry = createServiceIdentifier<IThemeRegistry>('themeRegistry');

interface ThemeRegistrationPayload {
  id: string;
  variables: ThemeVariables;
}

/** The colour names a published theme's manifest uses, and the variable each one sets. */
const MANIFEST_COLORS: Record<string, string> = {
  '--bg-primary': 'bgPrimary',
  '--bg-secondary': 'bgSecondary',
  '--bg-tertiary': 'bgTertiary',
  '--border-color': 'borderColor',
  '--text-primary': 'textPrimary',
  '--text-secondary': 'textSecondary',
  '--text-muted': 'textMuted',
  '--accent-cyan': 'accentCyan',
  '--accent-cyan-glow': 'accentCyanGlow',
};

/** Hex, rgb()/hsl() or a colour name — nothing else from a downloaded manifest reaches the stylesheet. */
const COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%/]+\)|[a-z]+)$/i;

/** Reads the theme a marketplace extension declares as data, in the form the publish wizard writes:
 * `provides: { theme: { name, colors } }`. */
function readManifestTheme(manifest: ExtensionManifest): ThemeRegistrationPayload | null {
  const theme = (manifest.provides as unknown as { theme?: { name?: unknown; colors?: unknown } } | undefined)?.theme;
  if (!theme || typeof theme.name !== 'string' || !theme.name.trim()) return null;
  if (!theme.colors || typeof theme.colors !== 'object') return null;

  const variables: Record<string, string> = {};
  for (const [manifestName, variable] of Object.entries(MANIFEST_COLORS)) {
    const value = (theme.colors as Record<string, unknown>)[manifestName];
    if (typeof value === 'string' && value.length <= 64 && COLOR.test(value)) variables[variable] = value;
  }
  if (Object.keys(variables).length === 0) return null;

  // The theme picker shows the id as the label, so it is the theme's display name.
  return { id: theme.name.trim(), variables: variables as unknown as ThemeVariables };
}

export class ThemeRegistry implements IThemeRegistry {
  static readonly inject = [IExtensionHostService, IInstalledExtensions] as const;
  constructor(
    private readonly extensionHostService: IExtensionHostService,
    private readonly installedExtensions?: IInstalledExtensions,
  ) {}

  list(): ThemeInfo[] {
    const themes: ThemeInfo[] = this.extensionHostService.getRegistrations('theme').map((registration) => {
      const payload = registration.payload as ThemeRegistrationPayload;
      return { id: payload.id, extensionId: registration.extensionId, variables: payload.variables };
    });

    const taken = new Set(themes.map((t) => t.id));
    for (const { id: extensionId, manifest } of this.installedExtensions?.list() ?? []) {
      const theme = readManifestTheme(manifest);
      // First one wins, so a download can't replace a theme that ships with the app.
      if (!theme || taken.has(theme.id)) continue;
      taken.add(theme.id);
      themes.push({ id: theme.id, extensionId, variables: theme.variables });
    }
    return themes;
  }
}
