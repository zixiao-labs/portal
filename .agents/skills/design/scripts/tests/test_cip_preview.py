import base64
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "cip" / "render-html.py"
PIXEL = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X1a9sAAAAASUVORK5CYII="
)


def render(directory, brand):
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--brand", brand, "--images", str(directory)],
        capture_output=True,
        text=True,
    )


def test_brand_and_filename_are_text_in_preview(tmp_path):
    (tmp_path / "mockup & proof.png").write_bytes(PIXEL)
    result = render(tmp_path, "../North <b>Studio</b>")
    assert result.returncode == 0, result.stderr
    html = (tmp_path / "north-b-studio-b-cip-presentation.html").read_text()
    assert "<b>Studio</b>" not in html
    assert "North &lt;b&gt;Studio&lt;/b&gt;" in html
    assert 'alt="Mockup &amp; Proof"' in html
    assert 'src="data:image/png;base64,' in html


def test_unusable_image_does_not_create_a_preview(tmp_path):
    (tmp_path / "mockup.png").write_text("not a PNG")
    result = render(tmp_path, "North Studio")
    assert result.returncode != 0
    assert "Not a PNG file" in result.stderr
    assert not list(tmp_path.glob("*.html"))
