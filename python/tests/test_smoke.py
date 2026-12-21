"""Smoke tests for the Kontexa alpha scaffold."""

import subprocess
import sys

import kontexa
from kontexa.cli import main


def test_version() -> None:
    assert kontexa.__version__ == "0.0.1"


def test_describe() -> None:
    info = kontexa.describe()
    assert info["name"] == "Kontexa"
    assert info["version"] == "0.0.1"
    assert info["homepage"] == "https://github.com/mze3e/kontexa"


def test_cli_info(capsys) -> None:
    assert main(["info"]) == 0
    out = capsys.readouterr().out
    assert "version: 0.0.1" in out


def test_cli_version_flag() -> None:
    result = subprocess.run(
        [sys.executable, "-m", "kontexa", "--version"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == "kontexa 0.0.1"
