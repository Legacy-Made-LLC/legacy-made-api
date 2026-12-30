import { run } from './community-admin';

describe('community admin command', () => {
  const admin = {
    create: jest.fn().mockResolvedValue({ id: 'c1', codes: ['7K2MQ9XB'] }),
    addApartments: jest.fn().mockResolvedValue(['7K2MQ9XC']),
    renew: jest.fn().mockResolvedValue(undefined),
    cancel: jest.fn().mockResolvedValue(undefined),
    totals: jest
      .fn()
      .mockResolvedValue({ apartments: 100, apartmentsUsing: null }),
    moveOut: jest.fn().mockResolvedValue('7K2MQ9XD'),
    removeAccount: jest.fn().mockResolvedValue(undefined),
  };
  beforeEach(() => jest.clearAllMocks());

  it('creates a community and prints the codes for its cards', async () => {
    await expect(
      run(admin, ['create', 'Maple Court', '100', '2028-01-15']),
    ).resolves.toEqual(['Community c1', '7K2M-Q9XB']);
    expect(admin.create).toHaveBeenCalledWith({
      displayName: 'Maple Court',
      apartments: 100,
      paidThrough: new Date('2028-01-15T23:59:59Z'),
      isPilot: false,
    });
  });
  it('starts a free pilot', async () => {
    await run(admin, ['pilot', 'Maple Court', '40', '2028-01-15']);
    expect(admin.create).toHaveBeenCalledWith(
      expect.objectContaining({ apartments: 40, isPilot: true }),
    );
  });
  it('reads a code the way it is printed', async () => {
    await expect(run(admin, ['move-out', '7k2m-q9xb'])).resolves.toEqual([
      'New code: 7K2M-Q9XD',
    ]);
    expect(admin.moveOut).toHaveBeenCalledWith('7K2MQ9XB');
  });
  it('hides small totals', async () => {
    await expect(run(admin, ['totals', 'c1'])).resolves.toEqual([
      '100 apartments',
      'In use: fewer than 5',
    ]);
  });
  it.each([
    [['create', 'Maple Court', '100']],
    [['create', 'Maple Court', '0', '2028-01-15']],
    [['create', 'Maple Court', '100', '01/15/2028']],
    [['renew', 'c1', '2028-02-30']],
    [['sell', 'c1']],
    [[]],
  ])('changes nothing for %j', async (args) => {
    await expect(run(admin, args)).rejects.toThrow();
    for (const call of Object.values(admin))
      expect(call).not.toHaveBeenCalled();
  });
});
