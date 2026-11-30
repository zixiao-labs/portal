import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

SKILLS = Path(__file__).resolve().parents[3]
SYSTEM = SKILLS / "design-system"


def test_starter_deck_loads_only_generated_tokens(tmp_path):
    output = tmp_path / "assets" / "designs" / "slides" / "presentation.html"
    output.parent.mkdir(parents=True)
    shutil.copyfile(SKILLS / "slides" / "templates" / "deck.html", output)
    css_path = tmp_path / "assets" / "design-tokens.css"
    subprocess.run(
        [
            "node", str(SYSTEM / "scripts" / "generate-tokens.cjs"),
            "--config", str(SYSTEM / "templates" / "design-tokens-starter.json"),
            "--output", str(css_path),
        ],
        check=True,
        cwd=tmp_path,
    )
    subprocess.run(
        [sys.executable, str(SYSTEM / "scripts" / "html-token-validator.py"), str(output)],
        check=True,
        cwd=tmp_path,
    )
    html = output.read_text()
    css = css_path.read_text()
    local_resources = set()
    targets = set(re.findall(r'\bid="([^"]+)"', html))
    for href in re.findall(r'\b(?:href|src)="([^"]+)"', html):
        url = urlsplit(href)
        assert not url.scheme and not url.netloc
        if url.fragment:
            assert url.fragment in targets
        else:
            local_resources.add((output.parent / url.path).resolve())
    assert local_resources == {css_path}
    assert set(re.findall(r"var\((--[\w-]+)\)", html)) <= set(re.findall(r"(--[\w-]+):", css))
