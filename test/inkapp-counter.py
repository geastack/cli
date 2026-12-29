# /// script
# requires-python = ">=3.10"
# dependencies = ["inkemu==0.3.0"]
# ///
"""Exercise the actual Gea example in the X4 Pro emulator. Run with uv run."""
import json
from pathlib import Path
import subprocess
import sys

from inkemu import Emu

cli = Path(__file__).resolve().parents[1]
examples = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else cli.parent / "examples"
app = examples / "apps" / "counter-jsx"
out = app / "dist" / "inkapp"
subprocess.run(["node", cli / "bin/gea.mjs", "build", "--target", "inkapp",
                "--app", "counter-jsx"], cwd=examples, check=True)
ir = json.loads((out / "gea-ir.json").read_text())
component, = ir["components"]
module = (out / "view.lua").read_text()
assert module in (out / "source/index.lua").read_text()
for method in component["reactiveState"]["methods"]:
    assert f'methods["{method["name"]}"] = function' in module
for slot in component["template"]["slots"]:
    if slot["kind"] == "text":
        assert f'methods["__geaText{slot["index"]}"] = function' in module
package = (out / "counter-jsx.xtapp").read_bytes()
assert package.startswith(b"XTAP") and int.from_bytes(package[8:12], "little") == len(package)
manifest = json.loads((out / "source/manifest.json").read_text())
assert manifest["app_id"].isalpha() and manifest["display_name"] == "Counter"
assert manifest["permissions"] == [] and manifest["entry"] == "index.lua"

emu = Emu(out / "source", state_dir=out / ".emu" / "counter-test")
def check(status):
    assert not emu.errors and not emu.warnings, (emu.errors, emu.warnings)
    assert emu.running and emu.has_text(status), emu.texts()
    screen = emu.shot()
    assert screen.size == (480, 800)
    # The T in COUNTER has a crossbar at the top, never the bottom.
    assert screen.getpixel((256, 162)) == 0 and screen.getpixel((256, 195)) == 255
    # Inspect rendered pixels independently of the text command stream.
    assert screen.getpixel((265, 480)) == 0 and screen.getpixel((329, 480)) == 255
    assert screen.getpixel((151, 480)) == 0 and screen.getpixel((100, 480)) == 255
    return screen.crop((76, 240, 404, 408)).tobytes()

zero = check("Ready")
emu.save_shot(out / "preview.png")
emu.tap(329, 480)
one = check("Counting up")
assert one != zero
emu.save_shot(out / "positive.png")
emu.tap(151, 480)
assert check("Back at zero") == zero
emu.tap(151, 480)
negative = check("Below zero")
assert negative not in (one, zero)
emu.save_shot(out / "negative.png")
emu.tap(240, 575)
assert check("Reset to zero") == zero

# Check half-open tap bounds, side key down/up pairs and a non-tap.
for x, y in [(249, 480), (408, 480), (330, 435), (330, 524), (230, 480)]:
    emu.tap(x, y)
    assert check("Reset to zero") == zero
emu.swipe("left", at=(329, 480), distance=150)
assert check("Reset to zero") == zero
emu.tap(250, 480)
assert check("Counting up") == one
emu.key("down")
assert check("Back at zero") == zero
emu.key("down")
assert check("Below zero") == negative
emu.key("up")
assert check("Back at zero") == zero
emu.key("up")
assert check("Counting up") == one
emu.key("back")
assert emu.pending["kind"] == "leave"
emu.answer(False)
assert check("Counting up") == one
for _ in range(9):
    emu.tap(329, 480)
ten = check("Counting up")
assert ten not in (zero, one, negative)
emu.tap(240, 575)
assert check("Reset to zero") == zero
emu.restart()
assert check("Ready") == zero
print("PASS: XTAP header, 480x800 pixels, taps, boundaries, swipe, keys, exit dialog, multi-digit layout and restart")
