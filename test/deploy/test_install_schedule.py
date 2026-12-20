"""Run with: python3 -m unittest discover -s test/deploy -v."""

import ast
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


INSTALLER = Path(__file__).resolve().parents[2] / "deploy" / "install.sh"
# Load definitions without running the installer's command dispatch.
DEFINITIONS, DISPATCH, TAIL = INSTALLER.read_text(encoding="utf-8").partition('\nCOMMAND="install"\n')
if not DISPATCH:
    raise RuntimeError("Installer command dispatch marker not found")


def run_installer(command, response=None, extra_env=None, mock=None):
    env = os.environ.copy()
    env["MOCK_RESPONSE"] = json.dumps(response)
    env.update(extra_env or {})
    script = DEFINITIONS + '\ncurl() { printf "%s" "$MOCK_RESPONSE"; }\n'
    if mock:
        script += mock + "\n"
    return subprocess.run(
        ["bash"], input=script + command + "\n",
        env=env, capture_output=True, text=True, encoding="utf-8", timeout=10,
    )


class ScheduleTests(unittest.TestCase):
    def test_install_and_upgrade_run_shared_fleet_once_and_honor_skip_options(self):
        mock = r'''
need_root() { :; }
require_cmds() { :; }
resolve_host_arch() { HOST_ARCH=amd64; }
print_banner() { :; }
local_version() { echo 1.4.6901; }
latest_release_tag() { echo v1.4.6901; }
install_mode() { echo image; }
fetch_release_files() { :; }
ensure_env() { :; }
env_set() { :; }
prepare_arch_env() { :; }
prepare_arm64_host() { :; }
prepare_docker_crag_apparmor() { :; }
prepare_gemini_host() { echo unexpected-gemini-provisioning >> "$TRACE"; }
print_changelog_slice() { :; }
release_notes() { :; }
print_login_banner() { :; }
wait_health() { :; }
compose() { :; }
is_local_port_busy() { return 1; }
sync_wrap_cli() { echo unexpected-second-sync >> "$TRACE"; }
docker() {
  case "$*" in
    info | *'test -f'*) return 0 ;;
    *) printf '%s\n' "$*" >> "$TRACE"; return "$FLEET_EXIT" ;;
  esac
}
'''
        for command in ("cmd_install", "cmd_upgrade"):
            for enabled in (False, True):
                for no_start in (False, True):
                    for failed in (False, True):
                        with self.subTest(command=command, sync=enabled, no_start=no_start, failed=failed), tempfile.TemporaryDirectory() as tmp:
                            trace = Path(tmp) / "trace"
                            (Path(tmp) / "docker-compose.yml").write_text("")
                            result = run_installer(
                                'INSTALL_DIR="$TEST_ROOT"; SYNC_WRAP="$TEST_SYNC"; NO_START="$TEST_NO_START"; CRAG_TARGET_VERSION=v2.0.2; ' + command,
                                mock=mock, extra_env={
                                    "TRACE": str(trace), "TEST_ROOT": tmp,
                                    "TEST_SYNC": str(int(enabled)), "TEST_NO_START": str(int(no_start)),
                                    "FLEET_EXIT": "22" if failed else "0",
                                },
                            )
                            should_refresh = enabled and not no_start
                            self.assertEqual(result.returncode, int(should_refresh and failed), result.stderr)
                            lines = trace.read_text().splitlines() if trace.exists() else []
                            self.assertEqual(lines, [
                                "exec vm2api node /opt/vm2api/legacy/scripts/fleet-services.mjs /opt/vm2api 4"
                            ] if should_refresh else [])
                            if should_refresh and failed:
                                self.assertNotIn("安装完成", result.stdout)
                                self.assertNotIn("已更新到", result.stdout)

    def test_crag_update_uses_existing_host_or_container_without_compose_restart(self):
        for container, layout in ((False, ''), (True, 'legacy/'), (True, '')):
            with self.subTest(container=container, layout=layout), tempfile.TemporaryDirectory() as tmp:
                trace = Path(tmp) / "trace"
                mock = r'''
need_root() { :; }
docker() {
  if [ "$1" = inspect ]; then echo "$CONTAINER"; return; fi
  if [ "$3" = test ]; then
    [ "$5" = "/opt/vm2api/${LAYOUT}scripts/update-crag.mjs" ]
    return
  fi
  printf 'docker:%s\n' "$*" >> "$TRACE"
}
node() { printf 'node:%s\n' "$*" >> "$TRACE"; }
'''
                result = run_installer(
                    'INSTALL_DIR=/test-root; CRAG_TARGET_VERSION=v2.0.1; cmd_update_crag',
                    mock=mock, extra_env={"TRACE": str(trace), "CONTAINER": str(container).lower(), "LAYOUT": layout},
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = (
                    f'docker:exec vm2api node /opt/vm2api/{layout}scripts/update-crag.mjs /opt/vm2api v2.0.1'
                    if container else 'node:/test-root/scripts/update-crag.mjs /test-root v2.0.1'
                )
                self.assertEqual(trace.read_text().strip(), expected)

    def test_crag_update_rejects_no_start_before_any_mutation(self):
        result = run_installer(
            'NO_START=1; cmd_update_crag',
            mock='need_root() { :; }; node() { exit 99; }; docker() { exit 99; }',
        )
        self.assertEqual(result.returncode, 1, result.stderr)

    def test_inline_python_supports_python_38_grammar(self):
        snippets = re.findall(r"python3 -c '([^']*)'", DEFINITIONS)
        self.assertTrue(snippets)
        for i, code in enumerate(snippets, 1):
            with self.subTest(snippet=i):
                ast.parse(code, feature_version=(3, 8))

    def test_sync_restarts_changed_slots_without_pausing(self):
        mock = r'''
read_env_key() {
  case "$1" in
    VM2API_API_KEY) echo test-key ;;
    PORT) echo 16801 ;;
  esac
}
curl() {
  local args="$*" step
  case "$args" in
    *'"restart":false'*)
      step=check
      printf '%s' '{"ok":true,"data":{"total":2,"changed_count":2,"failed_count":0}}'
      ;;
    *'"restart":true'*)
      step=sync
      if [ "$FAIL_SYNC" = 1 ]; then
        echo "$step" >> "$TRACE"
        return 22
      fi
      printf '%s' '{"ok":true,"data":{"total":2,"ok_count":2,"failed_count":0}}'
      ;;
    *) return 22 ;;
  esac
  echo "$step" >> "$TRACE"
}
'''
        for fail in (False, True):
            with self.subTest(fail_sync=fail), tempfile.TemporaryDirectory() as tmp:
                trace = Path(tmp) / "trace"
                result = run_installer(
                    "sync_wrap_cli", mock=mock,
                    extra_env={"TRACE": str(trace), "FAIL_SYNC": str(int(fail))},
                )
                self.assertEqual(result.returncode, int(fail), result.stderr)
                self.assertEqual(trace.read_text().splitlines(), ["check", "sync"])
                if not fail:
                    self.assertIn("wrap-cli/sync: 2/2, failed=0", result.stdout)

    def test_fetch_release_files_preserves_existing_local_compose_and_refreshes_kvm_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            local_compose = root / "docker-compose.local.yml"
            local_compose.write_text("# custom ph24 overrides\nservices: {}\n")
            mock = r'''
fetch_file() {
  local tag="$1" rel="$2" dest="$3"
  printf 'upstream %s %s\n' "$tag" "$rel" > "$dest"
}
'''
            res = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; HOST_ARCH=amd64; fetch_release_files v1.4.277',
                mock=mock,
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(local_compose.read_text(), "# custom ph24 overrides\nservices: {}\n")
            self.assertTrue((root / "docker-compose.local.yml.upstream").exists())
            self.assertTrue((root / "store").is_dir())

    def test_fetch_release_files_backs_up_changed_compose_and_skips_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            compose_file = root / "docker-compose.yml"
            compose_file.write_text("# operator customized mount\nservices: {}\n")
            mock = r'''
fetch_file() {
  local tag="$1" rel="$2" dest="$3"
  printf 'upstream %s %s\n' "$tag" "$rel" > "$dest"
}
'''
            res = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; HOST_ARCH=amd64; fetch_release_files v1.5.104',
                mock=mock,
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(compose_file.read_text(), "upstream v1.5.104 docker-compose.yml\n")
            self.assertEqual(
                (root / "docker-compose.yml.bak").read_text(),
                "# operator customized mount\nservices: {}\n",
            )
            self.assertIn("docker-compose.yml.bak", res.stdout)
            self.assertIn("docker-compose.override.yml", res.stdout)

            # Re-running with identical upstream content should not overwrite .bak or warn.
            (root / "docker-compose.yml.bak").unlink()
            res_same = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; HOST_ARCH=amd64; fetch_release_files v1.5.104',
                mock=mock,
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res_same.returncode, 0, res_same.stderr)
            self.assertFalse((root / "docker-compose.yml.bak").exists())
            self.assertFalse((root / "docker-compose.yml.upstream").exists())

        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "docker-trace"
            mock = r'''
docker() {
  case "$1" in
    ps) printf 'kin-31\nkin-32\n' ;;
    inspect) printf 'ghcr.io/dofastted/kin-kvm-debian:13\n' ;;
    pull) printf 'pull %s\n' "$2" >> "$TRACE" ;;
  esac
}
'''
            res = run_installer(
                "HOST_ARCH=amd64; refresh_kvm_runner_images",
                mock=mock,
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(trace.read_text().splitlines(), ["pull ghcr.io/dofastted/kin-kvm-debian:13"])

    def test_fleet_reconcile_subcommand_forwards_flags_and_guards_dry_run_pull(self):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "exec-trace"
            mock = r'''
need_root() { :; }
resolve_host_arch() { HOST_ARCH=amd64; }
docker() {
  case "$1" in
    ps) printf 'kin-31\n' ;;
    inspect)
      if [ "$2" = "--format" ] && [ "$3" = "{{.State.Running}}" ]; then
        printf 'true\n'
      else
        printf 'ghcr.io/dofastted/kin-kvm-debian:13\n'
      fi
      ;;
    pull) printf 'pull %s\n' "$2" >> "$TRACE" ;;
    exec)
      shift
      if [ "$2" = "test" ] && [ "$3" = "-f" ]; then return 0; fi
      printf 'exec %s\n' "$*" >> "$TRACE"
      ;;
  esac
}
'''
            res_dry = run_installer(
                "RECONCILE_DRY_RUN=1; cmd_fleet_reconcile",
                mock=mock,
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res_dry.returncode, 0, res_dry.stderr)
            self.assertEqual(
                trace.read_text().splitlines(),
                ["exec vm2api node /opt/vm2api/legacy/scripts/fleet-services.mjs /opt/vm2api --reconcile --dry-run"],
            )

            trace.unlink()
            res_apply = run_installer(
                'RECONCILE_DRY_RUN=0; RECONCILE_PULL_CRAG=1; RECONCILE_RECREATE_OUTDATED=1; CRAG_TARGET_VERSION=payload-2026.11.28-crag-3.1.31; RECONCILE_COMPONENTS=crag; cmd_fleet_reconcile',
                mock=mock,
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res_apply.returncode, 0, res_apply.stderr)
            self.assertEqual(
                trace.read_text().splitlines(),
                [
                    "pull ghcr.io/dofastted/kin-kvm-debian:13",
                    "exec vm2api node /opt/vm2api/legacy/scripts/fleet-services.mjs /opt/vm2api --reconcile --pull-crag --recreate-outdated --crag-tag=payload-2026.11.28-crag-3.1.31 --components=crag",
                ],
            )


class VmMaintainTests(unittest.TestCase):
    def run_cli(self, cli_args, *, mock="", extra_env=None):
        env = os.environ.copy()
        env.update(extra_env or {})
        script = DEFINITIONS + "\n" + mock + '\nset -- ' + " ".join(f'"{a}"' for a in cli_args) + "\n" + DISPATCH + TAIL
        return subprocess.run(
            ["bash", "-s"],
            input=script,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_vm_maintain_cli_dispatch_defaults_dry_run_and_forwards_all_flags(self):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "exec-trace"
            mock = r'''
need_root() { :; }
resolve_host_arch() { HOST_ARCH=amd64; }
docker() {
  case "$1" in
    ps) printf 'kin-31\n' ;;
    inspect)
      if [ "$2" = "--format" ] && [ "$3" = "{{.State.Running}}" ]; then
        printf 'true\n'
      else
        printf 'ghcr.io/dofastted/kin-kvm-debian:13\n'
      fi
      ;;
    pull) printf 'pull %s\n' "$2" >> "$TRACE" ;;
    exec)
      shift
      if [ "$2" = "test" ] && [ "$3" = "-f" ]; then
        return 0
      fi
      printf 'exec %s\n' "$*" >> "$TRACE"
      if [[ "$*" == *"--json"* ]]; then
        printf '{"ok":true,"mode":"dry-run"}\n'
      fi
      ;;
  esac
}
'''
            res_dry = self.run_cli(
                [
                    "vm-maintain",
                    "--ids=vm-01,vm-02",
                    "--components=disk,config",
                    "--concurrency",
                    "3",
                    "--disk-warn-pct=85",
                    "--no-resize",
                    "--recreate-outdated",
                    "--pull-crag",
                    "--crag-tag=payload-2026.11.30-crag-4.0.1",
                    "--strict",
                    "--json",
                ],
                mock=mock,
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res_dry.returncode, 0, res_dry.stderr)
            self.assertEqual(json.loads(res_dry.stdout), {"ok": True, "mode": "dry-run"})
            self.assertEqual(
                trace.read_text().splitlines(),
                [
                    "exec vm2api node /opt/vm2api/legacy/scripts/vm-maintain.mjs /opt/vm2api --dry-run --json --ids=vm-01,vm-02 --components=disk,config --concurrency=3 --disk-warn-pct=85 --no-resize --recreate-outdated --pull-crag --crag-tag=payload-2026.11.30-crag-4.0.1 --strict",
                ],
            )

            trace.unlink()
            res_apply = self.run_cli(
                ["maintain", "--apply", "--concurrency=4"],
                mock=mock,
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res_apply.returncode, 0, res_apply.stderr)
            self.assertEqual(
                trace.read_text().splitlines(),
                [
                    "pull ghcr.io/dofastted/kin-kvm-debian:13",
                    "exec vm2api node /opt/vm2api/legacy/scripts/vm-maintain.mjs /opt/vm2api --apply --concurrency=4",
                ],
            )

    def test_vm_maintain_strict_exit_2_and_flag_validation(self):
        mock = r'''
need_root() { :; }
resolve_host_arch() { HOST_ARCH=amd64; }
docker() {
  case "$1" in
    inspect) printf 'true\n' ;;
    exec)
      shift
      if [ "$2" = "test" ] && [ "$3" = "-f" ]; then return 0; fi
      return 2
      ;;
  esac
}
'''
        res_strict = self.run_cli(["vm-maintain", "--strict"], mock=mock)
        self.assertEqual(res_strict.returncode, 2, res_strict.stderr)

        for bad_args in (
            ["vm-maintain", "--dry-run", "--apply"],
            ["vm-maintain", "--concurrency", "9"],
            ["vm-maintain", "--disk-warn-pct", "30"],
        ):
            with self.subTest(bad_args=bad_args):
                res_bad = self.run_cli(bad_args, mock=mock)
                self.assertEqual(res_bad.returncode, 64, res_bad.stderr)

    def test_vm_maintain_offline_and_stopped_container_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app"
            (root / "scripts").mkdir(parents=True)
            (root / "scripts" / "vm-maintain.mjs").write_text("// stub\n")
            trace = Path(tmp) / "node-trace"
            mock = r'''
need_root() { :; }
resolve_host_arch() { HOST_ARCH=amd64; }
docker() {
  if [ "$1" = "inspect" ]; then printf 'false\n'; return 0; fi
  exit 99
}
node() { printf 'node %s\n' "$*" >> "$TRACE"; }
'''
            res_fallback = self.run_cli(
                ["vm-maintain", "--dir", str(root), "--json"],
                mock=mock,
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res_fallback.returncode, 0, res_fallback.stderr)
            self.assertEqual(res_fallback.stdout.strip(), "")
            self.assertIn("--offline", res_fallback.stderr)
            self.assertEqual(
                trace.read_text().splitlines(),
                [f"node {root}/scripts/vm-maintain.mjs {root} --dry-run --json --offline"],
            )

            (root / "scripts" / "vm-maintain.mjs").unlink()
            res_missing = self.run_cli(["vm-maintain", "--dir", str(root)], mock=mock)
            self.assertEqual(res_missing.returncode, 1)

    def test_upgrade_leaves_vm_maintenance_explicit(self):
        base_mock = r'''
need_root() { :; }
require_cmds() { :; }
resolve_host_arch() { HOST_ARCH=amd64; }
fetch_release_files() { :; }
prepare_arch_env() { :; }
prepare_arm64_host() { :; }
prepare_gemini_host() { :; }
update_default_crag() { :; }
sync_wrap_cli() { :; }
print_login_banner() { :; }
print_changelog_slice() { :; }
release_notes() { :; }
local_version() { echo 1.4.303; }
install_mode() { echo image; }
start_stack() { echo "start_stack" >> "$TRACE"; }
cmd_db_migrate() { echo "db_migrate $*" >> "$TRACE"; }
TARGET_VERSION=v1.4.304
'''
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app"
            root.mkdir()
            (root / "docker-compose.yml").write_text("services: {}\n")
            (root / ".env.example").write_text("PORT=8787\n")
            (root / "data").mkdir()
            (root / "data" / "kin.db").write_text("sqlite")
            trace = Path(tmp) / "trace"

            res = run_installer(
                f'INSTALL_DIR="{root}"; SYNC_WRAP=0; AUTO_MIGRATE=1; cmd_upgrade',
                mock=base_mock + '\ndocker() { echo "unexpected docker $*" >> "$TRACE"; exit 99; }',
                extra_env={"TRACE": str(trace)},
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(trace.read_text().splitlines(), ["start_stack", "db_migrate "])
            self.assertIn("VM2API_DB_DRIVER=sqlite", (root / ".env").read_text())

    def test_fetch_release_files_and_sync_crag_protocol_spec_align_to_21348(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mock = r'''
fetch_file() {
  local tag="$1" rel="$2" dest="$3"
  if [ "$rel" = "config/claude-code-spec.json" ]; then
    printf '{"schema_version":1,"claude_version":"2.1.348","spec_revision":"2026-12-19.2"}\n' > "$dest"
  else
    printf 'upstream %s %s\n' "$tag" "$rel" > "$dest"
  fi
}
'''
            res_fetch = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; HOST_ARCH=amd64; fetch_release_files v2.0.234',
                mock=mock,
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res_fetch.returncode, 0, res_fetch.stderr)
            self.assertTrue((root / "config" / "claude-code-spec.json").is_file())

            # 1. Fresh install writes Tier-2 protocol-spec.json at 2.1.348.
            res_fresh = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; sync_crag_protocol_spec',
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res_fresh.returncode, 0, res_fresh.stderr)
            proto_spec = root / "share" / "crag" / "kernels" / "v2" / "protocol-spec.json"
            self.assertIn('"2.1.348"', proto_spec.read_text())

            # 2. Upgrade overwrites a stale 2.1.337 Tier-2 protocol-spec.json with 2.1.348.
            proto_spec.write_text('{"schema_version":1,"claude_version":"2.1.337"}\n')
            res_upgrade = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; sync_crag_protocol_spec',
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res_upgrade.returncode, 0, res_upgrade.stderr)
            self.assertIn('"2.1.348"', proto_spec.read_text())

            # 3. Monotonic guard: a strictly newer cloud spec (2.1.360) is never downgraded.
            proto_spec.write_text('{"schema_version":1,"claude_version":"2.1.360"}\n')
            res_keep = run_installer(
                'INSTALL_DIR="$TEST_ROOT"; sync_crag_protocol_spec',
                extra_env={"TEST_ROOT": str(root)},
            )
            self.assertEqual(res_keep.returncode, 0, res_keep.stderr)
            self.assertIn('"2.1.360"', proto_spec.read_text())


if __name__ == "__main__":
    unittest.main()
