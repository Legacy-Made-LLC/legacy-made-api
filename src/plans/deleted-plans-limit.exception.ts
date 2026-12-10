import { HttpException, HttpStatus } from '@nestjs/common';
import {
  MAX_PLANS_IN_RECOVERY_WINDOW,
  PLAN_RECOVERY_WINDOW_DAYS,
} from './plans.constants';

/** Stable code the app matches on. Never change it. */
export const DELETED_PLANS_LIMIT_CODE = 'deleted_plans_limit_reached';

/**
 * Refuses to delete one more plan while the account already has the most
 * deleted plans it may keep in their recovery window. HTTP 409.
 *
 * The body has the same `{ message, code }` shape as
 * AppUpdateRequiredException and EntitlementException, so clients match on
 * `code`. The message is written to be shown to the user as it is.
 */
export class DeletedPlansLimitException extends HttpException {
  constructor() {
    super(
      {
        message:
          `You have ${MAX_PLANS_IN_RECOVERY_WINDOW} recently deleted plans, the most an account can have at one time. ` +
          `Each one is removed for good ${PLAN_RECOVERY_WINDOW_DAYS} days after it was deleted, and then you can delete another.`,
        code: DELETED_PLANS_LIMIT_CODE,
      },
      HttpStatus.CONFLICT,
    );
  }
}
