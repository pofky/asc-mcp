/**
 * The shapes Apple gives its two account identifiers, checked before anything
 * is saved or a connection is tried, so a pasted Team ID or a typo is named for
 * what it is instead of surfacing later as Apple's bare 401.
 */
const ISSUER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Apple's Key IDs are 10 upper-case letters and digits, as in AuthKey_<KEYID>.p8. */
const KEY_ID_RE = /^[A-Z0-9]{10}$/;

export function isIssuerId(value: string): boolean {
  return ISSUER_RE.test(value.trim());
}

export function isKeyId(value: string): boolean {
  return KEY_ID_RE.test(value.trim());
}

export const ISSUER_FORMAT_HINT =
  "An Issuer ID is a UUID like 69a6de70-03db-47e3-e053-5b8c7c11a4d1, shown above the keys list in App Store Connect > Users and Access > Integrations. It is not the Key ID or the Team ID.";

export const KEY_ID_FORMAT_HINT =
  "A Key ID is 10 letters and digits, the part after AuthKey_ in the .p8 file name.";
