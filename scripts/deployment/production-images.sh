#!/bin/sh
# The workflow revision supplies this script, including when deploying older code.
# Pull every image before changing local tags. Keep container image IDs as :prev
# in the release backup step; promotion must not overwrite those rollback tags.
set -eu

operation=${1:-}
commit=${2:-}
registry=ghcr.io/duelingdomain/yugioh-bot
services='duel web worker ws bot'

case "$operation" in
  pull|warm|promote|preserve)
    printf '%s' "$commit" | grep -Eq '^[0-9a-f]{40}$' || {
      echo 'A full lowercase commit SHA is required.' >&2
      exit 1
    }
    ;;
  prune|drop-prev) ;;
  *) echo 'Usage: production-images.sh pull|warm|promote <sha> <digest-file> | preserve <sha> <image> <prev-tag> | prune | drop-prev' >&2; exit 1 ;;
esac

image_reference() {
  digest=$(awk -v service="$1" '$1 == service { print $2 }' "$references")
  if [ "${#digest}" -ne 71 ] || ! printf '%s' "$digest" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
    echo "Missing or invalid release digest for $1." >&2
    exit 1
  fi
  printf '%s-%s@%s' "$registry" "$1" "$digest"
}

case "$operation" in
  pull|warm|promote)
    references=${3:?Release digest file is required}
    if [ "${DEPLOY_ROLLBACK:-}" = true ] && [ "$operation" != warm ]; then
      cmp -s "$references" "${DEPLOY_CONFIRMED_REFS:?Missing VM rollback receipt}" || {
        echo 'Rollback digests differ from confirmed release.' >&2
        exit 1
      }
    fi
    # Old releases have no bot image. The workflow requires its digest for releases with a bot service.
    if ! awk '$1 == "bot" { found=1 } END { exit !found }' "$references"; then
      services='duel web worker ws'
    fi
    # Validate every release image before any Docker operation, including disk inspection.
    # A partial deploy names the services it restarts. Unknown or undeclared services are refused.
    if [ -n "${DEPLOY_SERVICES:-}" ]; then
      for service in $DEPLOY_SERVICES; do
        case " $services " in *" $service "*) ;; *) echo "Unknown service in DEPLOY_SERVICES: $service" >&2; exit 1 ;; esac
      done
      services=$DEPLOY_SERVICES
    fi
    for service in $services; do image_reference "$service" >/dev/null; done
    ;;
esac

verify_image() {
  actual=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$1")
  # The immutable digest is bound to a specific build revision, even when
  # rebuilding the same SHA. Only legacy rollback has no per-service record.
  if [ -z "${DEPLOY_IMAGE_REVISIONS:-}" ]; then
    if [ "${DEPLOY_ROLLBACK:-}" = true ]; then
      printf '%s' "$actual" | grep -Eq '^linux/arm64 [0-9a-f]{40}$' || exit 1
      return
    fi
    revision=$commit
  else
    revision=$(printf '%s\n' $DEPLOY_IMAGE_REVISIONS | awk -F= -v name="$2" '$1 == name { print $2 }')
  fi
  if [ "$actual" != "linux/arm64 $revision" ] || ! printf '%s' "$revision" | grep -Eq '^[0-9a-f]{40}$'; then
    echo "Image platform or revision does not match the release: $1" >&2
    exit 1
  fi
  if [ -n "${DEPLOY_IMAGE_INPUTS:-}" ]; then
    expected=$(printf '%s\n' $DEPLOY_IMAGE_INPUTS | awk -F= -v name="$2" '$1 == name { print $2 }')
    printf '%s' "$expected" | grep -Eq '^[0-9a-f]{64}$' &&
      [ "$(docker image inspect --format '{{index .Config.Labels "dev.duelingdomain.inputs"}}' "$1")" = "$expected" ] || exit 1
  elif [ "$revision" != "$commit" ]; then
    echo "Missing build inputs for reused image: $1" >&2
    exit 1
  fi
  if [ "$2" = web ] && [ -n "${DEPLOY_IMAGE_REVISIONS:-}" ]; then
    [ "$(docker image inspect --format '{{index .Config.Labels "dev.duelingdomain.sentry-release"}}' "$1")" = "$revision" ] || exit 1
  fi
}

