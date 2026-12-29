-- On a narrow display only the split's navigation is platform chrome.
-- Keep the active glass-pane node, including all its children and bindings.
local function childrenOf(node)
  if type(node.children) == "function" then node.children = node.children() end
  return node.children or {}
end

local function findAction(node,id)
  if node.attrs and node.attrs.id == id then return node.click end
  if node.tag == "glass-split" then return end
  for _,child in ipairs(childrenOf(node)) do
    local action = findAction(child,id)
    if action then return action end
  end
end

compactSplit = function(root,state,width,height)
  local panes,buttons
--#if staticSplit
  if root.identity and root.identity.chrome then panes,buttons=root.identity.chrome(root.children) end
--#end
--#if dynamicSplit
  if not panes then
    panes,buttons = {},{}
    for _,child in ipairs(childrenOf(root)) do
      if child.tag == "glass-pane" then
        panes[#panes+1] = child
      elseif child.tag == "toolbar" then
        for _,button in ipairs(childrenOf(child)) do
          if button.tag == "toolbar-item" and button.attrs["data-action"] then
            buttons[#buttons+1] = button.attrs
          end
        end
      else
        error("Unsupported glass-split child")
      end
    end
  end
--#end
  assert(#panes>0,"glass-split needs a glass-pane")
  state.active = math.min(state.active or 1,#panes)
  local tabs = {}
  local count = #panes + #buttons
  local cols = math.min(count,math.max(1,math.floor(width/100)))
  local tabWidth = math.floor(width/cols)
  -- Keep the two visual states of each control across pane switches.
  -- The action is rebound even when its label and bounds stay the same.
  if state.cols~=cols or state.width~=width or state.count~=count then
    state.cols,state.width,state.count,state.controls=cols,width,count,{}
  end
  local function tab(text,selected,action)
    local i = #tabs
    local key=i*2+(selected and 2 or 1)
    local node=state.controls[key]
    if not node or node.text~=text then
      -- The split owns chrome geometry. Tabs are absolute, so they
      -- never affect the content pane's intrinsic size or flex placement.
      node={text=text,size="small",style={textAlign="center",borderRadius=5},
        left=i%cols*tabWidth+3,top=math.floor(i/cols)*52+3,w=tabWidth-6,h=46,
        border=1,pl=1,pr=1,pt=1,pb=1,selected=selected}
      node.click=function() return node.action() end
      state.controls[key]=node
    end
    node.action=action
    tabs[i+1]=node
  end
  for i,pane in ipairs(panes) do
    local attr = pane.attrs
    local name = attr["data-label"] or attr["data-pane"] or attr.id or ("Pane "..i)
    tab(name:gsub("^%l",string.upper),i==state.active,function()
      if state.active == i then return false end
      state.active=i
    end)
  end
  for _,button in ipairs(buttons) do
    local id = button["data-action"]
    tab(button["data-label"] or id,false,function()
      for _,pane in ipairs(panes) do
        local run = findAction(pane,id)
        if run then run();return end
      end
    end)
  end
  local top = math.ceil(count/cols)*52
  assert(top<height,"Split toolbar exceeds viewport")
  local pane = panes[state.active]
  -- Only row selections drill into the following pane. An explicit tab
  -- switch preserves the destination's page, a new selection resets it.
  local active = state.active
  pane.resetPage = state.entering == active
  state.entering = nil
  if active < #panes then
    pane.advance = function()
      state.active, state.entering = active+1, active+1
    end
  end
  pane.viewport = {width=width,height=height-top}
  return {children={pane},tabs=tabs,splitTop=top}
end
