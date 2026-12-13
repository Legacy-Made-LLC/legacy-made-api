# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Local secrets (Infisical)

Local dev secrets come from a self-hosted Infisical vault (project `legacy-made-api`), not a committed `.env`. Run with secrets injected:

```bash
infisical init                                # one-time per checkout/worktree; writes the gitignored .infisical.json
infisical run --env=dev -- npm run start:dev  # secrets injected as env vars
```

**Headless agents** (Claude Code and other non-interactive automation) must not use `infisical init` / `infisical login` / bare `infisical run` here — they need an interactive login and fail with "no agent identity". Use the machine-identity wrapper instead:

```bash
infisical-agent run --env=dev -- npm run start:dev
```

`infisical-agent` authenticates as the `finn-automation` machine identity and auto-resolves this repo's project (see the `infisical` skill). The interactive commands above remain the human path.

`.infisical.json` is **gitignored** (instance-specific workspace id). Each worktree runs `infisical init` once — beats copying the `.env`. The two multi-line Clerk JWT public keys (`CLERK_JWT_KEY`, `CLERK_JWT_KEY_DEV`) are stored intact (PEM with real newlines) and inject correctly. Regenerate a local `.env` if needed: `infisical export --env=dev --format=dotenv > .env`. Production/CI unchanged.

## Commands

```bash
# Development
npm run start:dev      # Start in watch mode
npm run start:debug    # Start with debugger

# Build
npm run build          # Build with nest

# Testing
npm test               # Run unit tests
npm test -- --watch    # Watch mode
npm test -- <pattern>  # Run specific test file (e.g., npm test -- auth)
npm run test:e2e       # Run e2e tests
npm run test:cov       # Run with coverage

# Linting/Formatting
npm run lint           # ESLint with auto-fix
npm run format         # Prettier

# Database (Drizzle)
npx drizzle-kit generate   # Generate migration from schema changes
npx drizzle-kit push       # Push schema directly (dev only)
npx drizzle-kit migrate    # Run migrations
```

## Deploy (Railway)

- Railway builds with Railpack: `npm install`, then `npm run build`.
- `railpack.json` sets the start command to `node dist/main`, the same as `npm run start:prod`. Never use `nest start` in production: it type-checks and recompiles on every boot, and it needs dev dependencies in the image.
- Migrations run at boot (`DbService.onModuleInit`), not in a pre-deploy step.
- Every other service setting (health check `/health`, restart policy, variables) lives in the Railway dashboard. The service doesn't use `railway.json` / `railway.toml`.

## Documentation reference

ALWAYS USE CONTEXT7 when needing to look up documentation on any framework or library.

## Code Generation

**Always use the Nest CLI to generate modules, services, controllers, and other elements.**

Structure convention: Each module gets its own directory in `src/`, but files within a module should be flat (not nested in subdirectories). Use `--flat` when generating elements into existing modules.

```bash
# Generate a new module (creates src/plans/plans.module.ts)
npx nest g module plans

# Generate into existing module with flat structure (note: module/name pattern)
npx nest g service plans/plans --flat      # Creates src/plans/plans.service.ts
npx nest g controller plans/plans --flat   # Creates src/plans/plans.controller.ts

# Other common generators (into their respective module directories)
npx nest g guard auth/auth --flat          # src/auth/auth.guard.ts
npx nest g middleware auth/logging --flat  # src/auth/logging.middleware.ts
npx nest g pipe plans/validation --flat    # src/plans/validation.pipe.ts
npx nest g interceptor plans/transform --flat
npx nest g filter common/http-exception --flat
npx nest g decorator auth/roles --flat

# Useful flags
--dry-run    # Preview without writing files
--skip-import # Don't auto-add to module
```

**Testing requirements:**

- **Never use `--no-spec`** - Always generate test files with new modules/services/controllers
- After generating new files, run `npm test` to verify the default tests pass
- If a generated spec file fails, fix it immediately before continuing

Available schematics: `module` (mo), `controller` (co), `service` (s), `guard` (gu), `middleware` (mi), `pipe` (pi), `interceptor` (itc), `filter` (f), `decorator` (d), `class` (cl), `interface` (itf), `resource` (res), `gateway` (ga), `resolver` (r)

### Controller Routing

