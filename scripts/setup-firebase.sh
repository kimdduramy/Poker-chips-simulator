#!/usr/bin/env bash
# Firebase 자동 배포를 위한 최초 1회 설정. Google Cloud Shell(https://shell.cloud.google.com)에서 실행해요.
#   bash scripts/setup-firebase.sh <Firebase 프로젝트 ID>
# 여러 번 실행해도 괜찮아요. 비밀 키를 만들지 않아요 (GitHub Actions가 main 브랜치에서만 임시 권한을 받아요).
set -euo pipefail

PROJECT="${1:?사용법: bash scripts/setup-firebase.sh <Firebase 프로젝트 ID>}"
REPO="kimdduramy/Poker-chips-simulator"
REPO_ID="1457904634" # 저장소 이름이 바뀌거나 남이 같은 이름을 써도 안전하게 번호로 확인해요
REGION="asia-northeast1" # firebase.json, .github/workflows/ci.yml과 같아야 해요

g() { gcloud --project "$PROJECT" --quiet "$@"; }
step() { printf '\n== %s\n' "$*"; }

step "프로젝트 확인"
NUMBER=$(g projects describe "$PROJECT" --format='value(projectNumber)')
if [[ "$(g billing projects describe "$PROJECT" --format='value(billingEnabled)')" != "True" ]]; then
  echo "이 프로젝트는 아직 Blaze 요금제가 아니에요. Firebase 콘솔에서 Blaze로 바꾼 뒤 다시 실행해 주세요."
  exit 1
fi

step "API 켜기 (1~2분 걸려요)"
g services enable run.googleapis.com firestore.googleapis.com artifactregistry.googleapis.com \
  firebasehosting.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  cloudresourcemanager.googleapis.com

step "Firestore"
if g firestore databases describe --database='(default)' >/dev/null 2>&1; then
  echo "이미 있는 데이터베이스를 써요. Firebase 콘솔 → Firestore → 규칙이 'allow read, write: if false'인지 확인해 주세요."
else
  g firestore databases create --location="$REGION"
fi
# 12시간 동안 아무도 안 쓴 방은 자동으로 지워요
g firestore fields ttls update expiresAt --collection-group=rooms --enable-ttl --async
# 검색하지 않는 큰 글자라 색인을 만들지 않아요
g firestore indexes fields update json --collection-group=rooms --disable-indexes --async

step "Docker 이미지 보관함 (최근 3개만 남겨요)"
g artifacts repositories describe chip-poker --location="$REGION" >/dev/null 2>&1 ||
  g artifacts repositories create chip-poker --location="$REGION" --repository-format=docker
POLICY=$(mktemp)
cat >"$POLICY" <<'JSON'
[
  { "name": "delete-old", "action": { "type": "Delete" }, "condition": { "olderThan": "1d" } },
  { "name": "keep-recent", "action": { "type": "Keep" }, "mostRecentVersions": { "keepCount": 3 } }
]
JSON
g artifacts repositories set-cleanup-policies chip-poker --location="$REGION" --policy="$POLICY" --no-dry-run
rm -f "$POLICY"

step "서비스 계정"
SERVER="chip-poker-api@$PROJECT.iam.gserviceaccount.com"
DEPLOY="github-deploy@$PROJECT.iam.gserviceaccount.com"
for sa in chip-poker-api github-deploy; do
  g iam service-accounts describe "$sa@$PROJECT.iam.gserviceaccount.com" >/dev/null 2>&1 ||
    g iam service-accounts create "$sa"
done
# 막 만든 계정은 몇 초 뒤에야 권한을 줄 수 있어요
retry() { for i in 1 2 3 4 5 6; do "$@" >/dev/null && return; sleep 5; done; return 1; }
grant() { retry g projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$1" --role="$2" --condition=None; }
grant "$SERVER" roles/datastore.user
for role in roles/run.admin roles/artifactregistry.writer roles/firebasehosting.admin roles/serviceusage.serviceUsageConsumer; do
  grant "$DEPLOY" "$role"
done
retry g iam service-accounts add-iam-policy-binding "$SERVER" \
  --member="serviceAccount:$DEPLOY" --role=roles/iam.serviceAccountUser

step "GitHub 연결 (이 저장소의 main 브랜치만)"
g iam workload-identity-pools describe github --location=global >/dev/null 2>&1 ||
  g iam workload-identity-pools create github --location=global
g iam workload-identity-pools providers describe github --location=global --workload-identity-pool=github >/dev/null 2>&1 ||
  g iam workload-identity-pools providers create-oidc github --location=global --workload-identity-pool=github \
    --issuer-uri=https://token.actions.githubusercontent.com \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository_id=assertion.repository_id" \
    --attribute-condition="assertion.repository_id == '$REPO_ID' && assertion.ref == 'refs/heads/main'"
POOL="projects/$NUMBER/locations/global/workloadIdentityPools/github"
retry g iam service-accounts add-iam-policy-binding "$DEPLOY" \
  --member="principalSet://iam.googleapis.com/$POOL/attribute.repository_id/$REPO_ID" \
  --role=roles/iam.workloadIdentityUser

cat <<DONE

끝났어요! 아래 두 값을 GitHub에 Variables로 넣어 주세요 (Secrets 아님).
https://github.com/$REPO/settings/variables/actions

  FIREBASE_PROJECT_ID             $PROJECT
  GCP_WORKLOAD_IDENTITY_PROVIDER  $POOL/providers/github
DONE
