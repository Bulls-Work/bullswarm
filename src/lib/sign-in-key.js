// A sign-in key goes into a request header. One with a line break or another
// control character inside is refused before any request, and the message
// names no part of it.

export const BAD_SIGN_IN_KEY = 'the saved sign-in key has a line break or control character inside; sign in again';

/** True when `key` is text with a control character in it. */
export function badSignInKey(key) {
  return typeof key === 'string' && /[\x00-\x1f\x7f]/.test(key);
}
