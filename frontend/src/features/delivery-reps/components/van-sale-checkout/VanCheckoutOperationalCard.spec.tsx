import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VanCheckoutOperationalCard } from './VanCheckoutOperationalCard';

const t = ((_key: string, fallback?: string) => fallback ?? _key) as never;

function renderCard() {
  return render(
    <VanCheckoutOperationalCard
      t={t}
      cartonsCount="3"
      onCartonsCountChange={vi.fn()}
      deliveryProofPhoto=""
      onDeliveryProofPhotoChange={vi.fn()}
      clearCanvasSignature={vi.fn()}
      handlePhotoUpload={vi.fn()}
      recipientSignatureData={null}
      setShowSignatureModal={vi.fn()}
      isCreditOrSplitDebt={false}
      localNotes=""
      setLocalNotes={vi.fn()}
      autoShareWhatsApp={false}
      setAutoShareWhatsApp={vi.fn()}
      showSignaturePad={false}
      canvasRef={{ current: null }}
      handleStartDraw={vi.fn()}
      handleDraw={vi.fn()}
      handleEndDraw={vi.fn()}
    />,
  );
}

describe('VanCheckoutOperationalCard delivery confirmation', () => {
  it('is one closed line by default and expands on tap', () => {
    renderCard();
    const header = screen.getByRole('button', { name: /تأكيد الاستلام/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('عدد الطرود:')).toBeNull();
    expect(screen.queryByText('+ صورة')).toBeNull();
    expect(screen.queryByText('+ هوية وتوقيع المستلم')).toBeNull();
    // notes stay visible outside the closed card
    expect(screen.getByPlaceholderText(/ملاحظات على الفاتورة/)).toBeTruthy();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('عدد الطرود:')).toBeTruthy();
    expect(screen.getByText('+ صورة')).toBeTruthy();
    expect(screen.getByText('+ هوية وتوقيع المستلم')).toBeTruthy();
  });
});
