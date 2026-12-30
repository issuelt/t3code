import type { ThemeDefinition } from "@t3tools/shared/themePalettes";
import {
  flattenThemeColor,
  themeColorWithAlpha,
  type MobileThemeVariables,
} from "@t3tools/shared/mobileTheme";

import type { ThemeId, ThemePreference } from "../state/preferences.logic.ts";
import { themeFor } from "../ui/theme.ts";

export interface WidgetPalette {
  readonly background: string;
  readonly foreground: string;
  readonly secondary: string;
  readonly track: string;
  readonly danger: string;
  readonly accent: string;
}

export interface WidgetTheme {
  readonly mode: ThemePreference;
  readonly light: WidgetPalette;
  readonly dark: WidgetPalette;
}

/** The app's light and dark theme as the widgets draw them. */
export function createWidgetTheme(preferences: {
  readonly theme: ThemePreference;
  readonly lightThemeId: ThemeId;
  readonly darkThemeId: ThemeId;
  readonly customThemes?: ReadonlyArray<ThemeDefinition>;
}): WidgetTheme {
  const palette = (variables: MobileThemeVariables): WidgetPalette => ({
    background: variables["--color-card"],
    foreground: variables["--color-foreground"],
    secondary: variables["--color-foreground-secondary"],
    track: flattenThemeColor(
      themeColorWithAlpha(variables["--color-foreground"], 0.07),
      variables["--color-card"],
    ),
    danger: variables["--color-danger-foreground"],
    accent: variables["--color-primary"],
  });
  return {
    mode: preferences.theme,
    light: palette(
      themeFor(preferences.lightThemeId, "light", preferences.customThemes ?? []).variables,
    ),
    dark: palette(
      themeFor(preferences.darkThemeId, "dark", preferences.customThemes ?? []).variables,
    ),
  };
}
