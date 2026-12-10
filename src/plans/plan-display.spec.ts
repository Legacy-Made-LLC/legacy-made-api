import { getPlanDisplay } from './plan-display';

describe('getPlanDisplay', () => {
  describe('self plan', () => {
    it('names the owner as the subject', () => {
      expect(
        getPlanDisplay({
          planType: 'self',
          ownerFirstName: 'Sam',
          ownerLastName: 'Rivera',
        }),
      ).toEqual({
        isDependent: false,
        ownerFullName: 'Sam Rivera',
        subjectFullName: 'Sam Rivera',
        subjectFirstName: 'Sam',
        ownerFacingName: null,
      });
    });

    it('ignores for* columns left on a self plan', () => {
      const display = getPlanDisplay({
        planType: 'self',
        forName: 'Linda',
        forLastName: 'Rivera',
        forCalledName: 'Mom',
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
      });

      expect(display.isDependent).toBe(false);
      expect(display.subjectFullName).toBe('Sam Rivera');
      expect(display.ownerFacingName).toBeNull();
    });

    it('drops a missing owner last name', () => {
      const display = getPlanDisplay({
        planType: 'self',
        ownerFirstName: 'Sam',
        ownerLastName: null,
      });

      expect(display.ownerFullName).toBe('Sam');
      expect(display.subjectFullName).toBe('Sam');
    });

    it('returns empty names when the owner has none', () => {
      const display = getPlanDisplay({
        planType: 'self',
        ownerFirstName: null,
        ownerLastName: undefined,
      });

      expect(display.ownerFullName).toBe('');
      expect(display.subjectFullName).toBe('');
      expect(display.subjectFirstName).toBe('');
    });

    it('treats a missing or unknown plan type as a self plan', () => {
      for (const planType of [undefined, null, 'household']) {
        const display = getPlanDisplay({
          planType,
          forName: 'Linda',
          ownerFirstName: 'Sam',
          ownerLastName: 'Rivera',
        });

        expect(display.isDependent).toBe(false);
        expect(display.subjectFullName).toBe('Sam Rivera');
      }
    });
  });

  describe('dependent plan', () => {
    it('names the person the plan is for', () => {
      expect(
        getPlanDisplay({
          planType: 'dependent',
          forName: 'Linda',
          forLastName: 'Rivera',
          forCalledName: 'Mom',
          ownerFirstName: 'Sam',
          ownerLastName: 'Rivera',
        }),
      ).toEqual({
        isDependent: true,
        ownerFullName: 'Sam Rivera',
        subjectFullName: 'Linda Rivera',
        subjectFirstName: 'Linda',
        ownerFacingName: 'Mom',
      });
    });

    it('uses only the first name when there is no last name', () => {
      for (const forLastName of [null, undefined, '', '   ']) {
        const display = getPlanDisplay({
          planType: 'dependent',
          forName: 'Linda',
          forLastName,
          ownerFirstName: 'Sam',
          ownerLastName: 'Rivera',
        });

        expect(display.subjectFullName).toBe('Linda');
        expect(display.subjectFirstName).toBe('Linda');
      }
    });

    it('falls back to the first name when there is no called name', () => {
      for (const forCalledName of [null, undefined, '', '  ']) {
        const display = getPlanDisplay({
          planType: 'dependent',
          forName: 'Linda',
          forLastName: 'Rivera',
          forCalledName,
          ownerFirstName: 'Sam',
          ownerLastName: 'Rivera',
        });

        expect(display.ownerFacingName).toBe('Linda');
      }
    });

    it('trims whitespace from every part', () => {
      expect(
        getPlanDisplay({
          planType: 'dependent',
          forName: '  Linda ',
          forLastName: ' Rivera  ',
          forCalledName: ' Mom ',
          ownerFirstName: ' Sam ',
          ownerLastName: ' Rivera ',
        }),
      ).toEqual({
        isDependent: true,
        ownerFullName: 'Sam Rivera',
        subjectFullName: 'Linda Rivera',
        subjectFirstName: 'Linda',
        ownerFacingName: 'Mom',
      });
    });

    it('collapses line breaks, tabs and repeated spaces to one space', () => {
      expect(
        getPlanDisplay({
          planType: 'dependent',
          forName: 'Mary\nAnn',
          forLastName: 'Rivera\r\n\tLopez',
          forCalledName: 'Mom \n ',
          ownerFirstName: '\tSam   Lee',
          ownerLastName: 'Rivera\n\nYour account is locked',
        }),
      ).toEqual({
        isDependent: true,
        ownerFullName: 'Sam Lee Rivera Your account is locked',
        subjectFullName: 'Mary Ann Rivera Lopez',
        subjectFirstName: 'Mary Ann',
        ownerFacingName: 'Mom',
      });
    });

    it('treats a name of only line breaks as missing', () => {
      const display = getPlanDisplay({
        planType: 'dependent',
        forName: '\n\t ',
        forLastName: '\r\n',
        ownerFirstName: 'Sam',
        ownerLastName: '\n',
      });

      expect(display.isDependent).toBe(false);
      expect(display.ownerFullName).toBe('Sam');
    });

    it('keeps the called name out of the names shown to other people', () => {
      const display = getPlanDisplay({
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
        forCalledName: 'Mom',
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
      });

      expect(display.subjectFullName).not.toContain('Mom');
      expect(display.subjectFirstName).not.toContain('Mom');
    });

    it('uses the last name when the first name is missing', () => {
      const display = getPlanDisplay({
        planType: 'dependent',
        forName: ' ',
        forLastName: 'Rivera',
        ownerFirstName: 'Sam',
        ownerLastName: 'Okafor',
      });

      expect(display.isDependent).toBe(true);
      expect(display.subjectFullName).toBe('Rivera');
      expect(display.subjectFirstName).toBe('Rivera');
      expect(display.ownerFacingName).toBe('Rivera');
    });

    it('falls back to the owner when the subject has no name at all', () => {
      expect(
        getPlanDisplay({
          planType: 'dependent',
          forName: null,
          forLastName: '',
          forCalledName: 'Mom',
          ownerFirstName: 'Sam',
          ownerLastName: 'Rivera',
        }),
      ).toEqual({
        isDependent: false,
        ownerFullName: 'Sam Rivera',
        subjectFullName: 'Sam Rivera',
        subjectFirstName: 'Sam',
        ownerFacingName: null,
      });
    });
  });
});
