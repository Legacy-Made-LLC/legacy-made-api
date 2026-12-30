import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/** What the website's join page sends. */
const claimCoverageSchema = z.object({
  /** The code on the apartment's card. Spaces, dashes and case don't matter. */
  code: z
    .string()
    .max(40)
    .transform((code) => code.toUpperCase().replace(/[^A-Z0-9]/g, ''))
    .pipe(z.string().min(6)),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email({ error: 'Enter a valid email address' }).max(254)),
});

export class ClaimCoverageDto extends createZodDto(claimCoverageSchema) {}