free_disk_enough() {
  # Pulls share the disk with SQLite. Returns 1 with a message when the disk is too full or unreadable.
  docker_root=$(docker info --format '{{.DockerRootDir}}') && [ -n "$docker_root" ] || { echo 'Cannot find the Docker disk.' >&2; return 1; }
  free_kib=$(df -Pk "$docker_root" | awk 'NR == 2 { print $4 }')
  case "$free_kib" in ''|*[!0-9]*) echo 'Cannot read free disk space.' >&2; return 1 ;; esac
  [ "$free_kib" -ge 6291456 ] || {
    echo 'Deploy stopped before pull: at least 6 GiB of free Docker disk space is required.' >&2
    return 1
  }
}

check_free_disk() {
  # Refuse before downloading any layers.
  free_disk_enough || exit 1
}

warm_lock=${DEPLOY_WARM_LOCK:-/tmp/yugidraft-warm-$(id -u).lock}

case "$operation" in
  warm)
    # Best effort, started early while the deploy transfer and the safety checks still run.
    # It only downloads layers: no tag changes, no verification, no effect on the running release.
    # It warms only the services that surely change (a new build-input hash), one at a time, and stops
    # when the free disk is low. The later pull stays the verified step and waits for this lock.
    [ "${DEPLOY_ROLLBACK:-}" != true ] || exit 0
    if [ -z "${DEPLOY_SERVICES:-}" ]; then
      inputs_file=${DEPLOY_INPUTS_FILE:-/opt/yugioh-bot/data/production-image-inputs}
      [ -n "${DEPLOY_IMAGE_INPUTS:-}" ] && [ -f "$inputs_file" ] || exit 0
      services=
      for service in duel web worker ws bot; do
        awk -v service="$service" '$1 == service { found=1 } END { exit !found }' "$references" || continue
        new_hash=$(printf '%s\n' $DEPLOY_IMAGE_INPUTS | awk -F= -v service="$service" '$1 == service { print $2 }')
        old_hash=$(awk -v service="$service" '$1 == service { print $2 }' "$inputs_file")
        [ -n "$new_hash" ] && [ "$new_hash" != "$old_hash" ] && services="$services $service"
      done
    fi
    # A failed redirection on exec ends a POSIX shell, so test it in a subshell first.
    if command -v flock >/dev/null 2>&1 && (exec 9>>"$warm_lock") 2>/dev/null; then
      exec 9>>"$warm_lock"
      flock -n 9 || exit 0
    fi
    for service in $services; do
      image=$(image_reference "$service")
      # An image that is already here (an unchanged service) needs no download.
      docker image inspect "$image" >/dev/null 2>&1 && continue
      free_disk_enough >/dev/null 2>&1 || break
      docker pull --platform=linux/arm64 "$image" </dev/null >/dev/null 2>&1 9>&- || true
    done
    ;;
  pull)
    # Wait (bounded) for a running warm-up, so the layers are not downloaded twice.
    if command -v flock >/dev/null 2>&1; then flock -w 300 "$warm_lock" true 2>/dev/null || true; fi
    # The disk check only matters when this pull has to download something.
    need_download=0
    for service in $services; do
      docker image inspect "$(image_reference "$service")" >/dev/null 2>&1 || need_download=1
    done
    [ "$need_download" = 0 ] || check_free_disk
    pull_pids=
    for service in $services; do
      image=$(image_reference "$service")
      if docker image inspect "$image" >/dev/null 2>&1; then
        echo "Using local digest for $service"
      else
        docker pull --platform=linux/arm64 "$image" &
        pull_pids="$pull_pids $!"
      fi
    done
    pull_failed=0
    for pid in $pull_pids; do
      wait "$pid" || pull_failed=1
    done
    [ "$pull_failed" -eq 0 ] || exit 1
    for service in $services; do
      verify_image "$(image_reference "$service")" "$service"
    done
    # Keep a SHA bookkeeping tag until this image leaves :latest and :prev.
    # Digest-only pulls have no tag, so scoped tag pruning could not find them later.
    for service in $services; do
      docker tag "$(image_reference "$service")" "$registry-$service:$commit"
    done
    ;;
  preserve)
    image=${3:?Image ID or local latest tag is required}
    previous=${4:?Previous image tag is required}
    revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
    image_id=$(docker image inspect --format '{{.Id}}' "$image")
    # A confirmed image can have the target SHA on a manual rebuild.
    # Keep the known good :prev across failed retries, regardless of revision.
    if printf '%s' "$revision" | grep -Eq '^[0-9a-f]{40}$' &&
      [ "$image_id" != "${DEPLOY_CONFIRMED_IMAGE:-}" ]; then
      # An empty successful listing means absent. A Docker error must abort preservation.
      previous_id=$(docker image ls --quiet "$previous")
      if [ -n "$previous_id" ]; then
        echo "Keeping $previous: the running GHCR release has not passed health checks."
        exit 0
      fi
    fi
    docker tag "$image" "$previous"
    ;;
  promote)
    # A missing image must fail before any :latest tag changes.
    for service in $services; do verify_image "$(image_reference "$service")" "$service"; done
    for service in $services; do
      docker tag "$(image_reference "$service")" "yugioh-bot-$service:latest"
    done
    ;;
  prune|drop-prev)
    # The confirmed deploy supplies exact recovery tag suffixes and full image IDs.
    protected() {
      case " ${DEPLOY_KEEP:-} " in *" $1 "*) return 0 ;; *) return 1 ;; esac
    }
    if [ "$operation" = drop-prev ]; then
      for service in $services; do
        local_tags=$(docker image ls --format '{{.Repository}}:{{.Tag}}' "yugioh-bot-$service")
        for tag in $local_tags; do
          if printf '%s\n' "$tag" | grep -Eq "^yugioh-bot-$service:(prev|recovery-[1-9][0-9]*[.][1-9][0-9]*)$"; then
            protected "${tag##*:}" && continue
            docker image rm "$tag" || echo "Warning: could not remove $tag" >&2
          fi
        done
      done
    fi
    for service in $services; do
      latest_id=$(docker image inspect --format '{{.Id}}' "yugioh-bot-$service:latest" 2>/dev/null || true)
      previous_id=$(docker image inspect --format '{{.Id}}' "yugioh-bot-$service:prev" 2>/dev/null || true)
      repository="$registry-$service"
      for reference in $(docker image ls --format '{{.Repository}}:{{.Tag}}' "$repository"); do
        case "$reference" in
          "$repository":*)
            tag=${reference##*:}
            if printf '%s' "$tag" | grep -Eq '^[0-9a-f]{40}$'; then
              image_id=$(docker image inspect --format '{{.Id}}' "$reference")
              if [ "$image_id" = "$latest_id" ] || [ "$image_id" = "$previous_id" ] || protected "$image_id"; then continue; fi
              # No force. Local safety tags remain intact.
              docker image rm "$reference" || echo "Warning: could not remove $reference" >&2
            fi
            ;;
        esac
      done
      # Digest-only images can remain non-dangling after their SHA tag is removed.
      # Use full IDs to compare with the protected local :latest and :prev images.
      digest_references=$(docker image ls --digests --no-trunc --format '{{.Repository}}@{{.Digest}} {{.ID}}' "$repository")
      printf '%s\n' "$digest_references" | while read -r reference image_id; do
        case "$reference" in
          "$repository"@sha256:*)
            if [ "$image_id" = "$latest_id" ] || [ "$image_id" = "$previous_id" ] || protected "$image_id"; then continue; fi
            # Remove only this repository's digest reference, without force.
            docker image rm "$reference" || echo "Warning: could not remove $reference" >&2
            ;;
        esac
      done
    done
    # Only dangling images from this project. Every tagged image stays protected.
    docker image prune -f --filter 'label=org.opencontainers.image.source=https://github.com/DuelingDomain/yugioh-bot'
    ;;
esac
