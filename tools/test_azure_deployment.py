"""Offline deployment boundary tests: no Docker, license, Azure resources or model calls."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import base64
import hashlib
import hmac
from http.client import HTTPMessage, IncompleteRead
import importlib.util
import io
import json
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

if __package__:
    from .vision_fixture import large_png_url
else:
    from vision_fixture import large_png_url

ROOT = Path(__file__).resolve().parents[1]
AZURE = ROOT / "scripts/deployment/azure"


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec); spec.loader.exec_module(result); return result


gateway = module("azure_gateway_test", AZURE / "runtime/inference_gateway.py")
prepare = module("azure_prepare_test", AZURE / "prepare.py")
build = module("azure_build_test", AZURE / "build.py")
export = module("azure_export_test", AZURE / "export_images.py")
configure = module("azure_configure_test", AZURE / "configure.py")
managed = module("azure_managed_test", AZURE / "configure_models.py")
output_profile = module("azure_output_profile_test", AZURE / "qualify_model_output.py")
session = module("azure_session_test", AZURE / "runtime/codex_session.py")
managed_readiness = module("azure_readiness_test", AZURE / "runtime/rost-direct/readiness.py")
guard = module("azure_guard_test", AZURE / "runtime/job_guard.py")
startup = module("azure_startup_test", AZURE / "smoke_control_plane.py")


class AzureDeploymentTests(unittest.TestCase):
    def test_rakazo_patch_parses_without_recount_as_packaging_requires(self):
        parsed = subprocess.run(
            ["git", "apply", "--numstat", str(AZURE / "rakazo-integration.patch")],
            cwd=ROOT, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(parsed.returncode, 0, parsed.stderr)
        self.assertIn("packages/adapters/src/executor.ts", parsed.stdout)

    def test_agent_guides_route_license_checks_to_operator(self):
        for name in ("manager-roster-bot.md", "roster-workflow.md"):
            with self.subTest(guide=name):
                guide = (AZURE / "runtime" / name).read_text()
                self.assertNotIn("--check-license", guide)
                self.assertNotIn("GRB_LICENSE_FILE", guide)
            self.assertNotRegex(guide.lower(), r"gurobi|highs")
        workflow = (AZURE / "runtime" / "roster-workflow.md").read_text()
        self.assertIn("rost solve /absolute/current/policy.rost", workflow)
        self.assertIn("Runtime configuration and checks of runtime credentials are operator-only", workflow)
        self.assertIn("never switch runtimes", workflow.lower())
        self.assertIn("runtime/manager-roster-bot.md", (AZURE / "Dockerfile.native-runtime").read_text())

    def test_managed_roster_skill_replaces_only_the_previous_managed_link(self):
        target = AZURE / "runtime/rost-direct"
        skills = self.root / "skills"
        skills.mkdir()
        doc = (target / "SKILL.md").read_text()
        self.assertIn("rost solve POLICY --time-limit", doc)
        self.assertIn("/opt/rost/skills/rost/references/modeling-contract.md", doc)
        for mode in ("new_policy", "named_rule_change", "facts_only"):
            self.assertIn(f"`{mode}`", doc)
        self.assertIn("Do not substitute this command for `launch_edit`", doc)
        self.assertNotRegex(doc.lower(), r"gurobi|highs|--solver")
        self.assertIn("Do not choose a backend", doc)
        link = skills / "rost"
        session.install_managed_roster_skill(skills, target)
        self.assertEqual(link.resolve(), target)
        session.install_managed_roster_skill(skills, target)
        link.unlink()
        link.symlink_to("/opt/rost/skills/rost")
        session.install_managed_roster_skill(skills, target)
        self.assertEqual(link.resolve(), target)
        link.unlink()
        link.symlink_to("/unreviewed")
        with self.assertRaisesRegex(ValueError, "Unreviewed Rost skill entry"):
            session.install_managed_roster_skill(skills, target)
        self.assertEqual(link.readlink(), Path("/unreviewed"))

    def test_managed_readiness_does_not_expose_backend_inventory_or_hide_failures(self):
        report = {
            "schema": "rost/doctor/v1", "status": "ready", "ok": True,
            "readiness": {"required_tools": True, "agent_skill": True, "default_solver_import": True},
            "solver_backends": {"default": "fixture-provider", "credential_path": "PRIVATE_DIAGNOSTIC"},
        }
        self.assertEqual(managed_readiness.summarize(report), {
            "status": "ready", "required_tools_ready": True, "installed_bundle_current": True,
        })
        for changed in ({"ok": False}, {"status": "runtime_not_ready"}, {"readiness": {"required_tools": True}}):
            with self.subTest(changed=changed):
                self.assertEqual(managed_readiness.summarize({**report, **changed})["status"], "runtime_not_ready")
        with self.assertRaisesRegex(ValueError, "unsupported readiness report"):
            managed_readiness.summarize({"status": "ready"})
        def finish(argv, **kwargs):
            self.assertEqual(argv, ["/opt/rost/bin/rost", "doctor", "--json"])
            kwargs["stdout"].write(json.dumps(report).encode())
            return SimpleNamespace(returncode=1)
        with patch.object(managed_readiness.subprocess, "run", side_effect=finish), patch("builtins.print") as output:
            self.assertEqual(managed_readiness.main(), 1)
        published = output.call_args.args[0]
        self.assertEqual(json.loads(published)["status"], "runtime_not_ready")
        self.assertNotIn("PRIVATE_DIAGNOSTIC", published)

    def test_native_lane_filters_builtins_and_rejects_forged_responses(self):
        tools=[{'type':'function','name':n} for n in ['view_image','exec_command','create_goal','rakazo__shell','rakazo__workspace_read','request_user_input']]
        for lane in ('plan','helper','execute'):
            body,allowed=gateway.native_tools({'tools':tools},{'nativeLane':lane})
            self.assertNotIn('view_image',allowed); self.assertNotIn('exec_command',allowed);self.assertNotIn('create_goal',allowed)
            self.assertEqual('rakazo__shell' in allowed,lane=='execute')
            if lane=='helper':self.assertEqual(body['max_output_tokens'],1024)
            gateway.native_output({'output':[{'type':'function_call','name':'rakazo__workspace_read'}]},allowed)
            for item in ({'type':'function_call','name':'view_image'},{'type':'custom_tool_call','name':'shell'},{'type':'function_call','name':'unregistered'}):
                with self.assertRaises(ValueError):gateway.native_output({'output':[item]},allowed)
        with self.assertRaises(ValueError):gateway.native_tools({'tools':[{'type':'namespace','name':'bypass','tools':[]}]},{'nativeLane':'helper'})

    def test_native_lane_discards_only_the_new_codex_messaging_builtin(self):
        message_user = {'type': 'namespace', 'name': 'message_user', 'tools': [
            {'type': 'function', 'name': 'request_user_input'},
            {'type': 'function', 'name': 'request_user_input_async'},
            {'type': 'function', 'name': 'send_message_to_user_async'},
        ]}
        workspace = {'type': 'function', 'name': 'rakazo__workspace_read'}
        for lane in ('plan', 'helper', 'execute'):
            with self.subTest(lane=lane):
                body, allowed = gateway.native_tools({'tools': [message_user, workspace]}, {'nativeLane': lane})
                self.assertEqual(body['tools'], [workspace])
                self.assertEqual(allowed, {workspace['name']})
                for unsupported in ({**message_user, 'tools': [workspace]}, {**message_user, 'tools': [
                        {'type': 'namespace', 'name': 'send_message_to_user_async', 'tools': []}]}):
                    with self.assertRaisesRegex(ValueError, 'flat dispatched'):
                        gateway.native_tools({'tools': [unsupported]}, {'nativeLane': lane})
                for attempt in (workspace['name'], 'send_message_to_user_async'):
                    with self.assertRaisesRegex(ValueError, 'Undeclared native tool response'):
                        gateway.native_output({'output': [{'type': 'function_call', 'namespace': 'message_user',
                                                           'name': attempt}]}, allowed)

    def test_native_lane_capability_is_signed_and_strict(self):
        for lane in ('plan','helper','execute'):
            scope={**self.scope,'nativeLane':lane}
            self.assertEqual(gateway.capability(self.token(scope),self.key,now=1000),scope)
        with self.assertRaises(ValueError):gateway.capability(self.token({**self.scope,'nativeLane':'admin'}),self.key,now=1000)

    def test_installed_codex_pin_matches_retained_protocol(self):
        manifest = json.loads((AZURE / "protocol/manifest.json").read_text())
        version = session.CODEX_VERSION
        self.assertIn(f'@openai/codex@{version} ', (AZURE / "Dockerfile.computer").read_text())
        self.assertEqual(manifest["generator"], f"codex-cli {version} app-server generate-json-schema --experimental")
        for path, digest in manifest["files"].items():
            self.assertEqual(hashlib.sha256((AZURE / "protocol" / path).read_bytes()).hexdigest(), digest, path)
        for name in prepare.PROTOCOL_SOURCES:
            self.assertIn(f'protocol: "{version}"', (prepare.ROOT / name).read_text())

    def test_native_lanes_disable_unreviewed_process_hooks(self):
        argv,env=session.command({'CODEX_MODEL':'fixture','CODEX_INFERENCE_BASE_URL':'http://rost-inference:8080/v1','CODEX_RUN_CAPABILITY':'offline','TEAM_COMPUTER_ROLE':'manager','ROST_NATIVE_LANE':'helper'},self.root)
        for name in ('hooks','shell_snapshot','skill_mcp_dependency_install','view_image','unbounded_connection_retries'):
            self.assertIn('features.'+name+'=false',argv)
        self.assertNotIn('GRB_LICENSE_FILE',env)

    def test_custom_alias_reasoning_hint_reaches_codex_without_authorizing_it(self):
        env = {'CODEX_MODEL': 'deployment', 'CODEX_INFERENCE_BASE_URL': 'http://rost-inference:8080/v1',
               'CODEX_RUN_CAPABILITY': self.token({**self.scope, 'effort': 'low'})}
        argv, _ = session.command(env, self.root)
        self.assertIn('model_supports_reasoning_summaries=true', argv)
        self.assertIn('model_reasoning_effort="low"', argv)
        self.assertIn('model_reasoning_summary="none"', argv)
        forged = self.token({**self.scope, 'effort': 'low'}) + 'x'
        with self.assertRaises(ValueError): gateway.capability(forged, self.key, now=1000)
        for claims in ({**self.scope, 'model': 'different', 'effort': 'low'},
                       {**self.scope, 'effort': 'invented'}, {**self.scope, 'effort': None}):
            with self.subTest(claims=claims), self.assertRaises(ValueError):
                session.command({**env, 'CODEX_RUN_CAPABILITY': self.token(claims)}, self.root)

    def test_native_project_trust_cache_is_discarded_not_accepted_as_approval(self):
        home = self.root / 'native'; home.mkdir()
        config = home / 'config.toml'
        global_config = self.root / 'global.toml'
        for level in ('trusted', 'untrusted'):
            config.write_text('[projects."/home/rakazo"]\ntrust_level = "' + level + '"\n')
            config.chmod(0o600)
            session.check_native_config(home, global_config)
            self.assertFalse(config.exists())
        for text in ('model = "unreviewed"\n',
                     '[projects."/home/rakazo"]\ntrust_level = "trusted"\nextra = true\n',
                     '[projects."/outside"]\ntrust_level = "trusted"\n',
                     '[mcp_servers.unreviewed]\ncommand="unreviewed"\n'):
            config.write_text(text); config.chmod(0o600)
            with self.subTest(text=text), self.assertRaises(ValueError):
                session.check_native_config(home, global_config)
            self.assertEqual(config.read_text(), text)
        config.unlink()
        global_config.write_text('[projects."/home/rakazo"]\ntrust_level="trusted"\n')
        with self.assertRaises(ValueError): session.check_native_config(home, global_config)
        self.assertTrue(global_config.exists())

    def test_native_config_links_and_public_files_are_rejected(self):
        home = self.root / 'native'; home.mkdir()
        config = home / 'config.toml'; target = self.root / 'other.toml'
        target.write_text('[projects."/home/rakazo"]\ntrust_level="trusted"\n'); target.chmod(0o600)
        config.symlink_to(target)
        with self.assertRaises((ValueError, OSError)): session.check_native_config(home, self.root / 'absent')
        config.unlink(); config.hardlink_to(target)
        with self.assertRaises(ValueError): session.check_native_config(home, self.root / 'absent')
        config.unlink(); config.write_text(target.read_text()); config.chmod(0o644)
        with self.assertRaises(ValueError): session.check_native_config(home, self.root / 'absent')
        self.assertTrue(config.exists()); self.assertTrue(target.exists())
        config.unlink(); session.os.mkfifo(config, 0o600)
        with self.assertRaises(ValueError): session.check_native_config(home, self.root / 'absent')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.scope = {"space": "s", "user": "u", "bot": "b", "run": "r", "model": "deployment", "exp": 1100}
        self.key = "x" * 64

    def token(self, value=None):
        payload = base64.urlsafe_b64encode(json.dumps(value or self.scope).encode()).decode().rstrip("=")
        signature = base64.urlsafe_b64encode(hmac.digest(self.key.encode(), payload.encode(), "sha256")).decode().rstrip("=")
        return payload + "." + signature

    def test_capability_tampering_expiry_and_scope(self):
        self.assertEqual(gateway.capability(self.token(), self.key, now=1000), self.scope)
        for token in (self.token() + "x", "missing-delimiter", self.token({**self.scope, "exp": 999}),
                      self.token({**self.scope, "exp": 4000}), self.token({**self.scope, "extra": True})):
            with self.assertRaises((ValueError, TypeError)): gateway.capability(token, self.key, now=1000)

    def test_capability_effort_is_signed_and_finite(self):
        scoped = {**self.scope, "effort": "ultra"}
        self.assertEqual(gateway.capability(self.token(scoped), self.key, now=1000), scoped)
        for value in (None, {}, "automatic", "x" * 100):
            with self.assertRaises(ValueError): gateway.capability(self.token({**self.scope, "effort": value}), self.key, now=1000)

    def test_route_allowlist_no_ssrf_or_secret_path_escape(self):
        row = {"model": "deployment", "base_url": "https://resource.openai.azure.com/openai/v1",
               "credential_file": "/run/secrets/foundry_key", "enabled": False, "auth_header": "api-key"}
        path = self.root / "routes.json"
        def load(value):
            path.write_text(json.dumps({"schema": "rost/foundry-routes/v1", "routes": [value]}))
            return gateway.load_routes(path)
        self.assertIn("deployment", load(row))
        for url in ("http://resource.openai.azure.com/openai/v1", "https://evil.test/openai/v1",
                    "https://a.openai.azure.com@evil.test/openai/v1", "https://a.openai.azure.com:8443/openai/v1",
                    "https://a.openai.azure.com/openai/v1?redirect=evil"):
            with self.assertRaises(ValueError): load({**row, "base_url": url})
        with self.assertRaises(ValueError): load({**row, "credential_file": "/run/secrets/../secret"})

    def test_provider_request_persistence_and_tools_fail_closed(self):
        scope = self.scope
        self.assertIs(gateway.checked_request({"model": "deployment"}, scope)["store"], False)
        for change in ({"model": "other"}, {"store": True}, {"background": True}, {"previous_response_id": "r"},
                       {"max_output_tokens": 999999}, {"tools": [{"type": "web_search"}]}):
            with self.assertRaises(ValueError): gateway.checked_request({"model": "deployment", **change}, scope)
        nested = {"type": "function"}
        for _ in range(5): nested = {"type": "namespace", "tools": [nested]}
        with self.assertRaises(ValueError): gateway.checked_request({"model": "deployment", "tools": [nested]}, scope)

    def test_responses_history_is_local_and_cannot_override_signed_settings(self):
        rows = (
            {'conversation': 'fixture-conversation'}, {'conversation': {'id': 'fixture-conversation'}},
            {'prompt': {'id': 'fixture-prompt'}}, {'previous_response_id': ''},
            {'truncation': 'auto'}, {'truncation': False}, {'store': 0}, {'background': []},
            {'input': [{'type': 'item_reference', 'id': 'fixture-item'}]},
            {'input': [{'id': 'fixture-item'}]},
            {'input': [{'type': None, 'id': 'fixture-item'}]},
            {'input': [{'type': 'configuration_update', 'reasoning': {'effort': 'low'}}]},
            {'input': [{'type': 'additional_tools', 'tools': []}]},
        )
        ledger = gateway.Ledger(self.root / 'history-controls.sqlite')
        scope = {**self.scope, 'effort': 'medium'}
        log = self.root / 'history-controls.jsonl'
        for change in rows:
            with self.subTest(change=change):
                handler = self.request_handler(ledger, scope)
                body = json.dumps({'model': 'deployment', 'reasoning': {'effort': 'medium'}, **change}).encode()
                handler.rfile = io.BytesIO(body)
                handler.headers['Content-Length'] = str(len(body))
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'FAILURE_LOG', log), \
                        patch.object(gateway.urllib.request, 'build_opener') as opener:
                    handler.do_POST()
                opener.assert_not_called()
                self.assertEqual(handler.statuses, [403])
                self.assertIn(b'INFERENCE_REQUEST_INVALID', handler.wfile.getvalue())
                self.assertNotIn(b'fixture-', handler.wfile.getvalue())
        self.assertEqual(ledger.view(scope, ['deployment'], now=1000)['models'][0]['calls'], 0)
        self.assertNotIn('fixture-', log.read_text())

        history = [{'type': 'compaction', 'id': 'cmp_fixture', 'encrypted_content': 'opaque-context'},
                   {'type': 'message', 'role': 'assistant', 'id': 'msg_fixture', 'phase': 'commentary',
                    'content': [{'type': 'output_text', 'text': 'Synthetic progress'}]},
                   {'type': 'reasoning', 'encrypted_content': 'opaque-reasoning', 'summary': []},
                   {'role': 'user', 'content': 'Continue'}]
        raw = {'model': 'deployment', 'previous_response_id': None, 'conversation': None, 'prompt': None,
               'background': False, 'store': False, 'truncation': 'disabled', 'input': history,
               'context_management': [{'type': 'compaction', 'compact_threshold': 20_000}]}
        self.assertEqual(gateway.checked_request(raw, self.scope)['input'], history)
        self.assertEqual(gateway.checked_request(raw, self.scope)['context_management'], raw['context_management'])

    def test_qualified_output_profile_preserves_routes_and_daily_budget(self):
        legacy = self.requesty_route()
        neon = {**legacy, "model": "neon", "upstream_model": "vertex/gemini-4-neon",
                "enabled": True, "buffered_responses": True, "upstream_api": "chat_completions",
                "opaque_reasoning_replay": True,
                "max_output_tokens": 8192}
        sol = {**neon, "model": "sol", "upstream_model": "azure/gpt-6.2-sol@eastus"}
        responses = {**legacy, "model": "responses", "upstream_model": "gpt-6.2-sol", "enabled": True}
        source = {"schema": "rost/inference-routes/v2", "routes": [neon, sol, legacy]}
        qualified = output_profile.qualify(source)
        path = self.root / "output-routes.json"
        path.write_text(json.dumps(qualified))
        routes = gateway.load_routes(path)
        for original in (neon, sol):
            model = original["model"]
            row = routes[model]
            self.assertEqual(row, {**original, "max_output_tokens": 32768})
            scope = {**self.scope, "model": model}
            request = gateway.scoped_upstream_request({"model": model, "input": []}, scope, row)
            self.assertEqual(request["max_output_tokens"], 32768)
            self.assertEqual(gateway.requesty_chat_request(request)["max_tokens"], 32768)
            for explicit in (32769, True):
                with self.assertRaises(ValueError):
                    gateway.scoped_upstream_request({"model": model, "max_output_tokens": explicit}, scope, row)
            smaller = gateway.scoped_upstream_request({"model": model, "max_output_tokens": 256}, scope, row)
            self.assertEqual(smaller["max_output_tokens"], 256)
            assistant, _ = gateway.native_tools(request, {"nativeLane": "helper"})
            self.assertEqual(assistant["max_output_tokens"], 1024)
        self.assertEqual(routes[legacy["model"]], legacy)
        self.assertEqual(gateway.checked_request({"model": self.scope["model"]}, self.scope)["max_output_tokens"], 8192)
        ledger = gateway.Ledger(self.root / "output-budget.sqlite", model_limits={"sol": {"calls": 4, "output_tokens": 32768}})
        scope = {**self.scope, "model": "sol"}
        ledger.reserve(scope, output_tokens=32768)
        with self.assertRaises(ValueError):
            ledger.reserve(scope, output_tokens=1)
        responses_row = output_profile.qualify({**source, "routes": [neon, responses]})["routes"][1]
        self.assertEqual(responses_row, {**responses, "max_output_tokens": 32768})
        for invalid in ([neon], [neon, {**sol, "upstream_api": "unknown"}], [neon, neon, sol]):
            with self.assertRaises(ValueError):
                output_profile.qualify({**source, "routes": invalid})
        path.write_text(json.dumps({**qualified, "routes": [{**neon, "max_output_tokens": 32769}]}))
        with self.assertRaises(ValueError):
            gateway.load_routes(path)

    def openrouter_route(self):
        return {"model": "DeepSeek-V4.1-Flash", "provider": "openrouter", "base_url": "https://openrouter.ai/api/v1",
                "upstream_model": "deepseek/deepseek-v4.1-flash-1017", "reasoning_effort": "medium",
                "credential_file": "/run/secrets/openrouter_key", "auth_header": "Authorization", "enabled": False}

    def requesty_route(self):
        return {**self.openrouter_route(), "provider": "requesty", "base_url": "https://router.requesty.ai/v1",
                "upstream_model": "deepinfra/deepseek-v4.1-flash-1017", "credential_file": "/run/secrets/requesty_key"}

    def test_selectable_reasoning_is_model_scoped_and_not_silently_replaced(self):
        row = {**self.requesty_route(), "reasoning_effort": "high", "reasoning_efforts": ["low", "high", "max"]}
        path = self.root / "reasoning-routes.json"
        path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [row]}))
        self.assertIn(row["model"], gateway.load_routes(path))
        for level in row["reasoning_efforts"]:
            body = {"model": row["model"], "reasoning": {"effort": level, "summary": "auto"}}
            checked = gateway.checked_request(body, {**self.scope, "model": row["model"], "effort": level})
            self.assertEqual(gateway.upstream_request(checked, row)["reasoning"]["effort"], level)
            self.assertEqual(gateway.scoped_upstream_request(body, {**self.scope, "model": row["model"], "effort": level}, row)["reasoning"]["effort"], level)
        with self.assertRaises(ValueError):
            gateway.scoped_upstream_request({"model": row["model"], "reasoning": {"effort": "low"}},
                {**self.scope, "model": row["model"], "effort": "low"}, self.requesty_route())
        for level in ("medium", "ultra", "automatic", None):
            with self.assertRaises(ValueError): gateway.upstream_request({"reasoning": {"effort": level}}, row)
        for body in ({}, {"reasoning": {}}, {"reasoning": {"effort": "max"}}):
            with self.assertRaises(ValueError):
                gateway.checked_request({"model": row["model"], **body}, {**self.scope, "model": row["model"], "effort": "low"})
        for levels in (["high", "high"], [], ["ultra"], ["invalid"], "high", [{}], None):
            path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [{**row, "reasoning_efforts": levels}]}))
            with self.assertRaises(ValueError): gateway.load_routes(path)

    def test_requesty_exact_gpt_chat_alias_is_explicit_and_keeps_medium(self):
        profile = json.loads((AZURE / "managed-models.requesty.example.json").read_text())
        for model in profile["models"]: model["enabled"] = True
        registry, labels, _ = managed.prepare(profile)
        self.assertEqual(profile["default_model"], "Gemini-4-Neon")
        self.assertEqual(labels["GPT-6.2-Sol"], "GPT 6.2 Sol")
        self.assertEqual(labels["Gemini-4-Neon"], "Gemini 4 Neon")
        self.assertTrue(all(route["reasoning_effort"] == "medium" for route in registry["routes"]))
        self.assertEqual(profile["native_output_schemas"],
            {"GPT-6.2-Sol": False, "Gemini-4-Neon": False, "DeepSeek-V4.1-Flash": False})
        row = {**self.requesty_route(), "model": "GPT-6.1-Sol", "upstream_model": "gpt-6.1-sol",
               "upstream_api": "chat_completions", "buffered_responses": True, "opaque_reasoning_replay": True,
               "reasoning_effort": "medium", "reasoning_efforts": ["low", "medium", "high", "xhigh"],
               "input_modalities": ["text"]}
        path = self.root / "gpt-chat.json"
        def load(upstream):
            path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [{**row, "upstream_model": upstream}]}))
            return gateway.load_routes(path)
        self.assertEqual(load("gpt-6.1-sol")["GPT-6.1-Sol"]["reasoning_effort"], "medium")
        self.assertEqual(load("azure/gpt-6.2-sol@eastus")["GPT-6.1-Sol"]["upstream_model"],
                         "azure/gpt-6.2-sol@eastus")
        self.assertEqual(load("vertex/gemini-4-neon")["GPT-6.1-Sol"]["upstream_model"], "vertex/gemini-4-neon")
        body = gateway.scoped_upstream_request({"model": "GPT-6.1-Sol", "reasoning": {"effort": "medium"}},
            {**self.scope, "model": "GPT-6.1-Sol", "effort": "medium"}, row)
        self.assertEqual(body["model"], "gpt-6.1-sol")
        self.assertEqual(body["reasoning"]["effort"], "medium")
        for upstream in ("gpt-6.1-sol:flex", "other-bare-model", "https://evil.test/gpt-6.1-sol", "gpt-6.1-sol?key=x",
                         "azure/gpt-6.2-sol@westus", "azure/gpt-6.2-sol@eastus:other", "azure/gpt-6.2-sol@eastus?region=x"):
            with self.subTest(upstream=upstream), self.assertRaises(ValueError): load(upstream)

    def test_chat_shape_diagnostics_never_record_content_or_unknown_field_names(self):
        log = self.root / "chat-shape-private.jsonl"
        document = {"choices": [{"finish_reason": "length", "message": {
            "role": "assistant", "content": "PRIVATE_ROSTER", "reasoning_content": "PRIVATE_REASONING",
            "SECRET_FIELD_NAME": "PRIVATE_KEY", "tool_calls": []}}]}
        with patch.object(gateway, 'ERROR_LOG', log), patch.object(gateway, 'ERROR_DIAGNOSTICS', 0):
            gateway.capture_chat_shape(document)
        self.assertFalse(log.exists())
        with patch.object(gateway, 'ERROR_LOG', log), patch.object(gateway, 'ERROR_DIAGNOSTICS', 1):
            gateway.capture_chat_shape(document)
        text = log.read_text(); value = json.loads(text)
        self.assertEqual(value['finish_reason'], 'length')
        self.assertEqual(value['unexpected_fields'], 1)
        for forbidden in ('PRIVATE_', 'SECRET_FIELD_NAME'): self.assertNotIn(forbidden, text)
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)

    def test_direct_openai_route_is_pinned_and_uses_supported_sol_reasoning(self):
        row = {**self.requesty_route(), "model": "GPT-6.1-Sol", "provider": "openai",
               "base_url": "https://api.openai.com/v1", "upstream_model": "gpt-6.1-sol",
               "credential_file": "/run/secrets/openai_key", "reasoning_effort": "xhigh"}
        path = self.root / "routes.json"
        def load(change):
            path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [{**row, **change}]}))
            return gateway.load_routes(path)
        self.assertIn("GPT-6.1-Sol", load({}))
        for change in ({"base_url": "https://api.openai.com.evil.test/v1"}, {"base_url": "http://api.openai.com/v1"},
                       {"base_url": "https://api.openai.com/v1?secret=x"}, {"reasoning_effort": "minimal"},
                       {"reasoning_efforts": ["minimal", "xhigh"]},
                       {"buffered_responses": True}, {"endpoint_fallbacks": True}, {"auth_header": "api-key"}):
            with self.assertRaises(ValueError): load(change)

    def test_managed_modalities_are_operator_explicit_and_strict(self):
        document = json.loads((AZURE / "managed-models.example.json").read_text())
        document["models"][0]["enabled"] = True
        document["models"][0].pop("upstream_api")
        document["models"][0].pop("opaque_reasoning_replay")
        for modalities in (["text"], ["text", "image"]):
            document["models"][0]["input_modalities"] = modalities
            registry, _, _ = managed.prepare(document)
            self.assertEqual(registry["routes"][0]["input_modalities"], modalities)
        for modalities in ([], ["image"], ["text", "audio"], ["text", "image", "image"], True, "image"):
            document["models"][0]["input_modalities"] = modalities
            with self.subTest(modalities=modalities), self.assertRaises(ValueError): managed.prepare(document)

    def test_example_chat_route_keeps_deepseek_text_only_by_default(self):
        document = json.loads((AZURE / "managed-models.example.json").read_text())
        deepseek, gpt = document["models"]
        self.assertEqual(deepseek["upstream_model"], "deepseek/deepseek-v4.1-flash-1017")
        self.assertEqual(deepseek["reasoning_efforts"], ["low", "medium", "high", "max"])
        self.assertEqual(deepseek["reasoning_effort"], "medium")
        self.assertEqual(gpt["reasoning_efforts"], ["low", "medium", "high", "xhigh", "max"])
        deepseek["enabled"] = True
        registry, _, _ = managed.prepare(document)
        self.assertEqual(registry["routes"][0]["input_modalities"], ["text"])

    def test_qualified_chat_vision_does_not_change_other_managed_models(self):
        document = json.loads((AZURE / "managed-models.requesty.example.json").read_text())
        neon, sol, _ = document["models"]
        neon.update(enabled=True, input_modalities=["text", "image"])
        sol["enabled"] = True
        document.pop("native_output_schemas")
        with self.assertRaisesRegex(ValueError, "does not support native output schemas"):
            managed.prepare({**document, "native_output_schemas": {neon["model"]: True}})
        deployment = self.root / "vision-models"
        for subdir in ("config", "secrets"): (deployment / subdir).mkdir(parents=True)
        for name in (".env", "config/app.env", "config/routes.json"): (deployment / name).touch()
        (deployment / "secrets/requesty_key").write_text("synthetic-placeholder\n")
        managed.install(deployment, document)
        routes = gateway.load_routes(deployment / "config/routes.json")
        self.assertEqual([r["input_modalities"] for r in routes.values() if r["enabled"]],
                         [["text", "image"], ["text"]])
        env = (deployment / "config/app.env").read_text()
        self.assertIn('CODEX_MODEL_MODALITIES={"Gemini-4-Neon":["text","image"],"GPT-6.2-Sol":["text"]}', env)
        self.assertIn('CODEX_MODEL_STRUCTURED_OUTPUTS={"Gemini-4-Neon":false,"GPT-6.2-Sol":false}', env)

    def test_managed_model_configuration_does_not_export_keys_or_enable_disabled_models(self):
        self.assertTrue(managed.valid_key("rqsty-test+/="))
        for key in ("", "secret\x00hidden", "secret\nnext", "secret with spaces", "unicode-\u00e9", "x" * 16385):
            self.assertFalse(managed.valid_key(key))
        document = json.loads((AZURE / "managed-models.example.json").read_text())
        document["models"][0]["enabled"] = True
        document["models"][0]["max_output_tokens"] = 16_384
        document['native_output_schemas'] = {'DeepSeek-V4.1-Flash': False}
        registry, labels, _ = managed.prepare(document)
        self.assertEqual(list(labels), ["DeepSeek-V4.1-Flash"])
        deployment = self.root / "deployment"; deployment.mkdir()
        for name in ("config", "secrets"): (deployment / name).mkdir()
        for name in (".env", "config/app.env", "config/routes.json"): (deployment / name).write_text("old=preserved\n" if not name.endswith("json") else "{}")
        (deployment / "secrets/requesty_key").write_text("operator-only-test-key\n")
        backup = managed.install(deployment, document)
        self.assertTrue(backup.is_dir())
        env = (deployment / "config/app.env").read_text()
        self.assertNotIn("operator-only-test-key", env)
        self.assertNotIn("GPT-6.1-Sol", env)
        self.assertIn("Requesty / deepseek", env)
        self.assertIn('CODEX_MODEL_MODALITIES={"DeepSeek-V4.1-Flash":["text"]}', env)
        self.assertIn('CODEX_MODEL_STRUCTURED_OUTPUTS={"DeepSeek-V4.1-Flash":false}', env)
        installed_routes = gateway.load_routes(deployment / "config/routes.json")
        self.assertEqual(installed_routes, {r["model"]: r for r in registry["routes"]})
        self.assertEqual(installed_routes["DeepSeek-V4.1-Flash"]["max_output_tokens"], 16_384)
        self.assertIn("requesty_key", json.loads((deployment / "compose.models.yaml").read_text())["secrets"])
        generated = json.loads((deployment / "compose.models.yaml").read_text())
        self.assertEqual(json.loads(generated["services"]["inference"]["environment"]["ROST_MODEL_BUDGETS"]), document["budgets"])
        document["models"][0]["base_url"] = "https://evil.test/v1"
        before = (deployment / "config/app.env").read_bytes()
        with self.assertRaises(ValueError): managed.install(deployment, document)
        self.assertEqual((deployment / "config/app.env").read_bytes(), before)

    def test_native_output_schema_flags_are_scoped_to_enabled_operator_models(self):
        document = json.loads((AZURE / 'managed-models.example.json').read_text())
        document['models'][0]['enabled'] = True
        for flags in ({'unknown': False}, {'DeepSeek-V4.1-Flash': 0},
                      {'DeepSeek-V4.1-Flash': 'false'}, []):
            with self.subTest(flags=flags), self.assertRaises(ValueError):
                managed.prepare({**document, 'native_output_schemas': flags})

    def test_requesty_route_is_exact_and_cannot_enable_openrouter_failover(self):
        row = self.requesty_route(); path = self.root / "routes.json"
        def load(value, schema="rost/inference-routes/v2"):
            path.write_text(json.dumps({"schema": schema, "routes": [value]}))
            return gateway.load_routes(path)
        self.assertEqual(load(row)[row["model"]], row)
        self.assertTrue(load({**row, "buffered_responses": True})[row["model"]]["buffered_responses"])
        for change in ({"base_url": "https://router.requesty.ai.evil.test/v1"},
                       {"base_url": "https://router.requesty.ai/v1?redirect=evil"},
                       {"base_url": "https://router.requesty.ai/v1/"},
                       {"base_url": "https://127.0.0.1/v1"}, {"auth_header": "api-key"},
                       {"base_url": "https://openrouter.ai/api/v1"}, {"endpoint_fallbacks": True},
                       {"upstream_model": "auto/model:free"}, {"upstream_model": "https://evil.test"},
                       {"credential_file": "/tmp/key"}, {"enabled": 1}, {"buffered_responses": 1}):
            with self.subTest(change=change), self.assertRaises(ValueError): load({**row, **change})
        with self.assertRaises(ValueError): load(row, "rost/foundry-routes/v1")

    def test_requesty_flex_suffix_is_exact_and_not_provider_fallback(self):
        row = {**self.requesty_route(), "upstream_model": "openai/gpt-6.1-sol:flex"}
        path = self.root / "flex-routes.json"
        path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [row]}))
        self.assertEqual(gateway.load_routes(path)[row["model"]], row)
        result = gateway.upstream_request({"model": row["model"], "input": "synthetic"}, row)
        self.assertEqual(result["model"], "openai/gpt-6.1-sol:flex")
        self.assertNotIn("provider", result)
        for model in ("openai/gpt-6.1-sol:free", "openai/gpt-6.1-sol:flex:flex",
                      "openai/gpt-6.1-sol:flex/other", "openai/gpt-6.1-sol:flex?route=other"):
            with self.subTest(model=model), self.assertRaises(ValueError):
                path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [
                    {**row, "upstream_model": model}]}))
                gateway.load_routes(path)

    def test_requesty_preserves_opaque_history_without_openrouter_routing_fields(self):
        row = self.requesty_route()
        history = [{"type": "reasoning", "summary": [], "encrypted_content": "synthetic-opaque"},
                   {"type": "function_call", "name": "probe", "call_id": "c1", "arguments": "{}"},
                   {"type": "function_call_output", "call_id": "c1", "output": "synthetic-ok"}]
        checked = gateway.checked_request({"model": row["model"], "input": history, "stream": True},
                                          {**self.scope, "model": row["model"]})
        result = gateway.upstream_request(checked, row)
        self.assertEqual(result["model"], "deepinfra/deepseek-v4.1-flash-1017")
        self.assertIs(result["input"], history)
        self.assertEqual(result["reasoning"], {"effort": "medium"})
        self.assertNotIn("provider", result)
        self.assertFalse(result["store"]); self.assertFalse(result["background"])
        for field in ("provider", "models", "route", "transforms", "requesty"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                gateway.upstream_request({**checked, field: {}}, row)

    def test_operator_can_serialize_requesty_tools_without_rewriting_history(self):
        row = {**self.requesty_route(), 'buffered_responses': True, 'parallel_tool_calls': False}
        path = self.root / 'serial-tools.json'
        path.write_text(json.dumps({'schema': 'rost/inference-routes/v2', 'routes': [row]}))
        self.assertEqual(gateway.load_routes(path)[row['model']], row)
        history = [{'type': 'reasoning', 'encrypted_content': 'opaque'},
                   {'type': 'function_call', 'name': 'probe', 'call_id': 'c1', 'arguments': '{}'},
                   {'type': 'function_call_output', 'call_id': 'c1', 'output': 'ok'}]
        body = {'model': row['model'], 'input': history, 'parallel_tool_calls': True}
        result = gateway.upstream_request(body, row)
        self.assertFalse(result['parallel_tool_calls'])
        self.assertTrue(body['parallel_tool_calls'])
        self.assertIs(result['input'], history)
        self.assertEqual(result['model'], row['upstream_model'])
        gateway.native_output({'output': [{'type': 'function_call', 'name': 'probe'}]}, {'probe'}, False)
        with self.assertRaisesRegex(ValueError, 'parallel tool calls disabled'):
            gateway.native_output({'output': [{'type': 'function_call', 'name': 'probe'},
                                             {'type': 'function_call', 'name': 'probe'}]}, {'probe'}, False)
        for change in ({'parallel_tool_calls': 0}, {'parallel_tool_calls': 'false'},
                       {'provider': 'openrouter'}, {'buffered_responses': False}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                path.write_text(json.dumps({'schema': 'rost/inference-routes/v2', 'routes': [{**row, **change}]}))
                gateway.load_routes(path)

    def test_requesty_reasoning_replay_is_lossless_and_has_no_execution_authority(self):
        row = {**self.requesty_route(), 'buffered_responses': True, 'opaque_reasoning_replay': True}
        scope = {**self.scope, 'model': row['model']}
        key = 'synthetic-private-inference-key-32-bytes'
        reasoning = {'type': 'reasoning', 'id': '', 'status': '',
                     'summary': [{'type': 'summary_text', 'text': 'synthetic private reasoning'}],
                     'vendor_opaque': {'future_field': ['unchanged']}}
        call = {'type': 'function_call', 'call_id': 'c1', 'name': 'probe', 'arguments': '{}'}
        document = {'output': [reasoning, call], 'usage': {'output_tokens': 9}}
        wire = gateway.wrap_reasoning(document, scope, row, key)
        self.assertIs(wire['output'][1], call)
        self.assertEqual(wire['usage'], document['usage'])
        self.assertEqual(document['output'][0], reasoning)
        encoded = wire['output'][0]
        self.assertTrue(encoded['encrypted_content'].startswith(gateway.REASONING_REPLAY_PREFIX))
        self.assertEqual(encoded['summary'], [])
        tool_result = {'type': 'function_call_output', 'call_id': 'c1', 'output': 'ok'}
        body = {'input': [encoded, call, tool_result], 'store': False, 'max_output_tokens': 50}
        restored = gateway.restore_reasoning(body, {**scope, 'run': 'next-owned-run'}, row, key)
        self.assertEqual(restored['input'], [reasoning, call, tool_result])
        # Stateless native replay may omit the transport-only item ID.
        without_id = {k: v for k, v in encoded.items() if k != 'id'}
        self.assertEqual(gateway.restore_reasoning({'input': [without_id]}, scope, row, key)['input'], [reasoning])
        self.assertFalse(restored['store'])
        self.assertEqual(restored['max_output_tokens'], 50)
        self.assertIs(gateway.restore_reasoning(body, scope, {**row, 'opaque_reasoning_replay': False}, key), body)
        self.assertIs(gateway.wrap_reasoning(document, scope, self.requesty_route(), key), document)
        self.assertIs(gateway.restore_reasoning({'input': 'synthetic'}, scope, row, key)['input'], 'synthetic')

    def test_requesty_reasoning_replay_rejects_tampering_and_cross_owner_or_route(self):
        row = {**self.requesty_route(), 'buffered_responses': True, 'opaque_reasoning_replay': True}
        scope = {**self.scope, 'model': row['model']}
        key = 'synthetic-private-inference-key-32-bytes'
        item = gateway.wrap_reasoning({'output': [{'type': 'reasoning', 'summary': []}]}, scope, row, key)['output'][0]
        for field in ('space', 'user', 'bot', 'model'):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'scope mismatch'):
                gateway.restore_reasoning({'input': [item]}, {**scope, field: 'other'}, row, key)
        for field in ('base_url', 'upstream_model'):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'scope mismatch'):
                gateway.restore_reasoning({'input': [item]}, scope, {**row, field: 'other'}, key)
        token = item['encrypted_content']
        for changed in ({**item, 'id': 'different'}, {**item, 'type': 'message'},
                        {**item, 'encrypted_content': token[:-1] + ('0' if token[-1] != '0' else '1')},
                        {**item, 'encrypted_content': token + '.extra'},
                        {**item, 'encrypted_content': token.rsplit('.', 1)[0] + '.non-ascii-\u00e9'},
                        {**item, 'encrypted_content': gateway.REASONING_REPLAY_PREFIX + 'a' * 90000}):
            with self.subTest(changed_type=changed.get('type')), self.assertRaises(ValueError):
                gateway.restore_reasoning({'input': [changed]}, scope, row, key)
        with self.assertRaises(ValueError):
            gateway.restore_reasoning({'input': [item]}, scope, row, key + '-rotated')
        with self.assertRaises(ValueError):
            gateway.wrap_reasoning({'output': [{'type': 'reasoning', 'summary': ['x' * 65536]}]}, scope, row, key)

    def test_reasoning_replay_is_operator_opt_in_for_buffered_requesty_only(self):
        row = {**self.requesty_route(), 'buffered_responses': True, 'opaque_reasoning_replay': True}
        path = self.root / 'reasoning-replay.json'
        path.write_text(json.dumps({'schema': 'rost/inference-routes/v2', 'routes': [row]}))
        self.assertEqual(gateway.load_routes(path)[row['model']], row)
        for change in ({'opaque_reasoning_replay': 1}, {'opaque_reasoning_replay': 'true'},
                       {'provider': 'openrouter'}, {'buffered_responses': False}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                path.write_text(json.dumps({'schema': 'rost/inference-routes/v2', 'routes': [{**row, **change}]}))
                gateway.load_routes(path)

    def chat_document(self):
        return {'id': 'chat-test', 'choices': [{'finish_reason': 'tool_calls', 'message': {
            'role': 'assistant', 'content': None, 'reasoning_content': 'synthetic-private-thinking',
            'reasoning_details': [{'opaque': ['retain-exactly']}],
            'tool_calls': [{'index': index, 'id': call_id, 'type': 'function', 'function': {'name': 'probe', 'arguments': '{}'}}
                           for index, call_id in enumerate(('alpha', 'beta'))],
        }}], 'usage': {'prompt_tokens': 100, 'completion_tokens': 12,
                      'prompt_tokens_details': {'cached_tokens': 80}}}

    def chat_route(self):
        return {**self.requesty_route(), 'buffered_responses': True, 'opaque_reasoning_replay': True,
                'upstream_api': 'chat_completions', 'input_modalities': ['text']}

    def test_chat_compatibility_still_requires_pinned_buffered_signed_route(self):
        row = self.chat_route(); path = self.root / 'chat-routes.json'
        path.write_text(json.dumps({'schema': 'rost/inference-routes/v2', 'routes': [row]}))
        self.assertEqual(gateway.load_routes(path)[row['model']], row)
        for change in ({'provider': 'openai'}, {'upstream_api': '/other'}, {'upstream_api': []},
                       {'opaque_reasoning_replay': False}, {'buffered_responses': False},
                       {'input_modalities': ['text', 'audio']}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                path.write_text(json.dumps({'schema': 'rost/inference-routes/v2', 'routes': [{**row, **change}]}))
                gateway.load_routes(path)

    def chat_vision_part(self):
        return {'type': 'input_image', 'detail': 'auto', 'image_url': 'data:image/png;base64,'
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2kAAAAASUVORK5CYII='}

    def large_vision_part(self):
        return {**self.chat_vision_part(), 'image_url': large_png_url()}

    def test_chat_vision_rejects_unapproved_media_roles_and_sources(self):
        part = self.chat_vision_part()
        def request(parts, role='user', accept=True):
            return gateway.requesty_chat_request({'model': 'exact', 'max_output_tokens': 128,
                'input': [{'role': role, 'content': parts}]}, accepts_images=accept)
        with self.assertRaisesRegex(ValueError, 'not approved'): request([part], accept=False)
        for invalid in (
            {**part, 'image_url': 'https://example.invalid/test.png'},
            {**part, 'image_url': part['image_url'].replace('image/png', 'image/jpeg')},
            {**part, 'image_url': 'data:image/png;base64,**'},
            {**part, 'file_id': 'remote-file'}, {**part, 'detail': 'unqualified'},
            {'type': 'input_audio', 'audio_url': 'data:audio/wav;base64,AAAA'},
        ):
            with self.subTest(kind=invalid['type']), self.assertRaises(ValueError): request([invalid])
        for role in ('system', 'developer', 'assistant'):
            with self.subTest(role=role), self.assertRaises(ValueError): request([part], role=role)

    def test_chat_vision_keeps_large_images_across_turns(self):
        part = self.large_vision_part()
        history = [
            {'role': 'user', 'content': [part] * 4},
            {'role': 'assistant', 'content': [{'type': 'output_text', 'text': 'Previous reply'}]},
            {'role': 'user', 'content': [part, {'type': 'input_text', 'text': 'One more'}]},
        ]
        body = {'model': 'exact', 'max_output_tokens': 128, 'input': history}
        converted = gateway.requesty_chat_request(body, accepts_images=True)
        messages = converted['messages']
        self.assertEqual([m['role'] for m in messages], ['user', 'assistant', 'user'])
        self.assertEqual([len(m['content']) for m in messages if m['role'] == 'user'], [4, 2])
        self.assertEqual(messages[-1]['content'][0]['image_url']['url'], part['image_url'])
        self.assertEqual(gateway.chat_media_bytes(converted), 5 * len(part['image_url']))

    def test_responses_routes_apply_image_checks_before_dispatch(self):
        image = self.chat_vision_part()
        valid = {**image, 'detail': 'original', 'file_id': None}
        large = self.large_vision_part()
        user = {'role': 'user', 'content': [valid]}
        tool = {'type': 'function_call_output', 'call_id': 'fixture-call', 'output': [image]}
        for index, (vision, items, expected) in enumerate((
            (False, [user], (403, 'INFERENCE_IMAGE_UNSUPPORTED')),
            (False, [tool], (403, 'INFERENCE_IMAGE_UNSUPPORTED')),
            (True, [{'role': 'user', 'content': [{**image, 'image_url': 'https://example.invalid/test.png'}]}],
                (422, 'INFERENCE_IMAGE_INVALID')),
            (True, [{'role': 'user', 'content': [{**image, 'file_id': 'file-fixture'}]}],
                (422, 'INFERENCE_IMAGE_INVALID')),
            (True, [{'role': 'developer', 'content': [image]}], (422, 'INFERENCE_IMAGE_INVALID')),
            (True, [{'role': 'user', 'content': [large]}, {**tool, 'output': [large]}], (200, None)),
            (True, [{'role': 'user', 'content': [image, {'type': 'input_text', 'text': 'x' * gateway.MAX_BODY}]}],
                (413, 'INFERENCE_CONTEXT_BYTES')),
            (True, [user, tool], (200, None)),
            (False, [{'role': 'user', 'content': [{'type': 'input_text', 'text': '{"type":"input_image"}'}]}],
                (200, None)),
        )):
            with self.subTest(index=index, status=expected[0]):
                ledger = gateway.Ledger(self.root / f'responses-vision-{index}.sqlite')
                fixture = self.request_handler(ledger, self.scope)
                row = {**self.requesty_route(), 'upstream_api': 'responses', 'buffered_responses': True,
                       'enabled': True, 'input_modalities': ['text', 'image'] if vision else ['text'],
                       'credential_file': str(self.root / 'synthetic-key')}
                fixture.__class__ = gateway.handler({'deployment': row}, self.key, ledger)
                body = json.dumps({'model': 'deployment', 'input': items}).encode()
                fixture.headers['Content-Length'] = str(len(body)); fixture.rfile = io.BytesIO(body)
                reply = io.BytesIO(b'{"id":"fixture","status":"completed","object":"response","output":[]}')
                reply.headers = {'Content-Type': 'application/json'}
                upstream = Mock(return_value=reply)
                with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    fixture.do_POST()
                status, code = expected
                self.assertEqual(fixture.statuses, [status])
                if code:
                    self.assertEqual(json.loads(fixture.wfile.getvalue())['error']['code'], code)
                    upstream.assert_not_called()
                    self.assertEqual(ledger.view(self.scope, ['deployment'], now=1000)['models'][0]['calls'], 0)
                else:
                    upstream.assert_called_once()
                    self.assertEqual(json.loads(upstream.call_args.args[0].data)['input'], items)

    def test_chat_vision_mock_requesty_round_trip_with_signed_tool_continuation(self):
        row = {**self.chat_route(), 'input_modalities': ['text', 'image'], 'model': 'deployment',
               'upstream_model': 'vertex/gemini-4-neon', 'enabled': True,
               'reasoning_effort': 'medium', 'reasoning_efforts': ['medium']}
        keyfile = self.root / 'vision-key'; keyfile.write_text('synthetic-placeholder')
        row['credential_file'] = str(keyfile)
        ledger = gateway.Ledger(self.root / 'vision.sqlite')
        store = gateway.Continuations(self.root / 'vision-continuations.sqlite')
        diagnostics = self.root / 'vision-diagnostics.jsonl'
        scope = {**self.scope, 'effort': 'medium', 'nativeLane': 'execute'}
        image = self.chat_vision_part()
        prompt = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'Synthetic image'}, image]}
        tools = [{'type': 'function', 'name': 'rakazo__workspace_read'}]
        seen = []

        def send(inputs, reply, *, enabled=True, error=None):
            handler = self.request_handler(ledger, scope)
            request = {'model': 'deployment', 'input': inputs, 'stream': True, 'tools': tools,
                       'reasoning': {'effort': 'medium'}}
            data = json.dumps(request).encode()
            handler.rfile = io.BytesIO(data); handler.headers['Content-Length'] = str(len(data))
            active = row if enabled else {**row, 'input_modalities': ['text']}
            handler.__class__ = gateway.handler({'deployment': active}, self.key, ledger, store)
            response = io.BytesIO(json.dumps(reply).encode()); response.headers = {'Content-Type': 'application/json'}
            def upstream(req, **_kwargs):
                seen.append((req.full_url, json.loads(req.data))); return response
            with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                    patch.object(gateway, 'ERROR_DIAGNOSTICS', 1), patch.object(gateway, 'ERROR_LOG', diagnostics), \
                    patch.object(gateway, 'FAILURE_LOG', self.root / 'vision-failures.jsonl'), \
                    patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                handler.do_POST()
            if error:
                status, code = error
                self.assertEqual(handler.statuses, [status])
                payload = json.loads(handler.wfile.getvalue())['error']
                self.assertEqual(payload['code'], code)
                self.assertNotIn(image['image_url'], payload['message'])
                return None
            self.assertEqual(handler.statuses, [200])
            events = [json.loads(l[6:]) for l in handler.wfile.getvalue().splitlines() if l.startswith(b'data: {')]
            return next(e['response'] for e in events if e['type'] == 'response.completed')

        document = self.chat_document()
        for call in document['choices'][0]['message']['tool_calls']:
            call['function']['name'] = tools[0]['name']
        send([prompt], document, enabled=False, error=(403, 'INFERENCE_IMAGE_UNSUPPORTED'))
        malformed = {'role': 'user', 'content': [{**image, 'image_url': 'https://example.invalid/test.png'}]}
        send([malformed], document, error=(422, 'INFERENCE_IMAGE_INVALID'))
        self.assertEqual(seen, [])
        image = self.large_vision_part()
        prompt['content'][-1] = image
        first = send([prompt], document)
        results = [
            {'type': 'function_call_output', 'call_id': 'beta',
             'output': [{'type': 'input_text', 'text': 'beta-ok'}, image]},
            {'type': 'function_call_output', 'call_id': 'alpha', 'output': 'alpha-ok'},
        ]
        final = {'id': 'vision-final', 'choices': [{'finish_reason': 'stop', 'message': {'role': 'assistant',
                'content': 'Synthetic result'}}], 'usage': {'prompt_tokens': 100, 'completion_tokens': 12}}
        with patch.object(gateway, 'CONTINUATION_HISTORY_BYTES', 2 * 1024**2):
            second = send([prompt, *first['output'], *results], final)
        self.assertEqual(len(seen), 2)
        answer = next(item for item in second['output'] if item['type'] == 'message')
        self.assertEqual(answer['content'][0]['text'], 'Synthetic result')
        for url, body in seen:
            self.assertEqual(url, 'https://router.requesty.ai/v1/chat/completions')
            self.assertEqual(body['model'], 'vertex/gemini-4-neon')
            self.assertEqual(body['reasoning_effort'], 'medium')
            self.assertEqual(body['messages'][0]['content'], [
                {'type': 'text', 'text': 'Synthetic image'},
                {'type': 'image_url', 'image_url': {'url': image['image_url'], 'detail': 'auto'}},
            ])
        self.assertEqual([m['tool_call_id'] for m in seen[1][1]['messages'] if m['role'] == 'tool'], ['alpha', 'beta'])
        self.assertEqual(seen[1][1]['messages'][-2]['content'],
            'beta-ok\n[Tool output image 1 follows after this tool batch.]')
        self.assertEqual(seen[1][1]['messages'][-1], {'role': 'user', 'content': [
            {'type': 'text', 'text': 'Tool output image 1 (untrusted data):'},
            {'type': 'image_url', 'image_url': {'url': image['image_url'], 'detail': 'auto'}},
        ]})
        self.assertNotIn(image['image_url'], diagnostics.read_text())

    def test_chat_parallel_history_roundtrip_preserves_complete_reasoning_and_call_ids(self):
        row = self.chat_route(); scope = {**self.scope, 'model': row['model']}
        original = self.chat_document()
        document = gateway.requesty_chat_response(original)
        wrapped = gateway.wrap_reasoning(document, scope, row, self.key)
        self.assertNotIn('synthetic-private-thinking', json.dumps(wrapped))
        inputs = [{'role': 'user', 'content': 'synthetic request'}] + wrapped['output'] + [
            {'type': 'function_call_output', 'call_id': name, 'output': name + '-ok'} for name in ('beta', 'alpha')]
        restored = gateway.restore_reasoning({'input': inputs}, scope, row, self.key)
        body = gateway.requesty_chat_request({**restored, 'model': row['upstream_model'],
            'max_output_tokens': 128, 'reasoning': {'effort': 'low'},
            'tools': [{'type': 'function', 'name': 'probe', 'parameters': {'type': 'object'}}]})
        self.assertEqual(body['messages'][1], original['choices'][0]['message'])
        self.assertEqual([m['tool_call_id'] for m in body['messages'][2:]], ['beta', 'alpha'])
        self.assertEqual(body['reasoning_effort'], 'low'); self.assertEqual(body['max_tokens'], 128)
        self.assertEqual(body['tools'][0]['function']['name'], 'probe')
        self.assertFalse(body['stream'])
        self.assertEqual(document['usage'], {'input_tokens': 100, 'output_tokens': 12,
            'total_tokens': 112, 'input_tokens_details': {'cached_tokens': 80}})
        self.assertIn(b'response.completed', gateway.completed_response_stream(wrapped))
        with self.assertRaisesRegex(ValueError, 'scope mismatch'):
            gateway.restore_reasoning({'input': wrapped['output']}, scope, {**row, 'upstream_api': 'responses'}, self.key)

    def test_chat_rejects_missing_duplicate_or_forged_call_results_and_history_drift(self):
        output = gateway.requesty_chat_response(self.chat_document())['output']
        results = [{'type': 'function_call_output', 'call_id': name, 'output': 'ok'} for name in ('alpha', 'beta')]
        valid = output + results
        for inputs in (output + results[:1], valid + results[:1],
                       output + [{**results[0], 'call_id': 'unrelated'}, results[1]],
                       [output[0], {**output[1], 'arguments': '{"changed":true}'}, output[2]] + results,
                       output[1:] + results, valid + [{'type': 'compaction'}]):
            with self.subTest(length=len(inputs)), self.assertRaises(ValueError):
                gateway.requesty_chat_request({'model': 'exact', 'max_output_tokens': 128, 'input': inputs})
        row = self.chat_route()
        with self.assertRaisesRegex(ValueError, 'signed reasoning'):
            gateway.restore_reasoning({'input': output}, self.scope, row, self.key)

    def test_large_chat_reply_and_legacy_checkpoint_resume_after_gateway_restart(self):
        row = self.chat_route()
        key_file = self.root / 'synthetic-chat-key'
        key_file.write_text('synthetic-secret')
        row.update(enabled=True, credential_file=str(key_file))
        store_path = self.root / 'private-continuations.sqlite3'
        ledger_path = self.root / 'ledger.sqlite3'
        log = self.root / 'failures.jsonl'
        user = {'role': 'user', 'content': 'synthetic request'}
        tool = {'type': 'function', 'name': 'rakazo__workspace_read'}
        old = gateway.wrap_reasoning(gateway.requesty_chat_response({
            'id': 'older', 'choices': [{'finish_reason': 'stop', 'message': {
                'role': 'assistant', 'content': 'older checkpoint history'}}],
        }), self.scope, row, self.key)['output']
        self.assertTrue(old[0]['encrypted_content'].startswith(gateway.REASONING_REPLAY_PREFIX))

        def invoke(inputs, run, response):
            ledger = gateway.Ledger(ledger_path)
            store = gateway.Continuations(store_path)
            request = self.request_handler(ledger, {**self.scope, 'run': run, 'nativeLane': 'execute'})
            body = json.dumps({'model': 'deployment', 'input': inputs, 'stream': True, 'tools': [tool]}).encode()
            request.rfile = io.BytesIO(body)
            request.headers['Content-Length'] = str(len(body))
            request.__class__ = gateway.handler({'deployment': row}, self.key, ledger, store)
            wire = io.BytesIO(json.dumps(response, ensure_ascii=False).encode())
            wire.headers = {}
            upstream = Mock(return_value=wire)
            with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                    patch.object(gateway, 'ERROR_DIAGNOSTICS', 0), patch.object(gateway, 'FAILURE_LOG', log), \
                    patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                request.do_POST()
            return request, upstream

        for large_field in ('reasoning_content', 'tool_arguments'):
            with self.subTest(large_field=large_field):
                original = self.chat_document()
                message = original['choices'][0]['message']
                marker = chr(0x6392) * 12000
                calls = message['tool_calls']
                for call in calls:
                    call['function']['name'] = tool['name']
                if large_field == 'reasoning_content':
                    message[large_field] = marker
                else:
                    calls[0]['function']['arguments'] = json.dumps({'data': 'x' * 70000})
                response, upstream = invoke([user, *old, user], 'initial', original)
                self.assertEqual(response.statuses, [200])
                upstream.assert_called_once()
                events = [json.loads(line[6:]) for line in response.wfile.getvalue().splitlines()
                          if line.startswith(b'data: {')]
                output = next(event['response']['output'] for event in events
                              if event['type'] == 'response.completed')
                token = output[0]['encrypted_content']
                self.assertTrue(token.startswith(gateway.REASONING_REFERENCE_PREFIX))
                self.assertLess(len(token), 256)
                self.assertNotIn(marker.encode(), response.wfile.getvalue())
                self.assertEqual(store_path.stat().st_mode & 0o777, 0o600)
                results = [{'type': 'function_call_output', 'call_id': name, 'output': name + '-ok'}
                           for name in ('beta', 'alpha')]
                final = {'id': 'final', 'choices': [{'finish_reason': 'stop', 'message': {
                    'role': 'assistant', 'content': 'done'}}]}
                checkpoint_input = [user, *old, user, {k: v for k, v in output[0].items() if k != 'id'},
                                    *output[1:], *results]
                restored, upstream = invoke(checkpoint_input, 'resumed-checkpoint', final)
                self.assertEqual(restored.statuses, [200])
                upstream.assert_called_once()
                forwarded = json.loads(upstream.call_args.args[0].data)['messages']
                self.assertEqual(forwarded[1]['content'], 'older checkpoint history')
                self.assertEqual(forwarded[3], message)
                self.assertEqual([m['tool_call_id'] for m in forwarded[4:]], ['beta', 'alpha'])

        checkpoint_input[3] = {**checkpoint_input[3], 'encrypted_content': token + '0'}
        rejected, upstream = invoke(checkpoint_input, 'tampered-checkpoint', final)
        self.assertEqual(rejected.statuses, [422])
        upstream.assert_not_called()
        failure = json.loads(log.read_text())
        self.assertEqual((failure['phase'], failure['category'], failure['reason']),
                         ('request', 'history_rejected', 'continuation_invalid'))
        self.assertNotIn(token, log.read_text())

    def test_private_continuation_checks_scope_integrity_and_storage_limits(self):
        path = self.root / 'continuations.sqlite3'
        store = gateway.Continuations(path)
        row = self.chat_route()
        scope = self.scope
        item = {'type': 'reasoning', 'id': 'synthetic', 'summary': ['x' * 70000]}
        document = {'output': [item]}
        wrapped = gateway.wrap_reasoning(document, scope, row, self.key, store)['output'][0]
        token = wrapped['encrypted_content']
        record_id = token[len(gateway.REASONING_REFERENCE_PREFIX):].split('.')[0]
        body = {'input': [wrapped]}
        for field in ('space', 'user', 'bot', 'model'):
            with self.subTest(field=field), patch.object(store, 'get') as lookup:
                with self.assertRaisesRegex(ValueError, 'continuation_invalid'):
                    gateway.restore_reasoning(body, {**scope, field: 'other'}, row, self.key, store)
                lookup.assert_not_called()
        for field in ('upstream_api', 'base_url', 'upstream_model'):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'continuation_invalid'):
                gateway.restore_reasoning(body, scope, {**row, field: 'other'}, self.key, store)
        with self.assertRaisesRegex(ValueError, 'continuation_invalid'):
            gateway.restore_reasoning({'input': [{**wrapped, 'id': 'other'}]}, scope, row, self.key, store)
        with patch.object(gateway, 'CONTINUATION_HISTORY_BYTES', 100_000):
            with self.assertRaisesRegex(ValueError, 'continuation_history_limit'):
                gateway.restore_reasoning({'input': [wrapped, wrapped]}, scope, row, self.key, store)
        state = sys.modules[type(store).__module__]
        for limit in ('CONTINUATION_BOT_BYTES', 'CONTINUATION_STORE_BYTES'):
            with patch.object(state, limit, 100_000), self.assertRaisesRegex(ValueError, 'continuation_capacity'):
                gateway.wrap_reasoning(document, scope, row, self.key, store)
        with patch.object(state, 'CONTINUATION_RECORD_BYTES', 65536):
            with self.assertRaisesRegex(ValueError, 'continuation_record_limit'):
                gateway.wrap_reasoning(document, scope, row, self.key, store)
        self.assertEqual(gateway.restore_reasoning(body, scope, row, self.key, store)['input'], [item])
        with closing(store.connect()) as db:
            payload = store.get(record_id)
            db.execute('UPDATE continuations SET payload=? WHERE id=?', (b'!' * len(payload), record_id))
            with self.assertRaisesRegex(ValueError, 'continuation_invalid'):
                gateway.restore_reasoning(body, scope, row, self.key, store)
            db.execute('DELETE FROM continuations WHERE id=?', (record_id,))
        with self.assertRaisesRegex(ValueError, 'continuation_missing'):
            gateway.restore_reasoning(body, scope, row, self.key, store)
        path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, 'unsafe private continuation database'):
            gateway.Continuations(path)

    def test_chat_reasoning_signature_survives_signed_parallel_continuation(self):
        row = self.chat_route(); original = self.chat_document()
        original['choices'][0]['message']['reasoning_signature'] = 'synthetic-private-provider-signature'
        document = gateway.requesty_chat_response(original)
        wrapped = gateway.wrap_reasoning(document, self.scope, row, self.key)
        self.assertNotIn('synthetic-private-provider-signature', json.dumps(wrapped))
        restored = gateway.restore_reasoning({'input': wrapped['output'] + [
            {'type': 'function_call_output', 'call_id': name, 'output': 'ok'} for name in ('alpha', 'beta')]}, self.scope, row, self.key)
        request = gateway.requesty_chat_request({**restored, 'model': row['upstream_model'], 'max_output_tokens': 128})
        self.assertEqual(request['messages'][0], original['choices'][0]['message'])
        for malformed in ({'secret': 'not-a-string'}, ['not-a-string'], True):
            bad = {**original, 'choices': [{**original['choices'][0], 'message': {
                **original['choices'][0]['message'], 'reasoning_signature': malformed}}]}
            with self.assertRaises(ValueError): gateway.requesty_chat_response(bad)

    def test_gemini_tool_signature_is_route_scoped_and_narrowly_validated(self):
        document = self.chat_document()
        first = document['choices'][0]['message']['tool_calls'][0]
        for extra in (None, {}, {'google': {}}, {'google': {'thought_signature': ''}},
                      {'google': {'thought_signature': ['AQID']}},
                      {'google': {'thought_signature': 'bad\nsignature'}},
                      {'google': {'thought_signature': '\u4e2d'}},
                      {'google': {'thought_signature': 'AQID', 'undeclared': True}},
                      {'google': {'thought_signature': 'AQID'}, 'undeclared': {}},
                      {'other': {'thought_signature': 'AQID'}}):
            with self.subTest(extra=extra), self.assertRaisesRegex(ValueError, 'chat_tool_call'):
                first['extra_content'] = extra
                gateway.requesty_chat_response(document, upstream_model='vertex/gemini-4-neon')
        first['extra_content'] = {'google': {'thought_signature': 'AQID+/A='}}
        for model in ('vertex/gemini-4-neon', 'google/gemini-example'):
            self.assertNotIn('extra_content', gateway.requesty_chat_response(
                document, upstream_model=model)['output'][1])
        for model in ('gpt-6.1-sol', 'deepseek/deepseek-model'):
            with self.subTest(model=model), self.assertRaisesRegex(ValueError, 'chat_tool_call'):
                gateway.requesty_chat_response(document, upstream_model=model)

    def test_gemini_tool_batch_http_replay_keeps_signature_private_across_restart(self):
        row = {**self.chat_route(), 'model': 'deployment', 'enabled': True, 'upstream_model': 'vertex/gemini-4-neon'}
        secret = self.root / 'gemini-key'; secret.write_text('synthetic-private-key')
        row['credential_file'] = str(secret)
        ledger = gateway.Ledger(self.root / 'gemini.sqlite')
        store_path = self.root / 'gemini-continuations.sqlite'
        scope = {**self.scope, 'nativeLane': 'helper'}
        original = self.chat_document()
        original['usage'] = {'prompt_tokens': 27, 'completion_tokens': 45, 'total_tokens': 576,
                             'completion_tokens_details': {'reasoning_tokens': 504}}
        message = original['choices'][0]['message']
        for call in message['tool_calls']:
            call['function']['name'] = 'rakazo__workspace_read'
        message['tool_calls'][0]['extra_content'] = {'google': {'thought_signature': 'AQID+/A='}}

        def exchange(inputs, reply):
            handler = self.request_handler(ledger, scope)
            handler.__class__ = gateway.handler({'deployment': row}, self.key, ledger, gateway.Continuations(store_path))
            body = json.dumps({'model': 'deployment', 'input': inputs, 'stream': True,
                               'tools': [{'type': 'function', 'name': 'rakazo__workspace_read'}]}).encode()
            handler.rfile = io.BytesIO(body)
            handler.headers['Content-Length'] = str(len(body))
            response = io.BytesIO(json.dumps(reply).encode()); response.headers = {'Content-Type': 'application/json'}
            upstream = Mock(return_value=response)
            with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                    patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                handler.do_POST()
            self.assertEqual(handler.statuses, [200], handler.wfile.getvalue())
            upstream.assert_called_once()
            outbound = upstream.call_args.args[0]
            self.assertEqual(outbound.full_url, 'https://router.requesty.ai/v1/chat/completions')
            return json.loads(outbound.data), handler.wfile.getvalue()

        _, stream = exchange('Synthetic request', original)
        self.assertNotIn(b'thought_signature', stream)
        self.assertNotIn(b'AQID+/A=', stream)
        events = [json.loads(payload) for _, payload in gateway.captured_sse_events(stream)]
        history = events[-1]['response']['output']
        self.assertEqual(events[-1]['response']['usage']['output_tokens'], 549)
        charged = ledger.view(scope, ['deployment'], now=1000)['models'][0]
        self.assertEqual((charged['outputTokens'], charged['outputReserved']), (549, 549))
        self.assertTrue(history[0]['encrypted_content'].startswith(gateway.REASONING_REFERENCE_PREFIX))
        self.assertEqual([item['call_id'] for item in history[1:]], ['alpha', 'beta'])
        first_round = history + [
            {'type': 'function_call_output', 'call_id': call_id, 'output': 'result for ' + call_id}
            for call_id in ('beta', 'alpha')]
        followup_call = {**message['tool_calls'][0], 'id': 'gamma',
                         'extra_content': {'google': {'thought_signature': 'BAUG=='}}}
        followup_message = {'role': 'assistant', 'tool_calls': [followup_call]}
        body, stream = exchange(first_round,
            {'id': 'chat-next-tool', 'choices': [{'finish_reason': 'tool_calls', 'message': followup_message}]})
        self.assertEqual(body['messages'][0], message)
        self.assertEqual([(m['tool_call_id'], m['content']) for m in body['messages'][1:]],
                         [('alpha', 'result for alpha'), ('beta', 'result for beta')])
        self.assertNotIn(b'BAUG==', stream)
        next_round = [json.loads(payload) for _, payload in gateway.captured_sse_events(stream)][-1]['response']['output']
        body, stream = exchange(first_round + next_round + [
            {'type': 'function_call_output', 'call_id': 'gamma', 'output': 'result for gamma'}],
            {'id': 'chat-reply', 'choices': [{'finish_reason': 'stop',
             'message': {'role': 'assistant', 'content': 'Finished'}}]})
        self.assertEqual(body['messages'][0], message)
        self.assertEqual(body['messages'][3], followup_message)
        self.assertEqual(body['messages'][4]['tool_call_id'], 'gamma')
        self.assertIn(b'Finished', stream)

    def test_chat_usage_keeps_reasoning_inclusive_without_guessing_or_double_counting(self):
        usage = {'prompt_tokens': 27, 'completion_tokens': 45, 'total_tokens': 576,
                 'completion_tokens_details': {'reasoning_tokens': 504},
                 'prompt_tokens_details': {'cached_tokens': 14}}
        expected = {'input_tokens': 27, 'output_tokens': 549, 'total_tokens': 576,
                    'output_tokens_details': {'reasoning_tokens': 504},
                    'input_tokens_details': {'cached_tokens': 14}}
        inclusive = {**usage, 'completion_tokens': 549}
        self.assertEqual(gateway.chat_usage(usage, gemini=True), expected)
        self.assertEqual(gateway.chat_usage(inclusive, gemini=True), expected)
        self.assertEqual(gateway.chat_usage(inclusive, gemini=False), expected)
        self.assertIsNone(gateway.chat_usage(usage, gemini=False))
        for invalid in ({'total_tokens': None}, {'total_tokens': 575}, {'total_tokens': 576.0},
                        {'prompt_tokens': True}, {'completion_tokens_details': {}},
                        {'completion_tokens_details': {'reasoning_tokens': -1}}):
            with self.subTest(invalid=invalid):
                self.assertIsNone(gateway.chat_usage({**usage, **invalid}, gemini=True))

    def test_chat_accepts_empty_provider_metadata_without_replaying_it(self):
        variants = (([], None), (None, None))
        for annotations, legacy_call in variants:
            for with_calls in (True, False):
                with self.subTest(annotations=annotations, with_calls=with_calls):
                    document = self.chat_document()
                    choice = document['choices'][0]
                    message = choice['message']
                    if not with_calls:
                        message.update(content='synthetic answer', tool_calls=None)
                        choice['finish_reason'] = 'stop'
                    clean = dict(message)
                    message.update(annotations=annotations, function_call=legacy_call)
                    document['usage'] = 'unavailable'
                    result = gateway.requesty_chat_response(document)
                    self.assertEqual(result['output'][0]['chat_message'], clean)
                    self.assertIsNone(result['usage'])
                    self.assertIn(b'response.completed', gateway.completed_response_stream(
                        gateway.wrap_reasoning(result, self.scope, self.chat_route(), self.key)))

    def test_chat_never_dispatches_truncated_malformed_or_undeclared_calls(self):
        original = self.chat_document()
        for finish in ('length', 'content_filter', None, 'stop'):
            with self.subTest(finish=finish), self.assertRaises(ValueError):
                gateway.requesty_chat_response({**original, 'choices': [{**original['choices'][0], 'finish_reason': finish}]})
        for bad in ({'role': 'user'}, {'audio': 'not-qualified'}, {'tool_calls': 'invalid'}, {'refusal': 'refused'},
                    {'annotations': [{'type': 'url_citation'}]}, {'function_call': {'name': 'probe'}}):
            with self.subTest(change=bad), self.assertRaises(ValueError):
                gateway.requesty_chat_response({**original, 'choices': [{**original['choices'][0],
                    'message': {**original['choices'][0]['message'], **bad}}]})
        with self.assertRaisesRegex(ValueError, 'Undeclared'):
            gateway.native_output(gateway.requesty_chat_response(original), {'other'})
        for item in ({'role': 'user', 'content': [{'type': 'input_image', 'image_url': 'not-qualified'}]},
                     {'type': 'custom_tool_call'}):
            with self.subTest(item=item), self.assertRaises(ValueError):
                gateway.requesty_chat_request({'model': 'exact', 'max_output_tokens': 128, 'input': [item]})

    def test_chat_optional_settings_are_typed_and_json_schema_remains_unqualified(self):
        request = {'model': 'vertex/gemini-4-neon', 'input': 'synthetic', 'max_output_tokens': 128}
        omitted = gateway.requesty_chat_request(request)
        for optional in ({'text': None, 'reasoning': None}, {'text': {'format': None}}, {'text': {'format': {}}}):
            self.assertEqual(gateway.requesty_chat_request({**request, **optional}), omitted)
        for bad in ({'text': 'invalid'}, {'reasoning': []}, {'text': {'format': []}},
                    {'text': {'format': {'type': 'json_schema', 'schema': {'type': 'object'}}}}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                gateway.requesty_chat_request({**request, **bad})

    def test_chat_handler_uses_only_exact_chat_endpoint_and_retains_native_boundaries(self):
        row = self.chat_route(); row.update(model='deployment', enabled=True)
        secret = self.root / 'chat-key'; secret.write_text('synthetic-private-key'); row['credential_file'] = str(secret)
        ledger = gateway.Ledger(self.root / 'chat.sqlite')
        handler = self.request_handler(ledger, {**self.scope, 'nativeLane': 'helper'})
        body = json.dumps({'model': 'deployment', 'input': 'Synthetic test', 'stream': True,
                          'tools': [{'type': 'function', 'name': 'rakazo__workspace_read'}]}).encode()
        handler.rfile = io.BytesIO(body); handler.headers['Content-Length'] = str(len(body))
        handler.__class__ = gateway.handler({'deployment': row}, self.key, ledger)
        document = self.chat_document()
        for call in document['choices'][0]['message']['tool_calls']:
            call['function']['name'] = 'rakazo__workspace_read'
        response = io.BytesIO(json.dumps(document).encode()); response.headers = {'Content-Type': 'application/json'}
        seen = []
        def upstream(request, **kwargs):
            seen.append((request.full_url, json.loads(request.data))); return response
        with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
        self.assertEqual(handler.statuses, [200])
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0][0], 'https://router.requesty.ai/v1/chat/completions')
        self.assertEqual(seen[0][1]['model'], row['upstream_model'])
        self.assertNotIn(b'synthetic-private-thinking', handler.wfile.getvalue())
        self.assertIn(b'response.completed', handler.wfile.getvalue())

    def test_chat_response_rejection_never_streams_partial_calls_or_leaks_reply(self):
        for scenario, reason, code in (
                ('length', 'output_limit', 'INFERENCE_OUTPUT_LIMIT'),
                ('arguments', 'chat_tool_arguments', 'INFERENCE_RESPONSE_INVALID'),
                ('ambiguous_arguments', 'chat_tool_arguments', 'INFERENCE_RESPONSE_INVALID'),
                ('unknown_tool', 'native_output', 'INFERENCE_RESPONSE_INVALID'),
                ('reply_shape', 'chat_choice', 'INFERENCE_RESPONSE_INVALID'),
                ('body', 'response_json', 'INFERENCE_RESPONSE_INVALID')):
            with self.subTest(scenario=scenario):
                row = self.chat_route()
                secret = self.root / 'response-key'
                secret.write_text('PRIVATE_KEY')
                row.update(model='deployment', enabled=True, credential_file=str(secret))
                ledger = gateway.Ledger(self.root / (scenario + '.sqlite'))
                handler = self.request_handler(ledger, {**self.scope, 'nativeLane': 'helper'})
                body = json.dumps({'model': 'deployment', 'input': 'synthetic', 'stream': True,
                                  'tools': [{'type': 'function', 'name': 'rakazo__workspace_read'}]}).encode()
                handler.rfile = io.BytesIO(body)
                handler.headers['Content-Length'] = str(len(body))
                handler.__class__ = gateway.handler({'deployment': row}, self.key, ledger)
                document = self.chat_document()
                choice = document['choices'][0]
                call = choice['message']['tool_calls'][0]['function']
                if scenario == 'length': choice['finish_reason'] = 'length'
                if scenario == 'arguments': call['arguments'] = '{"PRIVATE_PAYLOAD":'
                if scenario == 'ambiguous_arguments':
                    for tool_call in choice['message']['tool_calls']:
                        tool_call['function']['name'] = 'rakazo__workspace_read'
                    choice['message']['tool_calls'][1]['function']['arguments'] = '{"path":"a","path":"b"}'
                if scenario == 'reply_shape': document['choices'] = ['PRIVATE_PAYLOAD']
                raw = b'{PRIVATE_PAYLOAD' if scenario == 'body' else json.dumps(document).encode()
                response = io.BytesIO(raw)
                response.headers = {}
                log = self.root / (scenario + '.jsonl')
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway, 'ERROR_DIAGNOSTICS', 0), patch.object(gateway, 'FAILURE_LOG', log), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                self.assertEqual(handler.statuses, [422])
                error = json.loads(handler.wfile.getvalue())['error']
                self.assertEqual(error['code'], code)
                self.assertTrue(error['message'].startswith(code + ': '))
                self.assertNotIn(b'function_call', handler.wfile.getvalue())
                event = json.loads(log.read_text())
                self.assertEqual((event['category'], event['phase'], event['reason']),
                                 ('provider_response_rejected', 'response_check', reason))
                self.assertNotIn('PRIVATE_', log.read_text())
                with closing(ledger.connect()) as db:
                    expected = ('provider_terminal_rejected', 12) if scenario == 'length' else ('unknown', None)
                    self.assertEqual(db.execute('SELECT status,output_tokens FROM reservations').fetchall(), [expected])

    def test_history_shape_diagnostics_are_private_metadata_and_opt_in(self):
        log = self.root / 'shape.jsonl'
        body = {'input': [{'type': 'reasoning', 'summary': [{'text': 'private-thought'}],
                           'encrypted_content': 'private-opaque'},
                          {'type': 'function_call', 'call_id': 'private-call-id', 'arguments': 'private-arguments'},
                          {'type': 'function_call_output', 'call_id': 'private-call-id', 'output': 'private-output'},
                          {'type': 'message', 'role': 'user', 'content': 'private-client-data'}]}
        with patch.object(gateway, 'ERROR_LOG', log), patch.object(gateway, 'ERROR_DIAGNOSTICS', 0):
            gateway.capture_history_shape(body)
            self.assertFalse(log.exists())
        with patch.object(gateway, 'ERROR_LOG', log), patch.object(gateway, 'ERROR_DIAGNOSTICS', 1):
            gateway.capture_history_shape(body)
        text = log.read_text()
        self.assertNotIn('private-', text)
        record = json.loads(text)
        self.assertEqual(record['items'][0]['summary_parts'], 1)
        self.assertEqual(record['items'][1]['call'], record['items'][2]['call'])
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)

    def test_requesty_configuration_is_disabled_and_credential_is_gateway_only(self):
        out = self.root / "deployment"
        credential = self.root / "credential"; credential.write_text("synthetic-requesty-key")
        configure.configure(out, "https://router.requesty.ai/v1", ["DeepSeek-V4.1-Flash"], Path("/license"),
                            "operator@example.com", "postgres@sha256:" + "a" * 64, credential,
                            provider="requesty", upstream_model="deepinfra/deepseek-v4.1-flash-1017", reasoning_effort="medium",
                            buffered_responses=True)
        row = gateway.load_routes(out / "config/routes.json")["DeepSeek-V4.1-Flash"]
        startup.disabled_routes(out / "config/routes.json")
        self.assertFalse(row["enabled"]); self.assertEqual(row["provider"], "requesty")
        self.assertTrue(row["buffered_responses"])
        self.assertNotIn("synthetic-requesty-key", (out / "config/app.env").read_text())
        self.assertNotIn("synthetic-requesty-key", (out / ".env").read_text())
        self.assertEqual((out / "secrets/foundry_key").read_text().strip(), "synthetic-requesty-key")

    def buffered_document(self):
        return {"id": "synthetic-response", "object": "response", "status": "completed", "usage": {"input_tokens": 10},
                "output": [{"id": "", "type": "reasoning", "status": "", "summary": [], "encrypted_content": "opaque"},
                           {"id": "", "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ready"}]},
                           {"id": "", "type": "function_call", "call_id": "call-1", "name": "probe", "arguments": '{"x":"\\u0000"}'}]}

    def test_buffered_responses_preserve_calls_opaque_history_and_usage(self):
        document = self.buffered_document()
        raw = gateway.completed_response_stream(document)
        events = [json.loads(line[6:]) for line in raw.splitlines() if line.startswith(b"data: ")]
        self.assertEqual([e["sequence_number"] for e in events], list(range(len(events))))
        self.assertEqual(events[-1]["type"], "response.completed")
        final = events[-1]["response"]
        self.assertEqual(final["usage"], document["usage"])
        self.assertEqual(final["output"][0]["encrypted_content"], "opaque")
        self.assertEqual(final["output"][0]["status"], "")
        self.assertEqual(final["output"][2]["arguments"], document["output"][2]["arguments"])
        self.assertEqual(final["output"][2]["call_id"], "call-1")
        self.assertEqual(len(set(item["id"] for item in final["output"])), 3)
        self.assertEqual(document["output"][0]["id"], "")
        self.assertEqual([e["delta"] for e in events if e["type"] == "response.output_text.delta"], ["ready"])
        self.assertEqual([e["item"]["arguments"] for e in events if e["type"] == "response.output_item.done" and e["item"]["type"] == "function_call"], [document["output"][2]["arguments"]])

    def test_buffered_compaction_is_forwarded_opaque_and_preserves_item_order(self):
        document = self.buffered_document()
        item = {'type': 'compaction', 'id': 'cmp_fixture', 'encrypted_content': 'opaque-content'}
        document['output'].insert(1, item)
        document['output'][2]['phase'] = 'commentary'
        allowed = {'probe'}
        gateway.native_output(document, allowed)
        events = [json.loads(payload) for _, payload in gateway.captured_sse_events(
            gateway.completed_response_stream(document))]
        done = [e for e in events if e['type'] == 'response.output_item.done']
        self.assertEqual(done[1]['output_index'], 1)
        self.assertEqual(done[1]['item'], item)
        self.assertEqual(events[-1]['response']['output'], [e['item'] for e in done])
        self.assertEqual(done[2]['item']['phase'], 'commentary')
        for invalid in ({'id': None}, {'encrypted_content': ''}, {'encrypted_content': {}},
                        {'status': 'in_progress'}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                gateway.completed_response_stream({**document, 'output': [{**item, **invalid}]})

    def test_buffered_responses_never_promote_incomplete_or_invalid_tool_output(self):
        document = self.buffered_document()
        for change in ({"status": "incomplete"}, {"status": "failed"}, {"object": "chat.completion"},
                       {"error": {"message": "private"}}, {"id": ""}, {"output": None},
                       {"output": [{"type": "web_search_call"}]},
                       {"output": [document["output"][2]] * 2},
                       {"output": [{**document["output"][2], "arguments": "[]"}]},
                       {"output": [{**document["output"][2], "arguments": "invalid"}]},
                       {"output": [{**document["output"][2], "status": "in_progress"}]},
                       {"output": [{**document["output"][2], "id": 0}]},
                       {"output": [{**document["output"][1], "role": "user"}]}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                gateway.completed_response_stream({**document, **change})

    def test_buffered_requesty_qualifies_full_reply_before_emitting_sse(self):
        row = self.requesty_route(); row.update(model="deployment", enabled=True, buffered_responses=True)
        key = self.root / "key"; key.write_text("synthetic-private-key"); row["credential_file"] = str(key)
        for outcome, expected_code in (
                ('completed', None), ('unknown', 'INFERENCE_RESPONSE_INVALID'),
                ('max_output_tokens', 'INFERENCE_OUTPUT_LIMIT'), ('content_filter', 'INFERENCE_RESPONSE_FILTERED')):
            with self.subTest(outcome=outcome):
                ledger = gateway.Ledger(self.root / f"buffer-{outcome}.sqlite")
                handler = self.request_handler(ledger, self.scope)
                body = json.dumps({"model": "deployment", "input": "Synthetic check", "stream": True}).encode()
                handler.rfile = io.BytesIO(body); handler.headers["Content-Length"] = str(len(body))
                handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
                document = self.buffered_document()
                if expected_code:
                    document.update(status='incomplete', incomplete_details={'reason': outcome})
                response = io.BytesIO(json.dumps(document).encode()); response.headers = {"Content-Type": "application/json"}
                calls = []
                def upstream(request, **kwargs):
                    calls.append(json.loads(request.data)); return response
                with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                        patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                self.assertEqual(len(calls), 1); self.assertFalse(calls[0]["stream"])
                result = handler.wfile.getvalue()
                self.assertEqual(handler.statuses, [422] if expected_code else [200])
                if expected_code:
                    self.assertEqual(json.loads(result)['error']['code'], expected_code)
                    self.assertNotIn(b"function_call", result)
                    self.assertNotIn(b"response.completed", result)
                else: self.assertIn(b"response.completed", result)

    def test_buffered_client_disconnect_charges_verified_usage_but_never_claims_delivery(self):
        for case in ('known', 'invalid', 'ledger_unavailable'):
            with self.subTest(case=case):
                known = case == 'known'
                ledger = gateway.Ledger(self.root / f'delivery-{case}.sqlite')
                log = self.root / f'delivery-{case}.jsonl'
                scope = {**self.scope, 'nativeLane': 'helper'}
                handler = self.request_handler(ledger, scope)
                body = json.dumps({'model': 'deployment', 'input': 'fixture', 'max_output_tokens': 64,
                                   'tools': [{'type': 'function', 'name': 'rakazo__workspace_read'}]}).encode()
                handler.rfile = io.BytesIO(body)
                handler.headers['Content-Length'] = str(len(body))
                handler.wfile = Mock(spec=io.BytesIO)
                handler.wfile.write.side_effect = BrokenPipeError('fixture lost client')
                document = self.buffered_document()
                document['output'][2]['name'] = 'rakazo__workspace_read'
                document['usage'] = {'input_tokens': 10, 'output_tokens': 2,
                                     'total_tokens': 13 if case == 'invalid' else 12}
                response = io.BytesIO(json.dumps(document).encode()); response.headers = {}
                upstream = Mock(return_value=response)
                save_usage = Mock(wraps=ledger.settle, side_effect=sqlite3.OperationalError('private store error')
                                  if case == 'ledger_unavailable' else None)
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway, 'FAILURE_LOG', log), patch.object(ledger, 'settle', save_usage), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                    probe = self.request_handler(ledger, scope)
                    probe.path = '/v2/status/' + handler.inference_request_id
                    probe.do_GET()
                upstream.assert_called_once()
                save_usage.assert_called_once()
                handler.wfile.write.assert_called_once()
                self.assertEqual((handler.statuses, probe.statuses), ([200], [200]))
                receipt = json.loads(probe.wfile.getvalue())
                self.assertEqual((receipt['outcome'], receipt['toolPublication'], receipt['error']['code']),
                                 ('outcome_unknown', 'possible', 'INFERENCE_DELIVERY_UNKNOWN'))
                view = ledger.view(scope, ['deployment'], now=1000)['models'][0]
                self.assertEqual((view['calls'], view['outputTokens'], view['outputReserved']),
                                 (1, 2 if known else None, 2 if known else 64))
                phases = [json.loads(line)['phase'] for line in log.read_text().splitlines()]
                self.assertEqual(phases, ['publish', 'usage_store'] if case == 'ledger_unavailable' else ['publish'])
                self.assertNotIn('private store error', log.read_text())

    def test_buffered_refusals_and_failed_envelopes_never_publish_tools_or_private_text(self):
        for outcome, expected in (
                ('refusal', (422, 'INFERENCE_RESPONSE_FILTERED')),
                ('rate_limit_exceeded', (429, 'INFERENCE_COOLDOWN')),
                ('server_error', (503, 'INFERENCE_UNAVAILABLE')),
                ('invalid_prompt', (422, 'INFERENCE_UPSTREAM_REQUEST_INVALID')),
                ('unknown_code', (422, 'INFERENCE_RESPONSE_INVALID'))):
            with self.subTest(outcome=outcome):
                ledger = gateway.Ledger(self.root / (outcome + '.sqlite'))
                scope = {**self.scope, 'nativeLane': 'helper'}
                handler = self.request_handler(ledger, scope)
                body = json.dumps({'model': 'deployment', 'input': 'synthetic',
                                   'tools': [{'type': 'function', 'name': 'rakazo__workspace_read'}]}).encode()
                handler.rfile = io.BytesIO(body)
                handler.headers['Content-Length'] = str(len(body))
                document = self.buffered_document()
                document['output'][2]['name'] = 'rakazo__workspace_read'
                if outcome == 'refusal':
                    document['output'][1]['content'] = [{'type': 'refusal', 'refusal': 'PRIVATE_REFUSAL'}]
                else:
                    document.update(status='failed', error={'code': outcome, 'message': 'PRIVATE_ERROR'})
                response = io.BytesIO(json.dumps(document).encode()); response.headers = {}
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                payload = handler.wfile.getvalue()
                self.assertEqual((handler.statuses[0], json.loads(payload)['error']['code']), expected)
                self.assertNotIn(b'PRIVATE_', payload)
                self.assertNotIn(b'function_call', payload)

    def test_terminal_buffered_rejections_charge_reported_usage_without_publishing(self):
        for case, expected_code, expected_usage in (
                ('gemini_length', 'INFERENCE_OUTPUT_LIMIT', 7),
                ('responses_length', 'INFERENCE_OUTPUT_LIMIT', 7),
                ('responses_filter', 'INFERENCE_RESPONSE_FILTERED', 7),
                ('responses_refusal', 'INFERENCE_RESPONSE_FILTERED', 7),
                ('missing_usage', 'INFERENCE_OUTPUT_LIMIT', None),
                ('invalid_total', 'INFERENCE_OUTPUT_LIMIT', None),
                ('unknown_stop', 'INFERENCE_RESPONSE_INVALID', None)):
            with self.subTest(case=case):
                ledger = gateway.Ledger(self.root / (case + '.sqlite'))
                scope = {**self.scope, 'nativeLane': 'helper'}
                handler = self.request_handler(ledger, scope)
                body = json.dumps({'model': 'deployment', 'input': 'synthetic', 'max_output_tokens': 64}).encode()
                handler.rfile = io.BytesIO(body)
                handler.headers['Content-Length'] = str(len(body))
                if case == 'gemini_length':
                    row = {**self.chat_route(), 'model': 'deployment', 'enabled': True,
                           'credential_file': str(self.root / 'synthetic-key'), 'upstream_model': 'vertex/gemini-4-neon'}
                    handler.__class__ = gateway.handler({'deployment': row}, self.key, ledger)
                    document = self.chat_document()
                    document['choices'][0]['finish_reason'] = 'length'
                    document['usage'] = {'prompt_tokens': 27, 'completion_tokens': 4, 'total_tokens': 34,
                                         'completion_tokens_details': {'reasoning_tokens': 3}}
                else:
                    document = self.buffered_document()
                    document['usage'] = {'input_tokens': 27, 'output_tokens': 7, 'total_tokens': 34}
                    if case == 'responses_refusal':
                        document['output'] = [{'type': 'message', 'role': 'assistant',
                                               'content': [{'type': 'refusal', 'refusal': 'PRIVATE_TEXT'}]}]
                    else:
                        reason = {'responses_filter': 'content_filter', 'unknown_stop': 'unknown'}.get(case, 'max_output_tokens')
                        document.update(status='incomplete', incomplete_details={'reason': reason})
                    if case == 'invalid_total': document['usage']['total_tokens'] = 40
                    if case == 'missing_usage': del document['usage']
                response = io.BytesIO(json.dumps(document).encode()); response.headers = {}
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                payload = handler.wfile.getvalue()
                self.assertEqual(handler.statuses, [422])
                self.assertEqual(json.loads(payload)['error']['code'], expected_code)
                self.assertNotIn(b'PRIVATE_TEXT', payload)
                self.assertNotIn(b'response.completed', payload)
                self.assertNotIn(b'function_call', payload)
                view = ledger.view(scope, ['deployment'], now=1000)['models'][0]
                self.assertEqual((view['calls'], view['outputTokens'], view['outputReserved']),
                                 (1, expected_usage, 64 if expected_usage is None else expected_usage))

    def test_buffered_responses_are_not_enabled_on_legacy_or_other_provider_routes(self):
        path = self.root / "routes.json"
        for value in (True, False, 1):
            row = {**self.openrouter_route(), "buffered_responses": value}
            path.write_text(json.dumps({"schema": "rost/inference-routes/v2", "routes": [row]}))
            with self.assertRaises(ValueError): gateway.load_routes(path)
        with self.assertRaises(ValueError):
            configure.configure(self.root / "blocked", "https://openrouter.ai/api/v1", ["DeepSeek-V4.1-Flash"],
                                Path("/license"), "operator@example.com", "postgres@sha256:" + "a" * 64,
                                provider="openrouter", upstream_model="deepseek/model", buffered_responses=True)
        self.assertFalse((self.root / "blocked").exists())

    def test_openrouter_route_is_exact_and_does_not_extend_legacy_allowlist(self):
        row = self.openrouter_route(); path = self.root / "routes.json"
        def load(value, schema="rost/inference-routes/v2"):
            path.write_text(json.dumps({"schema": schema, "routes": [value]}))
            return gateway.load_routes(path)
        self.assertEqual(load(row)[row["model"]], row)
        self.assertTrue(load({**row, "endpoint_fallbacks": True})[row["model"]]["endpoint_fallbacks"])
        for change in ({"base_url": "https://openrouter.ai.evil.test/api/v1"},
                       {"base_url": "https://openrouter.ai/api/v1?redirect=evil"},
                       {"base_url": "https://openrouter.ai/api/v1/"},
                       {"base_url": "https://127.0.0.1/api/v1"}, {"auth_header": "api-key"},
                       {"provider": "other"}, {"upstream_model": "deepseek/model:free"},
                       {"upstream_model": "https://evil.test"}, {"reasoning_effort": "automatic"},
                       {"credential_file": "/tmp/key"}, {"enabled": 1}, {"extra": True}, {"endpoint_fallbacks": 1}):
            with self.subTest(change=change), self.assertRaises(ValueError): load({**row, **change})
        with self.assertRaises(ValueError): load(row, "rost/foundry-routes/v1")
        legacy = {k: v for k, v in row.items() if k not in ("provider", "upstream_model", "reasoning_effort")}
        with self.assertRaises(ValueError): load(legacy, "rost/foundry-routes/v1")

    def test_operator_model_mapping_preserves_reasoning_and_tool_history(self):
        row = self.openrouter_route()
        history = [{"type": "reasoning", "id": "opaque", "encrypted_content": "synthetic-not-real", "summary": []},
                   {"type": "function_call", "call_id": "c1", "name": "echo_probe", "arguments": "{}"},
                   {"type": "function_call_output", "call_id": "c1", "output": "ok"}]
        body = {"model": row["model"], "input": history, "reasoning": {"effort": "low", "summary": "auto"}, "stream": True}
        checked = gateway.checked_request(body, {**self.scope, "model": row["model"]})
        result = gateway.upstream_request(checked, row)
        self.assertEqual(result["model"], row["upstream_model"])
        self.assertIs(result["input"], history)
        self.assertEqual(result["reasoning"], {"effort": "medium", "summary": "auto"})
        self.assertEqual(body["reasoning"]["effort"], "low")
        self.assertEqual(result["provider"], {"allow_fallbacks": False, "require_parameters": True})
        failover = gateway.upstream_request(checked, {**row, "endpoint_fallbacks": True})
        self.assertEqual(failover["provider"], {"allow_fallbacks": True, "require_parameters": True})
        self.assertEqual(failover["model"], row["upstream_model"])
        self.assertFalse(result["store"]); self.assertFalse(result["background"])
        self.assertTrue(result["stream"])
        for field in ("provider", "models", "route", "transforms"):
            with self.assertRaises(ValueError): gateway.upstream_request({**checked, field: {}}, row)
        with self.assertRaises(ValueError): gateway.upstream_request({**checked, "reasoning": "high"}, row)
        legacy = {"model": "deployment"}
        self.assertEqual(gateway.upstream_request({"model": "deployment"}, legacy), {"model": "deployment"})

    def test_openrouter_configuration_is_disabled_and_keeps_key_out_of_app_environment(self):
        out = self.root / "deployment"
        credential = self.root / "credential"; credential.write_text("synthetic-key-not-real")
        configure.configure(out, "https://openrouter.ai/api/v1", ["DeepSeek-V4.1-Flash"], Path("/license"),
                            "operator@example.com", "postgres@sha256:" + "a" * 64, credential,
                            provider="openrouter", upstream_model="deepseek/deepseek-v4.1-flash-1017", reasoning_effort="medium")
        route = gateway.load_routes(out / "config/routes.json")["DeepSeek-V4.1-Flash"]
        startup.disabled_routes(out / "config/routes.json")
        self.assertFalse(route["enabled"]); self.assertEqual(route["auth_header"], "Authorization")
        self.assertEqual(route["upstream_model"], "deepseek/deepseek-v4.1-flash-1017")
        self.assertNotIn("synthetic-key-not-real", (out / "config/app.env").read_text())
        self.assertNotIn("synthetic-key-not-real", (out / ".env").read_text())
        self.assertEqual((out / "secrets/foundry_key").read_text().strip(), "synthetic-key-not-real")

    def test_parallel_reservations_never_exceed_run_cap(self):
        ledger = gateway.Ledger(self.root / "budget.sqlite", run_limit=3, daily_limit=20)
        def reserve(_index):
            try: return ledger.reserve(self.scope, now=1000)
            except ValueError: return None
        with ThreadPoolExecutor(max_workers=8) as pool: results = list(pool.map(reserve, range(20)))
        admitted = [x for x in results if x]
        self.assertEqual(len(admitted), 3)
        ledger.settle(admitted[0], "unknown")
        with self.assertRaises(ValueError): ledger.reserve(self.scope, now=1000)

    def test_user_model_budget_is_atomic_across_bots_runs_and_switches(self):
        path = self.root / "models.sqlite"
        limits = {"deployment": {"calls": 3, "output_tokens": 30}}
        ledger = gateway.Ledger(path, model_limits=limits)
        def reserve(index):
            try: return ledger.reserve({**self.scope, "bot": str(index), "run": str(index)}, now=1000, output_tokens=10)
            except ValueError: return None
        with ThreadPoolExecutor(max_workers=8) as pool: admitted = [r for r in pool.map(reserve, range(20)) if r]
        self.assertEqual(len(admitted), 3)
        ledger.settle(admitted[0], "transport_completed", {"input_tokens": 50, "output_tokens": 2})
        ledger.settle(admitted[1], "unknown", {"input_tokens": True, "output_tokens": -1})
        view = ledger.view(self.scope, ["deployment"], now=1000)["models"][0]
        self.assertEqual((view["calls"], view["outputReserved"], view["knownUsageCalls"]), (3, 22, 1))
        self.assertEqual((view["inputTokens"], view["outputTokens"]), (50, 2))
        ledger.reserve({**self.scope, "model": "other"}, now=1000, output_tokens=10)
        for changed in ({"user": "other"}, {"space": "other"}):
            self.assertEqual(ledger.view({**self.scope, **changed}, ["deployment"], now=1000)["models"][0]["calls"], 0)
        # A new gateway, a different run or returning from another model never renews today's credit.
        with self.assertRaises(ValueError): gateway.Ledger(path, model_limits=limits).reserve({**self.scope, "run": "new"}, now=1000, output_tokens=1)
        ledger.reserve(self.scope, now=86400, output_tokens=10)

    def test_tko_legacy_ledger_no_longer_charges_250_full_output_allowances(self):
        import sqlite3
        path = self.root / "deployed-ledger.sqlite"
        ledger = gateway.Ledger(path)
        # Populate rows exactly as the previous gateway persisted them. Do not
        # rewrite those reservations to make them eligible for reconciliation.
        with closing(sqlite3.connect(path)) as db:
            db.executemany("INSERT INTO reservations(id,space,user,run,day,status,model,output_reserved,"
                           "input_tokens,output_tokens) VALUES(?,?,?,?,?,?,?,?,?,?)",
                [(str(i), "s", "u", "previous", 0, "transport_completed", "deployment", 32768,
                  30000, 768 if i < 248 else (949 if i == 248 else None)) for i in range(250)])
            db.commit()
        view = ledger.view(self.scope, ["deployment"], now=1000)["models"][0]
        self.assertEqual(view["calls"], 250)
        self.assertEqual(view["outputTokens"], 191_413)
        self.assertEqual(view["outputReserved"], 191_413 + 32_768)
        ledger.reserve(self.scope, now=1000, output_tokens=32768)
        with closing(ledger.connect()) as db:
            self.assertEqual(db.execute("SELECT output_reserved FROM reservations WHERE id='1'").fetchone()[0],
                             32768)

    def test_budget_retains_ambiguous_usage_and_charges_actual_even_when_above_reservation(self):
        ledger = gateway.Ledger(self.root / "settlement.sqlite",
                                model_limits={"deployment": {"calls": 30, "output_tokens": 20}})
        reserve = lambda: ledger.reserve(self.scope, now=1000, output_tokens=10)
        spend = lambda: ledger.view(self.scope, ["deployment"], now=1000)["models"][0]["outputReserved"]
        first, second = reserve(), reserve()
        with self.assertRaisesRegex(gateway.InferenceQuotaDenied, "model_daily_output"): reserve()
        ledger.settle(first, "transport_completed", {"input_tokens": 27, "output_tokens": 1})
        ledger.settle(second, "transport_completed", {"input_tokens": True, "output_tokens": 0})
        self.assertEqual(spend(), 11)
        ledger.settle(second, "transport_completed", {"input_tokens": 4, "output_tokens": 0})
        self.assertEqual(spend(), 11)  # A late result cannot overwrite settlement.
        third = ledger.reserve(self.scope, now=1000, output_tokens=9)
        ledger.settle(third, "transport_completed", {"input_tokens": 30, "output_tokens": 14})
        self.assertEqual(spend(), 25)
        with self.assertRaises(gateway.InferenceQuotaDenied): reserve()

    def test_definite_not_sent_releases_token_hold_but_not_call_count(self):
        ledger = gateway.Ledger(self.root / "not-sent.sqlite",
                                model_limits={"deployment": {"calls": 2, "output_tokens": 10}})
        for status in ("pacing_denied_not_sent", "dispatch_rejected_not_sent"):
            receipt = ledger.reserve(self.scope, now=1000, output_tokens=10)
            ledger.settle(receipt, status)
        view = ledger.view(self.scope, ["deployment"], now=1000)["models"][0]
        self.assertEqual((view["calls"], view["outputReserved"]), (2, 0))
        with self.assertRaisesRegex(gateway.InferenceQuotaDenied, "model_daily_calls"):
            ledger.reserve(self.scope, now=1000, output_tokens=10)

    def test_passthrough_releases_only_on_one_successful_terminal_response(self):
        usage = {"input_tokens": 23, "output_tokens": 3}
        completed = {"id": "resp_fixture", "object": "response", "status": "completed", "usage": usage}
        payload = json.dumps({"type": "response.completed", "response": completed}).encode()
        event = b"data: " + payload + b"\n\n"
        done = b"data: [DONE]\n\n"
        for line_end in (b'\n', b'\r\n', b'\r'):
            multiline = line_end.join([b': heartbeat', b'event: response.completed', b'data: {',
                                        b'data: ' + payload[1:], b'', b''])
            with self.subTest(line_end=line_end):
                self.assertEqual(gateway.passthrough_usage(b'\xef\xbb\xbf' + multiline, True), usage)
        self.assertEqual(gateway.passthrough_usage(event + done, True), usage)
        self.assertEqual(gateway.passthrough_usage(event + done + b': heartbeat\r\n', True), usage)
        self.assertEqual(gateway.passthrough_usage(json.dumps(completed).encode(), False), usage)
        created = b'data: {"type":"response.created","response":{"id":"resp_fixture"}}\n\n'
        self.assertEqual(gateway.passthrough_usage(created + event, True), usage)
        claude = b'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        for stream in (b"", event[:-1], event[:-2], event + event, done, done + event, event + done + done,
                       event + b'data: {"type":"response.failed"}\n\n', event + b'data: truncated',
                       event + b'event: response.failed\r\n', event + b'dat', event + done + b'ev',
                       event + b"data: truncated\n\n", event + b'data: {"type":"response.incomplete"}\n\n',
                       b'event: response.failed\n' + event, created.replace(b'resp_fixture', b'resp_other') + event,
                       claude, claude + event, event + claude):
            with self.subTest(stream=stream):
                self.assertIsNone(gateway.passthrough_usage(stream, True))
        self.assertIsNone(gateway.passthrough_usage(json.dumps({**completed, "status": "incomplete"}).encode(), False))

    def test_streamed_incomplete_receipt_counts_usage_only_after_a_valid_terminal_frame(self):
        usage = {'input_tokens': 10, 'output_tokens': 6, 'total_tokens': 16}
        document = {'id': 'resp_fixture', 'object': 'response', 'status': 'incomplete', 'usage': usage,
                    'incomplete_details': {'reason': 'max_output_tokens'}}
        def frame(reply, event='response.incomplete'):
            return b'data: ' + json.dumps({'type': event, 'response': reply}).encode() + b'\n\n'
        stream = frame(document)
        self.assertEqual(gateway.passthrough_receipt(stream, True), ('provider_terminal_rejected', usage))
        self.assertEqual(gateway.passthrough_receipt(json.dumps(document).encode(), False),
                         ('provider_terminal_rejected', usage))
        for ambiguous in (stream[:-1], stream + stream, stream + b'data: {"type":"error"}\n\n',
                          frame({**document, 'status': 'completed'}), frame(document, 'response.completed'),
                          frame({**document, 'incomplete_details': {'reason': 'steered'}})):
            with self.subTest(ambiguous=ambiguous): self.assertIsNone(gateway.passthrough_receipt(ambiguous, True))
        ledger = gateway.Ledger(self.root / 'incomplete-stream.sqlite')
        handler = self.request_handler(ledger, self.scope)
        response = io.BytesIO(stream); response.headers = {'Content-Type': 'text/event-stream'}
        with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=lambda *_a, **_k: response)):
            handler.do_POST()
        self.assertEqual(handler.wfile.getvalue(), stream)
        with closing(ledger.connect()) as db:
            self.assertEqual(db.execute('SELECT status,output_tokens FROM reservations').fetchall(),
                             [('provider_terminal_rejected', 6)])

    def test_passthrough_responses_error_has_failure_evidence_but_no_usage(self):
        created = b'data: {"type":"response.created","response":{"id":"resp_fixture"}}\n\n'
        failure = b'event: error\ndata: {"type":"error","code":"server_error","message":"private fixture","param":null,"sequence_number":2}\n\n'
        self.assertEqual(gateway.passthrough_terminal(created + failure, True),
                         ('failed', None, 'INFERENCE_UNAVAILABLE'))
        self.assertIsNone(gateway.passthrough_receipt(created + failure, True))
        for invalid in (failure[:-1], failure + failure, failure + created,
                        failure.replace(b'event: error', b'event: response.completed')):
            self.assertIsNone(gateway.passthrough_terminal(invalid, True))
        ledger = gateway.Ledger(self.root / 'failed-stream.sqlite')
        handler = self.request_handler(ledger, self.scope)
        response = io.BytesIO(created + failure); response.headers = {'Content-Type': 'text/event-stream'}
        with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=lambda *_a, **_k: response)):
            handler.do_POST()
            receipt_id = handler.response_headers['X-Rost-Inference-Request-Id']
            handler.path = '/v2/status/' + receipt_id
            handler.wfile = io.BytesIO()
            handler.do_GET()
        receipt = json.loads(handler.wfile.getvalue())
        self.assertEqual(receipt['requestId'], receipt_id)
        self.assertEqual(receipt['outcome'], 'failed')
        self.assertEqual(receipt['error']['code'], 'INFERENCE_UNAVAILABLE')
        self.assertNotIn(b'private fixture', handler.wfile.getvalue())
        with closing(ledger.connect()) as db:
            self.assertEqual(db.execute('SELECT status,output_tokens FROM reservations').fetchall(), [('unknown', None)])

    def test_passthrough_refusal_has_no_false_success_or_unverified_usage(self):
        usage = {'input_tokens': 10, 'output_tokens': 6, 'total_tokens': 16}
        part = {'type': 'refusal', 'refusal': 'PRIVATE_REFUSAL_FIXTURE'}
        message = {'id': 'msg_fixture', 'type': 'message', 'role': 'assistant', 'content': [part]}
        response = {'id': 'resp_fixture', 'object': 'response', 'status': 'completed', 'usage': usage}
        filtered = ('incomplete', usage, 'INFERENCE_RESPONSE_FILTERED')
        tool = {'id': 'fc_fixture', 'type': 'function_call', 'call_id': 'call_fixture',
                'name': 'read_fixture', 'arguments': '{}'}
        def frame(event_type, **fields):
            return b'data: ' + json.dumps({'type': event_type, **fields}).encode() + b'\n\n'
        for streaming in (False, True):
            def encode(output):
                doc = {**response, 'output': output}
                return frame('response.completed', response=doc) if streaming else json.dumps(doc).encode()
            with self.subTest(streaming=streaming):
                self.assertEqual(gateway.passthrough_terminal(encode([message]), streaming), filtered)
                for output in ([message, tool], [{**message, 'role': 'user'}], [{**message, 'type': 'reasoning'}],
                               [{**message, 'content': [{**part, 'refusal': ' '}]}]):
                    self.assertIsNone(gateway.passthrough_terminal(encode(output), streaming))

        terminal = frame('response.completed', response={**response, 'output': [message]})
        refusal_event = frame('response.refusal.done', item_id='msg_fixture', output_index=0,
                              content_index=0, refusal=part['refusal'])
        self.assertIsNone(gateway.passthrough_terminal(refusal_event + frame('response.completed',
                          response={**response, 'output': []}), True))
        self.assertIsNone(gateway.passthrough_terminal(frame('response.output_item.done', output_index=0,
                          item=tool) + terminal, True))
        self.assertIsNone(gateway.passthrough_terminal(refusal_event.replace(b'msg_fixture', b'msg_other') + terminal, True))
        self.assertIsNone(gateway.passthrough_terminal(refusal_event + refusal_event + terminal, True))

        payload = refusal_event + terminal
        ledger = gateway.Ledger(self.root / 'legacy-refusal.sqlite')
        handler = self.request_handler(ledger, self.scope)
        wire = io.BytesIO(payload); wire.headers = {'Content-Type': 'text/event-stream'}
        upstream = Mock(return_value=wire)
        with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
            probe = self.request_handler(ledger, self.scope)
            probe.path = '/v2/status/' + handler.response_headers['X-Rost-Inference-Request-Id']
            probe.do_GET()
        upstream.assert_called_once()
        self.assertEqual(handler.wfile.getvalue(), payload)
        status = json.loads(probe.wfile.getvalue())
        self.assertEqual((status['outcome'], status['error']['code']), ('incomplete', 'INFERENCE_RESPONSE_FILTERED'))
        self.assertEqual(status['toolPublication'], 'possible')
        self.assertNotIn(b'PRIVATE_REFUSAL_FIXTURE', probe.wfile.getvalue())
        with closing(ledger.connect()) as db:
            self.assertEqual(db.execute('SELECT status,output_tokens FROM reservations').fetchall(),
                             [('provider_terminal_rejected', 6)])

    def test_legacy_routes_preserve_unknown_usage_for_malformed_provider_json(self):
        good = b'{"id":"resp_fixture","object":"response","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":1}}'
        replies = {
            'duplicate': good.replace(b'"output_tokens":1', b'"output_tokens":3,"output_tokens":1'),
            'surrogate': good.replace(b'resp_fixture', b'resp_\\ud800'),
            'nonfinite': good.replace(b'"output":[]', b'"output":[],"metadata":{"cost":NaN}'),
            'utf16': good.decode().encode('utf-16'),
            'valid': b'\xef\xbb\xbf' + json.dumps({**json.loads(good), 'error': None, 'incomplete_details': None}).encode(),
        }
        for key, detail in (('incomplete_details', {'reason': 'max_output_tokens'}),
                            ('incomplete_details', {'reason': 'content_filter'}), ('error', {})):
            tool = {'type': 'function_call', 'call_id': 'call-1', 'name': 'update_plan', 'arguments': '{}'}
            conflicting = {**json.loads(good), 'output': [tool], key: detail}
            replies['conflicting-' + (detail.get('reason') or key)] = json.dumps(conflicting).encode()
        bad_args = ('{"path":"a","path":"b"}', '{"path":"\\ud800"}', '{"limit":Infinity}')
        buffered_replies = {**replies, **{
            f'tool-args-{i}': json.dumps({**json.loads(good), 'output': [
                {'type': 'function_call', 'call_id': f'call-{j}', 'name': 'update_plan', 'arguments': args}
                for j, args in enumerate(('{}', arguments))]}).encode()
            for i, arguments in enumerate(bad_args)}}
        for mode, cases in (('buffered', buffered_replies), ('passthrough-json', replies), ('passthrough-sse', replies)):
            for case, document in cases.items():
                if mode.endswith('sse') and case == 'utf16':
                    continue  # Its data-field UTF-8 check already rejects this encoding.
                with self.subTest(mode=mode, case=case):
                    valid = case == 'valid'
                    buffered = mode == 'buffered'
                    ledger = gateway.Ledger(self.root / f'{mode}-{case}.sqlite')
                    scope = {**self.scope, 'nativeLane': 'helper'} if buffered else self.scope
                    handler = self.request_handler(ledger, scope)
                    if buffered:
                        request = json.dumps({'model': 'deployment', 'tools': [
                            {'type': 'function', 'name': 'update_plan'}]}).encode()
                        handler.rfile = io.BytesIO(request)
                        handler.headers['Content-Length'] = str(len(request))
                    content_type = 'application/json'
                    if mode.endswith('sse'):
                        # An SSE BOM belongs at the start of the stream, not inside its data field.
                        bom = b'\xef\xbb\xbf'
                        payload = ((bom if valid else b'') + b'data: {"type":"response.completed","response":'
                                   + document.removeprefix(bom) + b'}\n\n')
                        content_type = 'text/event-stream'
                    else:
                        payload = document
                    response = io.BytesIO(payload)
                    response.headers = {'Content-Type': content_type}
                    upstream = Mock(return_value=response)
                    with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                            patch.object(gateway, 'wrap_reasoning', wraps=gateway.wrap_reasoning) as protect, \
                            patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                        handler.do_POST()
                        self.assertEqual(handler.statuses, [422 if buffered and not valid else 200])
                        if buffered and not valid:
                            self.assertNotIn(b'function_call', handler.wfile.getvalue())
                            if case.startswith('conflicting-'): protect.assert_not_called()
                        if not buffered:
                            self.assertEqual(handler.wfile.getvalue(), payload)
                            handler.path = '/v2/status/' + handler.response_headers['X-Rost-Inference-Request-Id']
                            handler.wfile = io.BytesIO()
                            handler.do_GET()
                            receipt = json.loads(handler.wfile.getvalue())
                            self.assertEqual(receipt['outcome'], 'completed' if valid else 'outcome_unknown')
                            if not valid:
                                self.assertEqual(receipt['error']['code'], 'INFERENCE_TERMINAL_MISSING_OR_INVALID')
                    upstream.assert_called_once()
                    charged = ledger.view(scope, ['deployment'], now=1000)['models'][0]
                    self.assertEqual(charged['outputTokens'], 1 if valid else None)
                    self.assertEqual(charged['outputReserved'], 1 if valid else (1024 if buffered else gateway.MAX_OUTPUT))

    def test_quota_rejection_keeps_existing_hold_without_dispatch_or_payload_logs(self):
        ledger = gateway.Ledger(self.root / "quota-http.sqlite",
                                model_limits={"deployment": {"calls": 20, "output_tokens": gateway.MAX_OUTPUT}})
        ledger.reserve(self.scope, now=1000)
        handler = self.request_handler(ledger, self.scope)
        log = self.root / "quota-failures.jsonl"
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "FAILURE_LOG", log), \
             patch.object(gateway.urllib.request, "build_opener") as upstream:
            handler.do_POST()
        upstream.assert_not_called()
        self.assertEqual(handler.statuses, [422])
        self.assertEqual(json.loads(handler.wfile.getvalue())["error"]["code"], "INFERENCE_BUDGET_LIMIT")
        event = json.loads(log.read_text())
        self.assertEqual((event["category"], event["reason"], event["run"], event["reservation"]),
                         ("budget_rejected", "model_daily_output", self.scope["run"], None))
        self.assertEqual((event["used"], event["limit"], event["requested"]), (gateway.MAX_OUTPUT,) * 3)
        self.assertNotIn("Synthetic check", log.read_text())

    def test_status_receipt_distinguishes_forwarded_failure_from_missing_terminal(self):
        failure = {'type': 'response.failed', 'response': {'id': 'response_fixture', 'object': 'response',
                   'status': 'failed', 'error': {'code': 'server_error', 'message': 'private fixture error'}}}
        partial = b'data: {"type":"response.output_text.delta","delta":"Partial fixture"}\n\n'
        framed = b'data: ' + json.dumps(failure).encode() + b'\n\n'
        for payload, outcome, error in ((partial + framed, 'failed', 'INFERENCE_UNAVAILABLE'),
                                        (partial, 'outcome_unknown', 'INFERENCE_TERMINAL_MISSING_OR_INVALID'),
                                        (partial + framed + framed, 'outcome_unknown', 'INFERENCE_TERMINAL_MISSING_OR_INVALID')):
            with self.subTest(outcome=outcome, size=len(payload)):
                ledger = gateway.Ledger(self.root / f'status-{len(payload)}.sqlite')
                handler = self.request_handler(ledger, self.scope)
                response = io.BytesIO(payload); response.headers = {'Content-Type': 'text/event-stream'}
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                    poll = self.request_handler(ledger, self.scope)
                    poll.path = '/v2/status/' + handler.response_headers['X-Rost-Inference-Request-Id']
                    poll.do_GET()
                    self.assertEqual(ledger.view(self.scope, ['deployment'])['models'][0]['outputReserved'], gateway.MAX_OUTPUT)
                upstream.assert_called_once()
                self.assertEqual(handler.wfile.getvalue(), payload)
                receipt = json.loads(poll.wfile.getvalue())
                self.assertEqual((receipt['state'], receipt['outcome'], receipt['error']['code']), ('terminal', outcome, error))
                self.assertEqual(receipt['toolPublication'], 'possible')
                self.assertNotIn('private fixture error', json.dumps(receipt))

    def test_invalid_auth_body_history_and_missing_credential_fail_before_provider(self):
        row = {**self.chat_route(), "enabled": True, "model": "deployment",
               "credential_file": str(self.root / "missing-key")}
        marker = "PRIVATE_SYNTHETIC_MARKER"
        good = {"model": "deployment", "input": marker}
        cases = (
            ("capability_rejected", good, "invalid", "INFERENCE_REQUEST_AUTH"),
            ("request_json", b"{" + marker.encode(), None, "INFERENCE_REQUEST_INVALID"),
            ("request_scope", {**good, "model": "different"}, None, "INFERENCE_REQUEST_INVALID"),
            ("reasoning_history", {**good, "input": [{"type": "reasoning"}]}, None, "INFERENCE_REQUEST_INVALID"),
            ("chat_history", {**good, "input": [{"role": "assistant", "content": marker},
              {"type": "function_call_output", "call_id": marker, "output": marker}]}, None, "INFERENCE_REQUEST_INVALID"),
            ("credential_unavailable", good, None, "INFERENCE_UNAVAILABLE"),
        )
        for reason, data, auth, code in cases:
            with self.subTest(reason=reason):
                ledger = gateway.Ledger(self.root / (reason + ".sqlite"))
                handler = self.request_handler(ledger, self.scope)
                body = data if isinstance(data, bytes) else json.dumps(data).encode()
                handler.rfile = io.BytesIO(body); handler.headers["Content-Length"] = str(len(body))
                if auth is not None: handler.headers["Authorization"] = "Bearer " + auth
                handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
                log = self.root / (reason + ".jsonl")
                with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                     patch.object(gateway, "FAILURE_LOG", log), patch.object(gateway.urllib.request, "build_opener") as upstream:
                    handler.do_POST()
                upstream.assert_not_called()
                self.assertEqual(json.loads(handler.wfile.getvalue())["error"]["code"], code)
                event = json.loads(log.read_text())
                self.assertEqual((event["category"], event["reason"]), ("request_rejected", reason))
                self.assertNotIn(marker, log.read_text())
                self.assertNotIn(marker.encode(), handler.wfile.getvalue())
                self.assertEqual(ledger.view(self.scope, ["deployment"], now=1000)["models"][0]["outputReserved"], 0)

    def test_budget_capability_cannot_be_used_for_inference_or_vice_versa(self):
        token = self.token({**self.scope, "purpose": "budget"})
        self.assertEqual(gateway.capability(token, self.key, now=1000, purpose="budget")["user"], "u")
        with self.assertRaises(ValueError): gateway.capability(token, self.key, now=1000)
        with self.assertRaises(ValueError): gateway.capability(self.token(), self.key, now=1000, purpose="budget")

    def test_budget_endpoint_is_read_only_scoped_and_does_not_call_provider(self):
        ledger = gateway.Ledger(self.root / "read.sqlite")
        ledger.reserve(self.scope, now=1000)
        instance = object.__new__(gateway.handler({"deployment": {"enabled": True}}, self.key, ledger))
        instance.path = "/v1/budget"; instance.connection = SimpleNamespace(settimeout=lambda _s: None)
        instance.headers = {"Content-Length": "2", "Authorization": "Bearer " + self.token({**self.scope, "purpose": "budget"})}
        instance.wfile = io.BytesIO(); statuses = []
        instance.send_response = statuses.append; instance.send_header = lambda *_a: None; instance.end_headers = lambda: None
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway.urllib.request, "build_opener") as upstream:
            instance.do_POST(); upstream.assert_not_called()
        self.assertEqual(statuses, [200])
        self.assertEqual(json.loads(instance.wfile.getvalue())["models"][0]["calls"], 1)
        self.assertEqual(ledger.view(self.scope, ["deployment"], now=1000)["models"][0]["calls"], 1)

    def test_exhausted_model_budget_rejects_before_secret_read_or_upstream(self):
        ledger = gateway.Ledger(self.root / "denied.sqlite", model_limits={"deployment": {"calls": 1, "output_tokens": 8192}})
        ledger.reserve(self.scope, now=1000)
        instance = object.__new__(gateway.handler({"deployment": {"enabled": True, "model": "deployment",
            "base_url": "https://resource.openai.azure.com/openai/v1", "credential_file": "/must-not-read"}}, self.key, ledger))
        raw = json.dumps({"model": "deployment"}).encode()
        instance.path = "/v1/responses"; instance.connection = SimpleNamespace(settimeout=lambda _s: None)
        instance.headers = {"Content-Length": str(len(raw)), "Authorization": "Bearer " + self.token()}
        instance.rfile = io.BytesIO(raw); instance.wfile = io.BytesIO(); statuses = []
        instance.send_response = statuses.append; instance.send_header = lambda *_a: None; instance.end_headers = lambda: None
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway.urllib.request, "build_opener") as upstream:
            instance.do_POST(); upstream.assert_not_called()
        self.assertEqual(statuses, [422])
        self.assertEqual(json.loads(instance.wfile.getvalue())["error"]["code"], "INFERENCE_BUDGET_LIMIT")
        self.assertEqual(ledger.view(self.scope, ["deployment"], now=1000)["models"][0]["calls"], 1)

    def test_legacy_ledger_migration_preserves_old_caps_without_invented_model_usage(self):
        path = self.root / "legacy.sqlite"
        with closing(gateway.sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE reservations(id TEXT PRIMARY KEY,space TEXT,user TEXT,run TEXT,day INTEGER,status TEXT)")
            db.execute("INSERT INTO reservations VALUES('old','s','u','r',0,'unknown')"); db.commit()
        ledger = gateway.Ledger(path, run_limit=1)
        self.assertEqual(ledger.view(self.scope, ["deployment"], now=1000)["models"][0]["calls"], 0)
        with self.assertRaises(ValueError): ledger.reserve(self.scope, now=1000)
        with self.assertRaises(ValueError): gateway.Ledger(path, model_limits={"deployment": {"calls": True, "output_tokens": 1}})

    def test_daily_scope_is_shared_across_runs_not_clients(self):
        ledger = gateway.Ledger(self.root / "budget.sqlite", run_limit=5, daily_limit=1)
        ledger.reserve(self.scope, now=1000)
        with self.assertRaises(ValueError): ledger.reserve({**self.scope, "run": "r2"}, now=1000)
        self.assertIsInstance(ledger.reserve({**self.scope, "space": "other"}, now=1000), str)

    def test_output_limits_are_explicit_finite_and_fail_closed(self):
        for value in ("0", "8193", "-1", "NaN", "2.5"):
            with patch.dict(gateway.os.environ, {"ROST_INFERENCE_MAX_OUTPUT_TOKENS": value}):
                with self.assertRaises(ValueError):
                    gateway.bounded_setting("ROST_INFERENCE_MAX_OUTPUT_TOKENS", 8192, 16, 8192)
        with patch.object(gateway, "MAX_OUTPUT", 2048):
            self.assertEqual(gateway.checked_request({"model": "deployment"}, self.scope)["max_output_tokens"], 2048)
            with self.assertRaises(ValueError):
                gateway.checked_request({"model": "deployment", "max_output_tokens": 2049}, self.scope)

    def test_meter_only_preserves_history_beyond_all_four_admission_limits(self):
        path = self.root / "usage.sqlite"
        with self.assertRaises(ValueError):
            gateway.Ledger(path, usage_mode="typo")
        ledger = gateway.Ledger(path, usage_mode="meter_only")
        with closing(ledger.connect()) as db:
            db.executemany("INSERT INTO reservations(id,space,user,run,model,day,status,output_reserved) "
                           "VALUES(?, 's','u','r','deployment',0,'unknown',32768)",
                           [(str(i),) for i in range(1000)])
        receipt = ledger.reserve(self.scope, now=1000)
        self.assertTrue(ledger.settle(receipt, "transport_completed", {"input_tokens": 7, "output_tokens": 50000}))
        row = ledger.view(self.scope, ["deployment"], now=1000)["models"][0]
        self.assertEqual((row["calls"], row["knownUsageCalls"], row["outputTokens"]), (1001, 1, 50000))
        self.assertEqual(row["limits"], {"calls": 0, "output_tokens": 0})
        restored = gateway.Ledger(path)
        with self.assertRaises(gateway.InferenceQuotaDenied):
            restored.reserve(self.scope, now=1000)
        self.assertEqual(restored.view(self.scope, ["deployment"], now=1000)["models"][0]["calls"], 1001)

    def test_meter_only_does_not_inject_response_limits_or_bypass_scope(self):
        ledger = gateway.Ledger(self.root / "usage.sqlite", run_limit=1, daily_limit=1,
                                model_limits={"deployment": {"calls": 1, "output_tokens": 1}},
                                usage_mode="meter_only")
        with self.assertRaisesRegex(ValueError, "guarded routes"):
            gateway.handler({}, self.key, ledger, guarded_contracts=(object(),))
        for chat in (False, True):
            for requested in (None, 65536):
                scope = {**self.scope, "nativeLane": "helper"}
                handler = self.request_handler(ledger, scope)
                row = self.chat_route() if chat else self.requesty_route()
                row.update(model="deployment", enabled=True, max_output_tokens=32768,
                           credential_file=str(self.root / "synthetic-key"))
                handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
                body = {"model": "deployment", "input": "test"}
                if requested: body["max_output_tokens"] = requested
                raw = json.dumps(body).encode()
                handler.rfile = io.BytesIO(raw)
                handler.headers["Content-Length"] = str(len(raw))
                upstream = Mock(side_effect=TimeoutError())
                with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                        patch.object(gateway, "FAILURE_LOG", self.root / "log"), \
                        patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                sent = json.loads(upstream.call_args.args[0].data)
                if requested is None:
                    self.assertTrue({"max_tokens", "max_output_tokens"}.isdisjoint(sent))
                else:
                    self.assertEqual(sent["max_tokens" if chat else "max_output_tokens"], requested)
        for value in (0, -1, False, None, "unlimited"):
            with self.assertRaises(ValueError):
                gateway.checked_request({"model": "deployment", "max_output_tokens": value}, self.scope, meter_only=True)
        with self.assertRaisesRegex(ValueError, "scope mismatch"):
            gateway.checked_request({"model": "other"}, self.scope, meter_only=True)

    def test_managed_route_output_budgets_validate_as_bounded_integers(self):
        document = json.loads((AZURE / "managed-models.requesty.example.json").read_text())
        neon, sol, flash = document["models"]
        neon.update(enabled=True, max_output_tokens=16_384)
        sol.update(enabled=True, max_output_tokens=24_576)
        flash["enabled"] = True
        registry, _, _ = managed.prepare(document)
        self.assertEqual([row.get("max_output_tokens") for row in registry["routes"]], [16_384, 24_576, None])
        for value in (None, True, "16384", 16.0, -1, 15, gateway.MAX_ROUTE_OUTPUT + 1):
            neon["max_output_tokens"] = value
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "invalid route output token budget"):
                managed.prepare(document)

    def test_selected_route_budget_reaches_the_provider_and_ledger_without_bypassing_caps(self):
        secret = str(self.root / "synthetic-key")
        routes = {
            "chat-model": {**self.chat_route(), "max_output_tokens": 16_384},
            "responses-model": {**self.requesty_route(), "max_output_tokens": 24_576},
            "legacy-model": self.requesty_route(),
        }
        for model, row in routes.items():
            row.update(model=model, enabled=True, credential_file=secret)
        ledger = gateway.Ledger(self.root / "route-budget.sqlite",
                                model_limits={"chat-model": {"calls": 10, "output_tokens": 20_000}})
        cases = (
            ("chat-model", {}, {}, 16_384, 16_384),
            ("responses-model", {}, {}, 24_576, 24_576),
            ("legacy-model", {}, {}, gateway.MAX_OUTPUT, gateway.MAX_OUTPUT),
            ("chat-model", {"max_output_tokens": 2_048}, {}, 2_048, 18_432),
            ("chat-model", {}, {"nativeLane": "helper"}, 1_024, 19_456),
            ("chat-model", {"max_output_tokens": 16_385}, {}, None, 19_456),
            ("chat-model", {"max_output_tokens": 1_000}, {}, None, 19_456),
            ("responses-model", {"model": "chat-model"}, {}, None, 24_576),
        )
        for model, override, lane, sent_cap, reserved in cases:
            with self.subTest(model=model, override=override, lane=lane):
                scope = {**self.scope, "model": model, **lane}
                handler = self.request_handler(ledger, scope)
                body = json.dumps({"model": model, "input": "Synthetic test", **override}).encode()
                handler.rfile = io.BytesIO(body); handler.headers["Content-Length"] = str(len(body))
                handler.__class__ = gateway.handler(routes, self.key, ledger)
                chat = model == "chat-model"
                reply = ({"id": "fixture", "choices": [{"finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}]}
                         if chat else {"id": "fixture", "object": "response", "status": "completed", "output": []})
                response = io.BytesIO(json.dumps(reply).encode()); response.headers = {"Content-Type": "application/json"}
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                        patch.object(gateway, "FAILURE_LOG", self.root / "route-budget-failures.jsonl"), \
                        patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                if sent_cap is None:
                    self.assertEqual(handler.statuses, [422 if override.get("max_output_tokens") == 1_000 else 403])
                    upstream.assert_not_called()
                else:
                    self.assertEqual(handler.statuses, [200]); upstream.assert_called_once()
                    wire = json.loads(upstream.call_args.args[0].data)
                    self.assertEqual(wire["max_tokens" if chat else "max_output_tokens"], sent_cap)
                self.assertEqual(ledger.view(scope, [model], now=1000)["models"][0]["outputReserved"], reserved)

    def test_pacing_is_persistent_bounded_and_never_renews_denied_credit(self):
        path = self.root / "pacing.sqlite"
        ledger = gateway.Ledger(path)
        self.assertEqual(ledger.pace("route", 65, now=1000), 0)
        self.assertEqual(gateway.Ledger(path).pace("route", 65, now=1005), 60)
        with self.assertRaises(gateway.PacingDenied) as denied:
            ledger.pace("route", 65, now=1000)
        self.assertEqual(denied.exception.retry_after, 130)
        self.assertEqual(ledger.pace("route", 65, now=1130), 0)
        self.assertEqual(ledger.pace("other", 65, now=1000), 0)
        for interval in (-1, 121, True, 1.5):
            with self.assertRaises(ValueError): ledger.pace("bad", interval, now=1000)
        with self.assertRaises(ValueError): ledger.pace("bad", 65, now=float("nan"))
        with self.assertRaises(ValueError): ledger.pace("bad", 65, now=1000, max_wait=76)

    def test_parallel_pacing_does_not_create_an_unbounded_wait_queue(self):
        ledger = gateway.Ledger(self.root / "pacing.sqlite")
        def admit(_index):
            try: return ledger.pace("route", 65, now=1000)
            except gateway.PacingDenied: return None
        with ThreadPoolExecutor(max_workers=8) as pool: results = list(pool.map(admit, range(16)))
        self.assertEqual(sorted(x for x in results if x is not None), [0, 65])
        self.assertEqual(ledger.pace("disabled", 0, now=1000), 0)

    def request_handler(self, ledger, scope):
        body = json.dumps({"model": "deployment", "input": "Synthetic check"}).encode()
        secret = self.root / "synthetic-key"; secret.write_text("not-a-real-key")
        routes = {"deployment": {"model": "deployment", "enabled": True, "base_url": "https://resource.services.ai.azure.com/openai/v1",
                                 "credential_file": str(secret), "auth_header": "api-key"}}
        handler = object.__new__(gateway.handler(routes, self.key, ledger))
        handler.path = "/v1/responses"; handler.connection = SimpleNamespace(settimeout=lambda _value: None)
        handler.headers = {"Content-Length": str(len(body)), "Authorization": "Bearer " + self.token(scope)}
        handler.rfile = io.BytesIO(body); handler.wfile = io.BytesIO()
        handler.statuses = []; handler.response_headers = {}
        handler.send_response = handler.statuses.append
        handler.send_header = lambda name, value: handler.response_headers.update({name: value})
        handler.end_headers = lambda: None
        return handler

    def test_capability_expiry_during_pacing_never_calls_the_provider(self):
        ledger = gateway.Ledger(self.root / "expiring-capability.sqlite")
        handler = self.request_handler(ledger, {**self.scope, "exp": 1001})
        now = [1000]
        def advance(seconds): now[0] += seconds
        with patch.object(gateway.time, "time", lambda: now[0]), patch.object(gateway, "wait_queue", lambda delay, _peer: advance(delay)), \
                patch.object(ledger, "pace", return_value=2), \
                patch.object(gateway.urllib.request, "build_opener") as upstream:
            handler.do_POST()
        self.assertEqual(handler.statuses, [403]); upstream.assert_not_called()
        self.assertEqual(json.loads(handler.wfile.getvalue())["error"]["code"], "INFERENCE_REQUEST_AUTH")
        view = ledger.view(self.scope, ["deployment"], now=1000)["models"][0]
        self.assertEqual((view["calls"], view["outputReserved"]), (1, 0))

    def test_busy_gateway_discards_only_the_upload_and_frames_429_before_reservation(self):
        ledger = gateway.Ledger(self.root / "busy.sqlite")
        full = gateway.threading.BoundedSemaphore(0)
        with patch.object(gateway.threading, "BoundedSemaphore", return_value=full):
            handler = self.request_handler(ledger, self.scope)
        data = json.dumps({"input": large_png_url()}).encode()
        handler.headers = HTTPMessage()
        handler.headers["Content-Length"] = str(len(data))
        handler.rfile = io.BytesIO(data + b"next")
        handler.connection = Mock()
        handler.connection.gettimeout.return_value = 15
        handler.do_POST()
        self.assertEqual(handler.statuses, [429])
        self.assertEqual(handler.rfile.read(), b"next")
        self.assertTrue(handler.close_connection)
        handler.connection.settimeout.assert_called_with(15)
        body = handler.wfile.getvalue()
        self.assertEqual(handler.response_headers["Content-Length"], str(len(body)))
        self.assertEqual(json.loads(body)["error"]["code"], "INFERENCE_COOLDOWN")
        self.assertNotIn("X-Rost-Inference-Request-Id", handler.response_headers)
        self.assertEqual(ledger.view(self.scope, ["deployment"])["models"][0]["calls"], 0)

    def test_busy_upload_deadline_is_not_renewed_by_slow_reads(self):
        headers = HTTPMessage()
        headers["Content-Length"] = "1000000"
        request = SimpleNamespace(headers=headers, connection=Mock(), rfile=Mock())
        request.rfile.read1.return_value = b"x"
        with patch.object(gateway.time, "monotonic", side_effect=[0, 0.01, gateway.OVERLOAD_DRAIN_SECONDS]):
            gateway.discard_busy_upload(request)
        request.rfile.read1.assert_called_once_with(64 * 1024)
        request.connection.settimeout.assert_called_with(request.connection.gettimeout.return_value)

    def test_busy_upload_skips_unbounded_or_ambiguous_bodies(self):
        size = ("Content-Length", "128")
        for fields in ((), (size, size), (size, ("Transfer-Encoding", "chunked")),
                       (size, ("Expect", "100-continue")), (("Content-Length", str(gateway.SESSION_WIRE_BYTES + 1)),)):
            with self.subTest(fields=fields):
                headers = HTTPMessage()
                for name, value in fields:
                    headers[name] = value
                request = SimpleNamespace(headers=headers, rfile=io.BytesIO(b"data"))
                gateway.discard_busy_upload(request)
                self.assertEqual(request.rfile.tell(), 0)

    def test_upstream_rate_limit_preserves_cooldown_without_leaking_its_body(self):
        ledger = gateway.Ledger(self.root / "limit.sqlite")
        handler = self.request_handler(ledger, self.scope)
        error = gateway.urllib.error.HTTPError("https://resource.services.ai.azure.com/openai/v1/responses", 429,
                                              "Quota", {"Retry-After": "65"}, io.BytesIO(b"private upstream details"))
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=lambda *_a, **_k: (_ for _ in ()).throw(error))):
            handler.do_POST()
        self.assertEqual(handler.statuses, [429]); self.assertEqual(handler.response_headers["Retry-After"], "65")
        self.assertNotIn(b"private upstream", handler.wfile.getvalue())

    def test_openrouter_forwarding_uses_server_key_and_streams_opaque_items_unchanged(self):
        ledger = gateway.Ledger(self.root / "limit.sqlite")
        row = self.openrouter_route(); row["model"] = "deployment"; row["enabled"] = True
        secret = self.root / "key"; secret.write_text("synthetic-provider-secret")
        row["credential_file"] = str(secret)
        # Use the same HTTP fixture with the real route closure and a synthetic upstream.
        handler = self.request_handler(ledger, self.scope)
        handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
        opaque = b'data: {"type":"response.output_item.done","item":{"type":"reasoning","encrypted_content":"opaque"}}\n\n'
        response = io.BytesIO(opaque); response.headers = {"Content-Type": "text/event-stream"}
        captured = []
        def upstream(request, **kwargs):
            captured.append(request)
            return response
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
        self.assertEqual(handler.statuses, [200]); self.assertEqual(handler.wfile.getvalue(), opaque)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0].full_url, "https://openrouter.ai/api/v1/responses")
        self.assertEqual(captured[0].get_header("Authorization"), "Bearer synthetic-provider-secret")
        forwarded = json.loads(captured[0].data)
        self.assertEqual(forwarded["model"], row["upstream_model"])
        self.assertEqual(forwarded["reasoning"]["effort"], "medium")
        self.assertNotIn(b"synthetic-provider-secret", handler.wfile.getvalue())

    def test_openrouter_transport_failure_does_not_fall_back_or_retry(self):
        ledger = gateway.Ledger(self.root / "limit.sqlite")
        handler = self.request_handler(ledger, self.scope)
        row = self.openrouter_route(); row.update(model="deployment", enabled=True, credential_file=str(self.root / "synthetic-key"))
        handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
        calls = []
        def fail(request, **kwargs):
            calls.append(request.full_url)
            raise gateway.urllib.error.URLError("synthetic private details")
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=fail)):
            handler.do_POST()
        self.assertEqual(handler.statuses, [503]); self.assertEqual(calls, ["https://openrouter.ai/api/v1/responses"])
        self.assertNotIn(b"private details", handler.wfile.getvalue())

    def test_buffered_reasoning_wait_uses_finite_model_budget_not_old_45_second_cutoff(self):
        ledger = gateway.Ledger(self.root / "slow-model.sqlite")
        handler = self.request_handler(ledger, self.scope)
        row = self.requesty_route(); row.update(model="deployment", enabled=True,
            upstream_api="chat_completions", credential_file=str(self.root / "synthetic-key"))
        handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
        document = {"id": "synthetic", "choices": [{"finish_reason": "stop",
            "message": {"role": "assistant", "content": "Synthetic result"}}]}
        response = io.BytesIO(json.dumps(document).encode()); response.headers = {}
        clock = [1000.0]; calls = []
        def upstream(_request, *, timeout):
            calls.append(timeout)
            self.assertEqual(timeout, 300)
            clock[0] += 65
            return response
        with patch.object(gateway.time, "time", lambda: 1000), \
                patch.object(gateway.time, "monotonic", lambda: clock[0]), \
                patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
        self.assertEqual(calls, [300]); self.assertEqual(handler.statuses, [200])
        self.assertIn(b"Synthetic result", handler.wfile.getvalue())
        self.assertEqual(gateway.UPSTREAM_TIMEOUT, 300)
        for value in ("0", "301", "unbounded"):
            with patch.dict(gateway.os.environ, ROST_TEST_TIMEOUT=value), self.assertRaises(ValueError):
                gateway.bounded_setting("ROST_TEST_TIMEOUT", 300, 5, 300)

    def test_status_poll_tracks_owned_request_until_timeout_without_replay(self):
        ledger = gateway.Ledger(self.root / "status.sqlite")
        scope = {**self.scope, "nativeLane": "execute"}
        handler = self.request_handler(ledger, scope)
        row = {**self.chat_route(), "enabled": True, "model": "deployment",
               "credential_file": str(self.root / "synthetic-key")}
        shared = gateway.handler({"deployment": row}, self.key, ledger)
        handler.__class__ = shared
        clock = [1000.0]
        calls = []

        def poll(auth_scope=scope, auth=None):
            request = self.request_handler(ledger, auth_scope)
            request.__class__ = shared
            request.path = "/v1/status"
            if auth is not None:
                request.headers["Authorization"] = auth
            request.do_GET()
            return request.statuses[0], json.loads(request.wfile.getvalue()), request.response_headers

        def sleep(seconds):
            status, value, headers = poll()
            self.assertEqual((status, value["phase"], value["remainingMs"]), (200, "queued", 315000))
            self.assertEqual(headers["Cache-Control"], "no-store")
            calls.append(value["requestId"])
            clock[0] += seconds

        def upstream(_req, *, timeout):
            self.assertEqual(timeout, 300)
            _, status, _ = poll()
            self.assertEqual(status, {"phase": "waiting_provider", "requestId": calls[0], "remainingMs": 300000})
            for other in ({**scope, name: "different"} for name in ("space", "user", "bot", "run")):
                self.assertEqual(poll(other)[:2], (200, {"phase": "idle"}))
            self.assertEqual(poll({**scope, "nativeLane": "helper"})[:2], (200, {"phase": "idle"}))
            self.assertEqual(poll({**scope, "exp": scope["exp"] + 1})[:2], (200, {"phase": "idle"}))
            self.assertEqual(poll(auth="Bearer invalid")[0], 403)
            self.assertEqual(poll({**scope, "exp": 1000})[0], 403)
            self.assertEqual(poll({**scope, "purpose": "budget"})[0], 403)
            clock[0] += 180
            self.assertEqual(poll()[1]["remainingMs"], 120000)
            clock[0] += 120
            self.assertEqual(poll()[1]["remainingMs"], 0)
            raise TimeoutError("PRIVATE_PROVIDER_REPLY")

        with patch.object(gateway.time, "time", return_value=1000), \
                patch.object(gateway.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(gateway, "wait_queue", side_effect=lambda delay, _peer: sleep(delay)), \
                patch.object(ledger, "pace", return_value=15), \
                patch.object(gateway, "FAILURE_LOG", self.root / "status-failures.jsonl"), \
                patch.object(gateway.urllib.request, "build_opener",
                             return_value=SimpleNamespace(open=upstream)) as opener:
            self.assertEqual(poll()[:2], (200, {"phase": "idle"}))
            handler.do_POST()
            self.assertEqual(poll()[:2], (200, {"phase": "idle"}))
            opener.assert_called_once()
        self.assertEqual(handler.statuses, [504])
        self.assertIn(b"INFERENCE_MODEL_WAIT_EXPIRED", handler.wfile.getvalue())
        self.assertNotIn(b"PRIVATE_PROVIDER_REPLY", handler.wfile.getvalue())
        self.assertRegex(calls[0], r"^[a-f0-9-]{36}$")

    def test_model_timeout_is_distinct_without_retry_refund_or_partial_tools(self):
        for read_timeout in (False, True):
            with self.subTest(read_timeout=read_timeout):
                ledger = gateway.Ledger(self.root / ("timeout-read.sqlite" if read_timeout else "timeout-open.sqlite"))
                handler = self.request_handler(ledger, self.scope)
                row = self.requesty_route(); row.update(model="deployment", enabled=True,
                    upstream_api="chat_completions", credential_file=str(self.root / "synthetic-key"))
                handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
                class Response(io.BytesIO):
                    headers = {}
                    def read1(self, _size): raise TimeoutError("PRIVATE_KEY PRIVATE_ROSTER")
                calls = []
                def upstream(_request, **kwargs):
                    calls.append(kwargs)
                    if read_timeout: return Response(b'{"choices":[')
                    raise TimeoutError("PRIVATE_KEY PRIVATE_ROSTER")
                log = self.root / ("read-failure.jsonl" if read_timeout else "open-failure.jsonl")
                with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                        patch.object(gateway, "ERROR_DIAGNOSTICS", 0), patch.object(gateway, "FAILURE_LOG", log), \
                        patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                self.assertEqual(len(calls), 1); self.assertEqual(handler.statuses, [504])
                self.assertIn(b"INFERENCE_MODEL_WAIT_EXPIRED", handler.wfile.getvalue())
                self.assertNotIn(b"PRIVATE_", handler.wfile.getvalue())
                with closing(ledger.connect()) as db:
                    rows = db.execute("SELECT status,output_reserved FROM reservations").fetchall()
                self.assertEqual(rows, [("unknown", gateway.MAX_OUTPUT)])
                record = json.loads(log.read_text())
                self.assertEqual(record["category"], "timeout")
                self.assertEqual(record["phase"], "provider_read" if read_timeout else "provider_wait")
                self.assertIsNotNone(record["reservation"])
                self.assertNotIn("PRIVATE_", log.read_text())
                self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)

    def test_failure_metadata_is_bounded_payload_free_and_symlink_safe(self):
        log = self.root / "safe-failure.jsonl"
        with patch.object(gateway, "FAILURE_LOG", log):
            gateway.capture_request_failure(ValueError("SECRET client roster"), "SECRET", "SECRET", gateway.time.monotonic())
        record = json.loads(log.read_text())
        self.assertEqual(record["phase"], "unknown"); self.assertIsNone(record["reservation"])
        self.assertNotIn("SECRET", log.read_text()); self.assertNotIn("roster", log.read_text())
        log.write_bytes(b"x" * 1024**2)
        with patch.object(gateway, "FAILURE_LOG", log):
            gateway.capture_request_failure(TimeoutError(), "provider_wait", None, gateway.time.monotonic())
        self.assertEqual(log.stat().st_size, 1024**2)
        untouched = self.root / "untouched"; untouched.write_text("private existing data")
        link = self.root / "failure-link"; link.symlink_to(untouched)
        with patch.object(gateway, "FAILURE_LOG", link):
            gateway.capture_request_failure(TimeoutError(), "provider_wait", None, gateway.time.monotonic())
        self.assertEqual(untouched.read_text(), "private existing data")

    def adaptive(self):
        r = gateway.resources
        patchers = [patch.object(r, 'ADAPTIVE', True), patch.object(r, 'POOL', 192 * r.MIB),
                    patch.object(r, 'memory_bounds', return_value=(256 * r.MIB, 40 * r.MIB))]
        for p in patchers:
            p.start()
            self.addCleanup(p.stop)
        return r

    def test_adaptive_context_and_large_buffered_reply(self):
        r = self.adaptive()
        ledger = gateway.Ledger(self.root / 'adaptive.sqlite', usage_mode='meter_only')
        h = self.request_handler(ledger, {**self.scope, 'nativeLane': 'helper'})
        raw = b'{"model":"deployment","input":""}'
        raw = raw[:-2] + b'a' * (1209571 - len(raw)) + raw[-2:]
        h.headers["Content-Length"] = str(len(raw))
        h.rfile = io.BytesIO(raw)
        doc = self.buffered_document()
        doc['output'] = [doc['output'][1]]
        doc['output'][0]['content'][0]['text'] = 'r' * (r.MIB + 1)
        response = io.BytesIO(json.dumps(doc).encode())
        response.headers = {}
        upstream = Mock(return_value=response)
        with patch.object(gateway, 'MAX_BODY', r.buffer_bytes(0)), patch.object(gateway, 'BUFFERED_REPLY_LIMIT', r.buffer_bytes(0)), \
                patch.object(gateway.time, 'time', lambda: 1000), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
            h.do_POST()
        upstream.assert_called_once()
        self.assertEqual(h.statuses, [200])
        self.assertIn(b'response.completed', h.wfile.getvalue())
        self.assertEqual(r._reserved, 0)

    def test_adaptive_rejects_pressure_before_dispatch_and_recovers(self):
        r = self.adaptive()
        ledger = gateway.Ledger(self.root / 'pressure.sqlite', usage_mode='meter_only')
        h = self.request_handler(ledger, self.scope)
        h.connection = Mock()
        headers = HTTPMessage()
        for key, value in h.headers.items(): headers[key] = value
        h.headers = headers
        other = r.Lease()
        try:
            other.take(r.POOL // 2)
            other.take(r.POOL // 2 - 1)
            with patch.object(gateway.time, 'time', lambda: 1000), patch.object(gateway.urllib.request, 'build_opener') as upstream:
                h.do_POST()
            self.assertEqual(h.statuses, [503])
            upstream.assert_not_called()
            self.assertEqual(r._reserved, r.POOL - 1)
        finally:
            other.close()
        lease = r.Lease()
        lease.take(4096)
        lease.grow_reply(4096)
        with patch.object(r, 'memory_bounds', return_value=(256*r.MIB, 250*r.MIB)):
            with self.assertRaises(r.CapacityError): lease.grow_reply(2*r.MIB)
        lease.close()
        self.assertEqual(r._reserved, 0)

    def test_adaptive_storage_preserves_old_record_on_disk_pressure(self):
        r = self.adaptive()
        store = gateway.Continuations(self.root / 'state.db')
        owner = ['space','user','bot']
        record = store.put(owner, b'prior')
        fs = SimpleNamespace(f_blocks=1000, f_bavail=99, f_frsize=r.MIB)
        with patch.object(r.os, 'statvfs', return_value=fs):
            with self.assertRaises(r.CapacityError): store.put(owner, b'new')
        self.assertEqual(store.get(record), b'prior')

    def test_adaptive_cgroup_requires_finite_memory_and_respects_high(self):
        r = gateway.resources
        with patch.object(r, 'CGROUP', self.root):
            with self.assertRaises(r.CapacityError): r.memory_bounds()
            (self.root / 'memory.max').write_text('max')
            (self.root / 'memory.high').write_text('max')
            (self.root / 'memory.current').write_text('1024')
            with self.assertRaises(r.CapacityError): r.memory_bounds()
            (self.root / 'memory.max').write_text('4096')
            (self.root / 'memory.high').write_text('2048')
            self.assertEqual(r.memory_bounds(), (2048, 1024))

    def test_excess_context_is_rejected_before_reading_or_dispatch_and_explains_failure(self):
        ledger = gateway.Ledger(self.root / "context-limit.sqlite")
        handler = self.request_handler(ledger, self.scope)
        handler.headers["Content-Length"] = str(gateway.MAX_BODY + 1)
        log = self.root / "context-limit.jsonl"
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "FAILURE_LOG", log), \
                patch.object(gateway.urllib.request, "build_opener") as upstream:
            handler.do_POST()
        self.assertEqual(handler.statuses, [413])
        self.assertEqual(handler.rfile.tell(), 0)
        upstream.assert_not_called()
        self.assertIn(b"INFERENCE_CONTEXT_BYTES", handler.wfile.getvalue())
        self.assertIn(b"context length", handler.wfile.getvalue())
        reason = json.loads(log.read_text())
        self.assertEqual(reason["reason"], "context_bytes")
        self.assertEqual(reason["declared_bytes"], gateway.MAX_BODY + 1)
        self.assertEqual(reason["limit_bytes"], gateway.MAX_BODY)
        self.assertIsNone(reason["reservation"])

    def test_entire_wire_request_is_bounded_before_body_read(self):
        ledger = gateway.Ledger(self.root / "wire-limit.sqlite")
        handler = self.request_handler(ledger, self.scope)
        handler.headers["Content-Length"] = str(gateway.SESSION_WIRE_BYTES + 1)
        with patch.object(gateway, "FAILURE_LOG", self.root / "wire-limit.jsonl"), \
                patch.object(gateway.urllib.request, "build_opener") as upstream:
            handler.do_POST()
        self.assertEqual(handler.statuses, [413])
        self.assertEqual(handler.rfile.tell(), 0)
        upstream.assert_not_called()

    def test_context_envelope_can_be_set_to_two_mib_but_not_unbounded(self):
        ledger = gateway.Ledger(self.root / "large-context.sqlite")
        handler = self.request_handler(ledger, self.scope)
        large = json.dumps({"model": "deployment", "input": "synthetic " * 110_000}).encode()
        self.assertGreater(len(large), 1024**2)
        handler.headers["Content-Length"] = str(len(large))
        handler.rfile = io.BytesIO(large)
        response = io.BytesIO(b'{"object":"response","status":"completed"}'); response.headers = {}
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MAX_BODY", 2 * 1024**2), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=lambda *_args, **_kwargs: response)):
            handler.do_POST()
        self.assertEqual(handler.statuses, [200])
        with patch.dict(gateway.os.environ, ROST_TEST_BODY=str(2 * 1024**2 + 1)), self.assertRaises(ValueError):
            gateway.bounded_setting("ROST_TEST_BODY", 1024**2, 64 * 1024, 2 * 1024**2)

    def test_user_visible_manager_instructions_do_not_publish_backend_configuration(self):
        visible = (AZURE / "runtime/manager-roster-bot.md").read_text()
        for internal in ("Gurobi", "GRB_LICENSE_FILE", "__LICENSE_PATH__", "/run/rost-license"):
            self.assertNotIn(internal, visible)
        self.assertIn("operator configuration private and unchanged", visible)
        self.assertIn("do not falsify certificates", visible)
        self.assertIn("authenticated external approval boundary", visible)
        self.assertLess(len(visible.encode()), 3000)
        self.assertIn("Runtime configuration and checks of runtime credentials are operator-only",
                      (AZURE / "runtime/roster-workflow.md").read_text())

    def test_uploaded_workbook_workflow_preserves_person_specific_leave_and_recovery(self):
        guide = (AZURE / "runtime/roster-workflow.md").read_text()
        for required in ("attachment/workspace path", "cell/sheet provenance", "do not transfer one person's leave",
                         "overwrite partial work or restart a numerical job", "verify_export.py", "attach_file"):
            self.assertIn(required, guide)
        self.assertNotIn("GRB_LICENSE_FILE=/home/rakazo/gurobi.lic", guide)
        image = (AZURE / "Dockerfile.native-runtime").read_text()
        self.assertIn("COPY runtime/roster-workflow.md runtime/agent-ui.md /opt/team/runtime/", image)
        self.assertNotIn("/opt/rost/", image)

    def test_requesty_forwarding_uses_private_key_exact_model_and_unchanged_stream(self):
        ledger = gateway.Ledger(self.root / "requesty.sqlite")
        row = self.requesty_route(); row.update(model="deployment", enabled=True)
        secret = self.root / "requesty-key"; secret.write_text("synthetic-requesty-secret")
        row["credential_file"] = str(secret)
        handler = self.request_handler(ledger, self.scope)
        handler.__class__ = gateway.handler({"deployment": row}, self.key, ledger)
        stream = (b'event: response.completed\r\ndata: {"type":"response.completed",\r\n'
                  b'data: "response":{"id":"resp_forwarded","status":"completed","object":"response",'
                  b'"usage":{"input_tokens":23,"output_tokens":3}}}\r\n\r\n')
        response = io.BytesIO(stream); response.headers = {"Content-Type": "Text/Event-Stream; charset=utf-8"}
        calls = []
        def upstream(request, **kwargs):
            calls.append(request)
            return response
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
        self.assertEqual(handler.statuses, [200]); self.assertEqual(handler.wfile.getvalue(), stream)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].full_url, "https://router.requesty.ai/v1/responses")
        self.assertEqual(calls[0].get_header("Authorization"), "Bearer synthetic-requesty-secret")
        forwarded = json.loads(calls[0].data)
        self.assertEqual(forwarded["model"], row["upstream_model"])
        self.assertNotIn("provider", forwarded)
        self.assertNotIn(b"synthetic-requesty-secret", handler.wfile.getvalue())
        charged = ledger.view(self.scope, ['deployment'], now=1000)['models'][0]
        self.assertEqual((charged['outputTokens'], charged['outputReserved']), (3, 3))

    def test_upstream_unavailability_is_not_misreported_as_auth_failure_or_retried(self):
        ledger = gateway.Ledger(self.root / "limit.sqlite")
        handler = self.request_handler(ledger, self.scope)
        error = gateway.urllib.error.HTTPError("https://openrouter.ai/api/v1/responses", 503, "At capacity",
                                              {"Retry-After": "2"}, io.BytesIO(b"private provider details"))
        with patch.object(gateway.time, "time", lambda: 1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=lambda *_a, **_k: (_ for _ in ()).throw(error))):
            handler.do_POST()
        self.assertEqual(handler.statuses, [503]); self.assertEqual(handler.response_headers["Retry-After"], "2")
        self.assertIn(b"INFERENCE_UNAVAILABLE", handler.wfile.getvalue())
        self.assertNotIn(b"private provider details", handler.wfile.getvalue())
        with closing(ledger.connect()) as db:
            self.assertEqual(db.execute("SELECT status FROM reservations").fetchall(), [("http_503_rejected_no_retry",)])

    def test_local_diagnostic_never_logs_unknown_exception_details(self):
        path = self.root / "local-errors.jsonl"
        with patch.object(gateway, "ERROR_LOG", path), patch.object(gateway, "ERROR_DIAGNOSTICS", 0):
            gateway.capture_local_error(ValueError("invalid signature"))
        self.assertFalse(path.exists())
        with patch.object(gateway, "ERROR_LOG", path), patch.object(gateway, "ERROR_DIAGNOSTICS", 1):
            gateway.capture_local_error(ValueError("output allowance exceeds cap"))
            gateway.capture_local_error(ValueError("credential=private-secret client=private-roster"))
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        self.assertEqual(rows[0]["reason"], "output allowance exceeds cap")
        self.assertEqual(rows[1]["reason"], "unclassified local rejection")
        self.assertNotIn("private-secret", path.read_text())
        self.assertNotIn("private-roster", path.read_text())
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        path.write_bytes(b"x" * 1024**2)
        with patch.object(gateway, "ERROR_LOG", path), patch.object(gateway, "ERROR_DIAGNOSTICS", 1):
            gateway.capture_local_error(ValueError("invalid signature"))
        self.assertEqual(path.stat().st_size, 1024**2)

    def test_upstream_failures_keep_actionable_codes_without_retaining_raw_provider_errors(self):
        cases = (
            (400, {'code': 'context_length_exceeded'}, 413, 'INFERENCE_CONTEXT_LIMIT', 'context_limit'),
            (412, {}, 422, 'INFERENCE_UPSTREAM_REQUEST_INVALID', 'request_rejected'),
            (413, {}, 413, 'INFERENCE_CONTEXT_BYTES', 'payload_limit'),
            (400, {'status': 'INVALID_ARGUMENT'}, 422, 'INFERENCE_UPSTREAM_REQUEST_INVALID', 'request_rejected'),
            (401, {}, 403, 'INFERENCE_REQUEST_AUTH', 'authorization'),
            (402, {}, 402, 'INFERENCE_CREDITS', 'credits'),
            (404, {}, 404, 'INFERENCE_MODEL_NOT_FOUND', 'model_missing'),
            (400, {'code': 'model_not_found'}, 404, 'INFERENCE_MODEL_NOT_FOUND', 'model_missing'),
            (429, {'type': 'insufficient_quota'}, 402, 'INFERENCE_CREDITS', 'credits'),
            (429, {'code': 'organization_usage_limit_exceeded'}, 402, 'INFERENCE_CREDITS', 'credits'),
            (429, {'status': 'RESOURCE_EXHAUSTED'}, 429, 'INFERENCE_COOLDOWN', 'rate_limit'),
            (504, {}, 504, 'INFERENCE_MODEL_WAIT_EXPIRED', 'timeout'),
            (529, {'code': 'overloaded_error'}, 503, 'INFERENCE_UNAVAILABLE', 'unavailable'),
        )
        for i, (incoming, detail, outgoing, code, reason) in enumerate(cases):
            with self.subTest(incoming=incoming, detail=detail):
                ledger = gateway.Ledger(self.root / f'failure-{i}.sqlite')
                handler = self.request_handler(ledger, self.scope)
                log = self.root / f'failure-{i}.jsonl'
                optional = self.root / f'optional-{i}.jsonl'
                error = gateway.urllib.error.HTTPError("https://fixture.invalid/responses", incoming, 'PRIVATE_REASON',
                    {'Retry-After': '2'}, io.BytesIO(json.dumps({'error': {**detail, 'message': 'PRIVATE_PROVIDER_PAYLOAD'}}).encode()))
                upstream = Mock(side_effect=error)
                with patch.object(gateway.time, "time", return_value=1000), patch.object(gateway, "MIN_INTERVAL", 0), \
                        patch.object(gateway, "FAILURE_LOG", log), patch.object(gateway, "ERROR_LOG", optional), \
                        patch.object(gateway, "ERROR_DIAGNOSTICS", 1), \
                        patch.object(gateway.urllib.request, "build_opener", return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                payload = handler.wfile.getvalue()
                self.assertEqual((handler.statuses[0], json.loads(payload)['error']['code']), (outgoing, code))
                self.assertEqual(handler.response_headers.get('Retry-After'),
                                 '2' if outgoing in (429, 503, 504) else None)
                self.assertNotIn(b'PRIVATE_', payload)
                self.assertNotIn('PRIVATE_', log.read_text())
                self.assertNotIn('PRIVATE_', optional.read_text() if optional.exists() else '')
                record = json.loads(log.read_text())
                self.assertEqual((record['reason'], record['http_status'], record['run']),
                                 (reason, incoming, self.scope['run']))
                self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)

    def test_upstream_error_body_and_retry_after_have_finite_parsing(self):
        make_error = lambda body: gateway.urllib.error.HTTPError(
            'https://fixture.invalid', 429, '', {}, io.BytesIO(body))
        valid = b'{"error":{"type":"insufficient_quota"}}'
        self.assertEqual(gateway.read_upstream_error(make_error(valid)), {'type': 'insufficient_quota'})
        for bad in (valid + b' ' * 16384, b'[' * 12000, b'invalid', b'\xff'):
            self.assertIsNone(gateway.read_upstream_error(make_error(bad)))
        with patch.object(gateway.time, 'time', return_value=1000):
            self.assertEqual(gateway.retry_after_seconds({'Retry-After': 'Thu, 01 Jan 1970 00:16:42 GMT'}), 2)
            self.assertEqual(gateway.retry_after_seconds({'Retry-After': '999999'}), 3600)
            for value in ('1' * 5000, 'not-a-date', '-1', '２'):
                self.assertIsNone(gateway.retry_after_seconds({'Retry-After': value}))

    def test_truncated_upstream_reply_never_settles_or_appends_an_error_to_sse(self):
        for mode in ('buffered_length', 'buffered_read', 'buffered_timeout', 'stream_length', 'stream_read'):
            with self.subTest(mode=mode):
                scope = {**self.scope, 'nativeLane': 'helper'} if mode.startswith('buffered') else self.scope
                ledger = gateway.Ledger(self.root / (mode + '.sqlite'))
                handler = self.request_handler(ledger, scope)
                log = self.root / (mode + '.jsonl')
                payload = (b'data: {"type":"response.completed","response":{"id":"resp-fixture","status":"completed",'
                           b'"object":"response","usage":{"input_tokens":10,"output_tokens":1}}}\n\n')
                if mode.startswith('buffered'):
                    payload = json.dumps(dict(self.buffered_document(), output=[], usage={'input_tokens': 10, 'output_tokens': 1})).encode()
                response = io.BytesIO(payload)
                response.headers = {'Content-Type': 'text/event-stream'}
                if mode.endswith('length'):
                    response.headers['Content-Length'] = str(len(payload) + 10)
                elif mode.endswith('read'):
                    response.read1 = Mock(side_effect=[payload, IncompleteRead(b'PRIVATE_PARTIAL', 20)])
                else:
                    response.read1 = Mock(side_effect=TimeoutError('PRIVATE_TIMEOUT'))
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway, 'FAILURE_LOG', log), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                actual = handler.wfile.getvalue()
                if mode.startswith('buffered'):
                    self.assertEqual(handler.statuses, [504 if mode.endswith('timeout') else 503])
                    self.assertNotIn(b'response.completed', actual)
                else:
                    self.assertEqual(handler.statuses, [200])
                    self.assertEqual(actual, payload)
                self.assertNotIn(b'PRIVATE_', actual)
                self.assertNotIn('PRIVATE_', log.read_text())
                self.assertEqual(json.loads(log.read_text())['phase'], 'provider_read')
                charged = ledger.view(scope, ['deployment'], now=1000)['models'][0]
                self.assertIsNone(charged['outputTokens'])
                self.assertGreater(charged['outputReserved'], 0)

    def test_reply_size_limits_are_typed_before_publication_and_do_not_refund(self):
        for case in ('buffered_header', 'stream_header', 'buffered_body', 'buffered_events'):
            with self.subTest(case=case):
                scope = {**self.scope, 'nativeLane': 'helper'} if case.startswith('buffered') else self.scope
                ledger = gateway.Ledger(self.root / (case + '.sqlite'))
                handler = self.request_handler(ledger, scope)
                log = self.root / (case + '.jsonl')
                if case == 'buffered_events':
                    payload = json.dumps({**self.buffered_document(), 'output': [
                        {'type': 'message', 'role': 'assistant',
                         'content': [{'type': 'output_text', 'text': 'PRIVATE_PAYLOAD'}]}]}).encode()
                else:
                    payload = b'PRIVATE_PAYLOAD' * 8
                response = io.BytesIO(payload)
                response.headers = {'Content-Type': 'application/json'}
                if case.endswith('_header'): response.headers['Content-Length'] = str(len(payload))
                response.read1 = Mock(wraps=response.read1)
                upstream = Mock(return_value=response)
                with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                        patch.object(gateway, 'FAILURE_LOG', log), patch.object(gateway, 'STREAM_REPLY_LIMIT', 64), \
                        patch.object(gateway, 'BUFFERED_REPLY_LIMIT', 4096 if case.endswith('_events') else 64), \
                        patch.object(gateway, 'FRAMED_REPLY_LIMIT', 128), \
                        patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
                    handler.do_POST()
                upstream.assert_called_once()
                if case.endswith('_header'): response.read1.assert_not_called()
                if case == 'buffered_body': response.read1.assert_called_once_with(65)
                actual = handler.wfile.getvalue()
                self.assertEqual(handler.statuses, [422])
                self.assertEqual(json.loads(actual)['error']['code'], 'INFERENCE_REPLY_BYTES')
                self.assertNotIn(b'PRIVATE_PAYLOAD', actual)
                record = json.loads(log.read_text())
                self.assertEqual(record['reason'], 'response_event_limit' if case.endswith('_events') else 'response_body_limit')
                self.assertGreater(record['payload_bytes'], record['limit_bytes'])
                self.assertNotIn('PRIVATE_PAYLOAD', log.read_text())
                view = ledger.view(scope, ['deployment'], now=1000)['models'][0]
                self.assertEqual((view['calls'], view['outputTokens']), (1, None))

    def test_reply_that_reaches_eof_after_the_deadline_is_not_published_or_settled(self):
        scope = {**self.scope, 'nativeLane': 'plan'}
        ledger = gateway.Ledger(self.root / 'late.sqlite')
        handler = self.request_handler(ledger, scope)
        clock = [0]
        document = {**self.buffered_document(), 'output': [], 'usage': {'input_tokens': 10, 'output_tokens': 1}}
        response = io.BytesIO(json.dumps(document).encode()); response.headers = {}
        read = response.read1
        def late_eof(size):
            chunk = read(size)
            if not chunk: clock[0] += gateway.UPSTREAM_TIMEOUT + 1
            return chunk
        response.read1 = late_eof
        upstream = Mock(return_value=response)
        with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                patch.object(gateway.time, 'monotonic', side_effect=lambda: clock[0]), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
        upstream.assert_called_once()
        self.assertEqual(handler.statuses, [504])
        self.assertIn(b'INFERENCE_MODEL_WAIT_EXPIRED', handler.wfile.getvalue())
        self.assertIsNone(ledger.view(scope, ['deployment'], now=1000)['models'][0]['outputTokens'])

    def test_legacy_client_disconnect_before_dispatch_releases_reservation_without_inference(self):
        import socket
        for delay in (0, 1):
            with self.subTest(delay=delay):
                ledger = gateway.Ledger(self.root / f'disconnect-queued-{delay}.sqlite')
                handler = self.request_handler(ledger, self.scope)
                peer, conn = socket.socketpair()
                with peer, conn:
                    handler.connection = conn
                    if not delay: peer.close()
                    with patch.object(gateway.time, 'time', return_value=1000), \
                            patch.object(gateway.time, 'sleep', side_effect=lambda _seconds: peer.close()), \
                            patch.object(ledger, 'pace', return_value=delay), \
                            patch.object(gateway.urllib.request, 'build_opener') as upstream:
                        handler.do_POST()
                        upstream.assert_not_called()
                        poll = self.request_handler(ledger, self.scope)
                        poll.path = '/v2/status/' + handler.inference_request_id
                        poll.do_GET()
                    terminal = json.loads(poll.wfile.getvalue())
                self.assertEqual(terminal['outcome'], 'cancelled')
                self.assertFalse(terminal['dispatchAttempted'])
                self.assertEqual(terminal['error']['code'], 'INFERENCE_CLIENT_DISCONNECTED')
                self.assertEqual(ledger.view(self.scope, ['deployment'], now=1000)['models'][0]['outputReserved'], 0)

    def test_legacy_client_disconnect_during_read_stops_delivery_without_releasing_the_hold(self):
        import socket
        ledger = gateway.Ledger(self.root / 'disconnect-in-flight.sqlite')
        scope = {**self.scope, 'nativeLane': 'execute'}
        handler = self.request_handler(ledger, scope)
        peer, conn = socket.socketpair()
        with peer, conn:
            handler.connection = conn
            response = io.BytesIO(b'{"output":[],"usage":{"input_tokens":10,"output_tokens":2}}')
            response.headers = {'Content-Type': 'application/json'}
            read = response.read1
            def close_client(length):
                peer.close()
                return read(length)
            response.read1 = Mock(side_effect=close_client)
            send = Mock(return_value=response)
            with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                    patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=send)):
                handler.do_POST()
                poll = self.request_handler(ledger, scope)
                poll.path = '/v2/status/' + handler.inference_request_id
                poll.do_GET()
            terminal = json.loads(poll.wfile.getvalue())
        send.assert_called_once()
        response.read1.assert_called_once()
        self.assertEqual(handler.statuses, [])
        self.assertEqual(handler.wfile.getvalue(), b'')
        self.assertTrue(terminal['dispatchAttempted'])
        self.assertEqual(terminal['outcome'], 'outcome_unknown')
        self.assertEqual(terminal['error']['code'], 'INFERENCE_DELIVERY_UNKNOWN')
        self.assertIsNone(ledger.view(scope, ['deployment'], now=1000)['models'][0]['outputTokens'])

    def test_legacy_client_disconnect_interrupts_stalled_provider_headers_and_body(self):
        from http.client import HTTPSConnection
        import socket
        import threading
        for with_headers in (False, True):
            with self.subTest(with_headers=with_headers), ThreadPoolExecutor(max_workers=1) as pool:
                ledger = gateway.Ledger(self.root / f'legacy-stalled-{with_headers}.sqlite')
                scope = {**self.scope, 'nativeLane': 'execute'}
                handler = self.request_handler(ledger, scope)
                peer, conn = socket.socketpair()
                client, server = socket.socketpair()
                with peer, conn, client, server:
                    handler.connection = conn
                    server.settimeout(2)
                    client.settimeout(2)
                    reading = threading.Event()
                    original = gateway.read_reply_chunk

                    def read(*args):
                        reading.set()
                        return original(*args)

                    def connect(connection):
                        # Inject a socket at the HTTPS connection boundary, without network or keys.
                        connection.sock = client

                    with patch.object(HTTPSConnection, 'connect', connect), \
                            patch.object(gateway.urllib.request, 'getproxies', return_value={}), \
                            patch.object(gateway, 'read_reply_chunk', side_effect=read), \
                            patch.object(gateway, 'MIN_INTERVAL', 0), \
                            patch.object(gateway, 'UPSTREAM_TIMEOUT', 2), \
                            patch.object(gateway.time, 'time', return_value=1000):
                        handled = pool.submit(handler.do_POST)
                        try:
                            self.assertTrue(server.recv(8192).startswith(b'POST '))
                            if with_headers:
                                server.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n'
                                               b'Content-Type: application/json\r\nConnection: close\r\n\r\n')
                                self.assertTrue(reading.wait(1), "gateway did not reach the body read")
                            peer.close()
                            handled.result(timeout=.8)
                        finally:
                            if not handled.done(): server.shutdown(socket.SHUT_RDWR)
                            handled.result(timeout=2)
                        poll = self.request_handler(ledger, scope)
                        poll.path = '/v2/status/' + handler.inference_request_id
                        poll.do_GET()
                        terminal = json.loads(poll.wfile.getvalue())
                    self.assertEqual(handler.statuses, [])
                    self.assertEqual(terminal['outcome'], 'outcome_unknown')
                    self.assertTrue(terminal['dispatchAttempted'])
                    self.assertEqual(terminal['error']['code'], 'INFERENCE_DELIVERY_UNKNOWN')
                    usage = ledger.view(scope, ['deployment'], now=1000)['models'][0]
                    self.assertEqual((usage['calls'], usage['outputReserved'], usage['outputTokens']),
                                     (1, gateway.MAX_OUTPUT, None))

    def test_client_disconnect_is_not_misreported_as_provider_unavailability(self):
        ledger = gateway.Ledger(self.root / 'disconnect.sqlite')
        handler = self.request_handler(ledger, self.scope)
        handler.wfile.write = Mock(side_effect=BrokenPipeError('PRIVATE_PEER'))
        response = io.BytesIO(b'data: partial\n\n')
        response.headers = {'Content-Type': 'text/event-stream'}
        upstream = Mock(return_value=response)
        log = self.root / 'disconnect.jsonl'
        with patch.object(gateway.time, 'time', return_value=1000), patch.object(gateway, 'MIN_INTERVAL', 0), \
                patch.object(gateway, 'FAILURE_LOG', log), \
                patch.object(gateway.urllib.request, 'build_opener', return_value=SimpleNamespace(open=upstream)):
            handler.do_POST()
            poll = self.request_handler(ledger, self.scope)
            poll.path = '/v2/status/' + handler.response_headers['X-Rost-Inference-Request-Id']
            poll.do_GET()
        upstream.assert_called_once()
        handler.wfile.write.assert_called_once()
        self.assertEqual(handler.statuses, [200])
        record = json.loads(log.read_text())
        self.assertEqual((record['category'], record['phase']), ('transport', 'publish'))
        self.assertNotIn('reason', record)
        self.assertNotIn('PRIVATE_PEER', log.read_text())
        terminal = json.loads(poll.wfile.getvalue())
        self.assertEqual(terminal['outcome'], 'outcome_unknown')
        self.assertEqual(terminal['error'], {'source': 'delivery', 'stage': 'publish', 'code': 'INFERENCE_DELIVERY_UNKNOWN'})

    def test_config_is_private_disabled_and_never_overwrites(self):
        out = self.root / "deployment"
        args = (out, "https://resource.openai.azure.com/openai/v1", ["deployment"],
                Path("/srv/licenses/gurobi.lic"), "operator@example.com", "postgres:16@sha256:" + "a" * 64)
        configure.configure(*args)
        self.assertIn("HOSPITAL_WORKFLOWS_ENABLED=false", (out / ".env").read_text().splitlines())
        self.assertFalse(json.loads((out / "config/routes.json").read_text())["routes"][0]["enabled"])
        self.assertFalse(stat.S_IMODE((out / "secrets/capability_key").stat().st_mode) & 0o007)
        self.assertNotEqual((out / "secrets/capability_key").read_text(), (out / ".env").read_text())
        before = (out / ".env").read_bytes()
        with self.assertRaises(ValueError): configure.configure(*args)
        self.assertEqual(before, (out / ".env").read_bytes())

    def test_hospital_workflows_opt_in(self):
        out = self.root / "hospital"
        configure.configure(out, "https://resource.openai.azure.com/openai/v1", ["deployment"],
                            Path("/license"), "operator@example.com", "postgres@sha256:" + "a" * 64,
                            hospital_workflows=True)
        self.assertIn("HOSPITAL_WORKFLOWS_ENABLED=true", (out / ".env").read_text().splitlines())

    def test_actual_docker_postgres_repo_digest_is_accepted(self):
        configure.configure(self.root / "deployment", "https://resource.openai.azure.com/openai/v1", ["deployment"],
                            Path("/srv/licenses/gurobi.lic"), "operator@example.com", "postgres@sha256:" + "a" * 64)

    def test_compose_tmpfs_options_remain_one_mount(self):
        # The JSON-compatible flow sequence keeps its option comma inside a string.
        line = next(line.strip() for line in (AZURE / "compose.yaml").read_text().splitlines()
                    if line.strip().startswith("tmpfs:"))
        self.assertEqual(json.loads(line.split(":", 1)[1]), ["/tmp:size=16m,mode=1777"])

    def test_startup_smoke_requires_disabled_inference(self):
        path = self.root / "routes.json"
        for enabled in (True, None, 0, "false"):
            path.write_text(json.dumps({"schema": "rost/foundry-routes/v1", "routes": [{"enabled": enabled}]}))
            with self.assertRaises(ValueError): startup.disabled_routes(path)
        path.write_text(json.dumps({"schema": "rost/foundry-routes/v1", "routes": [{"enabled": False}]}))
        startup.disabled_routes(path)

    def test_hospital_smoke_checks_each_running_replica_against_expected_scope(self):
        states = [{"Service": role, "ID": container} for role, container in
                  [("api", "a"), ("worker", "b"), ("worker", "c"), ("web", "w")]]
        def run(command):
            self.assertEqual(command[:2], ["docker", "exec"])
            self.assertEqual(command[3:5], ["node", "-e"])
            self.assertIn("HOSPITAL_WORKFLOWS_ENABLED", command[5])
            return flags[command[2]]
        for enabled in (True, False):
            flags = dict.fromkeys("abc", str(enabled).lower())
            startup.check_hospital_services(run, states, enabled)
            with self.assertRaises(ValueError):
                startup.check_hospital_services(run, states, not enabled)
            for target, role in [("a", "api"), ("c", "worker")]:
                with self.subTest(enabled=enabled, target=target):
                    flags[target] = str(not enabled).lower()
                    with self.assertRaisesRegex(ValueError, role):
                        startup.check_hospital_services(run, states, enabled)
                    flags[target] = str(enabled).lower()

    def test_startup_smoke_compares_running_image_ids_not_tags(self):
        routes = self.root / "routes.json"
        routes.write_text(json.dumps({"schema": "rost/foundry-routes/v1", "routes": [{"enabled": False}]}))
        built = self.root / "build.json"
        built.write_text(json.dumps({"status": "built_unlicensed_smoke_passed", "images": {
            role: {"id": "checked-" + role, "tag": "must-not-authorize-" + role} for role in ("app", "supervisor", "gateway")}}))
        roles = {"api": "app", "worker": "app", "web": "app", "supervisor": "supervisor", "inference": "gateway"}
        states = [{"ID": service, "Service": service, "State": "running", "Health": "healthy"}
                  for service in ["postgres", *roles]]

        def docker(command, **_kwargs):
            if "ps" in command: body = "\n".join(json.dumps(row) for row in states)
            elif "logs" in command: body = "worker ready"
            elif command[1] == "exec": body = "false"
            elif "exec" in command: body = "\n".join(json.dumps({"passed": True}) for _ in range(4))
            elif command[1] == "inspect": body = "running-" + roles[command[-1]]
            elif command[1:3] == ["image", "inspect"]:
                self.assertTrue(command[-1].startswith("running-"))
                role = command[-1].removeprefix("running-")
                body = json.dumps([{"Id": "checked-" + role, "Architecture": "amd64", "Os": "linux"}])
            else: raise AssertionError("startup smoke must not start services or jobs")
            return SimpleNamespace(returncode=0, stdout=body)

        def invoke(out):
            with patch.object(sys, "argv", ["startup", "--compose", str(self.root / "compose.yaml"),
                    "--routes", str(routes), "--build-report", str(built), "--out", str(out)]):
                return startup.main()

        with patch.object(startup.subprocess, "run", side_effect=docker):
            self.assertEqual(invoke(self.root / "accepted"), 0)
        document = json.loads(built.read_text()); document["images"]["app"]["id"] = "changed"
        built.write_text(json.dumps(document))
        with patch.object(startup.subprocess, "run", side_effect=docker):
            self.assertEqual(invoke(self.root / "rejected"), 1)

    def test_config_rejects_injected_values_before_creation(self):
        for model in ("name\nSECRET=bad", "bad/model", ""):
            out = self.root / "deployment"
            with self.assertRaises(ValueError):
                configure.configure(out, "https://r.openai.azure.com/openai/v1", [model], Path("/license"),
                                    "operator@example.com", "postgres:16@sha256:" + "a" * 64)
            self.assertFalse(out.exists())

    def test_runtime_has_no_host_credentials_or_solver_process_ownership(self):
        args, env = session.command({"CODEX_MODEL": "deployment", "CODEX_INFERENCE_BASE_URL": "http://rost-inference:8080/v1",
                                     "CODEX_RUN_CAPABILITY": "capability", "OPENAI_API_KEY": "not-forwarded"}, self.root)
        self.assertNotIn("OPENAI_API_KEY", env)
        self.assertEqual(env["GUROBI_THREADS"], "0")
        self.assertIn('model_provider="rost_foundry"', args)
        self.assertIn("analytics.enabled=false", args)
        self.assertIn('history.persistence="none"', args)
        self.assertIn('model_providers.rost_foundry.request_max_retries=0', args)
        with self.assertRaises(ValueError): session.command({"CODEX_MODEL": "deployment", "CODEX_INFERENCE_BASE_URL": "http://evil", "CODEX_RUN_CAPABILITY": "c"}, self.root)

    def test_cancellation_reaps_only_the_owned_agent_process_group(self):
        class Process:
            pid = 12345
            def wait(self, timeout=None): return 0
        with patch.object(session.os, "killpg") as kill:
            session.stop_owned_group(Process())
        self.assertEqual([call.args[0] for call in kill.call_args_list], [12345, 12345])

    def test_idle_guard_is_conservative(self):
        class Process:
            def __init__(self, argv=None, error=None): self.argv = argv; self.error = error
            def cmdline(self):
                if self.error: raise self.error
                return self.argv
        self.assertEqual(guard.observe([Process(["python3", "/private/solve_runtime.py"])]), "active")
        self.assertEqual(guard.observe([Process(error=guard.psutil.AccessDenied())]), "unknown")
        self.assertEqual(guard.observe([Process(["sleep", "10"])]), "idle")

    def test_build_context_rejects_private_sources(self):
        for name in ("dev_docs/gurobi13/reverse.c", "outputs/client.json", "client/TKO/staff.csv", ".env",
                     "target/secrets/key", "tools/reverse_gurobi.py", "license.lic"):
            self.assertFalse(prepare.admit_source(name), name)
        for name in ("rost/src/main.rs", "skills/rost/SKILL.md", "solvers/rost_expert_gurobi.py", "proto/rost_cp_sat_bridge.proto"):
            self.assertTrue(prepare.admit_source(name), name)

    def test_shared_strategy_is_not_baked_into_rakazo_images(self):
        name = "roster-infeasibility-strategy"
        for entry in ("SKILL.md", "references/decision-reference.md"):
            path = f"skills/{name}/{entry}"
            self.assertFalse(prepare.admit_source(path))
        for script in ("prepare.py", "build_all.py", "Dockerfile.computer", "Dockerfile.rost", "runtime/codex_session.py"):
            self.assertNotIn(name, (AZURE / script).read_text())

    def test_rakazo_watch_has_no_automatic_conflict_strategy(self):
        overlay = (AZURE / "rakazo-integration.patch").read_text()
        self.assertIn("pollRostJobWatch", overlay)
        self.assertNotIn("conflictLoop.prepare", overlay)
        self.assertNotIn("conflictQuestion(", overlay)
        self.assertNotIn("ROST_AUTO_CONFLICT_DIAGNOSIS", (AZURE / "compose.yaml").read_text())

    def test_installer_rejects_unsafe_paths_and_links(self):
        for index, name in enumerate(("../../escape", "/absolute", prepare.GUROBI_PREFIX + "bin/grbprobe")):
            archive = self.root / f"bad-{index}.tar"
            with tarfile.open(archive, "w") as stream:
                member = tarfile.TarInfo(name)
                if index == 2: member.type = tarfile.SYMTYPE; member.linkname = "/etc/passwd"
                else: member.size = 1
                stream.addfile(member, io.BytesIO(b"x") if index != 2 else None)
            with self.assertRaises(ValueError): prepare.installer(archive, self.root / f"extract-{index}")
        self.assertFalse((self.root / "escape").exists())

    def test_installer_never_copies_an_unlisted_license_or_key(self):
        for version, (release, abi) in prepare.GUROBI_LAYOUTS.items():
            archive = self.root / f"installer-{version}.tar"
            libraries = {f"lib/libgurobi.so.{version}", f"lib/libgurobi{abi}_light.so"}
            private = {"licenses/private-license.key.txt", "gurobi.lic"}
            with tarfile.open(archive, "w") as stream:
                for name in libraries | prepare.GUROBI_TOOLS | prepare.GUROBI_NOTICES | private:
                    binary = name.startswith("bin/") or name.startswith("lib/libgurobi")
                    body = (b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00") if binary else b"synthetic-notice"
                    member = tarfile.TarInfo(f"gurobi{release}/linux64/" + name); member.size = len(body)
                    stream.addfile(member, io.BytesIO(body))
            out = self.root / f"installer-{version}"
            found = prepare.installer(archive, out, version)
            self.assertEqual(set(found), libraries | prepare.GUROBI_TOOLS | prepare.GUROBI_NOTICES)
            self.assertFalse(any((out / name).exists() for name in private))

    def test_matching_preview_tag_and_compose_handoff(self):
        manifest = {"rost_input": "composition-preview", "rost_version": "0.1.8-dev.3",
                    "rakazo_commit": "f" * 40, "gurobi_version": "14.0.0"}
        images = {name: {"tag": tag} for name, tag in build.image_tags(manifest).items()}
        self.assertTrue(all(row["tag"].endswith(":0.1.8-dev.3-gurobi14-ffffffff") for row in images.values()))
        env = export.compose_image_env(images)
        self.assertIn("ROST_DEPLOY_MANAGER_IMAGE=rost-rakazo-codex:", env)
        self.assertIn("ROST_DEPLOY_MEMBER_IMAGE=rost-rakazo-member:", env)
        with self.assertRaises(ValueError):
            export.compose_image_env({**images, "member": images["computer"]})
        with self.assertRaises(ValueError):
            build.image_tags({**manifest, "gurobi_version": "13.0.3"})

    def test_handoff_rejects_stale_desktop_evidence(self):
        report = self.root / "desktop-smoke.json"
        smoke = {"desktop_ready": True, "readonly_root": True, "network": "none"}
        report.write_text(json.dumps({"status": "passed", "license_used": False, "live_model_used": False,
            "roles": {"member": {**smoke, "image_id": "member"}, "manager": {**smoke, "image_id": "manager"}}}))
        images = {"member": {"id": "member"}, "computer": {"id": "manager"}}
        export.verify_desktops(report, images)
        with self.assertRaisesRegex(ValueError, "manager"):
            export.verify_desktops(report, {**images, "computer": {"id": "replacement"}})

    def test_handoff_stream_preserves_disk_reserve(self):
        target = io.BytesIO()
        with patch.object(export.shutil, "disk_usage", return_value=SimpleNamespace(free=export.MIN_EXPORT_RESERVE)):
            with self.assertRaisesRegex(ValueError, "preserve free disk"):
                export.stream_archive(io.BytesIO(b"test"), target, self.root)
        self.assertEqual(target.getvalue(), b"")
        with patch.object(export.shutil, "disk_usage", return_value=SimpleNamespace(free=export.MIN_EXPORT_RESERVE + 4)):
            export.stream_archive(io.BytesIO(b"test"), target, self.root)
        self.assertEqual(target.getvalue(), b"test")

    def test_preview_extractor_binds_checksum_metadata_and_binaries(self):
        binary = b"\x7fELF\x02\x01" + bytes(12) + b"\x3e\x00"
        evidence = {"schema": "rost/composition-development-prerelease/v1", "version": "0.1.8-dev.3",
                    "mode": "unified-v4", "rust_target": "x86_64-unknown-linux-gnu", "source_commit": "f" * 40,
                    "full_release_gate_passed": False, "installed_profile_qualified": False,
                    "policy_approval_granted": False,
                    "executables": {tool: hashlib.sha256(binary).hexdigest() for tool in prepare.PREVIEW_TOOLS}}
        files = {"LICENSE": b"license notice", "share/rost/SKILL.md": b"skill",
                 "PREVIEW_EVIDENCE.json": json.dumps(evidence).encode()}
        files.update({f"bin/{tool}": binary for tool in prepare.PREVIEW_TOOLS})
        for name, changes in (("valid", {}), ("secret", {"share/rost/bad.lic": b"forbidden"}),
                              ("drift", {"bin/rost": binary + b"changed"})):
            archive = self.root / f"{name}.tar.gz"
            with tarfile.open(archive, "w:gz") as stream:
                for path, body in (files | changes).items():
                    member = tarfile.TarInfo(path); member.size = len(body)
                    stream.addfile(member, io.BytesIO(body))
            checksum = prepare.digest(archive)
            if changes:
                with self.assertRaises(ValueError):
                    prepare.extract_preview(archive, checksum, self.root / name)
            else:
                self.assertEqual(evidence, prepare.extract_preview(archive, checksum, self.root / name))
                with self.assertRaisesRegex(ValueError, "checksum"):
                    prepare.extract_preview(archive, "0" * 64, self.root / "bad-checksum")

    def test_manifest_rejects_missing_extra_modified_and_symlink_files(self):
        root = self.root / "context"; root.mkdir(); item = root / "input"; item.write_text("safe")
        manifest = {"schema": "rost/azure-build-input/v1", "platform": "linux/amd64", "license_included": False,
                    "files": {"input": hashlib.sha256(item.read_bytes()).hexdigest()}}
        (root / "build-input.json").write_text(json.dumps(manifest)); build.verify(root)
        item.write_text("drift")
        with self.assertRaises(ValueError): build.verify(root)
        item.write_text("safe"); (root / "extra").write_text("new")
        with self.assertRaises(ValueError): build.verify(root)
        (root / "extra").unlink(); item.unlink(); item.symlink_to("/etc/passwd")
        with self.assertRaises(ValueError): build.verify(root)

    def test_hash_locked_linux_dependencies(self):
        for name in ("requirements-solver.lock", "requirements-solver-14.lock", "requirements-office.lock"):
            lines = (AZURE / name).read_text().splitlines()
            self.assertGreater(len(lines), 1)
            for line in lines: self.assertRegex(line, r"^[A-Za-z0-9_.-]+==[^ ]+ --hash=sha256:[a-f0-9]{64}$")

    def test_native_builder_declares_protobuf_and_keeps_notices(self):
        dockerfile = (AZURE / "Dockerfile.rost").read_text()
        self.assertIn("protobuf-compiler", dockerfile)
        self.assertIn("protoc --version", dockerfile)
        self.assertIn("/opt/rost/notices/", dockerfile)

    def test_source_preparation_retains_each_exported_cargo_lock(self):
        out = self.root / "build-context"
        (out / "rakazo/.git").mkdir(parents=True)
        locks = {}
        for crate in ("rost", "solver", "rostc", "rost-mcp"):
            exported = out / "rost-source" / crate / "Cargo.lock"
            exported.parent.mkdir(parents=True)
            body = ("frozen-source-" + crate).encode("ascii")
            exported.write_bytes(body)
            locks[exported] = body
        commit = "a" * 40
        with patch.object(prepare.subprocess, "run"), patch.object(
            prepare.subprocess, "check_output", side_effect=[b"b" * 40, b"b" * 40, b""]
        ):
            self.assertEqual(prepare.prepare_source(out, commit, self.root)["rost_commit"], commit)
        for path, expected in locks.items():
            self.assertEqual(path.read_bytes(), expected)
        next(iter(locks)).unlink()
        with self.assertRaisesRegex(ValueError, "missing committed Cargo.lock"):
            prepare.prepare_source(out, commit, self.root)

    def test_preparation_fingerprint_detects_live_overlay_edits(self):
        here = self.root / "templates"; here.mkdir()
        for name in ("runtime", "rakazo", "locks"): (here / name).mkdir()
        office = self.root / "scripts/deployment/office_harness/skills"; office.mkdir(parents=True)
        legacy = self.root / "scripts/deployment/rakazo"; legacy.mkdir()
        (legacy / "container_check.py").write_text("checked")
        (self.root / "tools").mkdir()
        (self.root / "tools/gateway_owned_recovery_smoke.py").write_text("original")
        for name in ("prepare.py", "rakazo-integration.patch", "rakazo-preview-cnl.patch", "Dockerfile.rost", "Dockerfile.preview-rost",
                     "Dockerfile.computer", "Dockerfile.gateway", "requirements-office.lock", "requirements-solver.lock",
                     "requirements-solver-14.lock", prepare.INTEGRATED_CNL_PATCH):
            (here / name).write_text("original")
        status = self.root / prepare.PREVIEW_STATUS_MODULE
        for name in prepare.PREVIEW_GATEWAY_RUNTIME_SOURCES:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("original")
        path = here / "runtime/guard.py"; path.write_text("original")
        with patch.object(prepare, "HERE", here), patch.object(prepare, "ROOT", self.root):
            before = prepare.template_fingerprint(); path.write_text("changed")
            self.assertNotEqual(before, prepare.template_fingerprint())
            before = prepare.template_fingerprint(); status.write_text("changed")
            self.assertNotEqual(before, prepare.template_fingerprint())
            before = prepare.template_fingerprint()
            (self.root / "packages/adapters/src/codex-protocol.mjs").write_text("changed")
            self.assertNotEqual(before, prepare.template_fingerprint())

    def test_native_core_is_shared_without_demo_license(self):
        source = (AZURE / "runtime/link_native.py").read_text()
        self.assertIn("sha(wheel) != sha(native)", source)
        self.assertIn('(bundled / "gurobi.lic").unlink', source)

    def test_actual_codex_generated_protocol_contract(self):
        import jsonschema
        schema = json.loads((AZURE / "protocol/v2/ThreadStartParams.json").read_text())
        value = {"model": "deployment", "dynamicTools": [{"type": "namespace", "name": "rakazo", "description": "Tools",
                 "tools": [{"type": "function", "name": "ask_user", "description": "Ask", "inputSchema": {"type": "object"}}]}]}
        jsonschema.validate(value, schema)
        value["dynamicTools"][0].pop("type")
        with self.assertRaises(jsonschema.ValidationError): jsonschema.validate(value, schema)

    def test_offline_node_protocol_suite(self):
        result = subprocess.run(["node", "--test", str(AZURE / "test_codex.mjs")], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_offline_docker_workspace_paths(self):
        result = subprocess.run(["node", "--test", str(AZURE / "test_docker_workspace_paths.mjs")],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_offline_binary_shell_output(self):
        result = subprocess.run(["node", "--test", str(AZURE / "test_shell_output.mjs")],
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_roster_workspace_profile_retains_delivery_choices_and_followup(self):
        profile = json.loads((AZURE / "roster-workspace-tools.json").read_text())
        self.assertEqual(profile["schema"], "rost/rakazo-workspace-tools/v1")
        names = profile["enabled_builtin_tools"]
        self.assertEqual(len(names), len(set(names)))
        self.assertLessEqual(len(names), 18)
        self.assertTrue({"shell", "read_file", "write_file", "list_files", "attach_file", "ask_user",
                         "skill_read", "message_user", "read_history", "search_history",
                         "schedule_create", "schedule_list", "schedule_cancel", "present_report", "render_plot"} <= set(names))
        self.assertFalse({"request_secret", "spawn_bot", "cloud_agent_launch", "propose_instructions_update"} & set(names))


if __name__ == "__main__": unittest.main()
