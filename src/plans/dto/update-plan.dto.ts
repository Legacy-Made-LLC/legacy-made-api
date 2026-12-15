import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { planNicknameSchema, planSubjectSchema } from './create-plan.dto';

/**
 * Editable plan fields. All optional; `null` clears a nullable field.
 * - planType can't change.
 * - The for* fields are only accepted on a dependent plan.
 */
export const updatePlanSchema = z.strictObject({
  nickname: planNicknameSchema.nullish(),
  ...planSubjectSchema.partial().shape,
});

export class UpdatePlanDto extends createZodDto(updatePlanSchema) {}
