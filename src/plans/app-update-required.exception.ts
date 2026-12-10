import { HttpException } from '@nestjs/common';

/** HTTP 426 Upgrade Required. `HttpStatus` has no member for it. */
export const APP_UPDATE_REQUIRED_STATUS = 426;

/** Stable code the app matches on. Never change it. */
export const APP_UPDATE_REQUIRED_CODE = 'app_update_required';

/**
 * Tells an app version that can no longer be served to update.
 *
 * Thrown by GET /plans/me once the plan that single-plan app versions hold a
 * key for has been deleted. The body has the same `{ message, code }` shape
 * as EntitlementException, so clients match on `code`.
 */
export class AppUpdateRequiredException extends HttpException {
  constructor() {
    super(
      {
        message: 'Please update Legacy Made to keep using your plans.',
        code: APP_UPDATE_REQUIRED_CODE,
      },
      APP_UPDATE_REQUIRED_STATUS,
    );
  }
}
