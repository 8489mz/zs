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
  it('is one closed line by default (including notes) and expands on tap', () => {
    renderCard();
    const header = screen.getByRole('button', { name: /تأكيد الاستلام/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('عدد الطرود:')).toBeNull();
    expect(screen.queryByText('+ صورة')).toBeNull();
    expect(screen.queryByText('+ هوية وتوقيع المستلم')).toBeNull();
    // INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS: notes stay collapsed inside
    // «تأكيد الاستلام» so checkout fits on a single handheld screen without scroll.
    expect(screen.queryByPlaceholderText(/ملاحظات على الفاتورة/)).toBeNull();

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('عدد الطرود:')).toBeTruthy();
    expect(screen.getByText('+ صورة')).toBeTruthy();
    expect(screen.getByText('+ هوية وتوقيع المستلم')).toBeTruthy();
    expect(screen.getByPlaceholderText(/ملاحظات على الفاتورة/)).toBeTruthy();
  });
});
