"""Kontexa: open-source governed agent runtime built on Kognita.

Part of the Kognita ecosystem. This is an early alpha scaffold.
"""

from __future__ import annotations

__version__ = "0.0.1"

NAME = "Kontexa"
STATUS = "early alpha"


def describe() -> dict[str, str]:
    """Return a short description of this package and its release status."""
    return {
        "name": NAME,
        "version": __version__,
        "status": STATUS,
        "summary": (
            "Open-source governed agent runtime built on Kognita. "
            "Every model call through kognita serve, every tool call "
            "through Kognita's MCP proxy."
        ),
        "homepage": "https://github.com/mze3e/kontexa",
    }


__all__ = ["NAME", "STATUS", "__version__", "describe"]
