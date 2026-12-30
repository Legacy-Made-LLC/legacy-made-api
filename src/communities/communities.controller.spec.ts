import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import { CommunitiesController } from './communities.controller';
import { CommunitiesService } from './communities.service';
import { ClaimCoverageDto } from './dto/claim-coverage.dto';

describe('CommunitiesController', () => {
  const claim = jest.fn();
  let controller: CommunitiesController;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [CommunitiesController],
      providers: [{ provide: CommunitiesService, useValue: { claim } }],
    })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = module.get(CommunitiesController);
  });

  it('claims with the code and email it was given', async () => {
    claim.mockResolvedValue({ providedBy: 'Maple Court' });
    await expect(
      controller.claim({ code: '7K2MQ9XB', email: 'linda@example.com' }),
    ).resolves.toEqual({ providedBy: 'Maple Court' });
    expect(claim).toHaveBeenCalledWith('7K2MQ9XB', 'linda@example.com');
  });

  it('forgives how a code and email are typed', () => {
    expect(
      ClaimCoverageDto.create({
        code: ' 7k2m-q9xb ',
        email: ' Linda@Example.com ',
      }),
    ).toEqual({ code: '7K2MQ9XB', email: 'linda@example.com' });
    for (const bad of [
      { code: '', email: 'linda@example.com' },
      { code: '7K2MQ9XB', email: 'linda' },
      { code: 'A'.repeat(41), email: 'linda@example.com' },
    ])
      expect(() => ClaimCoverageDto.create(bad)).toThrow();
  });
});
