"""Reference subprocess boundary for Kognita 0.9.0 approvals.

Set KONTEXA_KOGNITA_RUNTIME_MODULE to an application module exposing
verify(request, context) and decide(request, context, human_credential). The
application owns the Kognita session and evidence writer and must delegate to
Kognita's continue_run, mark, and confirm operations as appropriate. The hook
must return Kognita's real approval result, including all binding references.
No local approval or evidence is ever synthesized by this bridge.
"""
import importlib
import json
import os
import sys


def main():
    module_name = os.environ.get("KONTEXA_KOGNITA_RUNTIME_MODULE")
    if not module_name:
        raise RuntimeError("Kognita runtime hook, session and evidence writer are required")
    hook = importlib.import_module(module_name)
    payload = json.load(sys.stdin)
    action = payload["action"]
    if action == "verify":
        result = hook.verify(payload["request"], payload["context"])
    elif action == "decide":
        result = hook.decide(payload["request"], payload["context"], payload.get("humanCredential"))
    else:
        raise ValueError("Unknown approval action")
    if not isinstance(result, dict):
        raise ValueError("Invalid Kognita result")
    json.dump(result, sys.stdout, allow_nan=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("Kognita approval bridge failed", file=sys.stderr)
        sys.exit(1)
