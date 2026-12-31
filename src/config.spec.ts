import { configSchema } from './config';

const requiredEnv = Object.fromEntries(
  [
    'DATABASE_URL_APP',
    'CLERK_PUBLIC_KEY',
    'CLERK_SECRET_KEY',
    'SIGNING_SECRET',
    'R2_ENDPOINT',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'AWS_KMS_ASYMMETRIC_KEY_ARN',
    'AWS_ACCESS_KEY_ID_KMS',
    'AWS_SECRET_ACCESS_KEY_KMS',
    'RESEND_API_KEY',
    'LOOPS_API_KEY',
    'INVITATION_TOKEN_SECRET',
    'REVENUECAT_WEBHOOK_AUTH_HEADER',
    'REVENUECAT_REST_API_KEY',
  ].map((name) => [name, 'value']),
);

/** Paths of the problems found in an environment, or undefined when valid. */
const issuesIn = (env: Record<string, string>) =>
  configSchema
    .safeParse({ ...requiredEnv, ...env })
    .error?.issues.map((issue) => issue.path.join('.'));

describe('configSchema', () => {
  it('refuses a local recovery key in production', () => {
    const KMS_LOCAL_PRIVATE_KEY = 'key';

    expect(issuesIn({ NODE_ENV: 'production', KMS_LOCAL_PRIVATE_KEY })).toEqual(
      ['KMS_LOCAL_PRIVATE_KEY'],
    );
    expect(
      issuesIn({ NODE_ENV: 'development', KMS_LOCAL_PRIVATE_KEY }),
    ).toBeUndefined();
    expect(issuesIn({ NODE_ENV: 'production' })).toBeUndefined();
  });

  it('uses R2 host names unless path style is asked for', () => {
    expect(configSchema.parse(requiredEnv).R2_FORCE_PATH_STYLE).toBe(false);
    expect(
      configSchema.parse({ ...requiredEnv, R2_FORCE_PATH_STYLE: 'true' })
        .R2_FORCE_PATH_STYLE,
    ).toBe(true);
  });
});
