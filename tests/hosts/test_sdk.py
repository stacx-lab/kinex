from kinex_cli.core.workspace.workspace import atomic
from kinex_cli.hosts.standalone import sdk


def test_cache_tracks_nested_sources_and_skips_development_files(tmp_path, monkeypatch):
    source = tmp_path / "pi"
    monkeypatch.setattr(sdk, "SOURCE", source)
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path / "cache"))
    monkeypatch.delenv("KINEX_PI_ROOT", raising=False)
    monkeypatch.setattr(sdk.shutil, "which", lambda _: "npm")
    installs = []
    monkeypatch.setattr(sdk.subprocess, "run", lambda args, **kwargs: installs.append(args))
    for file in (
        "main.mjs",
        "ui/render.ts",
        "session/settings.ts",
        "tests/example.test.mjs",
        "node_modules/unused.ts",
    ):
        atomic(source / file, "test")
    first = sdk.sdk()
    assert (first / "session/settings.ts").read_text() == "test"
    assert not (first / "node_modules").exists() and not (first / "tests").exists()
    atomic(source / "tests/example.test.mjs", "updated")
    assert sdk.sdk() == first
    atomic(source / "ui/render.ts", "updated")
    second = sdk.sdk()
    assert first != second and (second / "ui/render.ts").read_text() == "updated"
    assert len(installs) == 2
