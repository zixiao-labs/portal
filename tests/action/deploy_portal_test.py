import base64
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SENDER = Path(__file__).resolve().parents[2] / "scripts/send-portal-deployment.sh"
REVISION = "a" * 40
DIGEST = "sha256:" + "a" * 64
IMAGE = f"ghcr.io/zixiao-labs/portal@{DIGEST}"
OLD_IMAGE = "ghcr.io/zixiao-labs/portal@sha256:" + "b" * 64

SSH = """#!/usr/bin/env python3
import base64, io, json, os, subprocess, sys, tarfile

payload = sys.stdin.buffer.read()
with tarfile.open(fileobj=io.BytesIO(payload)) as bundle:
    assert set(bundle.getnames()) == {"deploy.sh", "portal.env", "registry/config.json"}, bundle.getnames()
    assert all(member.mode & 0o077 == 0 for member in bundle.getmembers())
    env_file = bundle.extractfile("portal.env").read()
    assert b"PORTAL_SECRET=fixture-portal-secret" in env_file
    assert b"GHCR_" not in env_file
    cfg = json.load(bundle.extractfile("registry/config.json"))
    assert base64.b64decode(cfg["auths"]["ghcr.io"]["auth"]) == b"deploy-bot:fixture-read-token"
assert "fixture-" not in sys.argv[-1]
assert "GHCR_PULL_TOKEN" not in os.environ
sys.exit(subprocess.run(["sh", "-c", sys.argv[-1]], input=payload).returncode)
"""

DOCKER = """#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$HOME/docker.log"
case "$*" in
  "--config "*" image pull $IMAGE")
    [[ -f $2/config.json && ${PULL_FAIL:-0} == 0 ]] ;;
  "image inspect --format {{.Os}}/{{.Architecture}} $IMAGE")
    # Credentials must already be gone after the pull.
    for config in "$HOME"/zixiao-portal-deploy.*/registry/config.json; do
      [[ ! -e $config ]] || exit 2
    done
    echo "${IMAGE_PLATFORM:-linux/amd64}" ;;
  'version --format '*)
    echo linux/amd64 ;;
  'image inspect --format '*org.opencontainers.image.revision*)
    echo "${IMAGE_REVISION:-$REVISION}" ;;
  'container inspect zixiao-portal-previous'|'volume inspect zixiao-portal-data')
    exit 1 ;;
  'container inspect --format {{.Config.Image}} zixiao-portal')
    echo "$OLD_IMAGE" ;;
  'container inspect --format {{.State.Running}} zixiao-portal')
    echo false ;;
  'container inspect '*|'container rename '*|'container stop '*|'container update '*|'container rm '*)
    ;;
  'run --rm '*"$IMAGE node scripts/db.mjs check")
    [[ ${PREFLIGHT_FAIL:-0} == 0 ]] ;;
  'run --detach '*" $IMAGE"|'image rm --no-prune '*)
    ;;
  'container start zixiao-portal')
    touch "$HOME/restored" ;;
  *)
    echo "Unexpected mock Docker invocation: $*" >&2
    exit 1 ;;
esac
"""

CURL = """#!/usr/bin/env bash
if [[ ${UNHEALTHY:-0} == 1 && $* == *sitemap.xml && ! -f $HOME/restored ]]; then
  printf 503
else
  printf 200
fi
"""


class DeployPortalTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        for name, text in (("ssh", SSH), ("docker", DOCKER), ("curl", CURL),
                           ("flock", "#!/bin/sh\nexit 0\n")):
            command = bin_dir / name
            command.write_text(text)
            command.chmod(0o755)
        self.env = {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(self.home),
            "TMPDIR": str(self.home),
            "IMAGE": IMAGE,
            "OLD_IMAGE": OLD_IMAGE,
            "REVISION": REVISION,
            "GHCR_USER": "deploy-bot",
            "GHCR_PULL_TOKEN": "fixture-read-token",
            "PORTAL_SECRET": "fixture-portal-secret",
        }
        for key in ("DEPLOY_SSH_KEY", "DEPLOY_SSH_KNOWN_HOSTS", "DATABASE_URL",
                    "REDIS_URL", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET",
                    "GITHUB_ORG_ID", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"):
            self.env[key] = "fixture-" + key.lower()

    def deploy(self, digest=DIGEST, **overrides):
        result = subprocess.run(
            ["bash", str(SENDER), REVISION, digest], env=self.env | overrides,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.assertNotIn("fixture-", result.stdout)
        self.assertNotIn(base64.b64encode(b"deploy-bot:fixture-read-token").decode(), result.stdout)
        self.assertEqual(list(self.home.glob("zixiao-portal-deploy.*")), [])
        return result

    def docker_calls(self):
        return (self.home / "docker.log").read_text()

    def test_pulls_exact_digest_and_only_cleans_up_after_readiness(self):
        result = self.deploy()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn(f"image pull {IMAGE}", self.docker_calls())
        self.assertIn("Readiness 1/20: /login=200; /sitemap.xml=200", result.stdout)
        self.assertIn(f"Deployed portal commit {REVISION} ({DIGEST})", result.stdout)
        calls = self.docker_calls()
        updated = calls.index("container update --restart unless-stopped zixiao-portal")
        removed = calls.index("container rm zixiao-portal-previous")
        pruned = calls.index(f"image rm --no-prune {OLD_IMAGE}")
        self.assertLess(updated, removed)
        self.assertLess(removed, pruned)

    def test_invalid_digest_is_rejected_before_ssh(self):
        result = self.deploy("sha256:not-a-digest")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Invalid GHCR image digest", result.stdout)
        self.assertFalse((self.home / "docker.log").exists())

    def test_redeploying_same_digest_keeps_its_local_reference(self):
        result = self.deploy(OLD_IMAGE=IMAGE)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("container rm zixiao-portal-previous", self.docker_calls())
        self.assertNotIn("image rm", self.docker_calls())

    def test_pull_failure_leaves_current_container_alone(self):
        result = self.deploy(PULL_FAIL="1")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(f"Pulling {IMAGE}", result.stdout)
        self.assertIn("GHCR pull failed; existing containers were not changed.", result.stdout)
        self.assertNotIn("container rename", self.docker_calls())

    def test_wrong_platform_leaves_current_container_alone(self):
        result = self.deploy(IMAGE_PLATFORM="linux/arm64")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("does not match Docker host linux/amd64", result.stdout)
        self.assertNotIn("container rename", self.docker_calls())

    def test_wrong_commit_leaves_current_container_alone(self):
        result = self.deploy(IMAGE_REVISION="b" * 40)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("Image revision does not match requested commit", result.stdout)
        self.assertNotIn("container rename", self.docker_calls())

    def test_preflight_failure_leaves_current_container_alone(self):
        result = self.deploy(PREFLIGHT_FAIL="1")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("Running database preflight (check)", result.stdout)
        self.assertNotIn("container rename", self.docker_calls())

    def test_failed_readiness_restores_previous_container_without_image_cleanup(self):
        result = self.deploy(UNHEALTHY="1")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("/sitemap.xml=503", result.stdout)
        self.assertIn("Restored the previous portal container", result.stdout)
        self.assertIn("container start zixiao-portal", self.docker_calls())
        self.assertNotIn("image rm", self.docker_calls())
