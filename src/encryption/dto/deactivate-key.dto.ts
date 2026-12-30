import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

/**
 * Body of "Report Lost" (`PATCH /encryption/keys/:keyVersion/deactivate`).
 *
 * - `signOutOtherDevices: true` also ends the user's sign-in sessions on
 *   every other device. The app sends it only after telling the user so.
 * - Left out, only the key is deactivated. App versions before 1.5.0 send
 *   an empty body, and keep that behavior.
 * - A request with no body at all is read as an empty one.
 */
export const deactivateKeySchema = z.preprocess(
  (body) => body ?? {},
  z.object({
    signOutOtherDevices: z.boolean().optional(),
  }),
);

export class DeactivateKeyDto extends createZodDto(deactivateKeySchema) {}
