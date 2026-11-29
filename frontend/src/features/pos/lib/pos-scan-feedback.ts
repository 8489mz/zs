/**
 * Audio & Barcode Scan Validation Feedback for POS Anti-Sweethearting ("التمرير الوهمي").
 * Plays an unmistakable two-tone low warning buzz via WebAudio when a rapid barcode scan
 * fails to match any active product/unit so a cashier cannot mask an unregistered scan
 * behind the USB scanner's hardware beep.
 */

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new AudioCtx();
    } catch {
      return null;
    }
  }
  return sharedAudioCtx;
}

export function playPosScanErrorBuzz(): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.setValueAtTime(160, now + 0.14);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.24, now + 0.015);
    gain.gain.setValueAtTime(0.24, now + 0.12);
    gain.gain.setValueAtTime(0.04, now + 0.135);
    gain.gain.setValueAtTime(0.26, now + 0.15);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.3);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.31);
  } catch {
    // Never fail POS flow if browser audio policy blocks synthesis
  }
}

/**
 * Distinguishes a hardware barcode / SKU string from human product-name search queries.
 * True for pure numeric codes >= 5 digits or ASCII SKU/code tokens >= 6 chars with digits.
 * False for Arabic text, spaces, or plain alphabetical words.
 */
export function isLikelyScannedBarcode(raw: string): boolean {
  const trimmed = String(raw || '').trim();
  if (trimmed.length < 5 || trimmed.length > 48) return false;
  if (/\s/.test(trimmed)) return false;
  // Pure numeric barcode (EAN-8, UPC-A, EAN-13, ITF-14, internal numeric codes)
  if (/^\d{5,32}$/.test(trimmed)) return true;
  // Alphanumeric SKU / invoice / serial code containing at least 2 digits and ASCII code chars only
  if (/^[A-Za-z0-9._*-]{6,48}$/.test(trimmed)) {
    const digitCount = (trimmed.match(/\d/g) || []).length;
    return digitCount >= 2;
  }
  return false;
}
