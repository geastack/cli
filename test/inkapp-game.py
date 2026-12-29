# /// script
# requires-python = ">=3.10"
# dependencies = ["inkemu==0.3.0"]
# ///
"""Exercise the unchanged game in inkemu using the public build command."""
import json
from pathlib import Path
import subprocess
import sys

from inkemu import Emu

cli = Path(__file__).resolve().parents[1]
examples = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else cli.parent / "examples"
app = examples / "apps" / "button-tetris"
out = app / "dist" / "inkapp"
subprocess.run(["node", cli / "bin/gea.mjs", "build", "--target", "inkapp"], cwd=app, check=True)
package = (out / "button-tetris.xtapp").read_bytes()
assert package.startswith(b"XTAP") and int.from_bytes(package[8:12], "little") == len(package)
ir = json.loads((out / "gea-ir.json").read_text())
assert len(ir["components"]) == 16
assert (out / "view.lua").read_bytes() in (out / "bundle.lua").read_bytes()
# Store methods must survive projection verbatim, including bitwise row masks.
modules = [file.read_text() for file in out.glob("module*.ts")]
for name in ("TetrisStore", "FpsStore"):
    code = (app / f"stores/{name}.tsx").read_text()
    declaration = code[code.index("export class"):code.index("\nexport const")].strip()
    assert any(declaration in module for module in modules)

emu = Emu(out / "source", state_dir=out / ".emu" / "game-test")


def check():
    assert emu.running and not emu.errors and not emu.warnings, (emu.errors, emu.warnings)


def tap(label):
    assert emu.has_text(label), emu.texts()
    emu.tap_text(label)
    check()


def cells():
    check()
    image = emu.shot()
    assert image.size == (480, 800)
    return {(x, y) for y in range(18) for x in range(10)
            if image.getpixel((125 + x * 25, 122 + y * 25)) == 0}


def lose():
    for _ in range(20):
        if emu.has_text("You lost the game"):
            return
        tap("Drop")
    raise AssertionError("Expected the game-over overlay")


start = cells()
assert len(start) == 4
before = emu.status()["refreshes"].copy()
emu.advance(280)
assert emu.status()["refreshes"] == before
emu.advance(160)
assert emu.status()["refreshes"] == before + ["partial"]
assert cells() == {(x, y + 1) for x, y in start}
tap("Music On")
tap("Music Off")
lose()
# Seed only the emulator RNG. The real shuffle on restart produces I, O, T, S.
emu.lua_exec("math.randomseed(2052)")
tap("Restart")
assert {x for x, y in cells()} == {3, 4, 5, 6}
for actions in [["Left"] * 3, ["Left", "Right"], ["Rot"] * 2 + ["Right"] * 3,
                ["Rot"] + ["Right"] * 4]:
    for action in actions:
        tap(action)
    tap("Drop")
# Four locks, one row removed, and four new active cells.
assert len(cells()) == 10
assert {x for x, y in cells() if y == 17} == {4, 5, 7, 8, 9}
emu.save_shot(out / "preview.png")
lose()
score = next(int(t["text"].split()[1]) for t in emu.texts() if t["text"].startswith("Score "))
assert score >= 116
emu.save_shot(out / "game-over.png")
tap("Restart")
assert len(cells()) == 4 and not emu.has_text("You lost the game")
emu.key("back")
assert emu.pending["kind"] == "leave"
print("PASS: original stores, gravity, input, row clear, score, game over, restart, exit")
