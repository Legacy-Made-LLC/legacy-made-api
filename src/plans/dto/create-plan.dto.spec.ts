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

    it('trims the ends before checking, so a pasted trailing line break is fine', () => {
      const plan = createPlanSchema.parse(dependentWith('forName', ' Linda\n'));

      expect(plan).toMatchObject({ forName: 'Linda' });
    });
  });

  describe('rejected values', () => {
    const INVISIBLE = "Names can't contain line breaks or invisible characters";
    const LINK = "Names can't contain a web address";

    it.each([
      ['Linda\nYour account is locked', 'a line break', INVISIBLE],
      ['Linda\r\nRivera', 'a Windows line break', INVISIBLE],
      ['Linda\tRivera', 'a tab', INVISIBLE],
      ['Linda\u0000', 'NUL', INVISIBLE],
      ['Linda\u001b[31m', 'an escape character', INVISIBLE],
      ['‮adniL', 'a right-to-left override', INVISIBLE],
      ['Lin​da', 'a zero-width space', INVISIBLE],
      ['Lin‍da', 'a zero-width joiner', INVISIBLE],
      ['Lin⁠da', 'a word joiner', INVISIBLE],
      ['Lin﻿da', 'a byte order mark inside the value', INVISIBLE],
      ['https://evil.example', 'an https link', LINK],
      ['see HTTP://evil.example', 'an uppercase scheme', LINK],
      ['ftp://files', 'another scheme', LINK],
      ['www.evil.example', 'a www host', LINK],
      ['Visit WWW.Evil.Example', 'an uppercase www host', LINK],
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
      ).toEqual([INVISIBLE, LINK]);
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
