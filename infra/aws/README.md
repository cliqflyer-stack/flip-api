# Flip API on AWS (starter)

Stack `flip-starter`, region `us-east-2`, CLI profile `thesnatchupp` (this account's
policy blocks `us-east-1` and Textract). The API runs only here; Render is no longer used.

| Piece | What |
| --- | --- |
| API | EC2 `t4g.micro`, Node 22, systemd unit `flip-api` on port 3000 behind nginx, no SSH (use SSM) |
| Public URL | `https://api.theswippe.com` (Let's Encrypt certificate on the instance, renewed by `certbot-renew.timer`) |
| Database | RDS Postgres 18.6 `db.t4g.micro`, private, 1-day backups, deletion protection |
| Files | Private S3 bucket, `uploads/` prefix. The API's `/uploads/*` redirects to a signed S3 URL valid for 1 hour |
| Secrets | DB password in Secrets Manager; `JWT_SECRET` generated on the instance (`/etc/flip/jwt`) |

## Deploy code
```bash
AWS_PROFILE=thesnatchupp ./infra/aws/deploy.sh
```

## Deploy from GitHub Actions (off by default)
`.github/workflows/ci.yml` runs `deploy.sh` after tests pass on `main`, once enabled. It uses
short-lived OIDC credentials, so no AWS keys are stored in GitHub.

1. Create the role. Pass `OidcProviderArn=<arn>` if the account already has the GitHub provider.
   ```bash
   aws cloudformation deploy --profile thesnatchupp --region us-east-2 --stack-name flip-github-deploy \
     --template-file infra/aws/github-deploy-role.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides BucketName=<BucketName> InstanceId=<InstanceId>
   ```
2. In GitHub, create the environment `aws-production` and limit its deployment branches to `main`.
3. Add the environment secret `AWS_DEPLOY_ROLE_ARN` (the stack's `RoleArn` output).
4. Add the repository variable `AWS_DEPLOY_ENABLED` = `true`.

The role can run shell commands as root on the API instance, so whoever can merge to `main`
controls that server. Protect `main` before enabling this.

## Flyer parsing (Textract, with optional AI fallback)
Admins upload a flyer; the API queues a job in `flyer_extraction_jobs`, reads the image with
Textract `DetectDocumentText` and parses prices with rules in `src/services/extraction/` (no AI
model). Auto-apply only writes high-confidence deals, and only to a flyer with no hotspots.

| Setting | Meaning |
| --- | --- |
| `TEXTRACT_REGION` | Defaults to `AWS_REGION`, then `us-east-1` |
| `TEXTRACT_DAILY_PAGE_LIMIT` | Billed pages allowed per 24 hours (default 300) |

A normal flyer is one page; a long one is several overlapping tiles, each a page. Unchanged
images are not billed again. Check current Textract pricing before raising the limit.

**Without Textract**, set `GEMINI_API_KEY` and the API reads flyers with Gemini instead
(`GEMINI_MODEL`, default `gemini-3.5-flash-lite`). `FLYER_READER=ai` skips Textract entirely.
AI-read deals wait for review unless `FLYER_AI_AUTO_APPLY=true`. Flyer images are sent to Google;
its free tier may use them to improve its products, the paid tier does not. On the EC2 stack, add
the key to `/etc/flip/api.env` through `write-env.sh`, never to the template or the repository.

**Textract needs account access.** On 2026-11-29 the `thesnatchupp` account refused a Textract
call with an explicit deny in an organisation service control policy, so flyers are only read
once `GEMINI_API_KEY` is set.

Before deploying this version:
1. Apply `drizzle/0003_flyer_extraction_jobs.sql` to the database (`deploy.sh` does not run
   migrations): `npx tsx scripts/apply-migration.ts drizzle/0003_flyer_extraction_jobs.sql`
2. Grant `textract:DetectDocumentText`. The instance role in `template.yaml` has it after a stack
   update (read the change set first, see below). A host outside AWS would need
   `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` for an IAM user limited to that action.
3. Deploy the API before the admin: `POST /api/v1/flyers/auto-detect` is gone.

## Database migrations (automatic on deploy)
`deploy.sh` (and so the GitHub Actions deploy) runs `scripts/migrate.sh` on the instance after the
code is uploaded and **before** the new code starts. It applies every `drizzle/NNNN_*.sql` not yet
listed in the `schema_migrations` table, in filename order, and records each one. If a migration
fails the deploy stops, the old release keeps running, and the error is printed in the job log.
It needs `psql` on the instance (the stack's UserData installs `postgresql17`).

Rules for a migration file:
- Name `NNNN_description.sql`, one `BEGIN ... COMMIT`, never edited after it is merged.
- Additive and safe to run twice (`IF NOT EXISTS`, `IF EXISTS`, `UPDATE ... WHERE` guards). The old
  release serves traffic while it runs, so a column the old code needs must not be dropped or
  renamed in the same release: expand, deploy, then contract in a later one.
- CI applies all files to a fresh database and then again to confirm the second run is a no-op.

The first automated run records `0002` to `0005` (re-applying them is harmless) and creates
`schema_migrations`. To run by hand (for example before a hotfix), open an SSM session and:
```bash
sudo bash -c 'cd /opt/flip/app && MIGRATE_ENV_FILE=/etc/flip/api.env bash scripts/migrate.sh'
```
Neon is not migrated by the pipeline.

## Accounts, sessions and password reset email
Added with migration `drizzle/0005_auth_sessions.sql`, applied by the deploy as described above.
`write-env.sh` rewrites `/etc/flip/api.env` on every deploy, so the new settings go in
`/etc/flip/override.env` (it survives deploys), then `sudo systemctl restart flip-api`:

| Variable | Value |
| --- | --- |
| `MAIL_FROM` | A verified SES sender, e.g. `Swippe <no-reply@theswippe.com>`. Unset in production means reset emails are not sent |
| `SES_REGION` | `us-east-2` (this account's policy blocks `us-east-1`) |
| `PUBLIC_BASE_URL` | `https://api.theswippe.com`. Required in production: without an https value no reset email is sent |
| `GOOGLE_CLIENT_IDS` | Comma-separated OAuth client IDs (iOS, Android, web). Unset turns Google sign-in off |
| `SUPPORT_EMAIL` | Public address shown on `/delete-account` for people without the app. Google Play requires that page. Unset hides the address |
| `CORS_ALLOWLIST` | The admin and web app origins (the native app does not need CORS) |

The instance role needs `ses:SendEmail` (in `template.yaml`; read the change set before updating
the stack). SES starts in sandbox: verify the sending domain (DKIM records in GoDaddy) and request
production access, or only verified recipients receive mail.

## Logs and shell
```bash
aws ssm start-session --profile thesnatchupp --region us-east-2 --target <InstanceId>
sudo journalctl -u flip-api -f
```
(`start-session` needs the Session Manager plugin installed locally.)

## Domain and HTTPS
`ApiDomain=api.theswippe.com` opens ports 80 and 443 to everyone. nginx on the instance answers only
that hostname (the bare IP is refused), redirects HTTP to HTTPS and passes requests to Node on port
3000. `/etc/flip/override.env` holds `PORT=3000` and `TRUST_PROXY=1` and survives deploys.

DNS (GoDaddy, `theswippe.com`):

| Type | Name | Value | Why |
| --- | --- | --- | --- |
| A | `api` | the stack's Elastic IP (`ApiUrl` output) | Points the API name at the server |
| CNAME | `_e5a53d5c56d1e0a668b954399fb11b6e.api` | `_f4824976...acm-validations.aws.` | ACM certificate for a future CloudFront setup; harmless |
| CNAME | `cdn` | `FilesDomainTarget` output (`*.cloudfront.net`) | Not added yet: only once CloudFront is enabled |
| CNAME | `_4bfccbec72d6f0cf4856605493a95182.cdn` | `_31e42625...acm-validations.aws.` | Certificate for `cdn`; keep for renewals |

Set up a new or replaced instance (the A record must point at it first):
```bash
AWS_PROFILE=thesnatchupp ./infra/aws/setup-https.sh api.theswippe.com --certificate
```
`--certificate` accepts the Let's Encrypt Subscriber Agreement. Check renewal with
`sudo certbot renew --dry-run` on the instance.

Change the firewall (review the change set first: a newer Amazon Linux AMI would replace the instance):
```bash
aws cloudformation deploy --profile thesnatchupp --region us-east-2 --stack-name flip-starter \
  --template-file infra/aws/template.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides ApiDomain=api.theswippe.com
```
Leave `ApiDomain` empty and set `HttpCidr=<ip>/32` to go back to plain HTTP for one address.

**CloudFront distributions are refused** until AWS Support verifies this account (seen twice on
2026-12-03; creating an origin access control alone was allowed). Certificates for
`api.theswippe.com` and `cdn.theswippe.com` are already issued in ACM (`us-east-1`).

## Uploaded files
The API writes uploads to the private S3 bucket. Stored image URLs stay `/uploads/<key>`; the API
checks the file exists and answers with a 302 to a signed S3 URL (valid 1 hour; the redirect itself
may be cached 5 minutes). The signed URL forces the content type from the allowlist, so S3 never
serves active content, and the bucket's CORS rule (`GET`/`HEAD`, any origin) lets the admin draw flyer
images on a canvas. An unsigned S3 URL is refused.

### Enabling CloudFront later
Blocked until AWS Support verifies the account (`Your account must be verified before you can add
new CloudFront resources`). The certificate for `cdn.theswippe.com` is already issued in ACM
(`us-east-1`) and its validation CNAME is in GoDaddy. Then:
1. Uncomment the CloudFront blocks in `template.yaml` (marked "CloudFront for uploads") and in
   `src/routes/files.ts`, and deploy the stack with `FilesDomain=cdn.theswippe.com` and
   `FilesCertificateArn=<certificate ARN>`.
2. Add `CNAME cdn` → the stack's `FilesDomainTarget` output.
3. Add `FILES_BASE_URL=https://cdn.theswippe.com` to `/etc/flip/override.env`, deploy the API and
   `sudo systemctl restart flip-api`.

Uploaded keys are unique (time and random suffix), so caching is safe. If a file is ever replaced in
place under CloudFront, invalidate it: `aws cloudfront create-invalidation --distribution-id <id> --paths '/uploads/<key>'`.

## Before switching the apps over
- Set `CORS_ALLOWLIST` in `/etc/flip/override.env` to the admin and web app origins, then
  `sudo systemctl restart flip-api`.
- Copy Neon into RDS again just before switching (the RDS copy is from 2026-11-29).

## Known limits
- A replaced instance gets a new `JWT_SECRET` (users sign in again), needs a redeploy, a new A
  record if its address changes, and `setup-https.sh`.
- The API connects as the RDS master user.
- The data was copied once from Neon; the two databases are not kept in sync.
