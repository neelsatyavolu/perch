/** Which form fields hold secrets the model must never see. */

export const REDACTED = "••••";

const SECRET_AUTOCOMPLETE = /^(cc-.+|one-time-code|current-password|new-password)$/;

export function isSecretField(attrs: Record<string, string | undefined>): boolean {
  if ((attrs.type ?? "").toLowerCase() === "password") return true;
  const tokens = (attrs.autocomplete ?? "").toLowerCase().split(/\s+/);
  return tokens.some((token) => SECRET_AUTOCOMPLETE.test(token));
}

/** A card's month, year and type menus list the same choices for everyone, so only what is chosen is secret. */
const COMMON_CHOICES = /^cc-(exp(-month|-year)?|type)$/;

/** Whether a dropdown's choices are themselves secret, such as a list of saved cards. */
export function hasSecretOptions(attrs: Record<string, string | undefined>): boolean {
  return isSecretField(attrs) && !(attrs.autocomplete ?? "").toLowerCase().split(/\s+/).some((token) => COMMON_CHOICES.test(token));
}

/** The same rule as isSecretField, as function sources for code that runs inside the page: for any field, and for inputs alone. */
export const IS_SECRET_MARK_JS = `(el) => {
  if ((el.getAttribute('type') || '').toLowerCase() === 'password') return true;
  return (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/)
    .some((t) => /^(cc-.+|one-time-code|current-password|new-password)$/.test(t));
}`;
export const IS_SECRET_JS = `(el) => Boolean(el) && el.tagName === 'INPUT' && (${IS_SECRET_MARK_JS})(el)`;

const secretNodes = new WeakMap<object, Set<string>>();

/** The key for a remembered secret: the frame's session (or "main") and the node id. */
export const secretKey = (backendNodeId: number, session?: string) => `${session ?? "main"}:${backendNodeId}`;

/**
 * Nodes a tab has ever shown as secret fields. A "Show password" toggle changes the field's type
 * to text; the field stays secret because it is remembered here.
 */
export function rememberedSecrets(tab: object): Set<string> {
  let set = secretNodes.get(tab);
  if (!set) secretNodes.set(tab, (set = new Set()));
  return set;
}
