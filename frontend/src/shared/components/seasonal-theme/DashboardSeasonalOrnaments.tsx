import { useSeasonalTheme } from '@/shared/hooks/use-seasonal-theme';
import type { SeasonalThemeId } from '@/lib/seasonal-theme';
import {
  EidAdhaHangingSvg,
  EidFitrHangingSvg,
  RamadanHangingSvg,
} from './ornaments/islamic-hanging-ornaments';
import {
  HijriNewYearHangingSvg,
  NewYearHangingSvg,
} from './ornaments/year-hanging-ornaments';

type ActiveSeason = Exclude<SeasonalThemeId, 'default'>;

function SeasonHangingArtwork({ season, side }: { season: ActiveSeason; side: 'right' | 'left' }) {
  switch (season) {
    case 'ramadan':
      return <RamadanHangingSvg side={side} />;
    case 'eid_fitr':
      return <EidFitrHangingSvg side={side} />;
    case 'eid_adha':
      return <EidAdhaHangingSvg side={side} />;
    case 'hijri_new_year':
      return <HijriNewYearHangingSvg side={side} />;
    case 'new_year':
      return <NewYearHangingSvg side={side} />;
  }
}

/**
 * Executive minimalist hanging paired line-art ornaments scoped strictly to
 * the Dashboard side margins on wide viewports (>= 1440px with real empty
 * gutters outside the 1280px column). Non-interactive, scrolls naturally with
 * the page, respects prefers-reduced-motion, and hides automatically when dismissed.
 */
export function DashboardSeasonalOrnaments() {
  const { state } = useSeasonalTheme();
  if (state.effectiveTheme === 'default') return null;

  const activeSeason: ActiveSeason = state.effectiveTheme;

  return (
    <div className="zs-dashboard-ornaments-stage" aria-hidden="true">
      <div className="zs-dashboard-ornament-rail zs-dashboard-ornament-rail--right">
        <div className="zs-ornament-drop zs-ornament-drop--right">
          <div className="zs-ornament-pendulum zs-ornament-pendulum--right">
            <SeasonHangingArtwork season={activeSeason} side="right" />
          </div>
        </div>
      </div>
      <div className="zs-dashboard-ornament-rail zs-dashboard-ornament-rail--left">
        <div className="zs-ornament-drop zs-ornament-drop--left">
          <div className="zs-ornament-pendulum zs-ornament-pendulum--left">
            <SeasonHangingArtwork season={activeSeason} side="left" />
          </div>
        </div>
      </div>
    </div>
  );
}
