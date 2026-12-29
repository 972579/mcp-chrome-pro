/**
 * Stands in for what the vendored files of Chrome DevTools import from the rest of it: translated
 * texts and HTML for its panel. Here every message is plain English text.
 */

/** Fills the places of a message, for example `{PROPERTY_NAME}`. */
const fill = (message: string, values: Record<string, unknown> = {}): string =>
  message.replace(/\{(\w+)\}/g, (place, name) => String(values[name] ?? place));

/** `core/i18n`: messages by key; the first parameter of the others is what `registerUIStrings` gave. */
export const i18n = {
  registerUIStrings: (_file: string, messages: Record<string, string>) => messages,
  getLocalizedString: (_messages: unknown, message: string, values?: Record<string, unknown>) =>
    fill(message, values),
};

/** `ui/i18n`: the same for messages with HTML in their places. */
export const getFormatLocalizedStringTemplate = i18n.getLocalizedString;

/** `ui/lit`: a template without its tags. */
export const html = (parts: TemplateStringsArray, ...values: unknown[]): string =>
  parts.map((part, i) => part.replace(/<[^>]*>/g, '') + String(values[i] ?? '')).join('');

/** `core/sdk`: used for variable fonts only, about which nothing is said here. */
export const CSSPropertyParser = {
  parseFontFamily: (): string[] => [],
  parseFontVariationSettings: (): object[] => [],
};
