# Flip API on AWS (starter)

Stack `flip-starter`, region `us-east-1`, CLI profile `snatupp`. Render + Neon keep running separately.

| Piece | What |
| --- | --- |
| API | EC2 `t4g.micro`, Node 22, systemd unit `flip-api`, port 80, no SSH (use SSM) |
| Database | RDS Postgres 18.7 `db.t4g.micro`, private, 1-day backups, deletion protection |
| Files | Private S3 bucket, `uploads/` prefix, served by the API at `/uploads/*` |
| Secrets | DB password in Secrets Manager; `JWT_SECRET` generated on the instance (`/etc/flip/jwt`) |

## Deploy code
```bash
AWS_PROFILE=snatupp ./infra/aws/deploy.sh
```

## Deploy from GitHub Actions (off by default)
`.github/workflows/ci.yml` runs `deploy.sh` after tests pass on `main`, once enabled. It uses
short-lived OIDC credentials, so no AWS keys are stored in GitHub.

1. Create the role. Pass `OidcProviderArn=<arn>` if the account already has the GitHub provider.
   ```bash
   aws cloudformation deploy --profile snatupp --region us-east-1 --stack-name flip-github-deploy \
     --template-file infra/aws/github-deploy-role.yaml --capabilities CAPABILITY_IAM \
     --parameter-overrides BucketName=<BucketName> InstanceId=<InstanceId>
   ```
2. In GitHub, create the environment `aws-production` and limit its deployment branches to `main`.
3. Add the environment secret `AWS_DEPLOY_ROLE_ARN` (the stack's `RoleArn` output).
4. Add the repository variable `AWS_DEPLOY_ENABLED` = `true`.

The role can run shell commands as root on the API instance, so whoever can merge to `main`
controls that server. Protect `main` before enabling this.

## Logs and shell
```bash
aws ssm start-session --profile snatupp --region us-east-1 --target <InstanceId>
sudo journalctl -u flip-api -f
```
(`start-session` needs the Session Manager plugin installed locally.)

## Change who can reach the API
Port 80 is limited to one CIDR. If your IP changes:
```bash
aws cloudformation deploy --profile snatupp --region us-east-1 --stack-name flip-starter \
  --template-file infra/aws/template.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides HttpCidr=<your-ip>/32
```
Review the change set before updating: a newer Amazon Linux AMI in the parameter would replace the instance.

## Before opening to the public
- Add HTTPS (CloudFront or a domain with a certificate); the admin on Vercel cannot call plain HTTP.
- Set `CORS_ALLOWLIST` (add it to `write-env.sh`) to the admin and app origins.

## Known limits
- A replaced instance gets a new `JWT_SECRET` (users sign in again) and needs a redeploy.
- The API connects as the RDS master user.
- The data was copied once from Neon; the two databases are not kept in sync.