Define base routes in the `@Controller()` decorator, not in individual endpoint decorators. Use relative paths in method decorators.

```typescript
// Good - base path in @Controller(), relative paths in methods
@Controller('plans/:planId/entries')
export class EntriesController {
  @Post()
  create(@Param('planId', ParseUUIDPipe) planId: string) {}

  @Get()
  findAll(@Param('planId', ParseUUIDPipe) planId: string) {}

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string) {}

  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string) {}

  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {}
}

// Bad - repeating full paths in every decorator
@Controller()
export class EntriesController {
  @Post('plans/:planId/entries')
  create() {}

  @Get('plans/:planId/entries')
  findAll() {}

  @Get('entries/:id')
  findOne() {}
}
```

### DTO Validation

Most endpoints accepting a JSON request body should use DTO validation. Modules with CRUD endpoints should have a `dto` subdirectory containing Zod-based DTOs.

**This project uses Zod v4.** Use the current top-level APIs — the old `z.string().xxx()` format validators are deprecated:

| Deprecated (v3)                          | Use instead (v4)                                        |
| ---------------------------------------- | ------------------------------------------------------- |
| `z.string().uuid()`                      | `z.uuid()` (strict RFC 9562) or `z.guid()` (permissive) |
| `z.string().email()`                     | `z.email()`                                             |
| `z.string().url()`                       | `z.url()`                                               |
| `z.string().datetime()`                  | `z.iso.datetime()`                                      |
| `z.string().date()`                      | `z.iso.date()`                                          |
| `z.string().time()`                      | `z.iso.time()`                                          |
| `z.string().duration()`                  | `z.iso.duration()`                                      |
| `z.string().ip()`                        | `z.ipv4()` or `z.ipv6()`                                |
| `z.string().base64()`                    | `z.base64()`                                            |
| `z.string().emoji()`                     | `z.emoji()`                                             |
| `z.string().nanoid()`                    | `z.nanoid()`                                            |
| `z.string().cuid()`                      | `z.cuid()`                                              |
| `z.string().cuid2()`                     | `z.cuid2()`                                             |
| `z.string().ulid()`                      | `z.ulid()`                                              |
| `z.nativeEnum(Enum)`                     | `z.enum(Enum)`                                          |
| `z.object({}).strict()`                  | `z.strictObject({})`                                    |
| `z.object({}).passthrough()`             | `z.looseObject({})`                                     |
| `A.merge(B)`                             | `A.extend(B.shape)`                                     |
| `{ message: "..." }` (in `.min()`, etc.) | `{ error: "..." }`                                      |
| `z.record(valueSchema)` (single arg)     | `z.record(z.string(), valueSchema)`                     |

Non-format string methods (`.min()`, `.max()`, `.length()`, `.regex()`, `.includes()`, `.startsWith()`, `.endsWith()`, `.trim()`) remain unchanged and are fine to use on `z.string()`.

**Structure:** `src/<module>/dto/<name>.dto.ts`

**Pattern:**

```typescript
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const createPlanSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

export class CreatePlanDto extends createZodDto(createPlanSchema) {}
```

**Type-safe schemas with `satisfies`:** Use `satisfies ZodType<T>` to ensure DTO schemas match Drizzle insert types at compile time. This catches mismatches between the DTO and database schema (missing fields, wrong types, etc.) before runtime:

```typescript
import { createZodDto } from 'nestjs-zod';
import { NewEntry } from 'src/schema';
import { z, ZodType } from 'zod';

export const createEntrySchema = z.object({
  taskKey: z.string().min(1),
  title: z.string().min(1),
  notes: z.string().optional().nullable(),
  sortOrder: z.number().int().optional().default(0),
  metadata: z.record(z.string(), z.unknown()).default({}),
}) satisfies ZodType<Omit<NewEntry, 'planId'>>;

export class CreateEntryDto extends createZodDto(createEntrySchema) {}
```

Use `Omit<NewType, 'field'>` to exclude fields that are added by the service layer (like `planId` which comes from route params).

**Update schemas from create schemas:** Derive update DTOs from create DTOs using `.partial()` to make all fields optional. This avoids duplicating the schema definition and ensures consistency:

```typescript
import { createZodDto } from 'nestjs-zod';
import { createEntrySchema } from './create-entry.dto';

export const updateEntrySchema = createEntrySchema.partial();

export class UpdateEntryDto extends createZodDto(updateEntrySchema) {}
```

