# /// script
# requires-python = ">=3.10"
# dependencies = ["inkemu==0.3.0"]
# ///
"""Build the unmodified examples and check their actual XTOS callbacks."""
from pathlib import Path
import subprocess
import sys

from inkemu import Emu

cli = Path(__file__).resolve().parents[1]
examples = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else cli.parent / "examples"


def build(name):
    app = examples / "apps" / name
    out = app / "dist" / "inkapp"
    subprocess.run(["node", cli / "bin/gea.mjs", "build", "--target", "inkapp"], cwd=app, check=True)
    package = (out / (name + ".xtapp")).read_bytes()
    assert package.startswith(b"XTAP") and int.from_bytes(package[8:12], "little") == len(package)
    emu = Emu(out / "source", state_dir=out / ".emu" / "interactions")
    assert emu.running and not emu.errors and not emu.warnings
    emu.save_shot(out / "preview.png")
    return emu


game = build("reactive-tic-tac-toe")
assert game.has_text("Turn: X")
image = game.shot()
for y in (316, 392, 468):
    for x in (164, 240, 316):
        assert image.getpixel((x - 35, y)) == 0 and image.getpixel((x, y)) == 255
for position in [0, 0, 3, 1, 4, 2]:
    game.tap(164 + position % 3 * 76, 316 + position // 3 * 76)
assert game.has_text("X wins!")
won = game.shot().tobytes()
before = game.status()["refreshes"].copy()
game.tap(316, 468)
assert game.status()["refreshes"] == before
assert game.shot().tobytes() == won
game.tap_text("Reset")
assert image.tobytes() == game.shot().tobytes()
for position in [0, 1, 2, 4, 3, 7]:
    game.tap(164 + position % 3 * 76, 316 + position // 3 * 76)
assert game.has_text("O wins!") and not game.errors and not game.warnings
print("PASS: grid contrast, cell indices, occupied cells, X and O wins, reset")

notes = build("notes-jsx")
assert notes.has_text("All Notes") and notes.has_text("Personal")
assert notes.status()["refreshes"] == ["full"]
# CSS padding, flex: 1 and the selected row must survive mounting.
labels = {t["text"]: t for t in notes.texts()}
assert labels["All Notes"]["x"] == 45 and labels["50"]["x"] > 420
assert notes.shot().getpixel((17, 104)) == 0
before = notes.status()["refreshes"].copy()
notes.tap_text("Sidebar")
assert notes.status()["refreshes"] == before
notes.tap_text("List")
assert notes.status()["refreshes"] == before + ["partial"]
assert notes.has_text("Q3 planning kickoff")
assert notes.has_text("Today") and notes.has_text("Themes: reliability, onboarding, billing")
assert notes.shot().getpixel((14, 141)) == 0
first_page = notes.shot().tobytes()
before = notes.status()["refreshes"].copy()
notes.key("up")
assert notes.status()["refreshes"] == before
for page in range(2, 6):
    notes.tap_text("Next")
    assert notes.has_text(f"{page} / 5")
before = notes.status()["refreshes"].copy()
notes.key("down")
assert notes.status()["refreshes"] == before
for page in range(4, 1, -1):
    notes.tap_text("Previous")
    assert notes.has_text(f"{page} / 5")
# A row resolved lazily after a page turn must still navigate and bind
# the correct item. Returning via a tab retains that page.
before = notes.status()["refreshes"].copy()
notes.tap_text("Packing list — carry-on")
assert notes.has_text("Universal adapter") and not notes.has_text("Next")
assert notes.status()["refreshes"] == before + ["partial"]
notes.tap_text("List")
assert notes.has_text("2 / 5")
second_page = notes.shot().tobytes()
notes.tap_text("Sidebar")
notes.tap_text("List")
assert notes.has_text("2 / 5")
assert notes.shot().tobytes() == second_page
notes.key("up")
assert notes.has_text("1 / 5")
notes.tap_text("Sidebar")
notes.tap_text("All Notes")
assert notes.shot().tobytes() == first_page
notes.tap_text("Next")
notes.tap_text("Sidebar")
before = notes.status()["refreshes"].copy()
notes.tap_text("Work")
assert notes.status()["refreshes"] == before + ["partial"]
assert notes.has_text("1 / 2") and not notes.has_text("Personal")
assert notes.has_text("Work") and notes.has_text("15")
before = notes.status()["refreshes"].copy()
notes.tap_text("Q3 planning kickoff")
assert notes.status()["refreshes"] == before + ["partial"]
assert not notes.has_text("Next") and notes.has_text("Q3 planning kickoff")
notes.tap_text("Q3 planning kickoff")
assert notes.pending["text"] == "Q3 planning kickoff"
notes.submit_text("Test title")
notes.tap(140, 320)
assert "Themes" in notes.pending["text"]
notes.submit_text("First line\nSecond line")
assert notes.has_text("First line") and notes.has_text("Second line")
notes.tap_text("List")
assert notes.has_text("Test title") and notes.has_text("First line")
notes.tap_text("Sidebar")
notes.tap_text("New Note")
assert notes.has_text("Personal")
notes.tap_text("Detail")
notes.tap(200, 105)
assert notes.pending["text"] == "New Note"
notes.submit_text("Added note")
notes.tap_text("List")
assert notes.has_text("Added note") and not notes.errors and not notes.warnings
notes.key("back")
assert notes.pending["kind"] == "leave"
print("PASS: pane CSS, list, paging, folders, title, multiline body, creation and exit")

# Exercise the renderer alone with an independent split. Reuse an emulator
# session, installing the real shared Lua functions in memory, without
# editing a package or reading any of the examples' component definitions.
src = cli / "src" / "inkapp"
game.lua_exec(
    (src / "runtime.lua").read_text()
    + "\nlocal compactSplit\n"
    + (src / "scene.lua").read_text()
    + (src / "split.lua").read_text()
    + """
local state, hits, count = {}, {}, 0
local rules = {{names={"stripe"},style={height=44,backgroundColor=15,paddingLeft=27}}}
local split = {tag="glass-split",children={
  {tag="glass-pane",attrs={["data-pane"]="zulu"},children={
    {text="One",classes={"stripe"},click=function() count=count+1 end},
    {text="Two",style={height=35}},
  }},
  {tag="glass-pane",attrs={["data-label"]="Alpha"},children={{text="Other"}}},
  {tag="glass-pane",attrs={},children={{text="Fallback"}}},
  {tag="glass-pane",attrs={["data-pane"]="custom"},children={{text="Fourth"}}}
}}
function on_draw(ctx,g)
  split.children[1].children[2].text="Two "..count
  hits=paintScene(ctx,g,split,rules,state)
end
function on_input(ctx,e)
  if hits and isTap(e) then
    for _,h in ipairs(hits) do
      if inside(e,h.x,h.y,h.w,h.h) then h.click();break end
    end
  end
  ctx:invalidate()
  return true
end
"""
)
game.tap(0, 0)
assert [t["text"] for t in game.texts()] == ["Zulu","Alpha","Pane 3","Custom","One","Two 0"]
assert game.texts()[4]["x"] == 27 and game.shot().getpixel((6, 70)) == 0
game.tap_text("One")
assert game.has_text("Two 1")
for tab, text in [("Alpha","Other"),("Pane 3","Fallback"),("Custom","Fourth"),("Zulu","Two 1")]:
    game.tap_text(tab)
    assert game.has_text(text), game.texts()
assert not game.errors and not game.warnings
print("PASS: arbitrary pane order, labels, missing name, multi-child CSS and click binding")

# Count work in the emulator only. Use the same generated callbacks,
# including the application handlers, without shipping instrumentation.
source = (examples / "apps/notes-jsx/dist/inkapp/bundle.lua").read_text()
for marker, key in [
    ("local function at(i,paging)", "rows"),
    ("local function layout(node, parent, selection, rowHeight)", "layouts"),
    ("local function record(b,px,py,w,h)", "records"),
    ("width=ctx.fonts[size]:measure(text)", "widths"),
]:
    assert source.count(marker) == 1
    source = source.replace(marker, marker + f"\n stats.{key}=stats.{key}+1")
game.lua_exec(source + """
local input=on_input
local initialized=false
function on_input(ctx,event)
  if not initialized then
    initialized=true
    on_load(ctx)
    ctx:invalidate()
    return true
  end
  return input(ctx,event)
end
stats={rows=0,layouts=0,records=0,widths=0}
""")
game.tap(5, 5)


def work(label):
    game.lua_exec("stats={rows=0,layouts=0,records=0,widths=0}")
    game.tap_text(label)
    assert not game.errors and not game.warnings
    return game.lua_eval("return stats")


cold = work("All Notes")
assert cold["rows"] == 10 and 0 < cold["widths"] < 40, cold
assert game.shot().tobytes() == first_page
assert work("Next")["rows"] == 10
warm = work("Previous")
assert warm["widths"] == 0 and warm["layouts"] == 0, warm
# The tab strip and all ten visible rows retain their commands.
assert warm["records"] == 0, warm
assert game.shot().tobytes() == first_page
work("Q3 planning kickoff")
assert game.has_text("Q3 planning kickoff") and not game.has_text("Next")
work("Sidebar")
work("Work")
work("Q3 planning kickoff")
work("Sidebar")
work("All Notes")
repeated = work("Next")
assert repeated["layouts"] < cold["layouts"] // 2 and repeated["records"] < 10, repeated
work("Previous")
work("Q3 planning kickoff")
work("Sidebar")
work("Work")
work("Next")
assert game.has_text("2 / 2") and not game.has_text("Packing list — carry-on")
print("PASS: virtual rows, retained layout and commands, text cache and filter invalidation")
