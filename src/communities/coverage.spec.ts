import { bestTier, type Coverage, isEnding } from './coverage';

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const covered = (over: Partial<Coverage> = {}): Coverage => ({
  communityName: 'Maple Court',
  tier: 'family',
  fullUntil: inDays(30),
  endsAt: inDays(120),
  ...over,
});
const ending = covered({ fullUntil: inDays(-1), endsAt: inDays(89) });

describe('bestTier', () => {
  it('leaves everyone without a community exactly as they are', () => {
    for (const tier of ['free', 'individual', 'family', 'lifetime'] as const) {
      expect(bestTier(tier, null)).toEqual({ tier, coverage: null });
      expect(bestTier(tier, undefined)).toEqual({ tier, coverage: null });
    }
  });
  it('raises someone to what their community covers', () => {
    expect(bestTier('free', covered()).tier).toBe('family');
    expect(bestTier('individual', covered()).tier).toBe('family');
    expect(bestTier('free', covered()).coverage?.communityName).toBe(
      'Maple Court',
    );
  });
  it('never lowers anyone', () => {
    expect(bestTier('lifetime', covered())).toEqual({
      tier: 'lifetime',
      coverage: null,
    });
    expect(bestTier('family', covered({ tier: 'individual' })).tier).toBe(
      'family',
    );
  });
  it('counts the community on a tie, until it is ending', () => {
    expect(bestTier('family', covered()).coverage).not.toBeNull();
    expect(bestTier('family', ending).coverage).toBeNull();
  });
  it('keeps full limits during the wind-down', () => {
    expect(isEnding(covered())).toBe(false);
    expect(isEnding(ending)).toBe(true);
    expect(bestTier('free', ending).tier).toBe('family');
  });
});
