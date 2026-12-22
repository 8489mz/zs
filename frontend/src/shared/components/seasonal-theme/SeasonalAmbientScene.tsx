import type { SeasonalThemeId } from '@/lib/seasonal-theme';
import { DefaultPrecisionScene } from './scenes/DefaultPrecisionScene';
import { RamadanScene } from './scenes/RamadanScene';
import { EidFitrScene } from './scenes/EidFitrScene';
import { EidAdhaScene } from './scenes/EidAdhaScene';
import { HijriNewYearScene } from './scenes/HijriNewYearScene';
import { NewYearScene } from './scenes/NewYearScene';

interface SeasonalAmbientSceneProps {
  theme: SeasonalThemeId;
  /** 'full' for Splash screen, 'login' for Login screen, 'preview' for compact preview cards */
  variant?: 'full' | 'login' | 'preview';
  /** Render the Executive Light Precision backdrop when theme is 'default' */
  includeDefaultScene?: boolean;
}

/**
 * Dispatcher for the expressive, GPU-composited inline SVG ambient scenes
 * across the Default Executive Precision theme and all 5 seasonal themes.
 */
export function SeasonalAmbientScene({
  theme,
  variant = 'full',
  includeDefaultScene = false,
}: SeasonalAmbientSceneProps) {
  if (theme === 'default' && !includeDefaultScene) return null;

  const compact = variant === 'preview';
  const variantClass =
    variant === 'login'
      ? 'zs-scene-variant-login'
      : variant === 'preview'
        ? 'zs-scene-variant-preview'
        : 'zs-scene-variant-full';

  return (
    <div className={`zs-seasonal-ambient-root ${variantClass}`} aria-hidden="true">
      {theme === 'default' && <DefaultPrecisionScene compact={compact} />}
      {theme === 'ramadan' && <RamadanScene compact={compact} />}
      {theme === 'eid_fitr' && <EidFitrScene compact={compact} />}
      {theme === 'eid_adha' && <EidAdhaScene compact={compact} />}
      {theme === 'hijri_new_year' && <HijriNewYearScene compact={compact} />}
      {theme === 'new_year' && <NewYearScene compact={compact} />}
    </div>
  );
}
