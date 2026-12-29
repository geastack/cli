-- The compiler supplies scene nodes and live bindings. Resolve styles before
-- expanding a subtree so hidden lists do not allocate rows or evaluate slots.
local function paintScene(ctx, g, root, rules, navigation)
  local width, height = 480, 800
  local floor = math.floor
  local hits, cascade = {}, navigation.cascade or {}
  navigation.cascade=cascade
  navigation.input=ctx.input
  local widths=navigation.widths or {count=0,bytes=0}
  navigation.widths=widths
  local function textWidth(size,text)
    local bucket=widths[size]
    local width=bucket and bucket[text]
    if width then return width end
    width=ctx.fonts[size]:measure(text)
    if #text>512 then return width end
    if widths.count>=512 or widths.bytes+#text>24576 then
      widths={count=0,bytes=0}
      navigation.widths=widths
      bucket=nil
    end
    if not bucket then bucket={};widths[size]=bucket end
    bucket[text]=width
    widths.count,widths.bytes=widths.count+1,widths.bytes+#text
    return width
  end
  -- Class arrays from compiled templates and classList are immutable.
  -- Keep the fast lookup per mount without mutating binding values.
--#if cascade
  local byClass=navigation.byClass or setmetatable({},{__mode="k"})
  navigation.byClass=byClass
  local function match(node,vw,vh)
    local names = node.classes
    local cached=node.identity and names and byClass[names]
    if cached and cached.vw==vw and cached.vh==vh and cached.display==node.display and not node.style then
      return cached.style
    end
    names=names or {}
    local key = (vw or width).."/"..(vh or height)..":"..(node.display or "")..":"..table.concat(names, " ")
    local matched = cascade[key]
    if not matched then
      matched = {}
      local active = {}
      for _, name in ipairs(names) do active[name] = true end
      for _, rule in ipairs(rules) do
        for _, name in ipairs(rule.names) do
          if active[name] then
            for prop, value in pairs(rule.style) do
              if type(value) == "table" then
                value = value.scale * (value.unit == "vw" and (vw or width) or (vh or height))
              end
              matched[prop] = value
            end
            break
          end
        end
      end
      if node.display then matched.display=node.display end
      if (cascade.count or 0)>=256 then
        cascade={}
        navigation.cascade=cascade
      end
      cascade.count=(cascade.count or 0)+1
      cascade[key] = matched
    end
    if node.identity and node.classes then byClass[names]={vw=vw,vh=vh,display=node.display,style=matched} end
    return matched
  end
--#end
  local empty={}
--#if dynamicStyles
  local function stylesFor(node,vw,vh)
    local matched=node.css
--#if cascade
    if not matched and node.classes then matched=match(node,vw,vh) end
--#end
    matched=matched or empty
--#if units
    if matched.relativeUnits then
      local w,h=vw or width,vh or height
      local key=w.."/"..h
      local cache=cascade[matched]
      if not cache or cache.key~=key then
        local style={}
        for prop,value in pairs(matched) do
          if type(value)=="table" then value=value.scale*(value.unit=="vw" and w or h) end
          style[prop]=value
        end
        cache={key=key,style=style}
        cascade[matched]=cache
      end
      matched=cache.style
    end
--#end
--#if live
    if not node.inline and not node.style then return matched end
    local result = {}
    for prop, value in pairs(matched) do result[prop] = value end
    if node.inline then for prop,value in pairs(node.inline) do result[prop]=value end end
    if node.style then
      for prop, value in pairs(node.style) do result[prop] = value end
      if node.style.display or node.style.flexDirection then result.horizontal=nil end
    end
    matched=result
--#end
    return matched
  end
--#end

  local function color(value)
