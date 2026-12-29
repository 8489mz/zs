/**
 * INV-VAN-PRINTER-ERROR-ARABIC: raw transport errors (Java bridge
 * "Broken pipe", socket failures, Web Bluetooth GATT errors) never
 * reach the rep in English. Connection-class failures say what to
 * check; anything else unrecognised becomes a plain Arabic failure.
 * Already-Arabic messages pass through unchanged.
 */
export const PRINTER_NOT_CONNECTED_MESSAGE =
  'الطابعة غير متصلة، تأكد من تفعيل البلوتوث وتشغيل الطابعة';

const CONNECTION_PATTERNS =
  /broken pipe|socket|bluetooth|gatt|not connected|connection|connect|disconnected|unreachable|refused|reset by peer|econn|epipe|printer-not-connected|native-bridge-absent|bad-bridge-response|networkerror|notfounderror|securityerror|invalidstateerror/i;

export function mapPrinterError(raw: unknown): string {
  const message =
    raw instanceof Error
      ? raw.message
      : typeof raw === 'string'
        ? raw
        : '';
  if (!message.trim()) return PRINTER_NOT_CONNECTED_MESSAGE;
  if (/[\u0600-\u06FF]/.test(message)) return message;
  if (CONNECTION_PATTERNS.test(message)) return PRINTER_NOT_CONNECTED_MESSAGE;
  return 'تعذرت الطباعة، يرجى إعادة المحاولة';
}
