/** Version numbers as the releases use them: three numbers without additions. */

/**
 * Split a version into its numbers.
 * @param version Text from npm, a manifest or a message.
 * @returns Three numbers, or undefined for anything else, such as pre-releases.
 */
function parse(version: string): number[] | undefined {
  return /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : undefined;
}

/**
 * Whether a text is the version of a release.
 * @param version Text to check.
 */
export function isRelease(version: unknown): version is string {
  return typeof version === 'string' && parse(version) !== undefined;
}

/**
 * Whether one version is newer than another.
 * @param version Version that may be newer.
 * @param than Version to compare it with.
 * @returns False also when one of them is not a release, so that nothing is offered on a guess.
 */
export function isNewer(version: string, than: string): boolean {
  const [a, b] = [parse(version), parse(than)];
  if (!a || !b) return false;
  const different = a.findIndex((part, i) => part !== b[i]);
  return different >= 0 && a[different] > b[different];
}
