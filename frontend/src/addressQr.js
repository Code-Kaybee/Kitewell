/**
 * Build a scannable QR code data URL for a public address.
 * Returns null when no address is provided so callers can hide the code.
 */
export async function generateAddressQrCode(address) {
  if (!address) return null;
  // qrcode is only needed once an address is connected, so it is loaded then.
  const { toDataURL } = await import("qrcode");
  return toDataURL(address);
}
