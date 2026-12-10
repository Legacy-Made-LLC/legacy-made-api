import { createPlanSchema, displayNameSchema } from './create-plan.dto';
import { updatePlanSchema } from './update-plan.dto';

const NAME_FIELDS = [
  'forName',
  'forLastName',
  'forCalledName',
  'nickname',
] as const;

/** A valid dependent-plan body with one field replaced. */
const dependentWith = (field: string, value: unknown) => ({
  planType: 'dependent',
  forName: 'Linda',
  [field]: value,
});

/** The validation messages Zod reports for a body. */
const messagesFor = (
  schema: typeof createPlanSchema | typeof updatePlanSchema,
  body: unknown,
) => {
  const result = schema.safeParse(body);
  return result.success
    ? []
    : result.error.issues.map((issue) => issue.message);
};

describe('plan name fields', () => {
  describe('accepted values', () => {
    it.each([
      ["O'Brien", 'an apostrophe'],
      ['Mary-Ann', 'a hyphen'],
      ['Martin Jr.', 'a period'],
      ['Mom & Dad', 'an ampersand'],
      ['Linda 2', 'a digit'],
      ['José Núñez', 'accented letters'],
      ['Нина', 'Cyrillic'],
      ['美玲', 'Chinese'],
      ['محمد', 'Arabic'],
      ['Mary Ann', 'an inner space'],
      ['علی\u200cرضا', 'Persian with a zero-width non-joiner'],
      ['ප්\u200dරියා', 'Sinhala with a zero-width joiner'],
      ['Mom 👩\u200d👧', 'a joined emoji'],
      ['Nana 👵🏽', 'an emoji with a skin tone'],
      [
        'Gran 🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}',
        'a flag made of tag characters',
      ],
      ['Awww. Grandma', 'a word that ends in "www."'],
      ['J.R.R. Tolkien', 'initials'],
      ['St. John', 'an abbreviation'],
      ['Dr.Coleman', 'a title joined to a surname that starts like a domain'],
      ['N.Comăneci', 'an initial joined to a surname with an accent'],
      ['M.Ruíz', 'an initial joined to a short surname'],
      ['T.Ly', 'a surname that is also a domain ending'],
      ['J.Co', 'another surname that is also a domain ending'],
      ['A.Ru', 'an initial and a surname that is also a country ending'],
      ['J.Top', 'an initial and a surname that is also a newer ending'],
      ['D.Link', 'an initial and the surname Link'],
      ['A.Dev', 'an initial and the name Dev'],
      ['Dr.Ly', 'a title joined to a surname that is also a domain ending'],
      ['Mrs.Co', 'another title joined to such a surname'],
      ['Dr.Who?', 'a question mark with nothing after it'],
      ['Tel: Oma', 'a word that is also a scheme, then a space'],
      ["Dad's file: house & taxes", 'another scheme word in a sentence'],
      ['Mom 3.5/5', 'a score'],
      ['Jan.1/2026', 'a date'],
      ['Mom @ home', 'an at sign between words'],
      ['Mom/Dad', 'a slash'],
      ['♥', 'a symbol alone'],
    ])('accepts %s (%s) in every name field', (value) => {
      for (const field of NAME_FIELDS) {
        expect(
          createPlanSchema.parse(dependentWith(field, value)),
        ).toMatchObject({ [field]: value });
        expect(updatePlanSchema.parse({ [field]: value })).toEqual({
          [field]: value,
        });
      }
    });

    it('stores a run of spaces inside a name as one space', () => {
      const plan = createPlanSchema.parse(
        dependentWith('forName', 'Mary   Ann'),
      );

      expect(plan).toMatchObject({ forName: 'Mary Ann' });
    });

    it('trims and lowercases the email', () => {
      const plan = createPlanSchema.parse(
        dependentWith('forEmail', ' Linda@Example.com '),
      );

      expect(plan).toMatchObject({ forEmail: 'linda@example.com' });
    });

    it('trims the ends before checking, so a pasted trailing line break is fine', () => {
      const plan = createPlanSchema.parse(dependentWith('forName', ' Linda\n'));

      expect(plan).toMatchObject({ forName: 'Linda' });
    });
  });

  describe('rejected values', () => {
    const INVISIBLE = "Names can't contain line breaks or invisible characters";
    const LINK = "Names can't contain a web address";
    const VISIBLE = 'Names need at least one visible character';

    it.each([
      ['Linda\nYour account is locked', 'a line break', INVISIBLE],
      ['Linda\r\nRivera', 'a Windows line break', INVISIBLE],
      ['Linda\tRivera', 'a tab', INVISIBLE],
      ['Linda\u0000', 'NUL', INVISIBLE],
      ['Linda\u001b[31m', 'an escape character', INVISIBLE],
      ['\u202eadniL', 'a right-to-left override', INVISIBLE],
      ['Lin\u200bda', 'a zero-width space', INVISIBLE],
      ['Linda\u2028Smith', 'a line separator', INVISIBLE],
      ['Linda\u2029Smith', 'a paragraph separator', INVISIBLE],
      ['Lin\u{e0001}da', 'a language tag', INVISIBLE],
      ['Lin\u2060da', 'a word joiner', INVISIBLE],
      ['Lin\ufeffda', 'a byte order mark inside the value', INVISIBLE],
      ['Lin\u{e0041}da', 'a tag character outside a flag', INVISIBLE],
      ['evil\u{e0020}.com', 'a tag character inside a domain', INVISIBLE],
      ['🏴\u{e0067}\u{e0062}', 'a flag with no closing tag', INVISIBLE],
      [
        '🏴\u{e0065}\u{e0076}\u{e0069}\u{e006c}\u{e007f}',
        'tag characters that spell something other than a flag',
        INVISIBLE,
      ],
      ['\u3164', 'a Hangul filler, which renders as blank', INVISIBLE],
      ['Linda\u2800', 'a blank Braille pattern', INVISIBLE],
      ['\u200d', 'a joiner alone', VISIBLE],
      ['\u200c\u200c', 'joiners alone', VISIBLE],
      ['\ufe0f', 'a variation selector alone', VISIBLE],
      ['https://evil.example', 'an https link', LINK],
      ['see HTTP://evil.example', 'an uppercase scheme', LINK],
      ['ftp://files', 'another scheme', LINK],
      ['www.evil.example', 'a www host', LINK],
      ['Visit WWW.Evil.Example', 'an uppercase www host', LINK],
      ['evil.com', 'a bare domain', LINK],
      ['Visit Evil.COM/login now', 'a bare domain in a sentence', LINK],
      ['bit.ly/x', 'a short link', LINK],
      ['bit.ly', 'a short-link host alone', LINK],
      ['evil.co', 'a bare .co domain', LINK],
      ['join us at evil.me', 'a bare .me domain', LINK],
      ['evil.ru', 'a bare .ru domain', LINK],
      ['evil.cn', 'a bare .cn domain', LINK],
      ['evil.top', 'a bare .top domain', LINK],
      ['evil.dev', 'a bare .dev domain', LINK],
      ['evil.cc', 'a bare .cc domain', LINK],
      ['goo.gl', 'another short-link host', LINK],
      ['x.com', 'a one-letter domain on a classic ending', LINK],
      ['evil.de?x=1', 'a host and a query', LINK],
      ['evil.de#top', 'a host and a fragment', LINK],
      ['evil.dev:8080/x', 'a host, a port and a path', LINK],
      ['1.2.3.4:8080/x', 'an IPv4 address, a port and a path', LINK],
      ['evil.xn--j6w193g/login', 'a punycode ending with a path', LINK],
      ['evil.xn--p1ai', 'a bare punycode ending', LINK],
      ['skype:someone', 'a chat app link', LINK],
      ['magnet:?xt=1', 'a magnet link', LINK],
      ['see mr.evil.ly now', 'a title-like label deeper in a host', LINK],
      ['tel:5550100', 'a phone link without a plus', LINK],
      ['mailto:a@b.example', 'a mailto link', LINK],
      ['http:evil.example', 'a scheme without slashes', LINK],
      ['w\u200dww.evil.example', 'a www host split by a joiner', LINK],
      ['evil\u200c.com', 'a bare domain split by a joiner', LINK],
      ['evil.com1', 'a bare domain followed by a digit', LINK],
      ['evil.com_x', 'a bare domain followed by an underscore', LINK],
      ['evil\uff0ecom', 'a domain written with a full-width period', LINK],
      ['evil.example/login', 'a host with a path', LINK],
      ['1.2.3.4/x', 'an address with a path', LINK],
      ['sam@evil.example', 'an email address', LINK],
      ['tel:+15550100', 'a phone link', LINK],
      ['javascript:alert(1)', 'a script link', LINK],
    ])('rejects %j (%s) in every name field', (value, _label, message) => {
      for (const field of NAME_FIELDS) {
        expect(
          messagesFor(createPlanSchema, dependentWith(field, value)),
        ).toEqual([message]);
        expect(messagesFor(updatePlanSchema, { [field]: value })).toEqual([
          message,
        ]);
      }
    });

    it('rejects a bad nickname on a self plan too', () => {
      expect(
        messagesFor(createPlanSchema, {
          planType: 'self',
          nickname: 'My plan\nwww.evil.example',
        }),
      ).toEqual([INVISIBLE]);
      expect(
        messagesFor(createPlanSchema, {
          planType: 'self',
          nickname: 'www.evil.example',
        }),
      ).toEqual([LINK]);
    });

    it('counts length after spaces are collapsed', () => {
      const spaced = `A${' '.repeat(70)}B`;

      expect(displayNameSchema(40).parse(spaced)).toBe('A B');
    });

    it('gives a blank name one message', () => {
      for (const blank of ['', '   ']) {
        expect(
          messagesFor(createPlanSchema, dependentWith('forName', blank)),
        ).toEqual([VISIBLE]);
      }
    });

    it('still rejects blank and overlong names', () => {
      expect(displayNameSchema(40).safeParse('   ').success).toBe(false);
      expect(displayNameSchema(40).safeParse('a'.repeat(41)).success).toBe(
        false,
      );
      expect(displayNameSchema(40).safeParse('a'.repeat(40)).success).toBe(
        true,
      );
    });
  });

  it('still lets an update clear the optional names with null', () => {
    expect(
      updatePlanSchema.parse({
        forLastName: null,
        forCalledName: null,
        nickname: null,
      }),
    ).toEqual({ forLastName: null, forCalledName: null, nickname: null });
  });
});

describe('deks sent with a new plan', () => {
  const copy = (encryptedDek: string) => ({ encryptedDek, keyVersion: 1 });
  const withDeks = (deks: unknown) => ({ planType: 'self', deks });

  it('accepts an empty array, which means the same as no deks', () => {
    expect(createPlanSchema.parse(withDeks([]))).toEqual({
      planType: 'self',
      deks: [],
    });
  });

  it('accepts a wrapped key up to 4096 characters', () => {
    expect(
      createPlanSchema.safeParse(withDeks([copy('a'.repeat(4096))])).success,
    ).toBe(true);
  });

  it('rejects a wrapped key over 4096 characters', () => {
    expect(
      createPlanSchema.safeParse(withDeks([copy('a'.repeat(4097))])).success,
    ).toBe(false);
  });

  it('rejects an empty wrapped key and more than 50 copies', () => {
    expect(createPlanSchema.safeParse(withDeks([copy('')])).success).toBe(
      false,
    );
    expect(
      createPlanSchema.safeParse(
        withDeks(
          Array.from({ length: 51 }, (_, index) => ({
            encryptedDek: 'wrapped',
            keyVersion: index + 1,
          })),
        ),
      ).success,
    ).toBe(false);
  });
});
