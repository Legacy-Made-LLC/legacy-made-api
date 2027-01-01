import { z } from 'zod';

const configFields = z.object({
  // GENERAL
  PORT: z.coerce.number().optional().default(3000),
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),

  // SENTRY (read directly by src/instrument.ts; unset disables reporting)
  // An empty value means "off", as it does for the SDK.
  SENTRY_DSN: z.union([z.url(), z.literal('')]).optional(),

  // DATABASE
  DATABASE_URL_APP: z.string(),

  // CORS
  CORS_ALLOWED_ORIGINS: z
    .string()
    .default('')
    .transform((val) => val.split(',')),

  // CLERK
  CLERK_PUBLIC_KEY: z.string(),
  // Fetches the key list that verifies sign-ins; a wrong key fails every sign-in with a 503.
  CLERK_SECRET_KEY: z.string().min(1),
  // -- clerk: webhooks --
  SIGNING_SECRET: z.string(),

  // CLOUDFLARE R2
  R2_ENDPOINT: z.string(),
  R2_ACCESS_KEY_ID: z.string(),
  R2_SECRET_ACCESS_KEY: z.string(),
  R2_BUCKET_NAME: z.string(),
  // Puts the bucket in the URL's path instead of its host name. For local S3
  // stand-ins, which serve every bucket from one host; R2 doesn't need it.
  R2_FORCE_PATH_STYLE: z
    .stringbool({ truthy: ['true', '1'], falsy: ['false', '0'] })
    .default(false),

  // AWS KMS (E2EE key escrow)
  AWS_KMS_REGION: z.string().optional().default('us-east-1'),
  AWS_KMS_ASYMMETRIC_KEY_ARN: z.string(),
  AWS_ACCESS_KEY_ID_KMS: z.string(),
  AWS_SECRET_ACCESS_KEY_KMS: z.string(),
  // FOR DEVELOPMENT: an RSA-4096 private key (base64 PKCS#8 DER) used in place
  // of AWS KMS. Refused in production; see the check below the schema.
  KMS_LOCAL_PRIVATE_KEY: z.string().min(1).optional(),

  // RESEND (Email Service)
  RESEND_API_KEY: z.string(),
  RESEND_FROM_EMAIL_INVITE: z.email().default('invite@notify.mylegacymade.com'),
  RESEND_FROM_EMAIL_UPDATES: z
    .email()
    .default('updates@notify.mylegacymade.com'),
  RESEND_FROM_NAME: z.string().default('Legacy Made'),

  // LOOPS (Marketing Email Service)
  LOOPS_API_KEY: z.string(),

  // INVITATION TOKENS
  INVITATION_TOKEN_SECRET: z.string(),
  INVITATION_BASE_URL: z.url().default('https://app.mylegacymade.com'),

  // FILE UPLOAD
  MAX_FILE_SIZE_BYTES: z.coerce
    .number()
    .optional()
    .default(1024 * 1024 * 1024), // 1GB
  MULTIPART_THRESHOLD_BYTES: z.coerce
    .number()
    .optional()
    .default(100 * 1024 * 1024), // 100MB

  // SUPPORT
  SUPPORT_EMAIL: z.email().default('support@mylegacymade.com'),

  // EXPO PUSH NOTIFICATIONS
  // Optional: improves Expo rate limits and prevents token impersonation.
  // Push notifications work without it, but production deployments should set it.
  EXPO_ACCESS_TOKEN: z.string().optional(),
  // FOR DEVELOPMENT: Only allow push notifications to these user IDs
  PUSH_NOTIFICATION_ALLOWLIST: z
    .string()
    .optional()
    .transform((val) => val?.split(',') ?? []),

  // REVENUECAT (IAP subscriptions)
  // Shared-secret value configured in the RevenueCat dashboard under
  // Webhooks → Authorization header. RC includes this verbatim in the
  // Authorization header of every webhook delivery; we compare it in
  // constant time. Required — the webhook endpoint is otherwise open.
  REVENUECAT_WEBHOOK_AUTH_HEADER: z.string(),
  // RevenueCat REST API v1 secret key (Project settings → API keys →
  // "Secret API key"). Distinct from the public per-platform keys the
  // app uses. Used for server-driven reconciliation when the FE asks
  // us to refresh tier from RC's source of truth (e.g. a Restore that
  // diverges from our DB because a webhook was missed).
  REVENUECAT_REST_API_KEY: z.string(),
  // Override only for tests that point at a fake server.
  REVENUECAT_API_BASE_URL: z.url().default('https://api.revenuecat.com/v1'),
  // RC entitlement identifier strings, as configured in the dashboard
  // (case-sensitive). Defaults match the convention "entitlement id ==
  // tier name". Override if the dashboard uses different slugs.
  RC_ENTITLEMENT_ID_INDIVIDUAL: z.string().default('individual'),
  RC_ENTITLEMENT_ID_FAMILY: z.string().default('family'),

  // PLAN DELETION
  // Kill switch for the daily job that removes deleted plans for good
  // (PlanPurgeService). On unless set to false or 0. Turn it off before
  // rolling forward again after a rollback; see "Rolling back" in
  // docs/plan-deletion.md.
  PLAN_PURGE_ENABLED: z
    .stringbool({
      truthy: ['true', '1'],
      falsy: ['false', '0'],
    })
    .default(true),

  // FEATURE FLAGS
  GRANT_LIFETIME_TO_NEW_USERS: z
    .stringbool({
      truthy: ['true', '1'],
      falsy: ['false', '0'],
    })
    .default(false),
});

// A recovery key readable from the environment would undo what KMS protects.
export const configSchema = configFields.refine(
  (config) =>
    config.NODE_ENV !== 'production' ||
    config.KMS_LOCAL_PRIVATE_KEY === undefined,
  {
    path: ['KMS_LOCAL_PRIVATE_KEY'],
    error: 'KMS_LOCAL_PRIVATE_KEY must not be set in production',
  },
);

export type Config = z.infer<typeof configSchema>;
