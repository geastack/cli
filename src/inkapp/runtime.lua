local function displayText(value)
  if type(value) == "number" then value = math.tointeger(value) or value end
  return tostring(value)
end

local function inside(e,x,y,w,h)
  return e.x >= x and e.x < x+w and e.y >= y and e.y < y+h
end

local function isTap(e)
  return e.x and e.y and ((e.type == "touch" and e.gesture == "tap") or
    (e.type == "pointer" and e.phase == "up" and (not e.gesture or e.gesture == "tap")))
end

--#if scroll
local function keyPressed(e)
  if e.type ~= "key" then return end
  local phase = e.phase or e.action or e.state
  if phase == "up" or phase == "release" or phase == "released" or e.down == false or e.pressed == false then return end
  return true
end
--#end
--#if keyboard
-- First entry is the key. A second entry overrides the physical code.
-- Reserve the reader's Back key for the host exit dialog.
local keys = {
  up={"ArrowUp","Key1"}, down={"ArrowDown","Key2"},
  left={"ArrowLeft"}, right={"ArrowRight"}, escape={"Escape"}, confirm={"Enter"}
}
--#end

local function box(g,x,y,w,h,r,bg,border,stroke)
  if bg then g:rect(x,y,w,h,{fill=true,color=bg,radius=r}) end
  if border > 0 then g:rect(x,y,w,h,{color=stroke,radius=r,line_width=border}) end
end

--#if digits
local function stamp(g,cx,cy,color,runs)
  local x,y = cx-math.floor(runs[1]/2),cy-math.floor(runs[2]/2)
  local opts = {fill=true,color=color}
  for i=3,#runs,4 do g:rect(x+runs[i],y+runs[i+1],runs[i+2],runs[i+3],opts) end
end

local function label(ctx,g,cx,cy,room,color,text,size,digits)
  if digits and #text > 0 and not text:find("[^%d%-]") then
    local gap = math.ceil(digits["0"][1]/8)
    local width = -gap
    for i=1,#text do width = width+digits[text:sub(i,i)][1]+gap end
    if width <= room then
      local x = cx-math.floor(width/2)
      for i=1,#text do
        local glyph = digits[text:sub(i,i)]
        stamp(g,x+math.floor(glyph[1]/2),cy,color,glyph)
        x = x+glyph[1]+gap
      end
      return
    end
  end
  local f = ctx.fonts[size]
  g:text(cx-math.floor(f:measure(text)/2),cy-math.floor(f.line_height/2),text,{font=f,color=color})
end
--#end
