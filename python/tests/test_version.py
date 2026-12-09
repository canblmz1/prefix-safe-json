"""The package version and the installed metadata must stay in sync."""

import importlib.metadata

import psj_langchain


def test_version_matches_installed_metadata():
    assert psj_langchain.__version__ == importlib.metadata.version(
        "prefix-safe-json-langchain"
    )
