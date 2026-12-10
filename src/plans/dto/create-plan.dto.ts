import { z } from 'zod';
import { PLAN_RELATIONSHIPS } from '../plans.constants';

/** Region codes of the flags written with tag characters. */
const TAG_FLAG_REGIONS = ['gbeng', 'gbsct', 'gbwls'];

/**
 * A region code as tag characters: each ASCII character moved up to the tag
 * block (U+E0000 + its code).
 */
const asTagCharacters = (regionCode: string) =>
  [...regionCode]
    .map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0)))
    .join('');

/**
 * The flags of England, Scotland and Wales: the black flag emoji, the region
 * code in tag characters, and the cancel tag (U+E007F). Tag characters are
 * invisible, so they are allowed only in these three sequences.
 */
const FLAG_TAG_SEQUENCE = new RegExp(
  `\u{1F3F4}(?:${TAG_FLAG_REGIONS.map(asTagCharacters).join('|')})\u{E007F}`,
  'gu',
);

/**
 * Characters a name can't contain:
 * - control characters (Cc): line breaks, tabs, NUL, escape
 * - the line and paragraph separators (U+2028, U+2029)
 * - format characters (Cf) that hide or reorder text: zero-width space, bidi
 *   marks and overrides, word joiner, byte order mark, tag characters outside
 *   a flag
 * - letters and symbols that render as blank: the Hangul fillers and the
 *   blank Braille pattern
 *
 * Allowed format characters: the zero-width non-joiner and joiner (U+200C,
 * U+200D), which Persian and Indic names and joined emoji need.
 */
const FORBIDDEN_NAME_CHARACTER =
  /[\p{Cc}\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]|(?![\u200C\u200D])\p{Cf}/u;

/** A name needs something to look at: a letter, number, symbol or punctuation. */
const VISIBLE_CHARACTER = /[\p{L}\p{N}\p{S}\p{P}]/u;

/** Invisible characters allowed in names. Removed before looking for a link. */
const INVISIBLE_ALLOWED = /[\u200C\u200D\u{E0020}-\u{E007F}]/gu;

/**
 * Titles and suffixes written with a period. "Dr.Ly" and "Mrs.Co" are a
 * title joined to a surname, not a domain.
 */
const TITLES = 'dr|mr|mrs|ms|mx|jr|sr|st|prof|rev';

/**
 * Domain endings that are links even with one character before them:
 * "x.com".
 */
const CLASSIC_ENDINGS = 'com|net|org|info|biz|xyz';

/**
 * Domain endings that are also surnames or ordinary words, so they count
 * only after two or more characters: "bit.ly" is a link, "T.Ly" is a name.
 */
const SHORT_ENDINGS =
  'co|ly|me|io|ru|cn|cc|tv|gl|uk|us|top|app|dev|pro|vip|zip|link|site|shop|club|online';

/**
 * Signs of a link, in any letter case. Mail apps turn most of these into
 * links without being asked.
 * - a URL scheme: "://", or "http:", "mailto:", "tel:" and the like, with
 *   something right after the colon
 * - a host that starts with "www."
 * - an email address: "sam@example.org"
 * - a host followed by a path, query, fragment, or port and path:
 *   "example.de/login", "example.de?x=1", "example.dev:8080/x" (the last
 *   label ends in two or more letters). The same after an IPv4 address:
 *   "1.2.3.4/x"
 * - a host whose last label is punycode: "example.xn--p1ai"
 * - a bare domain with a classic ending: "example.com", "x.com"
 * - a bare domain with one of SHORT_ENDINGS after two or more characters:
 *   "bit.ly", "example.co", "example.dev"
 *
 * Not links:
 * - "Awww. Grandma", "St. John", "J.R.R. Tolkien"
 * - "Dr.Coleman", "N.Comăneci": a domain ending must not run on into more
 *   letters
 * - "T.Ly", "J.Co", "A.Ru", "D.Link": an initial and a surname that is
 *   also a domain ending
 * - "Dr.Ly", "Mrs.Co": a title and such a surname
 * - "Tel: Oma", "Dad's file: house": a word and a colon, then a space
 * - "Mom 3.5/5", "Jan.1/2026": numbers around a slash
 * - "Dr.Who?": a question mark with nothing after it
 *
 * Known trade-offs:
 * - Refused although they could be names: two or more characters joined to
 *   a short ending with no space ("AJ.Ly", "Li.Ru"), and names joined by a
 *   slash after a period ("Mr.Smith/Mrs.Smith"). A space after the period
 *   makes them pass.
 * - Still accepted: bare domains on endings not listed, such as most
 *   two-letter country endings ("example.de"). Listing every ending would
 *   refuse many real names ("Kim.Vu", "Ann.Li").
 *
 * This lowers the odds of a link in an email; it can't rule every form out.
 */
