/**
 * Hides credentials in what is recorded from the network, so that a login does not end up in the
 * model's context by accident. It goes by names, so a secret under an unusual name stays visible,
 * and a script can still read what the page itself can read.
 */

/** Shown in place of a credential. */
export const HIDDEN = '[hidden]';

/** Parts of names that stand for a credential; compared without separators and case. */
const SECRET_NAME =
  /passw(?:or)?d|passphrase|passcode|pwd$|secret(?!ar)|token(?!s|iz)|apikey|accesskey|privatekey|authorization|csrf|xsrf|jwt|cookie|sess(?:ion)?id|sessionkey|signature$|^(?:sid|otp|auth|sig)$/;
/**
 * Names that only describe a credential, and tokens that mark a position in a list; an API cannot
 * be understood without them.
 */
const HARMLESS_NAME =
  /(?:endpoint|ur[il]|type|name|exp|expiry|expires|expires(?:in|at)|count|limit|usage|length)$|(?:page|next|previous|prev|continuation|cursor|sync)token/;
/** Words that make a header a credential, although they are harmless as the name of a field. */
const SECRET_HEADER_WORD = /(?:^|-)(?:auth|key|session)(?:-|$)/;

/**
 * Whether a field, parameter or header holds a credential, going by its name.
 * @param name Name in any style, e.g. `accessToken`, `access_token` or `X-Access-Token`.
 */
export function isSecretName(name: string): boolean {
  const plain = name.toLowerCase().replace(/[^a-z\d]/g, '');
  return SECRET_NAME.test(plain) && !HARMLESS_NAME.test(plain);
}

/**
 * Hide credentials in the query and fragment of an address.
 * @param url Address, or any text that contains one.
 * @returns The same text with the values of secret parameters replaced.
 */
export function redactUrl(url: string): string {
  return url.replace(
    /([?&#]([^=&#\s"'<>]{1,64})=)[^&#\s"'<>\\]+/g,
    (all, start: string, name: string) => (isSecretName(name) ? start + HIDDEN : all),
  );
}

/**
 * Hide credential headers, and credentials in addresses such as the referrer.
 * @param headers Headers from the protocol.
 * @returns Headers with lower-case names.
 */
export function redactHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([original, value]) => {
      const name = original.toLowerCase();
      const secret = isSecretName(name) || SECRET_HEADER_WORD.test(name);
      return [name, secret ? HIDDEN : redactUrl(String(value))];
    }),
  );
}

/**
 * Hide credentials in a request or response body: JSON, form data in both encodings, and addresses.
 * Works on the text, so everything else stays exactly as it was, and a body that was cut off is
 * covered, too.
 * @param body Body text.
 * @returns The text with the values of secret fields replaced.
 */
export function redactBody(body: string): string {
  const json = body.replace(
    /("([^"\\]{1,64})"\s*:\s*)(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|\\?$)|-?\d[\d.eE+-]*)/g,
    (all, start: string, name: string) => (isSecretName(name) ? `${start}"${HIDDEN}"` : all),
  );
  const multipart = json.replace(
    /(^content-disposition: form-data;[^\r\n]*?\bname="([^"\r\n]{1,64})"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n)[\s\S]*?(?=\r?\n--|(?![\s\S]))/gim,
    (all, start: string, name: string) => (isSecretName(name) ? start + HIDDEN : all),
  );
  // Form data has no mark of its own; it starts with a name and an equals sign.
  if (!/^[\w.[\]%-]{1,64}=/.test(multipart)) return redactUrl(multipart);
  return multipart.replace(/(^|&)([^=&\s]{1,64})=[^&]+/g, (all, start: string, name: string) =>
    isSecretName(name) ? `${start}${name}=${HIDDEN}` : all,
  );
}
