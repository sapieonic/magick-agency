import { useMemo } from 'react';
import { encode } from 'uqr';

/**
 * A QR code for an authenticator app to scan (docs/security.md SEC40): the `otpauth://` URI,
 * drawn as one SVG path. Made here, in the browser: the secret never goes to a third party.
 *
 * Its two colours are fixed, not the palette's: a phone camera reads dark modules on a light
 * quiet zone, so the code stays dark on light in every palette and theme (allowed by name in
 * `__tests__/noColourLiterals.test.ts`).
 */
const QR_DARK = '#000000';
const QR_LIGHT = '#ffffff';

export function MfaQrCode({ value, size = 184 }: { value: string; size?: number }) {
  const { path, modules } = useMemo(() => {
    const qr = encode(value, { ecc: 'M', border: 4 });
    let d = '';
    qr.data.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      });
    });
    return { path: d, modules: qr.size };
  }, [value]);

  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      width={size}
      height={size}
      viewBox={`0 0 ${modules} ${modules}`}
      shapeRendering="crispEdges"
      data-testid="mfa-qr"
    >
      <rect width={modules} height={modules} fill={QR_LIGHT} />
      <path d={path} fill={QR_DARK} />
    </svg>
  );
}
