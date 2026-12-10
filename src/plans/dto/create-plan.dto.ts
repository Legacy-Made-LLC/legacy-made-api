import { z } from 'zod';
import { PLAN_RELATIONSHIPS } from '../plans.constants';

/** Optional name the owner gives a plan ("Mom's Wishes"). */
export const planNicknameSchema = z.string().trim().min(1).max(60);

/**
 * The person a dependent plan is for.
 * - forName: first name, shown to every viewer and in emails.
 * - forCalledName: what the owner calls them ("Mom"); only the owner sees it.
 * - forEmail: unverified and stored lowercase. Nothing is sent to it.
 */
export const planSubjectSchema = z.object({
  forName: z.string().trim().min(1).max(60),
  forLastName: z.string().trim().min(1).max(60).nullish(),
  forCalledName: z.string().trim().min(1).max(40).nullish(),
  forRelationship: z.enum(PLAN_RELATIONSHIPS).nullish(),
  forEmail: z
    .email()
    .max(254)
    .transform((email) => email.toLowerCase())
    .nullish(),
});

/**
 * One copy of the new plan's DEK, wrapped for one of the owner's device keys.
 * - encryptedDek: base64 RSA-OAEP ciphertext.
 * - keyVersion: the active device key it was wrapped for.
 */
export const planDekCopySchema = z.strictObject({
  encryptedDek: z.string().min(1),
  keyVersion: z.number().int().positive(),
});

/**
 * Device copies sent with a new plan: one for each of the owner's active
 * device keys. Recovery-document and escrow copies are added afterwards
 * through the /encryption endpoints.
 */
const planDekCopiesSchema = z.array(planDekCopySchema).min(1).max(50);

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
