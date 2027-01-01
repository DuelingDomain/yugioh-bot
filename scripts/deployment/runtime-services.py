"""Compare the private, resolved Compose model with live Docker containers."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

LABEL = "dev.duelingdomain.runtime"
REQUIRED = ("duel", "web", "worker", "ws")
REGISTRY = "ghcr.io/duelingdomain/yugioh-bot-"


def stamp(model):
    # Seal the complete resolved service config, including non-env options
    # like memory limits. No environment values in logs or release records.
    for name, service in model["services"].items():
        digest = hashlib.sha256(json.dumps(service, sort_keys=True).encode())
        if name == "caddy":
            digest.update(Path("Caddyfile").read_bytes())
        service.setdefault("labels", {})[LABEL] = digest.hexdigest()
    return model


def matches(service, desired, image_id, container):
    if not container or not image_id or container["Image"] != image_id:
        return False
    state = container["State"]
    if state["Status"] != "running" or container["RestartCount"] != 0:
        return False
    if service not in ("web", "caddy") and state.get("Health", {}).get("Status") != "healthy":
        return False
    actual = container["Config"]
    if actual["Labels"].get(LABEL) != desired["labels"][LABEL]:
        return False
    env = dict(item.split("=", 1) for item in actual["Env"] or [])
    return all(env.get(key) == value for key, value in desired.get("environment", {}).items())


def docker(*args):
    return subprocess.check_output(["docker", *args], stdin=subprocess.DEVNULL, text=True)


def snapshot(model, refs):
    # Resolve each immutable release reference, never :latest or a self-reported
    # container label. Caddy is the only service outside the release registry.
    expected = {}
    for name, digest in refs.items():
        info, = json.loads(docker("image", "inspect", REGISTRY + name + "@" + digest))
        expected[name] = info["Id"]
    caddy = model["services"]["caddy"]["image"]
    try:
        edge, = json.loads(docker("image", "inspect", caddy))
        expected["caddy"] = edge["Id"]
    except subprocess.CalledProcessError:
        expected["caddy"] = None  # Compose can pull it on first start.
    ids = docker("ps", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project=" + model["name"]).split()
    containers = {}
    for container in json.loads(docker("inspect", *ids)) if ids else []:
        labels = container["Config"]["Labels"]
        name = labels.get("com.docker.compose.service")
        if name in expected and labels.get("com.docker.compose.oneoff", "").lower() != "true":
            if name in containers:
                sys.exit("Multiple running containers for " + name)
            containers[name] = container
    return expected, containers


def records(path):
    pairs = [line.split() for line in path.read_text().splitlines()]
    values = dict(pairs)
    if len(values) != len(pairs):
        sys.exit("Duplicate release record")
    return values


def history():
    path = Path(os.environ["DEPLOY_RECEIPT"])
    if not path.exists():
        return []
    releases = json.loads(path.read_text())
    if not isinstance(releases, list) or not 1 <= len(releases) <= 10:
        sys.exit("Invalid release history")
    for release in releases:
        for key in ("commit", "sentry"):
            if not re.fullmatch("[a-f0-9]{40}", release[key]):
                sys.exit("Invalid confirmed revision")
        validate(release["digests"])
        if release["ids"].keys() != release["digests"].keys():
            sys.exit("Incomplete confirmed IDs")
    return releases


def validate(refs):
    if (set(refs) not in (set(REQUIRED), set(REQUIRED) | {"bot"}) or
            not all(re.fullmatch(r"sha256:[a-f0-9]{64}", d) for d in refs.values())):
        sys.exit("Invalid release digests")


def prepare():
    # Only the VM chooses rollback digests. Materialize the current IDs for
    # preservation, and the requested release for both pull and promotion.
    releases = history()
    directory = Path(os.environ["DEPLOY_IMAGE_REFS"]).parent
    ids = releases[0]["ids"] if releases else {}
    (directory / "previous-ids").write_text("".join(f"{s} {v}\n" for s, v in ids.items()))
    if os.environ["DEPLOY_ROLLBACK"] == "true":
        for release in releases:
            if release["commit"] == os.environ["DEPLOY_COMMIT"]:
                refs = release["digests"]
                (directory / "rollback-digests").write_text("".join(f"{s} {d}\n" for s, d in refs.items()))
                print(release["sentry"])
                return
        sys.exit("Rollback refused: no confirmed receipt for this SHA")


def confirm(refs, ids):
    path = Path(os.environ["DEPLOY_RECEIPT"])
    commit = os.environ["DEPLOY_COMMIT"]
    release = dict(commit=commit, sentry=os.environ["SENTRY_RELEASE"], digests=refs,
                   ids=ids, attempt=os.environ["DEPLOY_ATTEMPT"])
    # A successful same-SHA rebuild replaces the whole set in one rename.
    previous = [r for r in history() if r["commit"] != commit]
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w")
    try:
        with temp:
            json.dump([release, *previous[:9]], temp)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
    except OSError:
        Path(temp.name).unlink(missing_ok=True)
        raise


def check(mode, model, refs):
    validate(refs)
    services = [*REQUIRED]
    if "bot" in model["services"]:
        services.append("bot")
    if set(services) != set(refs):
        sys.exit("Release digests do not match Compose services")
    expected, containers = snapshot(model, refs)
    changed = [s for s in [*services, "caddy"]
               if not matches(s, model["services"][s], expected[s], containers.get(s))]
    if mode == "plan":
        releases = history()
        confirmed = releases[0]["ids"] if releases else {}
        for name in services:
            if confirmed.get(name) != expected[name] and name not in changed:
                changed.append(name)
        print(" ".join(changed))
        return

    if changed:
        sys.exit("Final health, configuration or image mismatch: " + ", ".join(changed))
    # Exercise the local TLS listener with production SNI and certificate checks.
    host = model["services"]["caddy"]["environment"]["SITE_DOMAIN"]
    for route, body in [("/healthz", "ok"), ("/api/auth/session", "null")]:
        response = subprocess.check_output([
            "curl", "--silent", "--show-error", "--max-time", "10", "--noproxy", "*",
            "--resolve", f"{host}:443:127.0.0.1", "--write-out", "\n%{http_code}",
            f"https://{host}{route}"], stdin=subprocess.DEVNULL, text=True)
        content, _, status = response.rpartition("\n")
        if status != "200" or content.strip() != body:
            sys.exit("Final Caddy/web check failed for " + route)
    confirm(refs, {s: expected[s] for s in services})


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "stamp":
        json.dump(stamp(json.load(sys.stdin)), sys.stdout)
    elif mode == "prepare":
        prepare()
    elif mode in ("plan", "confirm"):
        check(mode, json.loads(Path(sys.argv[2]).read_text()), records(Path(os.environ["DEPLOY_IMAGE_REFS"])))
    else:
        sys.exit("Invalid runtime check")
