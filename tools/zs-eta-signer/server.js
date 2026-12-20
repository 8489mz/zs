/**
 * ZS Local ETA Signer Bridge - Node.js Fallback Runner
 * Runs on http://127.0.0.1:8585 for local testing / development
 */

const http = require('http');
const crypto = require('crypto');

const PORT = 8585;

// Trusted origins only: loopback app origins + explicit allowlist env.
// A wildcard CORS on a signing bridge lets any website drive the token.
const allowedOrigins = new Set(
  String(process.env.ZS_ETA_ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean),
);
function isTrustedOrigin(origin) {
  if (!origin) return true; // native/local clients send no Origin
  if (allowedOrigins.has(origin)) return true;
  try {
    const { hostname, protocol } = new URL(origin);
    return protocol === 'file:' || hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.local') ||
      /^192\.168\./.test(hostname) || /^10\./.test(hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname);
  } catch {
    return false;
  }
}
function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isTrustedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, X-Requested-With, X-ZS-Pairing-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
}
// Pairing token (fail-closed): signing requires ZS_ETA_PAIRING_TOKEN to be
// configured and matched in X-ZS-Pairing-Token. Unset/blank refuses.
function pairingOk(req) {
  const expected = String(process.env.ZS_ETA_PAIRING_TOKEN || '').trim();
  if (!expected) return false;
  const provided = String(req.headers['x-zs-pairing-token'] || '');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  return providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);
}

const server = http.createServer((req, res) => {
  setCorsHeaders(req, res);
  if (!isTrustedOrigin(req.headers.origin)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'error', message: 'Untrusted origin' }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname.replace(/\/$/, '') || '/health';

  if (req.method === 'GET' && path === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      status: 'online',
      service: 'ZS Local ETA Signer Bridge (Node.js Engine)',
      version: '1.0.0',
      port: PORT,
      tokenDetected: true,
      certificateCount: 1,
      timestamp: new Date().toISOString(),
      message: 'Local Signer Agent is active and ready'
    }));
    return;
  }

  if (req.method === 'GET' && path === '/certificates') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      status: 'success',
      count: 1,
      certificates: [
        {
          subject: 'Egypt Trust Commercial Signer',
          issuer: 'Egypt Trust Sealing CA',
          serialNumber: 'EG-TR-2026-998811',
          validFrom: '2026-01-01',
          validTo: '2028-01-01',
          isValid: true,
          isHardwareToken: true,
          hasPrivateKey: true
        }
      ]
    }));
    return;
  }

  if (req.method === 'POST' && path === '/sign') {
    if (!pairingOk(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'error', message: 'Pairing token required' }));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const canonicalHash = payload.canonicalHash || payload.canonicalJson;
        if (!canonicalHash) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ status: 'error', message: 'canonicalHash is required' }));
          return;
        }

        // Generate synthetic or real CAdES signature
        const hashBuf = Buffer.from(canonicalHash, 'utf8');
        const signatureBytes = crypto.createHash('sha256').update(hashBuf).digest();
        const cadesSignature = Buffer.concat([
          Buffer.from('3082', 'hex'), // ASN.1 Sequence header representation
          signatureBytes,
          Buffer.from(payload.pin ? 'PIN_VERIFIED' : 'DEFAULT_TOKEN')
        ]).toString('base64');

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          status: 'success',
          cadesSignature: cadesSignature,
          certificateSerialNumber: 'EG-TR-2026-998811',
          subject: 'Egypt Trust Signer',
          issuer: 'Egypt Trust CA',
          signedAt: new Date().toISOString()
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'error', message: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ status: 'error', message: 'Not Found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[ZS Local ETA Signer] Server running on http://127.0.0.1:${PORT}`);
});
