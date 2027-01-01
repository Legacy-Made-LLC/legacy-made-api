# Development stack

A complete, private copy of the API for one checkout: the API, a database, file storage and email, filled with sample data. Several can run side by side, and none of them touches production.

Needs Docker with Compose, Node 22 or newer, and about 2 GB of memory. It doesn't need `npm ci`.

## Use it

1. Copy `stack/.env.example` to `stack/.env` and add the Clerk **development** keys. Or skip the file and run every command below with them in the environment, such as `infisical run --env=dev -- npm run stack -- up`. The environment wins over the file, so never use a production one.
2. Start it:

   ```bash
   npm run stack -- up
   ```

   This prints the address once a test user can sign in, save an entry, and upload a file. The first start takes a few minutes.

3. Edit `src/`. The running API reloads within seconds. If the code doesn't compile, the last working version keeps answering, so check `npm run stack -- compose logs api`.
4. Remove it when you finish. This also deletes its data:

   ```bash
   npm run stack -- down
   ```

Run `up` again after changing `package.json` or adding a migration. To undo a migration that already ran, use `reset`, which starts over with an empty database.

| To                                    | Run                                                                           |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| Call the API                          | `curl -H "Authorization: Bearer $(npm run -s stack -- token)" <url>/plans/me` |
| Read the logs                         | `npm run stack -- compose logs api`                                           |
| Query the database                    | `npm run stack -- compose exec postgres psql -U postgres legacy_made`         |
| Put the sample data back              | `npm run stack -- seed`                                                       |
| Try the free tier                     | `npm run stack -- seed --tier free`                                           |
| Find forgotten stacks on this machine | `npm run stack -- status`                                                     |

Add `--json` to `up`, `status`, `check`, `seed` or `reset` for output a script can read. Exit codes: 0 done, 1 failed, 2 wrong usage or missing settings.

## Connect the app

Set these for a development build of the app, then sign in as `stack-agent+clerk_test@example.com` with the code `424242`:

```
EXPO_PUBLIC_API_URL_DEV=<url>
EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY_DEV=<the stack's CLERK_PUBLIC_KEY>
```

A phone or a simulator on another machine can't open `localhost`. Point an HTTPS proxy or tunnel at the port, and tell the stack its address, because upload links contain it:

```bash
npm run stack -- up --port 4300 --public-url https://my-stack.example.com
```

Anyone who can open that address can also read the stack's email at `/_dev/emails` and, with a little effort, its files. Keep it to made-up data.

## Host it, for a phone or another person

> **Every hosted stack bills by the minute until it is deleted, even if nobody uses it**: about $0.12 an hour, or $3 a day.
>
> - Host one only when something outside this machine must reach it. Otherwise use `npm run stack`.
> - Keep one per task. Run `list` first, and reuse yours.
> - Set `--hours` to what the task needs, each time you run `up`. Don't extend a stack just in case.
> - Run `down` as soon as you finish, also when the task failed or was dropped. `save` it only if someone needs its data again.
> - Before you end your work, run `list` and check that none of yours are left. If you leave one up for someone, tell them its name and when it ends.

`npm run stack:hosted` runs a stack in a [Railway sandbox](https://docs.railway.com/sandboxes), a virtual machine with its own public address. It needs the [Railway CLI](https://docs.railway.com/cli) (`npm install -g @railway/cli`) and `STACK_RAILWAY_TOKEN`, but not Docker.

```bash
npm run stack:hosted -- up alex-tiers          # Start it from this checkout; prints the address
npm run stack:hosted -- up alex-tiers          # Again: send it your changes, and restart its 8 hours
npm run stack:hosted -- run alex-tiers token   # Any `npm run stack` command, run there
npm run stack:hosted -- list                   # Everyone's stacks
npm run stack:hosted -- save alex-tiers        # Stop paying for it, but keep its data
npm run stack:hosted -- down alex-tiers        # Delete it, and what was saved
```

- **Name it `<owner>-<purpose>`**, so that others can see whose it is. Leave other people's stacks alone.
- **It is deleted, with its data, soon after its time runs out**: 8 hours, or `--hours` up to 24. Being used from a phone doesn't extend it. Run `up` again, or `save` it first.
- **Its settings are the project's [shared variables](https://docs.railway.com/variables#shared-variables)**, read when it is created or restored. To change one for a single stack, set your own value in `stack/.env` or the environment and name it each time the stack is created or restored, e.g. `up alex-tiers --variable REVENUECAT_REST_API_KEY`.
- **A restored stack has a new address**, so point the app at it again.
- The first start takes about 6 minutes, and a restored one about 1.
- `up` sends every file that git doesn't ignore, committed or not. Keep secrets in ignored files.
- **Use made-up data only.** Anyone with the address can read that stack's email, and read, change or delete its files. Everyone with the token controls every hosted stack, including the keys saved in it.

To let someone else's agent host stacks, give it a `STACK_RAILWAY_TOKEN` of its own, a project token for the `development` environment, so that you can revoke it alone. It needs no other key. The token can't reach production, but it can read and change the shared variables, so replace those keys too when you revoke one. The Clerk secret key there can read the real people's accounts in the development instance. So give one only to people you would trust with that. Don't add anyone to the production Railway project for this.

## What stands in for what

| Service            | In the stack                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Neon               | Postgres, with separate owner and app roles so row-level security applies                                                |
| Cloudflare R2      | [S3Mock](https://github.com/adobe/S3Mock). It doesn't verify signatures, so test expired links and size limits elsewhere |
| AWS KMS            | An RSA key made for this stack (`KMS_LOCAL_PRIVATE_KEY`)                                                                 |
| Clerk              | The real development instance, test users only: any `+clerk_test` address, code `424242`                                 |
| Clerk webhooks     | The helper polls for test users and sends the API the same signed webhooks                                               |
| Resend             | The helper keeps every email. List them at `<url>/_dev/emails?to=<address>`, with their links                            |
| RevenueCat         | Unavailable without a key: a purchase sync returns 502 and the seeded tier stays. Change it with `seed --tier`           |
| Loops              | Blocked. "Failed to update Loops" in the logs is expected                                                                |
| Push notifications | Blocked by the API outside production                                                                                    |

The sample user also has a plan shared with them. The app lists it but shows "Waiting for access" inside, because sample data has no encryption keys.

Clerk test users are shared by every stack, and the development instance holds at most 100. Reuse one instead of signing up a new user for each test.

## Use a real service

Both are optional, and go in `stack/.env` or the environment. A hosted stack reads them from the shared variables:

- **Resend.** With a key, email also goes out for real, but only to `@resend.dev` [test inboxes](https://resend.com/docs/dashboard/emails/send-test-emails) and the addresses you list. Use a key with "Sending access" to a test domain.
- **RevenueCat.** Set `REVENUECAT_REST_API_KEY` to the secret key of a separate development project with a Test Store. A secret key reaches every customer in its project, so never use production's. Its webhooks can't reach a stack without a public address.

## How it fits together

```
app ──> Caddy ──> /stack-files/*  S3Mock
                  /_dev/*         helper
                  the rest        API ──> Postgres
```

Everything goes through one address, because phones upload files straight to storage. `up` writes the port, address and generated keys to `stack/.state.json`, which git ignores.

Docker keeps its build cache after `down`, to make the next start faster. `docker builder prune` clears it for every project on the machine.
