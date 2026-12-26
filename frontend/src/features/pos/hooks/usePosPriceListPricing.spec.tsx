import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { posApi } from '@/features/pos/api/pos.api';
import { usePosPriceListPricing } from '@/features/pos/hooks/usePosPriceListPricing';
import type { PosItem } from '@/features/pos/types/pos.types';
import type { Product } from '@/types/domain';

vi.mock('@/features/pos/api/pos.api', () => ({
  posApi: { listPriceLists: vi.fn(), calculatePriceListPrice: vi.fn() },
}));

const products = [{ id: '1', retailPrice: 100, offers: [] }] as unknown as Product[];
const line = {
  lineKey: 'a',
  productId: '1',
  qty: 1,
  price: 100,
  unitMultiplier: 1,
  priceType: 'retail',
  serials: [],
};
const answer = {
  priceListId: 3,
  appliedRule: 'product_discount',
  effectivePrice: 95,
};

function setup() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () => {
      const [cart, setCart] = useState([line] as unknown as PosItem[]);
      const pricing = usePosPriceListPricing({
        cart,
        setCart,
        customerId: '',
        customer: null,
        paymentType: 'cash',
        products,
        digits: 2,
      });
      return { cart, ...pricing };
    },
    { wrapper },
  );
}

describe('submit waits for price list pricing', () => {
  beforeEach(() => {
    vi.mocked(posApi.listPriceLists).mockResolvedValue([{ id: 3, name: 'default', is_default: true }]);
    vi.mocked(posApi.calculatePriceListPrice).mockReset();
  });

  it('holds the submit while pricing is in flight', async () => {
    let release: (value: typeof answer) => void = () => undefined;
    vi.mocked(posApi.calculatePriceListPrice).mockReturnValue(
      new Promise((resolve) => {
        release = resolve as typeof release;
      }) as never,
    );
    const { result } = setup();
    await waitFor(() => expect(posApi.calculatePriceListPrice).toHaveBeenCalled());

    let settled: string | undefined;
    const pending = result.current.ensureListPricing().then((value) => (settled = value));
    await Promise.resolve();
    expect(settled).toBeUndefined();

    await act(async () => {
      release(answer);
      await pending;
    });
    expect(settled).toBe('updated');
    expect(result.current.cart[0].price).toBe(95);
    await expect(result.current.ensureListPricing()).resolves.toBe('ready');
  });

  it('lets only the first press go on while pricing is awaited', async () => {
    let release: (value: unknown) => void = () => undefined;
    vi.mocked(posApi.calculatePriceListPrice).mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }) as never,
    );
    const { result } = setup();
    await waitFor(() => expect(posApi.calculatePriceListPrice).toHaveBeenCalled());

    const first = result.current.ensureListPricing();
    await expect(result.current.ensureListPricing()).resolves.toBe('busy');
    await act(async () => {
      release({ ...answer, appliedRule: 'none' });
      await first;
    });
    await expect(first).resolves.toBe('ready');
    await expect(result.current.ensureListPricing()).resolves.toBe('ready');
  });

  it('reports a failure and asks again on the next press', async () => {
    vi.mocked(posApi.calculatePriceListPrice).mockRejectedValue(Object.assign(new Error('bad'), { status: 500 }));
    const { result } = setup();
    await waitFor(() => expect(posApi.calculatePriceListPrice).toHaveBeenCalled());
    await expect(result.current.ensureListPricing()).resolves.toBe('failed');

    vi.mocked(posApi.calculatePriceListPrice).mockResolvedValue(answer as never);
    await act(async () => {
      await result.current.ensureListPricing();
    });
    expect(result.current.cart[0].price).toBe(95);
  });
});