**Naming conventions:**

- File: `<name>.dto.ts` (e.g., `create-plan.dto.ts`, `update-plan.dto.ts`)
- Schema: `<name>Schema` (e.g., `createPlanSchema`, `updatePlanSchema`)
- Class: `<Name>Dto` (e.g., `CreatePlanDto`, `UpdatePlanDto`)

**Discriminated unions:** `createZodDto()` does not support `z.discriminatedUnion()` due to a TypeScript limitation (TS2509 - cannot extend a union type). See [nestjs-zod#41](https://github.com/BenLorantfy/nestjs-zod/issues/41).

Workaround - use a type alias and apply validation directly in the controller:

```typescript
// In DTO file
export const createEntrySchema = z.discriminatedUnion('category', [...]);
export type CreateEntryDto = z.infer<typeof createEntrySchema>;

// In controller
@Post()
create(@Body(new ZodValidationPipe(createEntrySchema)) dto: CreateEntryDto) {
  return this.service.create(dto);
}
```

**Query Parameter DTOs:** Use the same pattern for validating query parameters. Create a DTO with a Zod schema and use it with the `@Query()` decorator:

```typescript
// In DTO file (e.g., list-entries-query.dto.ts)
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const listEntriesQuerySchema = z.object({
  category: z.string().optional(),
  limit: z.coerce.number().int().positive().optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
});

export class ListEntriesQueryDto extends createZodDto(listEntriesQuerySchema) {}

// In controller
@Get()
findAll(@Query() query: ListEntriesQueryDto) {
  return this.service.findAll(query);
}
```

Note: Use `z.coerce.number()` for numeric query params since they arrive as strings.

**Passing query DTOs to services:** Pass the query DTO to the service's `findAll` method. The query parameter should be optional so the method can be called without filters:

```typescript
// In service
async findAll(planId: string, query?: FindEntriesQueryDto) {
  return this.db.rls(async (tx) => {
    const conditions = [eq(entries.planId, planId)];

    if (query?.taskKey) {
      conditions.push(eq(entries.taskKey, query.taskKey));
    }

    return tx
      .select()
      .from(entries)
      .where(and(...conditions));
  });
}

// In controller (assumes @Controller('plans/:planId/entries'))
@Get()
findAll(
  @Param('planId', ParseUUIDPipe) planId: string,
  @Query() query: FindEntriesQueryDto,
) {
  return this.service.findAll(planId, query);
}
```

**Passing DTOs to Drizzle:** Pass validated DTOs directly to `.values()` and `.set()` methods. The Zod schema ensures the data shape matches the database schema, so manual attribute mapping is unnecessary:

```typescript
// Good - pass DTO directly
async create(dto: CreatePlanDto) {
  const [plan] = await this.db.drizzle.insert(plans).values(dto).returning();
  return plan;
}

async update(id: string, dto: UpdatePlanDto) {
  const [updated] = await this.db.drizzle.update(plans).set(dto).where(eq(plans.id, id)).returning();
  return updated;
}

// Bad - manual mapping is superfluous
async create(dto: CreatePlanDto) {
  const [plan] = await this.db.drizzle.insert(plans).values({
    name: dto.name,
    description: dto.description,
  }).returning();
  return plan;
}
```

## Security & Encryption

For all decisions related to E2EE, key management, DEK architecture, and security design, refer to [`docs/security-and-encryption.md`](docs/security-and-encryption.md). That document is the authoritative reference for:

- Multi-key model (device + recovery key types, per-user key versioning)
- Per-plan DEK isolation and envelope encryption pattern
- KMS escrow and account recovery flows
- Device linking protocol
- API endpoint reference for the `/encryption` controller
- Layered access control (Clerk → RLS → Signed URLs → E2EE → KMS)

## Architecture

**NestJS API** with Drizzle ORM targeting Neon Postgres with Row-Level Security (RLS).

### Core Modules

- **AppModule** (`src/app.module.ts`) - Root module with global ConfigModule using Zod validation
- **ApiConfigModule** (`src/config/`) - Global typed configuration wrapper around NestJS ConfigService
- **DbModule** (`src/db/`) - Global Drizzle ORM instance
- **AuthModule** (`src/auth/`) - Clerk authentication (`@clerk/express` 2.x, Core 3). `AuthGuard` verifies session tokens locally with `CLERK_JWT_KEY` (no Clerk API call). Verified Core 3 behavior (Dec 2026):
  - Header tokens must carry the session category `cat: cl_B7d4PD111AAA` in the JWT header, or they are rejected as `token-type-mismatch`. Real Clerk tokens have it; hand-made test tokens need it (see `auth.guard.spec.ts`).
  - Clerk's `authorizedParties` option rejects tokens with no `azp`, and native-app tokens have none, so don't pass it. Browser origins go in `AUTHORIZED_BROWSER_ORIGINS` in `auth.guard.ts` instead.

### Configuration

Environment variables are validated at startup via Zod schema in `src/config.ts`. Use `ApiConfigService.get()` for type-safe config access.

Required env vars: `DATABASE_URL`

### Service Configuration Pattern

When a service requires external configuration (API keys, endpoints, etc.), follow this pattern:

1. **Make config values required in the Zod schema** - If the app needs the service to function, the config values should be required, not optional. Zod validates at startup, so if the app starts successfully, the values are guaranteed to exist.

2. **Initialize in constructor** - Initialize clients and store config values as readonly class properties in the constructor. No need for `OnModuleInit` or lazy initialization.

3. **No runtime checks needed** - Since Zod validates at startup, don't add runtime checks like `isConfigured()` methods or null guards. The values are guaranteed to exist.

```typescript
// Good - required config, constructor initialization
@Injectable()
export class R2Service {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(private readonly config: ApiConfigService) {
    this.client = new S3Client({
      region: 'auto',
      endpoint: this.config.get('R2_ENDPOINT'),
      credentials: {
        accessKeyId: this.config.get('R2_ACCESS_KEY_ID'),
        secretAccessKey: this.config.get('R2_SECRET_ACCESS_KEY'),
      },
    });
    this.bucket = this.config.get('R2_BUCKET_NAME');
  }

  async uploadFile(key: string) {
    // Use this.client and this.bucket directly - guaranteed to exist
  }
}

// Bad - optional config, runtime checks
@Injectable()
export class R2Service implements OnModuleInit {
  private client: S3Client | null = null;

  onModuleInit() {
    const endpoint = this.config.get('R2_ENDPOINT');
    if (endpoint) {
      this.client = new S3Client({ ... });
    }
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  async uploadFile(key: string) {
    if (!this.isConfigured()) {
      throw new Error('R2 not configured');
    }
    // ...
  }
}
```

### Database Schema

Schema defined in `src/schema.ts` using Drizzle. All tables use RLS policies that check `app.user_id` session variable.

**Domain model (4 pillars):**

1. **Entries** - Important information (contacts, financial, insurance, legal docs, home, digital access)
2. **Wishes** - Personal preferences and guidance
3. **Trusted Contacts** - Family access management with access levels
4. **Messages** - Legacy messages (personal, reflections, milestones)

**Key pattern:** All user data belongs to a `Plan`, which belongs to a `User`. RLS policies use `userOwnsPlan()` helper to check ownership via plan_id.

### RLS Authentication Pattern

For authenticated queries, set the user context before executing:

```sql
SET LOCAL app.user_id = 'clerk_user_id';
```

Migrations are in `./migrations/` directory.

### Accessing the Current User

Use `ApiClsService` (from `src/lib/api-cls.service.ts`) to get the authenticated user ID in services. **Never** extract the user ID from the request object in controllers and pass it to services. The CLS store is set by auth middleware and is globally available via `AuthModule`.

```typescript
// Good - service gets user ID from CLS
@Injectable()
export class MyService {
  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
  ) {}

  async doSomething() {
    const userId = this.cls.requireUserId();
    // ...
  }
}

// Controller just delegates
@Post()
doSomething() {
  return this.myService.doSomething();
}

// Bad - controller extracts user ID and passes it
@Post()
doSomething(@Req() req: Request) {
  const userId = (req as any).auth?.userId;
  if (!userId) throw new UnauthorizedException();
  return this.myService.doSomething(userId);
}
```

`ApiClsService` also provides `requirePlanAccessRole()` and `requirePlanAccessLevel()` for plan-scoped authorization context.
