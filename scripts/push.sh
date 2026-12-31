#!/usr/bin/env bash
# Isomux Main's push of one signed-off push point (isomux-main skill, Push
# step 2). Run it as a detached unit:
#
#   scripts/push.sh <push.sha> [<commit> [<task>...]]
#
# <commit>: what goes to origin/main when it is not push.sha itself (a merge
# of origin/main into push.sha after a site-only push, Push step 5, or a
# release candidate: push.sha plus late fixes).
# <task>...: the tasks whose late fixes or reverts the commit carries on top of
# push.sha (board task fd2760c8). The loop app checks them before the CI too, so
# a wrong name costs no CI run.
#
# 1. CI on the commit (scripts/ci-remote.sh, the gate the pre-push hook runs).
# 2. POST /api/signoff/push-start: the loop app checks that the sha is still
#    signed off, since Nil may have undone an approval during the CI (board
#    task 284b8482), and holds undo of what it takes until step 4.
# 3. git push --no-verify origin <commit>:main: step 1 ran the hook's gate on
#    it already.
# 4. git fetch and POST /api/signoff/pushed; on a failed push, push-end.
#
# The last line of the log is exit=<n>: 0 pushed, 1 red CI, 2 bad input,
# 3 the loop app refused the push (its reason is in the log), 4 git push
# failed, 5 pushed but the report failed (report it by hand).
set -uo pipefail
sha=${1:-}
commit=${2:-$sha}
tasks=("${@:3}")
# Overrides for a test only.
repo=${PUSH_REPO:-/home/nil/nil/isomux}
app=${PUSH_APP:-http://127.0.0.1:21025}
log=${PUSH_LOG:-/tmp/isomux-main-push.log}
exec >"$log" 2>&1
finish() { echo "exit=$1"; exit "$1"; }
[[ $sha =~ ^[0-9a-f]{40}$ && $commit =~ ^[0-9a-f]{40}$ ]] || { echo "usage: push.sh <full push.sha> [<full commit sha> [<task>...]]"; finish 2; }
for t in "${tasks[@]}"; do [[ $t =~ ^[A-Za-z0-9_-]+$ ]] || { echo "not a task id: $t"; finish 2; }; done
carries=
((${#tasks[@]})) && carries=$(printf ',"%s"' "${tasks[@]}") && carries=",\"as\":\"$commit\",\"carries\":[${carries:1}]"
cd "$repo" || finish 2
git cat-file -e "$commit^{commit}" || { echo "$commit is not a commit in $repo"; finish 2; }
git merge-base --is-ancestor "$sha" "$commit" || { echo "$commit does not contain $sha"; finish 2; }
echo "push $commit (push point $sha), $(date -Is)"

post() { # post <route> [<more JSON fields>]: prints the body, returns 0 on HTTP 200
  local out code
  out=$(curl -sS -m 30 -w '\n%{http_code}' -X POST "$app/api/signoff/$1" -H 'Content-Type: application/json' -d "{\"commit\":\"$sha\"${2:-}}") || return 1
  code=${out##*$'\n'}
  echo "${out%$'\n'*}"
  [[ $code == 200 ]]
}

if [[ $carries ]]; then
  echo "== check of ${tasks[*]}"
  post push-start "$carries,\"check\":true" || { echo "the loop app refused the push: no CI, no push"; finish 3; }
  echo
fi
echo "== CI"
bash scripts/ci-remote.sh "$commit" || { echo "CI is red: no push"; finish 1; }
echo "== push-start"
post push-start "$carries" || { echo "the loop app refused the push: no push"; finish 3; }
echo
echo "== git push"
if ! timeout 300 git push --no-verify origin "$commit:main"; then
  post push-end
  echo
  echo "git push failed"
  finish 4
fi
git fetch -q origin
git merge-base --is-ancestor "$commit" refs/remotes/origin/main || { echo "origin/main does not have $commit after the push"; finish 5; }
echo "== pushed"
post pushed || { echo "the push report failed: POST $app/api/signoff/pushed {\"commit\":\"$sha\"}"; finish 5; }
echo
finish 0
