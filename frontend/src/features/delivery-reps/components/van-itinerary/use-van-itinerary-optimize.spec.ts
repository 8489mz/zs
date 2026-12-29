import { describe, expect, it } from 'vitest';
import { routeOptimizeBlockMessage, routeOptimizeTargets } from './use-van-itinerary-optimize';

const c = (visitStatus: string) => ({ visitStatus });

describe('route optimize pending only (INV-VAN-ROUTE-OPTIMIZE-PENDING-ONLY)', () => {
  it('2 visited + 1 waiting: clear one-remains message, target is the pending one', () => {
    const filtered = [c('positive'), c('negative'), c('pending')];
    expect(routeOptimizeTargets(filtered)).toHaveLength(1);
    expect(routeOptimizeBlockMessage(filtered)).toContain('عميل واحد فقط');
  });
  it('all visited: route finished, no fallback to visited', () => {
    const filtered = [c('positive'), c('positive')];
    expect(routeOptimizeTargets(filtered)).toHaveLength(0);
    expect(routeOptimizeBlockMessage(filtered)).toContain('تمت زيارة جميع عملاء خط السير');
  });
  it('2+ pending: no block', () => {
    expect(routeOptimizeBlockMessage([c('positive'), c('pending'), c('pending')])).toBeNull();
  });
});
