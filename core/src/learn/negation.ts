/**
 * Words that turn a learned PC phrasing around ("Chrome'u açma", "Steam'i açmamalısın"; T37, docs/11).
 * Used when a pattern is learned, when a rule is approved or loaded, and at every match. Pure.
 *
 * Deliberately broad: the Turkish negation -ma/-me also makes nouns ("açmanı istiyorum"), so every word with it
 * after its first letter is refused, wanted or not; the model then takes the command. Let through: the plain
 * infinitive ("açmak istiyorum") and a few everyday words. Only for the words around the target: an app may be
 * called "Chrome".
 */
const HARMLESS = /^(?:hemen|tamam|(?!.*m[ae].*m[ae]).+m[ae][kg])$/;
const NEGATED = /.m[ae]|^m[ae]$|m[iu]yor|^(?:degil|sakin|hayir|yok|asla|iptal|vazgec|bosver)/;

/** `folded`: one word as `fold()` gives it. */
export const isNegatedWord = (folded: string): boolean => NEGATED.test(folded) && !HARMLESS.test(folded);
