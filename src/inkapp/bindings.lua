local app, hits, time, navigation

-- Reconcile against the mounted instance, never the shared template.
-- A binding can change even when its item is mutated in place.
--#if same
same=function(a,b)
  if a==b then return true end
  if not a or not b then return false end
  for k,v in pairs(a) do if b[k]~=v then return false end end
  for k,v in pairs(b) do if a[k]~=v then return false end end
  return true
end

--#end
-- Cache split class strings per mounted app. The same small set typically
-- occurs in every visible row. Bound the cache for data-dependent names.
--#if cascade
classList=function(names)
  local cache=navigation.classes
  if type(names)=="string" and cache.values[names] then return cache.values[names] end
  local classes={}
  if type(names)=="string" then
    for token in names:gmatch("%S+") do classes[#classes+1]=token end
    if cache.count<128 then cache.values[names]=classes;cache.count=cache.count+1 end
  else
    for key,enabled in pairs(names) do
      if enabled and enabled~=0 and enabled~="" then classes[#classes+1]=key end
    end
    table.sort(classes)
  end
  return classes
end
--#end

local function resolve(spec,item,index,old)
  if spec.mount then
    return resolve(components[app[spec.mount](item,index)+1],nil,nil,old)
  end
  if spec.fixed and old and old.identity==spec and old.item==item and old.index==index then
    old.dirty=false
    return old
  end
  local node = old
  if not node or node.identity~=spec then
    node={identity=spec,css=spec.css,inline=spec.inline,tag=spec.tag,attrs=spec.attrs,classes=spec.classes,text=spec.text}
    if spec.click then node.click=function() app[spec.click](node.item,node.index) end end
    if spec.input then node.input=app[spec.input] end
  end
  node.item,node.index=item,index
  node.dirty=node~=old
--#if list
  if spec.source then
    node.dirty=true
    node.rows=function(visit)
      local source=app[spec.source]()
      -- The painter may request rows after the layout visitor returns.
      -- Keep a bounded set of offscreen rows across filter changes. An
      -- overlap between pages should not displace unrelated cached rows.
      local previous=node.mounted or {}
      local recent=node.recent
      if spec.shape then
        local retained,n={},0
        for i,row in pairs(previous) do
          if n>=24 then break end
          retained[i],n=row,n+1
        end
        if recent then
          for i,row in pairs(recent) do
            if n>=24 then break end
            if not retained[i] then retained[i],n=row,n+1 end
          end
        end
        recent=retained
        node.recent=retained
        previous=nil
      end
      local current={}
      node.mounted=current
      local function at(i,paging)
        local prior
        if recent then
          prior=recent[i]
          recent[i]=nil
        else
          prior=previous[i]
        end
        -- A retained row from a previous filter or edit must rebind,
        -- even when the next event is a page step at the same index.
        local fresh=paging and prior and prior.revision==navigation.revision
        local row=fresh and prior or resolve(spec.row,source[i],i,prior)
        row.revision=navigation.revision
        if not spec.row.empty and (not row.style or (row.style.width~=0 and row.style.height~=0)) then
          current[i]=row
          return row
        end
      end
      local display=spec.row.displayBinding
      local function visibility(i) return app[display](source[i],i) end
      visit(source.length,at,spec.shape,display and visibility)
    end
    return node
  end
--#end
  if spec.bind then spec.bind(node,app,item,index) end
  if spec.children then
    local function reconcile()
      local children=node.mounted or {}
      for i,child in ipairs(spec.children) do
        children[i]=resolve(child,item,index,children[i])
        if children[i].dirty then node.dirty=true end
      end
      node.mounted=children
      return children
    end
    if spec.tag=="glass-pane" then
      node.children=reconcile
      node.dirty=true
    else
      node.children=reconcile()
    end
  end
  if node.dirty then node.box=nil end
  return node
end

-- Build a display list once per state change. XTOS only needs a refresh
-- when the visible commands differ, even if bindings or hit targets changed.
local canvas = {}
function canvas:clear(color) self.background = color end
function canvas:rect(x,y,w,h,o)
  self[#self+1] = {x,y,w,h,o.color,o.radius,o.line_width,o.fill}
end
function canvas:text(x,y,text,o)
  self[#self+1] = {x,y,text,nil,o.color,self.fontNames[o.font]}
end
local function equal(a,b)
  if not b or #a ~= #b or a.background ~= b.background then return false end
  for i,op in ipairs(a) do
    if op~=b[i] then
      for j=1,8 do if op[j] ~= b[i][j] then return false end end
    end
  end
  return true
end
local presented, pending
local function prepare(ctx,page)
  -- Keep font handles local to this callback. A host may wrap them anew
  -- on each lookup, so measure and record using the same handles.
  local fonts = {small=ctx.fonts.small,medium=ctx.fonts.medium,large=ctx.fonts.large}
  local frame = setmetatable({fontNames={}},{__index=canvas})
  for name,font in pairs(fonts) do frame.fontNames[font]=name end
  navigation.scroll, navigation.pageLayout = nil,page
  if not page then navigation.revision=(navigation.revision or 0)+1 end
  if not (page and page.refresh and navigation.tree) then
    navigation.root=resolve(components[app.root+1],nil,nil,navigation.root)
  end
  hits = paintScene({fonts=fonts,input=ctx.input},frame,navigation.root,rules,navigation)
  navigation.pageLayout, frame.fontNames = nil,nil
  return frame
end
local function update(ctx,result)
  if result == false then return end
  local frame = prepare(ctx,result)
  if pending then pending = frame
  elseif not equal(frame,presented) then
    pending = frame
    ctx:invalidate()
  end
end

-- Pace animation frames to the e-paper display, in milliseconds.
--#if frame
local interval = 140
--#end
function on_load(ctx)
  presented, pending = nil, nil
  app, hits, time, navigation = start(), {}, 1, {changed=update,classes={count=0,values={}}}
  assert(components[app.root+1], "No mounted InkApp component")
--#if frame
  if app.frame(time) > 0 then ctx:set_tick(interval) end
--#end
end
--#if frame
function on_tick(ctx)
  time = time + interval
  app.frame(time)
  update(ctx)
end
--#end
function on_draw(ctx,g)
  presented = pending or presented or prepare(ctx)
  pending = nil
  g:clear(presented.background)
  for _,op in ipairs(presented) do
    if op[4] then
      g:rect(op[1],op[2],op[3],op[4],{color=op[5],radius=op[6],line_width=op[7],fill=op[8]})
    else
      g:text(op[1],op[2],op[3],{color=op[5],font=ctx.fonts[op[6]]})
    end
  end
end
function on_input(ctx,e)
--#if scroll
  if navigation.scroll and keyPressed(e) and (e.key == "up" or e.key == "down") then
    update(ctx,navigation.scroll(e.key == "up" and -1 or 1))
    return true
  end
--#end
  if not isTap(e) then return false end
  for i=#hits,1,-1 do
    local h = hits[i]
    if inside(e,h.x,h.y,h.w,h.h) then
      update(ctx,h.click())
      return true
    end
  end
  return false
end
function on_leave()
  app, hits, navigation, presented, pending = nil, nil, nil, nil, nil
end
