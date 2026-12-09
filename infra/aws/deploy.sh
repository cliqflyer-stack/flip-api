#!/bin/bash
# Ships the current working tree of api/ to the EC2 instance (S3 + SSM, no SSH).
# Usage: AWS_PROFILE=thesnatchupp ./infra/aws/deploy.sh
set -euo pipefail
export AWS_PAGER= AWS_REGION="${AWS_REGION:-us-east-2}"
STACK="${STACK:-flip-starter}"
cd "$(dirname "$0")/../.."

npm run build
npm test

output() {
  aws cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
bucket=$(output BucketName)
instance=$(output InstanceId)

archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
# Only source files: never .env, node_modules, dist or local uploads.
git ls-files -co --exclude-standard -- package.json package-lock.json tsconfig.json src scripts drizzle |
  COPYFILE_DISABLE=1 tar -czf "$archive" -T -
aws s3 cp --only-show-errors "$archive" "s3://$bucket/deploy/api.tgz"

# Runs on the instance, before the new code starts: apply pending SQL migrations from the archive
# just uploaded (scripts/migrate.sh, psql only). The running release keeps serving meanwhile, so
# migrations must be additive. If one fails, `set -e` stops here and nothing is deployed.
migrate="rm -rf /tmp/migrate /tmp/migrate.tgz && mkdir -p /tmp/migrate && aws s3 cp --only-show-errors s3://$bucket/deploy/api.tgz /tmp/migrate.tgz && tar -xzf /tmp/migrate.tgz -C /tmp/migrate drizzle scripts/migrate.sh && MIGRATE_ENV_FILE=/etc/flip/api.env bash /tmp/migrate/scripts/migrate.sh && rm -rf /tmp/migrate /tmp/migrate.tgz"
health="curl --fail --silent --show-error --retry 20 --retry-connrefused --retry-delay 3 http://localhost/health"

command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "commands=[\"set -e\",\"$migrate\",\"/opt/flip/deploy.sh\",\"$health\"],executionTimeout=[\"900\"]" \
  --query Command.CommandId --output text)
status=Pending
while [[ $status == Pending || $status == InProgress || $status == Delayed ]]; do
  sleep 5
  status=$(aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
    --query Status --output text 2>/dev/null || echo Pending)
done
if [[ $status != Success ]]; then
  aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
    --query StandardErrorContent --output text >&2
  echo "Deploy failed: $status" >&2
  exit 1
fi

# The health check above runs on the instance: port 80 is not open to CI runners.
echo "Deployed and healthy"
