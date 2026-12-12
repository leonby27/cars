#!/bin/bash
# Keep the latest successful dump from each of the two most recent backup days.
set -euo pipefail
source /srv/abcars/.env.local
umask 077
export LC_ALL=C
dir=/srv/backups
mkdir -p "$dir"
exec 9>"$dir/.abcars-backup.lock"
flock -n 9 || exit 1

stamp=$(date +%F-%H%M)
target="$dir/abcars-$stamp.dump"
tmp=$(mktemp "$dir/.abcars-$stamp.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
pg_dump "$DATABASE_URL" -Fc --no-owner --no-privileges -f "$tmp"
# Read every archive entry without connecting to a restore database.
pg_restore --exit-on-error --file=/dev/null "$tmp"
mv -T -- "$tmp" "$target"
trap - EXIT

# ISO timestamps sort chronologically. Never prune unrelated or partial files.
dumps=("$dir"/abcars-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]-[0-9][0-9][0-9][0-9].dump)
previous=''
for ((i=${#dumps[@]}-1; i>=0; i--)); do
  file=${dumps[i]}
  [[ -f $file && ! -L $file && $file < $target ]] || continue
  if [[ ${file%-*} != "${target%-*}" && -z $previous ]]; then
    previous=$file
    continue
  fi
  rm -- "$file"
done
echo "$(date -Is) backup ready: $target ($(du -h "$target" | cut -f1))"