const LINK_PARTS = [
  /:\/\//,
  /\b(?:https?|mailto|ftp|tel|sms|javascript|data|file|skype|sip|facetime|callto|geo|magnet):\S/,
  /\bwww\./,
  /[^\s@]@[^\s@]+\.[^\s@]/,
  /[\p{L}\p{N}]\.[\p{L}\p{N}-]*\p{L}{2}(?:[/?#]\S|:\d{1,5}\/)/u,
  /[\p{L}\p{N}]\.xn--[\p{L}\p{N}]/u,
  /\b\d{1,3}(?:\.\d{1,3}){3}(?:[/?#]\S|:\d{1,5}\/)/,
  new RegExp(`[\\p{L}\\p{N}]\\.(?:${CLASSIC_ENDINGS})(?!\\p{L})`, 'u'),
  // A whole label of two or more characters that isn't a title, then the
  // ending. The label starts at the start of the name or after a character
  // that can't be part of one.
  new RegExp(
    `(?:^|[^\\p{L}\\p{N}-])(?!(?:${TITLES})\\.)[\\p{L}\\p{N}-]{2,}\\.(?:${SHORT_ENDINGS})(?!\\p{L})`,
    'u',
  ),
];
const LINK_MARKER = new RegExp(
  LINK_PARTS.map((part) => part.source).join('|'),
  'iu',
);

/**
 * True when a name contains a character from FORBIDDEN_NAME_CHARACTER.
 *
 * @param value - the trimmed name, before spaces are collapsed
 */
export function hasForbiddenNameCharacter(value: string): boolean {
  return FORBIDDEN_NAME_CHARACTER.test(
    value.replace(FLAG_TAG_SEQUENCE, '\u{1F3F4}'),
  );
}

/**
 * True when a name reads as a link (LINK_MARKER).
 *
 * Checked on a plain form of the name, so look-alikes don't slip through:
 * compatibility characters folded (a full-width period becomes "."), and
 * the allowed invisible characters removed.
 */
export function looksLikeLink(value: string): boolean {
  return LINK_MARKER.test(
    value.normalize('NFKC').replace(INVISIBLE_ALLOWED, ''),
  );
}

/**
 * A name the owner types: a person's name or a plan's nickname. These are
 * printed in emails and push notifications to other people, so they must stay
 * one line of visible text that isn't a link.
 *
 * Steps:
 * 1. Trim, and refuse the characters in FORBIDDEN_NAME_CHARACTER.
 * 2. Store runs of spaces inside the name as one space.
 * 3. Check the result: at most `maxLength` characters (UTF-16 units, so an
 *    emoji counts as two or more), at least one visible character (which
 *    also refuses a blank name), and nothing that reads as a link.
 *
 * Everything else is allowed: apostrophes, hyphens, periods, digits, "&",
 * emoji, any script.
 *
 * @param maxLength - longest value accepted, counted after steps 1 and 2
 * @returns the schema for one name field
 */
export function displayNameSchema(maxLength: number) {
  return z
    .string()
    .trim()
    .refine((value) => !hasForbiddenNameCharacter(value), {
      error: "Names can't contain line breaks or invisible characters",
    })
    .transform((value) => value.replace(/\s+/g, ' '))
    .pipe(
      z
        .string()
        .max(maxLength)
        .refine((value) => VISIBLE_CHARACTER.test(value), {
          error: 'Names need at least one visible character',
        })
        .refine((value) => !looksLikeLink(value), {
          error: "Names can't contain a web address",
        }),
    );
}

/** Optional name the owner gives a plan ("Mom's Wishes"). */
export const planNicknameSchema = displayNameSchema(60);

/**
 * The person a dependent plan is for.
 * - forName: first name, shown to every viewer and in emails.
 * - forCalledName: what the owner calls them ("Mom"); only the owner sees it.
 * - forEmail: unverified; stored trimmed and lowercase. Nothing is sent to it.
 */
export const planSubjectSchema = z.object({
  forName: displayNameSchema(60),
  forLastName: displayNameSchema(60).nullish(),
  forCalledName: displayNameSchema(40).nullish(),
  forRelationship: z.enum(PLAN_RELATIONSHIPS).nullish(),
  forEmail: z
    .string()
    .trim()
    .pipe(z.email().max(254))
    .transform((email) => email.toLowerCase())
    .nullish(),
});

/**
 * One copy of the new plan's DEK, wrapped for one of the owner's device keys.
 * - encryptedDek: base64 RSA-OAEP ciphertext. A 4096-bit key wraps to 684
 *   characters, so the cap leaves room without accepting arbitrary blobs.
 * - keyVersion: the active device key it was wrapped for.
 */
export const planDekCopySchema = z.strictObject({
  encryptedDek: z.string().min(1).max(4096),
  keyVersion: z.number().int().positive(),
});

/**
 * Device copies sent with a new plan: at least one when the account has an
 * active device key (the creating device's own), each for a different
 * active device key. An empty array means the same as leaving `deks` out.
 * Recovery-document and escrow copies are added afterwards through the
 * /encryption endpoints.
 */
const planDekCopiesSchema = z.array(planDekCopySchema).max(50);

export const createPlanSchema = z.discriminatedUnion('planType', [
  z.strictObject({
    planType: z.literal('self'),
    nickname: planNicknameSchema.nullish(),
    deks: planDekCopiesSchema.optional(),
  }),
  z.strictObject({
    planType: z.literal('dependent'),
    nickname: planNicknameSchema.nullish(),
    deks: planDekCopiesSchema.optional(),
    ...planSubjectSchema.shape,
  }),
]);

// A discriminated union can't extend createZodDto (see CLAUDE.md); the
// controller validates with ZodValidationPipe(createPlanSchema).
export type CreatePlanDto = z.infer<typeof createPlanSchema>;
export type PlanDekCopyDto = z.infer<typeof planDekCopySchema>;
