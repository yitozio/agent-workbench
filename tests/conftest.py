import pytest


@pytest.fixture(autouse=True)
def isolated_data_home(tmp_path_factory, monkeypatch):
    """No test may read or write a real data home: neither ~/AgentWorkbench nor the previous
    default %LOCALAPPDATA%\AgentWorkbench that migration reads from."""
    from workbench import home

    path = tmp_path_factory.mktemp("workbench-home")
    previous = tmp_path_factory.mktemp("previous-home")
    monkeypatch.setenv("AGENT_WORKBENCH_HOME", str(path))
    monkeypatch.setattr(home, "previous_homes", lambda: [previous / "AgentWorkbench"])
    return path


@pytest.fixture
def previous_home(isolated_data_home):
    from workbench import home

    return home.previous_homes()[0]
