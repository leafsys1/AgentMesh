"""Run one isolated Hermes turn with the installed profile's model routing."""
import contextlib
import json
import logging
import os
import re
import sys


def label(value):
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:/+@-]{1,160}", value) and "://" not in value:
        return value
    return None


def run(mode, root, prompt):
    sys.path.insert(0, root)
    import hermes_bootstrap  # noqa: F401
    from hermes_cli.env_loader import load_hermes_dotenv
    from hermes_cli.plugins_discovery import suppress_plugin_discovery

    logging.disable(logging.CRITICAL)
    load_hermes_dotenv()
    with suppress_plugin_discovery():
        from gateway.run import GatewayRunner, _resolve_gateway_model, _load_gateway_config, _resolve_runtime_agent_kwargs

        config = _load_gateway_config()
        model_config = config.get("model")
        model = _resolve_gateway_model(config)
        provider = model_config.get("provider") if isinstance(model_config, dict) else None
        chain = GatewayRunner._load_fallback_model() or []
        if not label(model):
            return {"error": "HERMES_PROFILE_UNAVAILABLE"}
        if mode == "status":
            return {
                "model": label(model), "provider": label(provider),
                "fallbacks": [{"model": label(row["model"]), "provider": label(row["provider"])}
                              for row in chain if label(row.get("model"))],
            }

        from run_agent import AIAgent

        runtime = _resolve_runtime_agent_kwargs()
        actual_start_model = runtime.pop("model", None) or model
        preflight_fallback = bool(runtime.pop("_fallback_notice", None))
        agent = AIAgent(
            model=actual_start_model, **runtime,
            fallback_model=chain,
            reasoning_config=GatewayRunner._load_reasoning_config(actual_start_model),
            enabled_toolsets=[], quiet_mode=True, save_trajectories=False,
            skip_context_files=True, load_soul_identity=False, skip_memory=True,
            skip_background_review=True, session_db=None, platform="agentmesh",
            run_budget_seconds=230, max_iterations=8, cwd=os.getcwd(),
        )
        try:
            agent._persist_disabled = True
            agent._skip_mcp_refresh = True
            if agent.tools:
                return {"error": "HERMES_UNEXPECTED_TOOLS"}
            result = agent.run_conversation(prompt, conversation_history=[])
            data = {
                "model": label(result.get("model")) or label(agent.model),
                "provider": label(result.get("provider")) or label(agent.provider),
                "fallback": preflight_fallback or bool(getattr(agent, "_fallback_activated", False))
                or label(agent.model) != label(model),
                "input_tokens": max(0, int(result.get("prompt_tokens") or 0)),
                "output_tokens": max(0, int(result.get("completion_tokens") or 0)),
            }
            if agent.tools or any(message.get("tool_calls") for message in result.get("messages", [])):
                return {"error": "HERMES_UNEXPECTED_TOOLS", "run": data}
            if not result.get("completed") or result.get("failed") or result.get("interrupted"):
                return {"error": "HERMES_GENERATION_FAILED", "run": data}
            return {"answer": result.get("final_response"), "run": data}
        finally:
            agent.close()


def main():
    mode, root = sys.argv[1:3]
    prompt = sys.stdin.read(200_001) if mode == "compile" else None
    if mode not in ("status", "compile") or (prompt is not None and (not prompt or len(prompt) > 200_000)):
        print('{"error":"HERMES_INVALID_INPUT"}')
        return
    try:
        # Hermes progress and diagnostics are not part of the machine-readable response.
        with open(os.devnull, "w") as discard, contextlib.redirect_stdout(discard), contextlib.redirect_stderr(discard):
            result = run(mode, root, prompt)
    except Exception:
        result = {"error": "HERMES_RUNTIME_UNAVAILABLE"}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