--#if colors
    if type(value) ~= "string" then return value end
    value = value:lower()
    if value == "white" then return 0 end
    if value == "black" then return 15 end
    local hex = value:match("^#(%x+)$")
    if hex and #hex == 3 then hex = hex:gsub(".", "%0%0") end
    assert(hex and #hex == 6, "Unsupported InkApp color: "..value)
    local r, green, b = tonumber(hex:sub(1,2),16), tonumber(hex:sub(3,4),16), tonumber(hex:sub(5,6),16)
    value=math.floor(15.5 - (299*r + 587*green + 114*b) / 17000)
--#end
    return value
  end

  -- A dark screen and its slightly lighter controls quantize to the
  -- same ink on a one-bit display. Invert dark themes onto white paper
  -- and maintain a visible stroke on intentionally bordered controls.
  local rootStyle=root.css or empty
--#if dynamicStyles
  rootStyle=stylesFor(root)
--#end
  local inverted = (color(rootStyle.backgroundColor) or 0) >= 8
  local function paper(c)
    if c == nil then return nil end
    if inverted then c = 15-c end
    return c >= 8 and 15 or 0
  end
  local function stateFor(node)
    if not node.state then node.state={} end
    return node.state
  end
  -- Share computed metrics among sibling labels with the same cascade.
  -- Keep per-instance state (text, placement, wrapped lines and commands)
  -- on each box. The weak key follows eviction from the style cache.
  local labels=navigation.labels or setmetatable({},{__mode="k"})
  navigation.labels=labels
  local measure
  local function layout(node, parent, selection, rowHeight)
    local vw = node.viewport and node.viewport.width or parent.vw
    local vh = node.viewport and node.viewport.height or parent.vh
    local s=node.css or empty
--#if dynamicStyles
    s=stylesFor(node,vw,vh)
--#end
    local display=node.display or s.display
    if display == "none" then return end
    local sw,sh=s.width,s.height
--#if fullAxis
    if sw==true then sw=vw end
    if sh==true then sh=vh end
--#end
    local label=node.text~=nil and not node.tag and not node.click and not node.style and s.overflow~="scroll"
    if label then
      local m=labels[s]
      if m and m.font==parent.fontSize and m.color==parent.color and m.bg==parent.background
        and m.opacity==parent.opacity and m.inverted==inverted and m.__index.vw==vw and m.__index.vh==vh then
        local text=displayText(node.text)
        return setmetatable({text=text,w=sw or textWidth(m.size,text)+m.inset,h=m.height},m)
      end
    end
--#if split
    if node.tag == "glass-split" then node=compactSplit(node,stateFor(node),sw or vw,sh or vh) end
--#end
    local tone = s.backgroundColor
    local fg = s.color
--#if colors
    tone,fg=color(tone),color(fg)
--#end
    local fill=tone and paper(tone)
    local b = {
      style = s, click = node.click, vw=vw, vh=vh,
      color = fg and paper(fg) or parent.color,
      fill = fill,
      background = fill or parent.background,
      fontSize = s.fontSize or parent.fontSize,
      opacity = (s.opacity or 1) * parent.opacity,
      border = s.borderStyle ~= "none" and s.borderWidth or 0
    }
--#if split
    if node.tag == "glass-pane" then
      b.advance, b.resetPage = node.advance, node.resetPage
    elseif not node.splitTop then
      b.advance, b.resetPage = parent.advance, parent.resetPage
    end
    if selection and b.advance and b.click and not node.input then
      local click, advance = b.click, b.advance
      b.click = function()
        click()
        advance()
      end
    end
--#end
    -- Keep filled selection states distinct when quantization would erase
    -- their contrast with the surrounding paper.
    if b.click and b.fill == parent.background and b.border == 0 then
      if tone and tone > 2 and tone < 13 then
        b.fill = 15-parent.background
        b.background = b.fill
      end
    end
    local field
--#if input
    field=node.tag=="input" or node.tag=="textarea"
    if field then b.border=s.borderWidth or 1 end
--#end
    if s.insets then
      b.pl,b.pr,b.pt,b.pb=s.insets[1],s.insets[2],s.insets[3],s.insets[4]
--#if dynamicBox
    elseif s.horizontal==nil then
      local inset = field and 8 or 0
      b.pl = b.border+(s.paddingLeft or s.padding or inset)
      b.pr = b.border+(s.paddingRight or s.padding or inset)
      b.pt = b.border+(s.paddingTop or s.padding or inset)
      b.pb = b.border+(s.paddingBottom or s.padding or inset)
--#end
    else
      b.pl,b.pr,b.pt,b.pb=0,0,0,0
    end
--#if split
    if node.splitTop then b.pt=b.pt+node.splitTop end
--#end
--#if lines
    if rowHeight and node.identity.lines then
      b.bands,b.labels=node.identity.lines,node.children
      b.w,b.h=0,rowHeight
      return b
    end
--#end
--#if symbol
    if node.tag == "symbol" then b.symbol = node.attrs["data-symbol"] end
--#end
--#if split
    if node.viewport then b.w,b.h=vw,vh end
    if node.splitTop then b.w,b.h,b.tabs=sw or vw,sh or vh,node.tabs end
--#end
    if s.overflow == "scroll" then b.scroll = stateFor(node) end
--#if input
    if field then
      local value = node.value or ""
      local prompt = node.attrs.placeholder or "Text"
      b.text = value ~= "" and value or prompt
      b.multi = node.tag == "textarea"
      if b.multi then b.scroll = stateFor(node) end
      if node.input then
        b.click = function()
          navigation.input:text({title=prompt,text=value,multiline=b.multi},function(host,updated)
            if type(updated) == "string" then
              node.input(updated)
              if b.scroll then b.scroll.page=1 end
              navigation.changed(host)
            end
          end)
          return false
        end
      end
    end
--#end
    if not field and node.text ~= nil then b.text=displayText(node.text) end
    if b.scroll then
      b.hasScroll=true
      if b.resetPage then b.scroll.page = 1 end
    end
    if b.text then
      b.size = s.fontKey or b.fontSize < 22 and "small" or b.fontSize < 28 and "medium" or "large"
      local f = ctx.fonts[b.size]
      b.w = sw or textWidth(b.size,b.text)+b.pl+b.pr
      b.h = sh or (s.lineHeight and s.lineHeight*b.fontSize or f.line_height)+b.pt+b.pb
      if label then
        labels[s]={font=parent.fontSize,color=parent.color,bg=parent.background,opacity=parent.opacity,
          inverted=inverted,size=b.size,inset=b.pl+b.pr,height=b.h,
          __index={style=s,vw=vw,vh=vh,color=b.color,fill=b.fill,background=b.background,
            opacity=b.opacity,border=b.border,size=b.size,pl=b.pl,pt=b.pt,pr=b.pr,pb=b.pb}}
      end
      return b
    end
    if not node.children then
      b.w, b.h = sw or b.w or 0, sh or b.h or 0
      return b
    end
    -- Absolute children paint in document order but occupy no flex space.
    b.row = s.horizontal
    if b.row==nil then b.row=display=="flex" and s.flexDirection~="column" end
    local main, cross, count, grow = 0, 0, 0, 0
    local children = {}
--#if wrap
    local wrap = b.row and s.flexWrap == "wrap" and sw
    local lineWidth, lineHeight, lineTop = 0,0,0
--#end
    local function append(child,selection)
      local item = measure(child,b,selection)
      if not item then return end
      if item.hasScroll then b.hasScroll=true end
      children[#children+1] = item
      local cs = item.style
--#if absolute
      if cs.position == "absolute" then return end
--#end
--#if noMargins
      local mx,my=0,0
--#end
--#if margins
      local mx = (cs.marginLeft or cs.margin or 0)+(cs.marginRight or cs.margin or 0)
      local my = (cs.marginTop or cs.margin or 0)+(cs.marginBottom or cs.margin or 0)
--#end
      local w, h = item.w+mx, item.h+my
--#if wrap
      if wrap then
        local gap = s.gap or 0
        if lineWidth > 0 and lineWidth + gap + w > wrap then
          lineTop, lineWidth, lineHeight = lineTop + lineHeight + gap, 0, 0
        end
        item.lineX, item.lineY = lineWidth + (lineWidth > 0 and gap or 0), lineTop
        lineWidth, lineHeight = item.lineX + w, math.max(lineHeight,h)
      end
--#end
      count = count+1
      if (cs.flex or 0)>0 then
        grow = grow+cs.flex
        main = main+(b.row and mx or my)
      else
        main = main+(b.row and w or h)
      end
      cross = math.max(cross,b.row and h or w)
    end
    local source = node.children
    if type(source) == "function" then source = source() end
    -- Mapped rows are explicit in the IR. For a static group, recognize
    -- sibling choices with bound selection styles, leaving lone actions alone.
    local choices,choice = 0,nil
--#if split
    choice=function(child)
      return child.click and child.identity and child.identity.class
    end
    if b.advance then
      for _,child in ipairs(source) do
        if choice(child) then choices=choices+1 end
      end
    end
--#end
    for _, child in ipairs(source) do
--#if list
      if child.rows then
        child.rows(function(length,at,shape,display)
--#if scroll
          -- A page step cannot change bindings. Reuse intrinsic sizes only
          -- for this scroll container and only on that navigation event.
          local cached = navigation.pageLayout
          if b.scroll and not b.row and #source == 1 then
            if cached and cached.state == b.scroll and cached.length == length then
              b.children,b.main,b.count,b.grow = cached.rows,cached.main,cached.count,cached.grow
              b.w,b.h,b.rowAt,b.layout = cached.w,cached.h,at,cached
              b.paging=true
              return
            end
            b.layout = {state=b.scroll,length=length,rows={}}
            -- Intrinsic width can only be ignored when the parent will
            -- stretch the column to an independently known width.
            local ps=parent.style or {}
            local stretch=not parent.row and (not ps.alignItems or ps.alignItems=="stretch")
            if shape and (sw or (stretch and (ps.width or parent.w))) then
              local indices={}
              local valid=true
--#if mixedShapes
              if type(shape)=="function" then
--#end
--#if extent
                local h,style=shape(ctx.fonts)
                for i=0,length-1 do
                  if not display or display(i)~="none" then
                    indices[#indices+1]={index=i,h=h,style=style}
                  end
                end
                main=#indices*(h+(style.marginTop or style.margin or 0)+(style.marginBottom or style.margin or 0))
--#end
--#if mixedShapes
              else
--#end
--#if measuredShape
                local metrics={}
                for i=0,length-1 do
                  local mode=display and display(i) or "default"
                  if mode~="none" then
                    if not metrics[mode] then
                      if display then shape.display=mode end
                      local sample=measure(shape,b,true)
                      if not sample or sample.style.position=="absolute" or (sample.style.flex or 0)>0 then
                        valid=false
                        break
                      end
                      metrics[mode]=sample
                    end
                    local sample=metrics[mode]
                    indices[#indices+1]={index=i,h=sample.h,style=sample.style}
                  end
                end
                if valid then
                  for _,item in ipairs(indices) do
                    local cs=item.style
                    main=main+item.h+(cs.marginTop or cs.margin or 0)+(cs.marginBottom or cs.margin or 0)
                  end
                end
--#end
--#if mixedShapes
              end
--#end
              if valid then
                count,children,b.layout.rows=#indices,indices,indices
                b.virtual=at
                b.layout.refresh=function()
                  child.rows(function(_,nextAt) b.rowAt,b.paging=nextAt,true end)
                end
                return
              end
            end
          end
--#end
          for i=0,length-1 do
            local row = at(i)
            local before = #children
            if row then append(row,true) end
            if b.layout and #children > before then
              local item = children[#children]
              b.layout.rows[#children] = {index=i,h=item.h,style=item.style}
            end
          end
        end)
        if b.rowAt then return b end
      else
--#end
        append(child,choices>1 and choice(child))
--#if list
      end
--#end
    end
    main = main+math.max(0,count-1)*(s.gap or 0)
--#if wrap
    if wrap then cross = lineTop + lineHeight end
--#end
    b.children, b.main, b.count, b.grow = children, main, count, grow
    b.rowAt=b.virtual
    b.w = sw or b.w or ((b.row and main or cross)+b.pl+b.pr)
    b.h = sh or b.h or ((b.row and cross or main)+b.pt+b.pb)
--#if scroll
    if b.layout then
      b.layout.w,b.layout.h = b.w,b.h
      b.layout.main,b.layout.count,b.layout.grow = main,count,grow
    end
--#end
    return b
  end

  -- Layout owns intrinsic sizes. Flex placement can change a child's
  -- assigned bounds without invalidating the child's measured subtree.
  measure=function(node,parent,selection,rowHeight)
    local old=node.box
    if old and old.rowHeight==rowHeight and old.parentColor==parent.color and old.parentBg==parent.background
      and old.parentFont==parent.fontSize and old.parentOpacity==parent.opacity
      and old.vw==parent.vw and old.vh==parent.vh and old.inverted==inverted
      and old.selection==selection and not (parent.resetPage and old.hasScroll) then
      old.w,old.h=old.intrinsicW,old.intrinsicH
      old.lineX,old.lineY=nil,nil
      return old
    end
    node.box=nil
    local b=layout(node,parent,selection,rowHeight)
    if b then
      b.rowHeight=rowHeight
      b.intrinsicW,b.intrinsicH=b.w,b.h
      if node.identity and not b.rowAt and not node.viewport and node.tag~="glass-split" then
        b.parentColor,b.parentBg,b.parentFont=parent.color,parent.background,parent.fontSize
        b.parentOpacity,b.inverted,b.selection=parent.opacity,inverted,selection
        node.box=b
      end
    end
    return b
  end

  local function round(n) return floor(n+0.5) end
  local function offset(alignment, space)
    if alignment == "center" then return space/2 end
    if alignment == "flex-end" then return space end
    return 0
  end

--#if scroll
  -- Text and scroll containers use their computed content boxes. Only
  -- complete visible items contribute hit targets on a paged display.
  local function pager(state,pages,x,y,w,layout)
    state.page = math.max(1,math.min(state.page or 1,pages))
    if pages <= 1 then return 1 end
    local function step(delta)
      local nextPage = math.max(1,math.min(state.page+delta,pages))
      if nextPage == state.page then return false end
      state.page = nextPage
      return layout
    end
    navigation.scroll = step
    local side = math.floor(w/3)
    local font=ctx.fonts.small
    local top=y+20-math.floor(font.line_height/2)
    local function caption(center,text)
      g:text(center-math.floor(textWidth("small",text)/2),top,text,{font=font,color=15})
    end
    local function control(left,title,delta)
      box(g,left,y,side,40,4,0,1,15)
      caption(left+math.floor(side/2),title)
      hits[#hits+1] = {x=left,y=y,w=side,h=40,click=function() return step(delta) end}
    end
    if state.page>1 then control(x,"Previous",-1) end
    if state.page<pages then control(x+w-side,"Next",1) end
    caption(x+math.floor(w/2),state.page.." / "..pages)
    return state.page
  end
--#end
  local function drawText(b,x,y,w,h,ink)
    local f = ctx.fonts[b.size]
    local first,last,lines = 1,1,{b.text}
    if b.lines and b.lineWidth==w then
      lines=b.lines
    elseif b.multi or textWidth(b.size,b.text)>w then
      lines = {}
      for paragraph in (b.text.."\n"):gmatch("(.-)\n") do
        local line = ""
        if textWidth(b.size,paragraph)<=w then
          line=paragraph
        else
          for char in paragraph:gmatch("[\1-\127\194-\244][\128-\191]*") do
            local candidate=line..char
            if f:measure(candidate)>w then
              lines[#lines+1]=line
              line=char
            else
              line=candidate
            end
          end
        end
        lines[#lines+1]=line
      end
      b.lines,b.lineWidth=lines,w
    end
--#if scroll
    if b.multi then
      local capacity=math.max(1,math.floor(h/f.line_height))
      if #lines>capacity then
        capacity=math.max(1,math.floor((h-46)/f.line_height))
        first=1+(pager(b.scroll,math.ceil(#lines/capacity),x,y+h-40,w)-1)*capacity
      end
      last=math.min(#lines,first+capacity-1)
    end
--#end
    local align = b.style.textAlign or "left"
    for i=first,last do
      local value=lines[i]
      local left=x
      if align=="center" or align=="right" or align=="flex-end" then
        left=x+offset(align=="right" and "flex-end" or align,w-textWidth(b.size,value))
      end
      local top=y+(b.multi and (i-first)*f.line_height or (h-f.line_height)/2)
      g:text(round(left),round(top),value,{font=f,color=ink})
    end
  end
--#if symbol
  -- Compact monochrome glyphs for symbol elements. Each row is an
  -- eight-bit mask; the CSS box sets the scale and the ink comes from color.
  local glyphs = {
--#glyphs
    folder={112,136,135,255,129,129,129,255},
    tray={60,66,66,129,231,165,129,255},
    archivebox={255,129,255,66,90,66,66,126},
    lightbulb={60,66,129,129,66,36,60,24},
    airplane={24,24,60,126,255,24,60,36},
    plus={0,24,24,126,126,24,24,0},
    minus={0,0,0,126,126,0,0,0},
    checkmark={0,1,3,6,140,216,112,32},
    star={24,24,255,126,60,126,102,66},
    heart={102,255,255,255,126,60,24,0},
    house={24,60,102,195,66,90,90,126},
    magnifyingglass={56,68,130,130,68,58,4,2},
--#endglyphs
  }
  local function drawSymbol(g,name,x,y,w,h,ink)
    local glyph=glyphs[name] or glyphs[name:match("^[^.]+")]
    if not glyph then return end
    local size=math.min(w,h)
    local left,top=x+round((w-size)/2),y+round((h-size)/2)
    for i,mask in ipairs(glyph) do
      local start=nil
      for j=0,8 do
        if j<8 and mask & (128 >> j) ~= 0 then
          start=start or j
        elseif start then
          local dx,dy=round(start*size/8),round((i-1)*size/8)
          g:rect(left+dx,top+dy,round(j*size/8)-dx,round(i*size/8)-dy,{fill=true,color=ink})
          start=nil
        end
      end
    end
  end
--#end
  local function record(b,px,py,w,h)
    local s=b.style
    if s.paint and g.fontNames and s.paint(ctx,g,b,px,py,w,h) then return end
    -- Most list labels occupy one line. Their intrinsic width is already
    -- known and the frame accepts immutable device-independent commands.
    if g.fontNames and b.text and not b.multi and not b.symbol and not b.fill
      and b.border==0 and not s.width and b.intrinsicW<=w and w>b.pl+b.pr
      and (not s.textAlign or s.textAlign=="left") then
      local color=b.color==b.background and 15-b.background or b.color
      local y=py+b.pt+(h-b.pt-b.pb-ctx.fonts[b.size].line_height)/2
      g[#g+1]={floor(px+b.pl+0.5),floor(y+0.5),b.text,nil,floor(color*b.opacity+0.5),b.size}
      return
    end
    local function blend(c)
      if c then return round(c*b.opacity) end
    end
    local fill, stroke = blend(b.fill), blend(paper(color(s.borderColor)) or b.color)
    if b.border > 0 and stroke == b.background then stroke = 15-b.background end
    box(g,px,py,w,h,round(s.borderRadius or 0),fill,round(b.border),stroke)
--#if symbol
    if b.symbol then
      drawSymbol(g,b.symbol,px,py,w,h,b.color==b.background and 15-b.background or b.color)
    end
--#end
    if b.text and w>b.pl+b.pr then
      drawText(b,px+b.pl,py+b.pt,w-b.pl-b.pr,h-b.pt-b.pb,blend(b.color==b.background and 15-b.background or b.color))
    end
  end
--#if lines
  -- The inert row already established the height and the parent supplies
  -- the width. Only text advances within horizontal runs depend on data.
  local function paintLines(b,x,y)
    local left,top=x+b.pl,y+b.pt
    local right=x+b.w-b.pr
    for i,band in ipairs(b.bands) do
      local size,gap=band[1],band[2]
      local h=ctx.fonts[size].line_height
      local node=b.labels[i]
      local pos,py=left,floor(top+0.5)
      for j=1,gap and #node.children or 1 do
        if pos>=right then break end
        local label=gap and node.children[j] or node
        local text=label.text
        if type(text)~="string" then text=text~=nil and displayText(text) or "" end
        local tw=textWidth(size,text)
        local advance=right-pos
        if gap and tw<advance then advance=tw end
        local px=floor(pos+0.5)
        local w=floor(pos+advance+0.5)-px
        if w>0 and px<width and px+w>0 and py<height and py+h>0 then
          local c=paper(label.css.color) or b.color
          local ink=c==b.background and 15-b.background or c
          if b.opacity~=1 then ink=floor(ink*b.opacity+0.5) end
          if tw<=w then
            g[#g+1]={px,py,text,nil,ink,size}
          else
            drawText({size=size,text=text,style=label.css},px,py,w,h,ink)
          end
        end
        if gap then pos=pos+advance+gap end
      end
      top=top+h+(b.style.gap or 0)
    end
  end
--#end
  local paint,region
  local function paintBox(b,x,y)
    local s = b.style
    local px, py = floor(x+0.5), floor(y+0.5)
    local w, h = floor(x+b.w+0.5)-px, floor(y+b.h+0.5)-py
    if b.opacity > 0 and w > 0 and h > 0 and px < width and py < height and px+w > 0 and py+h > 0 then
      if b.click then hits[#hits+1]={x=px,y=py,w=w,h=h,click=b.click} end
      -- A page control also installs live handlers, so always rebuild it.
      if b.fill or b.border>0 or b.symbol or b.text then
        local cached=b.commands
        if cached and cached.x==px and cached.y==py and cached.w==w and cached.h==h then
          table.move(cached,1,#cached,#g+1,g)
        else
          local start=#g
          record(b,px,py,w,h)
          if g.fontNames and not b.scroll and not b.inRow and #g>start then
            cached={x=px,y=py,w=w,h=h}
            table.move(g,start+1,#g,1,cached)
            b.commands=cached
          end
        end
      end
    end
--#if lines
    if b.bands and b.opacity~=0 then return paintLines(b,x,y) end
--#end
    if not b.children or b.opacity == 0 then return end
--#if split
    if b.tabs then
      for _,tab in ipairs(b.tabs) do
        local fill=tab.selected~=inverted and 15 or 0
        if tab.opacity~=b.opacity or tab.fill~=fill then
          tab.opacity,tab.fill,tab.background,tab.color,tab.commands=b.opacity,fill,fill,15-fill,nil
        end
        paintBox(tab,x+tab.left,y+tab.top)
      end
    end
--#end
    local innerW, innerH = b.w-b.pl-b.pr, b.h-b.pt-b.pb
    local free = (b.row and innerW or innerH)-b.main
    local unit = 0
    if b.grow>0 then
      unit,free = math.max(0,free)/b.grow,0
    end
    local first,last=1,#b.children
--#if scroll
    if b.scroll and not b.row then
      local layout=b.layout
      local starts=layout and layout.innerH==innerH and layout.starts
      if not starts then
        starts={1}
        local used=0
        for i,child in ipairs(b.children) do
          local cs = child.style
          local extent = child.h+(cs.marginTop or cs.margin or 0)+(cs.marginBottom or cs.margin or 0)
          if b.main>innerH and used>0 and used+extent>innerH-46 then
            starts[#starts+1],used=i,0
          end
          used=used+extent+(s.gap or 0)
        end
        if layout then layout.innerH,layout.starts=innerH,starts end
      end
      local page=pager(b.scroll,#starts,px+b.pl,py+b.h-b.pb-40,innerW,b.layout)
      first,last=starts[page],(starts[page+1] or (#b.children+1))-1
      free=0
    end
--#end
    local cursor = offset(s.justifyContent,free)
    local gap = s.gap or 0
--#if distribute
    if free > 0 and b.count > 0 then
      if s.justifyContent == "space-between" and b.count > 1 then gap = gap+free/(b.count-1)
      elseif s.justifyContent == "space-around" then cursor = free/(2*b.count); gap = gap+2*cursor
      elseif s.justifyContent == "space-evenly" then cursor = free/(b.count+1); gap = gap+cursor end
    end
--#end
    local stretch=not s.alignItems or s.alignItems=="stretch"
    local sized=b.virtual and g.fontNames and stretch
    for i=first,last do
      local child = b.children[i]
--#if scroll
      if b.rowAt then
        child=measure(b.rowAt(child.index,b.paging),b,true,sized and child.h or nil)
      end
--#end
      child.w,child.h=child.intrinsicW,child.intrinsicH
      local cs = child.style
--#if noMargins
      local ml,mr,mt,mb=0,0,0,0
--#end
--#if margins
      local ml, mr = cs.marginLeft or cs.margin or 0, cs.marginRight or cs.margin or 0
      local mt, mb = cs.marginTop or cs.margin or 0, cs.marginBottom or cs.margin or 0
--#end
      local dx, dy
--#if wrap
      if child.lineX then
        dx, dy = b.pl+child.lineX, b.pt+child.lineY
      else
--#end
--#if absolute
      if cs.position == "absolute" then
        dx = cs.left or (cs.right and b.w-cs.right-child.w-mr-ml) or 0
        dy = cs.top or (cs.bottom and b.h-cs.bottom-child.h-mt-mb) or 0
      else
--#end
        if b.row then
          if (cs.flex or 0)>0 then child.w=unit*cs.flex end
          if child.text and not cs.width then child.w=math.min(child.w,math.max(0,innerW-cursor-ml-mr)) end
          if stretch and not cs.height then child.h = innerH-mt-mb end
          dx, dy = cursor, stretch and 0 or offset(s.alignItems,innerH-child.h-mt-mb)
          cursor = cursor+ml+child.w+mr+gap
        else
          if (cs.flex or 0)>0 then child.h=unit*cs.flex end
          if stretch and not cs.width then child.w = innerW-ml-mr end
          dx, dy = stretch and 0 or offset(s.alignItems,innerW-child.w-ml-mr), cursor
          cursor = cursor+mt+child.h+mb+gap
        end
        dx, dy = dx+b.pl, dy+b.pt
--#if relative
        if cs.position == "relative" then
          dx = dx+(cs.left or -(cs.right or 0))
          dy = dy+(cs.top or -(cs.bottom or 0))
        end
--#end
--#if absolute
      end
--#end
--#if wrap
      end
--#end
      local fragment=b.rowAt~=nil or (not b.inRow and child.click and child.children and not child.hasScroll)
      child.inRow=b.inRow or b.rowAt~=nil
      paint(child,x+dx+ml,y+dy+mt,fragment)
    end
  end

  -- Cache a visible row or composite control with its hit targets. Box
  -- identity changes on descendant invalidation. Nested pagers still
  -- run to install fresh key handlers and to clamp their page numbers.
  paint=function(b,x,y,row)
--#if scroll
    if b.scroll and g.fontNames then
      if region~=nil or not b.virtual then region=false
      else
        local r={box=b,x=x,y=y,ops=g,hits=hits,start=#g,base=#hits}
        region=r
        paintBox(b,x,y)
        r.stop,r.last=#g,#hits
        return
      end
    end
--#end
    if not row or b.hasScroll or not g.fontNames then return paintBox(b,x,y) end
    local cached=b.fragment
    if cached and cached.x==x and cached.y==y and cached.w==b.w and cached.h==b.h then
      table.move(cached,1,#cached,#g+1,g)
      table.move(cached.hits,1,#cached.hits,#hits+1,hits)
      return
    end
    local start,base=#g,#hits
    paintBox(b,x,y)
    cached={x=x,y=y,w=b.w,h=b.h,hits={}}
    table.move(g,start+1,#g,1,cached)
    table.move(hits,base+1,#hits,1,cached.hits)
    b.fragment=cached
  end

  g:clear(0)
  local tree
--#if scroll
  local page=navigation.pageLayout
  if page and page.refresh and navigation.tree then
    page.refresh()
    tree=navigation.tree
    -- With exactly one scroll region, everything before and after it is
    -- unchanged on a page step. Preserve draw order and reverse hit order.
    local r=navigation.region
    if r and r.box.layout==page then
      table.move(r.ops,1,r.start,1,g)
      table.move(r.hits,1,r.base,1,hits)
      paint(r.box,r.x,r.y)
      table.move(r.ops,r.stop+1,#r.ops,#g+1,g)
      table.move(r.hits,r.last+1,#r.hits,#hits+1,hits)
      navigation.region=region
      return hits
    end
  end
--#end
  if not tree then
    tree=measure(root,{vw=width,vh=height,background=0,color=15,fontSize=24,opacity=1})
    navigation.tree=tree
  end
  if tree then
    tree.w, tree.h = tree.style.width and tree.w or width, tree.style.height and tree.h or height
    paint(tree,tree.style.left or 0,tree.style.top or 0)
  end
  navigation.region=region
  return hits
end
